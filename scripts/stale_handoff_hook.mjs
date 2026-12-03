/**
 * PreInvocation hook for agy-auto-handoff:
 * Zero-token guard against resuming stale, high-context conversations whose
 * prompt cache has expired (>10 min idle & >=100k tokens by default).
 *
 * When triggered on a new user turn, it extracts the latest context locally,
 * creates a clean `[续]` conversation carrying the user's new prompt, and
 * terminates the stale model invocation before any tokens are billed.
 */

import fs from "node:fs";
import path from "node:path";
import {
  collectGitSnapshot,
  extractHandoffDepth,
  extractLastSubstantiveOutput,
  getAppDataDir,
  getLatestTranscriptModel,
  getLocalHandoffDepth,
  getMarkerPath,
  getTranscriptPath,
  isSubagentTranscript,
  loadConfig,
  pruneOldFiles,
  readTailTranscriptEntries,
  recordLineageEdge,
  sanitizeId,
} from "./lib.mjs";

const MAX_INLINE_LAST_OUTPUT = 10000;
const STALE_DEFAULT_IDLE_MIN = 10;
const STALE_DEFAULT_TOKENS = 100000;

function readStdinJson() {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", () => {
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    process.stdin.on("error", () => resolve({}));
  });
}

function outputAndExit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(0);
}

function extractUserRequestText(raw) {
  if (typeof raw !== "string") return "";
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  return (m ? m[1] : raw).trim();
}

function isHandoffOrMetaCommand(text) {
  return /^(交接|切新会话|开新会话继续|保存进度|上下文快满了|接着干|继续上次的|恢复进度|handoff|resume|\/compact|\/handoff)[。！!.\s]*$/i.test(
    text.trim()
  );
}

function readMarker(markerPath) {
  if (!markerPath || !fs.existsSync(markerPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return null;
  }
}

function markParentSpawned(parentConvId, childConvId, depth, extra = {}) {
  const markerPath = getMarkerPath(parentConvId);
  if (!markerPath) return;
  let existing = {};
  try {
    if (fs.existsSync(markerPath)) {
      existing = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    }
  } catch {
    existing = {};
  }
  try {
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
          ...extra,
        },
        null,
        2
      ),
      "utf8"
    );
    recordLineageEdge(parentConvId, childConvId, depth);
  } catch {
    // Non-fatal.
  }
}

function resolveHandoffTargetPath(workspaceCwd) {
  if (workspaceCwd && fs.existsSync(workspaceCwd)) {
    return path.join(path.resolve(workspaceCwd), ".agent", "HANDOFF.md");
  }
  return path.join(getAppDataDir(), "handoffs", "HANDOFF.md");
}

function saveSnapshotFiles(basePath, parentConvId, handoffContent, lastOutput, dryRun) {
  const safeId = sanitizeId(parentConvId);
  let snapshotPath = basePath;
  let lastOutputPath = "";

  if (!dryRun) {
    try {
      fs.mkdirSync(path.dirname(basePath), { recursive: true });
      fs.writeFileSync(basePath, handoffContent, "utf8");
      if (safeId) {
        const dir = path.dirname(basePath);
        const snapDir =
          path.basename(dir) === "handoffs" ? dir : path.join(dir, "handoffs");
        fs.mkdirSync(snapDir, { recursive: true });
        pruneOldFiles(snapDir, ".md");
        snapshotPath = path.join(snapDir, `HANDOFF-${safeId}.md`);
        fs.writeFileSync(snapshotPath, handoffContent, "utf8");
        if (lastOutput) {
          lastOutputPath = path.join(snapDir, `LAST_OUTPUT-${safeId}.md`);
          fs.writeFileSync(lastOutputPath, lastOutput, "utf8");
        }
      }
    } catch {
      // Non-fatal; inline prompt still carries full context.
    }
  }
  return { snapshotPath, lastOutputPath };
}

function buildCompactTitle(userPrompt, workspaceCwd) {
  const cleaned = userPrompt
    .replace(/\s+/g, " ")
    .replace(/^请(帮我)?/, "")
    .trim();
  const snippet = cleaned.slice(0, 20);
  const repo = workspaceCwd ? path.basename(path.resolve(workspaceCwd)) : "";
  if (repo && snippet) return `[续] ${repo}: ${snippet}`;
  if (snippet) return `[续] ${snippet}`;
  return "[续] 旧会话自动交接";
}

