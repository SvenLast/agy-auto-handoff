#!/usr/bin/env node
/**
 * Spawns a fresh Antigravity conversation in the same project, inlines the
 * handoff state directly into the initial prompt for zero cold-start overhead,
 * and instructs it to immediately continue execution without asking confirmation.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureGitAgentExcludes,
  getAppDataDir,
  getLatestTranscriptModel,
  getMarkerPath,
  getTranscriptPath,
  loadConfig,
  pruneOldFiles,
  sanitizeId,
} from "./lib.mjs";

const __filename = fileURLToPath(import.meta.url);
const MAX_INLINE_CHARS = 12000;
const DEFER_POLL_MS = 500;
const DEFER_MAX_WAIT_MS = 15000;
const DEFER_SETTLE_MS = 500;

function loadDefaultModel(cwd) {
  const cfg = loadConfig(cwd);
  if (typeof cfg.newSessionModel === "string" && cfg.newSessionModel.trim()) {
    return cfg.newSessionModel.trim();
  }
  return "inherit";
}

function defaultStatePath() {
  const workspaceCandidate = path.join(process.cwd(), ".agent", "HANDOFF.md");
  if (fs.existsSync(workspaceCandidate)) return workspaceCandidate;
  return path.join(getAppDataDir(), "handoffs", "HANDOFF.md");
}

function parseArgs(argv) {
  const opts = {
    state: "",
    title: "",
    model: "",
    mode: "resume",
    depth: 0,
    tags: ["handoff"],
    immediate: false,
    dryRun: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state" && argv[i + 1]) {
      opts.state = argv[++i];
    } else if (arg === "--title" && argv[i + 1]) {
      opts.title = argv[++i];
    } else if (arg === "--model" && argv[i + 1]) {
      opts.model = argv[++i];
    } else if (arg === "--mode" && argv[i + 1]) {
      const m = argv[++i].toLowerCase();
      opts.mode = m === "ready" ? "ready" : "resume";
    } else if (arg === "--depth" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.depth = Math.floor(n);
    } else if (arg === "--tag" && argv[i + 1]) {
      opts.tags.push(argv[++i]);
    } else if (arg === "--immediate") {
      opts.immediate = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

function resolveModel(requestedModel, parentConvId) {
  const trimmed = String(requestedModel || "").trim();
  if (trimmed && trimmed.toLowerCase() !== "inherit") {
    return trimmed;
  }
  const transcriptPath = getTranscriptPath(parentConvId);
  const inherited = getLatestTranscriptModel(transcriptPath);
  return inherited || "pro";
}

function ensureGitExclude(statePath) {
  const stateDir = path.dirname(statePath);
  if (path.basename(stateDir) !== ".agent") return;
  ensureGitAgentExcludes(path.dirname(stateDir));
}

/**
 * Copies HANDOFF.md to a per-conversation snapshot under `<dir>/handoffs/<convId>.md`
 * so parallel sessions in the same workspace never overwrite each other's state.
 */
function prepareSnapshotPath(statePath, parentConvId, dryRun) {
  const safeId = sanitizeId(parentConvId);
  const stateDir = path.dirname(statePath);
  if (!safeId || path.basename(stateDir) === "handoffs") {
    return statePath;
  }
  const snapshotDir = path.join(stateDir, "handoffs");
  const snapshotPath = path.join(snapshotDir, `${safeId}.md`);
  if (dryRun) return snapshotPath;

  try {
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.copyFileSync(statePath, snapshotPath);
    ensureGitExclude(statePath);
    pruneOldFiles(snapshotDir, ".md");
    return snapshotPath;
  } catch {
    return statePath;
  }
}

function markParentSpawned(parentConvId, childConvId) {
  const markerPath = getMarkerPath(parentConvId);
  if (!markerPath) return;
  try {
    let existing = {};
    if (fs.existsSync(markerPath)) {
      existing = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    }
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          ...existing,
          conversationId: parentConvId,
          spawned: true,
          childConversationId: childConvId,
          spawnedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {
    // Non-fatal.
  }
}

async function callCreateConversation(lsAddress, csrfToken, payload) {
  const url = `http://${lsAddress}/product.v1.ConversationService/CreateConversation`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  const data = JSON.parse(text);
  return data.conversation || {};
}

async function waitForParentIdle(lsAddress, csrfToken, parentConvId) {
  const deadline = Date.now() + DEFER_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/GetConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrfToken,
          },
          body: JSON.stringify({ conversationId: parentConvId }),
          signal: AbortSignal.timeout(1500),
        }
      );
      if (res.ok) {
        const conv = await res.json();
        if (conv?.state?.runState === "RUN_STATE_IDLE") {
          break;
        }
      }
    } catch {
      // Retry until deadline.
    }
    await new Promise((r) => setTimeout(r, DEFER_POLL_MS));
  }
  await new Promise((r) => setTimeout(r, DEFER_SETTLE_MS));
}

async function runDeferredWorker(jobFile) {
  try {
    const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddress || !csrfToken) return;

    if (job.parentConvId) {
      await waitForParentIdle(lsAddress, csrfToken, job.parentConvId);
    }
    const conv = await callCreateConversation(lsAddress, csrfToken, job.payload);
    if (job.parentConvId && conv.id) {
      markParentSpawned(job.parentConvId, conv.id);
    }
  } finally {
    try {
      fs.unlinkSync(jobFile);
    } catch {
      // Ignore cleanup error.
    }
  }
}

