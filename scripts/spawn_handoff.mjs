#!/usr/bin/env node
/**
 * Spawns a fresh Antigravity conversation in the same project and instructs it
 * to immediately read the handoff state file and continue execution.
 */

import fs from "node:fs";
import path from "node:path";
import {
  getAppDataDir,
  getLatestTranscriptModel,
  getMarkerPath,
  getTranscriptPath,
  loadConfig,
  pruneOldFiles,
  sanitizeId,
} from "./lib.mjs";

function loadDefaultModel() {
  const cfg = loadConfig();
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
    model: loadDefaultModel(),
    tags: ["handoff"],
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
    } else if (arg === "--tag" && argv[i + 1]) {
      opts.tags.push(argv[++i]);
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
  try {
    const stateDir = path.dirname(statePath);
    if (path.basename(stateDir) !== ".agent") return;
    const repoRoot = path.dirname(stateDir);
    const excludePath = path.join(repoRoot, ".git", "info", "exclude");
    if (!fs.existsSync(excludePath)) return;

    const existing = fs.readFileSync(excludePath, "utf8");
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const needed = [".agent/HANDOFF.md", ".agent/handoffs/"].filter(
      (entry) => !lines.includes(entry)
    );
    if (needed.length === 0) return;

    const suffix = (existing.endsWith("\n") || existing.length === 0 ? "" : "\n") + needed.join("\n") + "\n";
    fs.appendFileSync(excludePath, suffix, "utf8");
  } catch {
    // Non-fatal: git exclude is best-effort.
  }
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

async function main() {
  const opts = parseArgs(process.argv);
  const statePath = path.resolve(opts.state || defaultStatePath());
  if (!fs.existsSync(statePath)) {
    console.error(`Error: state file not found: ${statePath}`);
    process.exit(1);
  }

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || "";
  const parentConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";

  const resolvedModel = resolveModel(opts.model, parentConvId);
  const targetStatePath = prepareSnapshotPath(statePath, parentConvId, opts.dryRun);

  const title = opts.title || "[续] 接棒继续开发";
  const promptText = [
    `这是从上一个会话自动交接过来的任务。`,
    `请先读取交接状态文件：${targetStatePath}`,
    `（如果在 Git 仓库中，顺便快速核对一下 git status）。`,
    `这是用户已授权的自动续跑：读完后用 1-2 行说明目标，然后立刻直接执行「5. 新会话第一件事 (Next Action)」及其后续步骤，一直做到该任务完成。`,
    `严禁向用户反问“是否继续/请确认下一步/选哪个方案”；有多个可行方向时自行选最合理的一个并执行。仅当遇到不可逆或越权操作（push、删除数据、生产部署等 HANDOFF 红线未授权的动作）时才暂停询问。`,
    parentConvId ? `（来源会话 ID: ${parentConvId}）` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const payload = {
    title,
    model: resolvedModel,
    tags: [...new Set(opts.tags)],
    prompt: [{ text: promptText }],
  };
  if (projectId) {
    payload.projectId = projectId;
  }

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        { dryRun: true, statePath, snapshotPath: targetStatePath, payload },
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
    console.error(`HTTP ${res.status}: ${text}`);
    process.exit(3);
  }

  const data = JSON.parse(text);
  const conv = data.conversation || {};
  if (parentConvId && conv.id) {
    markParentSpawned(parentConvId, conv.id);
  }
  const out = {
    ok: true,
    conversationId: conv.id || "",
    title: conv.annotations?.title || title,
    model: resolvedModel,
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