function analyzeTranscriptForStaleCheck(transcriptPath, currentUserPrompt) {
  const entries = readTailTranscriptEntries(transcriptPath, 262144);
  if (entries.length === 0) return null;

  let lastModelEntry = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "PLANNER_RESPONSE" || e?.source === "MODEL") {
      if (e.created_at) {
        lastModelEntry = e;
        break;
      }
    }
  }

  if (!lastModelEntry || !lastModelEntry.created_at) {
    return null;
  }

  const lastModelMs = Date.parse(lastModelEntry.created_at);
  if (!Number.isFinite(lastModelMs)) return null;

  // Find most recent token usage from model entries
  let usedTokens = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (typeof e?.input_tokens === "number" || typeof e?.cache_read_tokens === "number") {
      usedTokens = (Number(e.input_tokens) || 0) + (Number(e.cache_read_tokens) || 0);
      if (usedTokens > 0) break;
    }
  }

  // Collect up to 3 recent user prompts (excluding the current prompt if already flushed)
  const recentUsers = [];
  for (let i = entries.length - 1; i >= 0 && recentUsers.length < 3; i--) {
    if (entries[i]?.type === "USER_INPUT" && typeof entries[i].content === "string") {
      const txt = extractUserRequestText(entries[i].content);
      if (txt && txt !== currentUserPrompt && !isHandoffOrMetaCommand(txt)) {
        recentUsers.unshift(txt.slice(0, 240));
      }
    }
  }

  return {
    lastModelMs,
    usedTokens,
    recentUsers,
  };
}