async function main() {
  const deferredIdx = process.argv.indexOf("--run-deferred");
  if (deferredIdx >= 0 && process.argv[deferredIdx + 1]) {
    await runDeferredWorker(process.argv[deferredIdx + 1]);
    return;
  }

  const opts = parseArgs(process.argv);
  const statePath = path.resolve(opts.state || defaultStatePath());
  if (!fs.existsSync(statePath)) {
    console.error(`Error: state file not found: ${statePath}`);
    process.exit(1);
  }

  const rawState = fs.readFileSync(statePath, "utf8").trim();
  const truncated = rawState.length > MAX_INLINE_CHARS;
  const inlineState = truncated
    ? rawState.slice(0, MAX_INLINE_CHARS) + "\n... (内容过长已截断，请读取快照文件查看剩余部分)"
    : rawState;

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || "";
  const parentConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";

  const stateDir = path.dirname(statePath);
  const workspaceDir =
    path.basename(stateDir) === ".agent"
      ? path.dirname(stateDir)
      : path.basename(stateDir) === "handoffs" &&
          path.basename(path.dirname(stateDir)) === ".agent"
        ? path.dirname(path.dirname(stateDir))
        : process.cwd();
  const requestedModel = opts.model || loadDefaultModel(workspaceDir);
  const resolvedModel = resolveModel(requestedModel, parentConvId);
  const targetStatePath = prepareSnapshotPath(statePath, parentConvId, opts.dryRun);

  const title = opts.title || "[续] 接棒继续开发";
  const promptText =
    opts.mode === "ready"
      ? [
          `这是从上一个会话交接过来的干净新会话（来源会话 ID: ${parentConvId || "unknown"}，快照备份：${targetStatePath}）。`,
          `上一阶段任务已全部完成，完整背景、进度与「2. 不可变红线」已直接附在下方。`,
          `**不要调用任何工具，不要再读文件或 SKILL.md，不要列选项反问确认**；仅用 1-2 句话极简说明“已承接《任务简述》上下文与红线，请直接下达下一步指令”即可等待用户输入。`,
          "",
          "---",
          inlineState,
          "---",
        ].join("\n")
      : [
          `这是用户已授权的自动交接续跑任务（来源会话 ID: ${parentConvId || "unknown"}，快照备份：${targetStatePath}）。`,
          truncated
            ? `下方为交接状态节选（如需完整内容可补读 ${targetStatePath}）；**无需读取 session-handoff/SKILL.md**。`
            : `完整交接状态已直接附在下方，**无需再读取 HANDOFF.md 或 session-handoff/SKILL.md**，第一轮请直接进入执行。`,
          `执行纪律：用 1-2 行简述当前目标，然后立刻直接执行「5. 新会话第一件事 (Next Action)」及其后续步骤，一直做到该任务完成；严格遵守「2. 不可变红线与已拍板决策」。第 6 节「按需参考文件」仅在实际用到时再读，禁止开局全量预读。`,
          `严禁向用户反问“是否继续/请确认下一步/选哪个方案”；有多个可行方向时自行选最合理的一个并执行。仅当遇到不可逆或越权操作（push、删除数据、生产部署等红线未授权的动作）时才暂停询问。`,
          "",
          "---",
          inlineState,
          "---",
        ].join("\n");

  const tags = [...new Set(opts.tags)];
  if (opts.depth > 0) {
    tags.push(`handoff-depth-${opts.depth}`);
  }

  const payload = {
    title,
    model: resolvedModel,
    tags,
    prompt: [{ text: promptText }],
  };
  if (projectId) {
    payload.projectId = projectId;
  }

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          mode: opts.mode,
          statePath,
          snapshotPath: targetStatePath,
          depth: opts.depth,
          inlinedChars: inlineState.length,
          payload,
        },
        null,
        2
      )
    );
    return;
  }

  if (!lsAddress || !csrfToken) {
    console.error(
      "Error: ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in environment."
    );
    process.exit(2);
  }

  // Defer CreateConversation until the parent conversation reaches RUN_STATE_IDLE
  // so the newly spawned conversation always has a newer updateTime and sorts
  // ABOVE the original conversation in Antigravity's sidebar list.
  if (parentConvId && !opts.immediate) {
    const pendingDir = path.join(getAppDataDir(), "handoffs", ".pending");
    fs.mkdirSync(pendingDir, { recursive: true });
    const jobFile = path.join(
      pendingDir,
      `${sanitizeId(parentConvId) || "job"}-${Date.now()}.json`
    );
    fs.writeFileSync(
      jobFile,
      JSON.stringify({ parentConvId, payload }, null, 2),
      "utf8"
    );
    spawn(process.execPath, [__filename, "--run-deferred", jobFile], {
      detached: true,
      stdio: "ignore",
      env: process.env,
      windowsHide: true,
    }).unref();

    const out = {
      ok: true,
      deferred: true,
      mode: opts.mode,
      title,
      model: resolvedModel,
      depth: opts.depth,
      statePath,
      snapshotPath: targetStatePath,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  let conv;
  try {
    conv = await callCreateConversation(lsAddress, csrfToken, payload);
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(3);
  }
  if (parentConvId && conv.id) {
    markParentSpawned(parentConvId, conv.id);
  }
  const out = {
    ok: true,
    deferred: false,
    mode: opts.mode,
    conversationId: conv.id || "",
    title: conv.annotations?.title || title,
    model: resolvedModel,
    depth: opts.depth,
    statePath,
    snapshotPath: targetStatePath,
    link: conv.id ? `conversation://${conv.id}` : "",
  };
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
