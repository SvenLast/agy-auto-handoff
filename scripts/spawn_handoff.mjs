#!/usr/bin/env node
/**
 * Spawns a fresh Antigravity conversation in the same project, inlines the
 * handoff state directly into the initial prompt for zero cold-start overhead,
 * and instructs it to immediately continue execution without asking confirmation.
 */

import fs from "node:fs";
import path from "node:path";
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

const MAX_INLINE_CHARS = 12000;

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

async function main() {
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
          `上一阶段任务已全部完成，完整背景、交付结果与「2. 不可变红线」已直接附在下方。`,
          `**不要调用任何工具，不要再读文件或 SKILL.md，不要列选项反问确认**；请直接根据下方交接内容，向用户输出一份清晰简洁的「上一阶段完成汇报」，包含：`,
          `1. **已完成交付**（核心改动、单测/构建验证结果、桌面/构建产物及分支推送状态）；`,
          `2. **待您处理 / 外部事项**（若有，如执行 SQL、部署上线、真机验收等；无则省略）；`,
          `3. 末尾用一句话收尾：“当前本地无待自动执行任务，上下文与不可变红线已无缝承接，请直接下达下一步指令。”`,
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

  // Queue CreateConversation into `.pending/<parentConvId>.json` so the Stop
  // hook (`auto_handoff_hook.mjs`) flushes it synchronously right after the
  // parent conversation finishes its final reply. This avoids detached child
  // processes being killed by Windows Job Objects while guaranteeing the new
  // conversation always sorts ABOVE the parent in Antigravity's sidebar.
  if (parentConvId && !opts.immediate) {
    const safeParent = sanitizeId(parentConvId);
    const pendingDir = path.join(getAppDataDir(), "handoffs", ".pending");
    fs.mkdirSync(pendingDir, { recursive: true });
    const jobFile = path.join(pendingDir, `${safeParent}.json`);
    fs.writeFileSync(
      jobFile,
      JSON.stringify(
        {
          parentConvId,
          createdAt: new Date().toISOString(),
          lsAddress,
          csrfToken,
          payload,
        },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o600 }
    );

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
