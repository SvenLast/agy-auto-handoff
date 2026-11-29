#!/usr/bin/env node
/**
 * Spawns a fresh Antigravity conversation in the same project and instructs it
 * to immediately read HANDOFF.md and continue execution.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PLUGIN_ROOT, "config.json");

function loadDefaultModel() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    if (typeof raw.newSessionModel === "string" && raw.newSessionModel.trim()) {
      return raw.newSessionModel.trim();
    }
  } catch {
    // Ignore and fall back.
  }
  return "pro";
}

function defaultStatePath() {
  const workspaceCandidate = path.join(process.cwd(), ".agent", "HANDOFF.md");
  if (fs.existsSync(workspaceCandidate)) return workspaceCandidate;
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity");
  return path.join(appDataDir, "handoffs", "HANDOFF.md");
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

  const title = opts.title || "[续] 接棒继续开发";
  const promptText = [
    `这是从上一个会话自动交接过来的任务。`,
    `请先读取交接状态文件：${statePath}`,
    `（如果在 Git 仓库中，顺便快速核对一下 git status）。`,
    `确认目标、约束与进度后，无需复述全文，用 2-3 行简述确认并直接从「5. 新会话第一件事 (Next Action)」开始继续执行。`,
    parentConvId ? `（来源会话 ID: ${parentConvId}）` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const payload = {
    title,
    model: opts.model,
    tags: [...new Set(opts.tags)],
    prompt: [{ text: promptText }],
  };
  if (projectId) {
    payload.projectId = projectId;
  }

  if (opts.dryRun) {
    console.log(JSON.stringify({ dryRun: true, statePath, payload }, null, 2));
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
  const out = {
    ok: true,
    conversationId: conv.id || "",
    title: conv.annotations?.title || title,
    statePath,
    link: conv.id ? `conversation://${conv.id}` : "",
  };
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