async function main() {
  const input = await readStdinJson();
  const dryRun = process.argv.includes("--dry-run");
  const simulateIdleMinIdx = process.argv.indexOf("--simulate-idle-min");
  const simulatedIdleMin =
    simulateIdleMinIdx >= 0 && process.argv[simulateIdleMinIdx + 1]
      ? Number(process.argv[simulateIdleMinIdx + 1])
      : null;
  const simulateTokensIdx = process.argv.indexOf("--simulate-tokens");
  const simulatedTokens =
    simulateTokensIdx >= 0 && process.argv[simulateTokensIdx + 1]
      ? Number(process.argv[simulateTokensIdx + 1])
      : null;

  const conversationId = input.conversationId || "";
  if (!conversationId) outputAndExit({});

  const workspaceCwd = input.cwd || process.cwd();
  const config = loadConfig(workspaceCwd);
  if (!config.enabled || config.staleHandoffEnabled === false) {
    outputAndExit({});
  }

  // Only intercept on new user turn (invocationNum <= 1 or first step after user prompt)
  const invocationNum = typeof input.invocationNum === "number" ? input.invocationNum : 1;
  if (invocationNum > 1 && !dryRun) {
    outputAndExit({});
  }

  const rawPrompt =
    typeof input.lastUserInput === "string"
      ? input.lastUserInput
      : typeof input.prompt === "string"
        ? input.prompt
        : "";
  const userPrompt = extractUserRequestText(rawPrompt);
  if (!userPrompt || isHandoffOrMetaCommand(userPrompt)) {
    outputAndExit({});
  }

  const markerPath = getMarkerPath(conversationId);
  const existingMarker = dryRun ? null : readMarker(markerPath);
  if (existingMarker && existingMarker.spawned !== false) {
    outputAndExit({});
  }

  const transcriptPath = input.transcriptPath || getTranscriptPath(conversationId);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    outputAndExit({});
  }
  if (isSubagentTranscript(transcriptPath)) {
    outputAndExit({});
  }

  const analysis = analyzeTranscriptForStaleCheck(transcriptPath, userPrompt);
  if (!analysis) {
    outputAndExit({});
  }

  const staleIdleMinutes = Number(config.staleIdleMinutes) || STALE_DEFAULT_IDLE_MIN;
  const staleHandoffTokens = Number(config.staleHandoffTokens) || STALE_DEFAULT_TOKENS;

  const idleMinutes = Number.isFinite(simulatedIdleMin)
    ? simulatedIdleMin
    : (Date.now() - analysis.lastModelMs) / 60000;
  const usedTokens = Number.isFinite(simulatedTokens)
    ? simulatedTokens
    : analysis.usedTokens;

  if (idleMinutes < staleIdleMinutes || usedTokens < staleHandoffTokens) {
    if (dryRun) {
      outputAndExit({
        decision: "allow",
        debug: { idleMinutes: Math.round(idleMinutes * 10) / 10, usedTokens, staleIdleMinutes, staleHandoffTokens },
      });
    }
    outputAndExit({});
  }

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || "";

  if (!dryRun && (!lsAddress || !csrfToken)) {
    // Graceful fallback: cannot auto-spawn without LS credentials, do not block user.
    outputAndExit({});
  }

  const lastOutput = extractLastSubstantiveOutput(transcriptPath);
  const git = collectGitSnapshot(workspaceCwd);
  const handoffPath = resolveHandoffTargetPath(workspaceCwd);
  const nowIso = new Date().toISOString();

  const handoffDoc = [
    `# 自动交接状态 (Stale-Cache Guard)`,
    `- Updated: ${nowIso}`,
    `- Workspace: ${workspaceCwd || "(none)"}`,
    git.isRepo ? `- Branch & HEAD: ${git.branch} @ ${git.head}` : "",
    `- From Conversation: ${conversationId} (context=${usedTokens.toLocaleString("en-US")}, idle=${Math.round(idleMinutes)}m)`,
    "",
    "## 1. 近期用户指令脉络",
    ...(analysis.recentUsers.length > 0
      ? analysis.recentUsers.map((u, idx) => `${idx + 1}. ${u.replace(/\n/g, " ")}`)
      : ["(见下方新请求)"]),
    "",
    "## 2. 上一轮关键结论摘录",
    lastOutput ? lastOutput.slice(0, 3500) : "(无)",
    "",
    "## 3. 新会话第一件事 (Next Action)",
    userPrompt,
  ]
    .filter((l) => l !== "")
    .join("\n");

  const { snapshotPath, lastOutputPath } = saveSnapshotFiles(
    handoffPath,
    conversationId,
    handoffDoc,
    lastOutput,
    dryRun
  );

  const lastOutputInline =
    lastOutput.length > MAX_INLINE_LAST_OUTPUT
      ? lastOutput.slice(0, MAX_INLINE_LAST_OUTPUT) +
        `\n... (完整原文见 ${lastOutputPath || snapshotPath})`
      : lastOutput;

  const title = buildCompactTitle(userPrompt, workspaceCwd);
  const resolvedModel =
    config.newSessionModel && config.newSessionModel !== "inherit"
      ? String(config.newSessionModel).trim()
      : getLatestTranscriptModel(transcriptPath) || input.modelName || "pro";

  const depth = Math.max(
    extractHandoffDepth(transcriptPath),
    getLocalHandoffDepth(conversationId)
  );
  const nextDepth = depth + 1;

  const newSessionPrompt = [
    `这是因旧会话空闲超过 ${Math.round(idleMinutes)} 分钟且上下文已达 ${usedTokens.toLocaleString("en-US")} Token（Prompt Cache 已过期），由自动交接插件在零消耗拦截后创建的干净新会话（来源会话: ${conversationId}，快照: ${snapshotPath}）。`,
    `执行纪律：请直接基于下方承接上下文处理【用户当前新请求】，无需重读旧会话全量文件或 session-handoff/SKILL.md，也不要反问确认。`,
    "",
    "=== 用户当前新请求（请直接响应/执行） ===",
    userPrompt,
    "",
    "=== 旧会话交接摘要 ===",
    handoffDoc,
    ...(lastOutputInline
      ? ["", "=== 旧会话上一轮完整回复原文 ===", lastOutputInline]
      : []),
  ].join("\n");

  const payload = {
    title,
    model: resolvedModel,
    tags: ["stale-auto-handoff", `handoff-depth-${nextDepth}`],
    prompt: [{ text: newSessionPrompt }],
  };
  if (projectId) {
    payload.projectId = projectId;
  }

  if (dryRun) {
    outputAndExit({
      terminationBehavior: "terminate",
      debug: {
        idleMinutes: Math.round(idleMinutes * 10) / 10,
        usedTokens,
        title,
        resolvedModel,
        snapshotPath,
        lastOutputPath,
        newPromptChars: newSessionPrompt.length,
      },
    });
  }

  let childId = "";
  try {
    const res = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!res.ok) {
      outputAndExit({});
    }
    const data = await res.json();
    childId = data?.conversation?.id || "";
  } catch {
    outputAndExit({});
  }

  if (!childId) {
    outputAndExit({});
  }

  markParentSpawned(conversationId, childId, nextDepth, {
    staleHandoff: true,
    idleMinutes: Math.round(idleMinutes),
    usedTokens,
  });

  const msg = [
    `⏱️ 已拦截旧会话续聊（0 Token 消耗）：当前会话上下文约 ${usedTokens.toLocaleString("en-US")} Token 且已空闲 ${Math.round(idleMinutes)} 分钟（Prompt Cache 已过期）。`,
    `已将历史关键上下文与你的新请求自动交接至干净新会话「${title}」（conversation://${childId}），请直接点击左侧新会话查看回复。`,
  ].join("\n");

  outputAndExit({
    injectSteps: [
      {
        errorMessage: {
          userMessage: msg,
        },
      },
    ],
    terminationBehavior: "terminate",
  });
}

main().catch(() => {
  outputAndExit({});
});
