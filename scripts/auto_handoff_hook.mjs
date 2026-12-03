#!/usr/bin/env node
/**
 * Antigravity Stop Hook: automatically triggers session handoff when context
 * utilization reaches or exceeds the configured soft/hard dual thresholds
 * (default soft: 65% or 250,000 tokens; hard: 80% or 350,000 tokens).
 *
 * Portable across Windows, macOS, and Linux with zero hardcoded user paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_ROOT,
  TEN_MINUTES_MS,
  collectGitSnapshot,
  extractHandoffDepth,
  findLatestTranscriptEntry,
  getAppDataDir,
  getLocalHandoffDepth,
  getMarkerPath,
  isLastTurnWaitingForUser,
  isSubagentTranscript,
  loadConfig,
  pruneOldFiles,
  recordLineageEdge,
  sanitizeId,
} from "./lib.mjs";

const SPAWN_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "spawn_handoff.mjs");
const POWERTOOLS_PARSER = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "agy-powertools",
  "lib",
  "session-parser.mjs"
);

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

async function getUsageFromPowertools(conversationId) {
  if (!conversationId || !fs.existsSync(POWERTOOLS_PARSER)) return null;
  try {
    const mod = await import(pathToFileURL(POWERTOOLS_PARSER).href);
    if (typeof mod.parseSessionData !== "function") return null;
    const data = mod.parseSessionData(conversationId, { includeSessions: false });
    const ctx = data?.context;
    if (ctx && Number.isFinite(ctx.usedPercent) && ctx.usedPercent >= 0) {
      return {
        usedPercent: ctx.usedPercent,
        usedTokens: ctx.usedTokens ?? null,
        maxTokens: ctx.maxTokens ?? null,
        source: `powertools:${ctx.source || "unknown"}`,
      };
    }
  } catch {
    // Fallback to transcript.jsonl below.
  }
  return null;
}

function resolveMaxTokens(modelName, config) {
  const lower = String(modelName || "").toLowerCase();
  for (const [prefix, cap] of Object.entries(config.modelMaxTokens || {})) {
    if (lower.startsWith(prefix.toLowerCase()) && Number(cap) > 0) {
      return Number(cap);
    }
  }
  return Number(config.defaultMaxTokens) > 0 ? Number(config.defaultMaxTokens) : 200000;
}

function getUsageFromTranscript(transcriptPath, fallbackModel, config) {
  const entry = findLatestTranscriptEntry(
    transcriptPath,
    (e) => (Number(e?.input_tokens) || 0) + (Number(e?.cache_read_tokens) || 0) > 0
  );
  if (!entry) return null;
  const usedTokens =
    (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
  const model = entry.model || fallbackModel || "";
  const maxTokens = resolveMaxTokens(model, config);
  const usedPercent = Number(((usedTokens / maxTokens) * 100).toFixed(1));
  return { usedPercent, usedTokens, maxTokens, source: "transcript" };
}

function readMarker(markerPath) {
  if (!markerPath || !fs.existsSync(markerPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Guard 4:
 * - If a successor conversation was already spawned (`spawned === true`, or legacy
 *   marker without `spawned` field), permanently skip this conversation.
 * - If the prior trigger only did a silent archive (`spawned === false`), allow
 *   re-triggering once usage grows by at least `retriggerStepPercent` or
 *   `retriggerStepTokens` above the previous watermark (or if hard threshold is hit
 *   for the first time).
 */
function isBlockedByMarker(marker, usage, config, hardHit) {
  if (!marker) return false;
  if (marker.spawned !== false) return true;
  if (hardHit && !marker.hardHit) return false;

  const stepPercent = Number(config.retriggerStepPercent) || 0;
  const stepTokens = Number(config.retriggerStepTokens) || 0;
  const prevPercent = Number(marker.lastTriggeredPercent ?? marker.usage?.usedPercent);
  const prevTokens = Number(marker.lastTriggeredTokens ?? marker.usage?.usedTokens);

  const percentGrew =
    stepPercent > 0 &&
    Number(config.thresholdPercent) > 0 &&
    Number.isFinite(usage?.usedPercent) &&
    Number.isFinite(prevPercent) &&
    usage.usedPercent >= prevPercent + stepPercent;

  const tokensGrew =
    stepTokens > 0 &&
    Number(config.thresholdTokens) > 0 &&
    Number.isFinite(usage?.usedTokens) &&
    Number.isFinite(prevTokens) &&
    usage.usedTokens >= prevTokens + stepTokens;

  return !(percentGrew || tokensGrew);
}

/**
 * Single local HTTP lookup (only called after thresholds hit) to fetch
 * subagent status (`parentConversationId`) and current handoff depth (`tags`).
 */
async function fetchConversationMeta(input, conversationId) {
  const localDepth = getLocalHandoffDepth(conversationId);
  if (input.parentConversationId || isSubagentTranscript(input.transcriptPath)) {
    return { isSubagent: true, depth: localDepth };
  }
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken || !conversationId) {
    return { isSubagent: false, depth: localDepth };
  }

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
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(1500),
      }
    );
    if (!res.ok) return { isSubagent: false, depth: localDepth };
    const conv = await res.json();
    const meta = conv?.metadata || {};
    return {
      isSubagent: Boolean(meta.parentConversationId),
      depth: Math.max(localDepth, extractHandoffDepth(meta.tags)),
    };
  } catch {
    return { isSubagent: false, depth: localDepth };
  }
}

function formatGitBlock(git) {
  if (!git || !git.isGit) return "（当前不在 Git 仓库中）";
  return [
    `- Branch / HEAD: \`${git.branch}${git.head ? ` @ ${git.head}` : ""}\``,
    `- git status --short:\n\`\`\`\n${git.status}\n\`\`\``,
    git.log ? `- git log -n 3:\n\`\`\`\n${git.log}\n\`\`\`` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function outputAndExit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(0);
}

function getPendingJobPath(conversationId) {
  const safeId = sanitizeId(conversationId);
  if (!safeId) return null;
  return path.join(getAppDataDir(), "handoffs", ".pending", `${safeId}.json`);
}

function markParentSpawned(parentConvId, childConvId, childDepth = 0) {
  const markerPath = getMarkerPath(parentConvId);
  if (childConvId) {
    recordLineageEdge(parentConvId, childConvId, childDepth);
  }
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

/**
 * Synchronously flushes a pending handoff queued by `spawn_handoff.mjs` right
 * after the parent conversation finishes its final reply. Runs synchronously
 * inside the Stop hook (never killed by Job Objects) and waits 1s so the new
 * conversation's timestamp is strictly newer than the parent's final reply.
 */
async function flushPendingSpawn(conversationId) {
  const pendingDir = path.join(getAppDataDir(), "handoffs", ".pending");
  // Sweep stale pending files (>10 min) so ephemeral tokens never linger after aborts.
  pruneOldFiles(pendingDir, ".json", TEN_MINUTES_MS);

  const jobPath = getPendingJobPath(conversationId);
  if (!jobPath || !fs.existsSync(jobPath)) return false;

  let job;
  try {
    job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
  } catch {
    try { fs.unlinkSync(jobPath); } catch {}
    return true;
  }
  try {
    fs.unlinkSync(jobPath);
  } catch {
    // Best-effort remove before spawning to avoid double-spawn.
  }

  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || job?.lsAddress || "";
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || job?.csrfToken || "";
  const flushLogPath = path.join(getAppDataDir(), "handoffs", ".last_flush.json");
  const writeFlushLog = (record) => {
    try {
      fs.mkdirSync(path.dirname(flushLogPath), { recursive: true });
      fs.writeFileSync(
        flushLogPath,
        JSON.stringify({ at: new Date().toISOString(), conversationId, ...record }, null, 2),
        "utf8"
      );
    } catch {
      // Best-effort diagnostic log.
    }
  };

  if (!lsAddress || !csrfToken || !job?.payload) {
    writeFlushLog({ ok: false, error: "missing lsAddress/csrfToken/payload" });
    return true;
  }

  // Brief settle delay so parent's final reply updateTime is strictly earlier.
  await new Promise((r) => setTimeout(r, 1000));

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
        body: JSON.stringify(job.payload),
        signal: AbortSignal.timeout(6000),
      }
    );
    const text = await res.text();
    if (res.ok) {
      const data = JSON.parse(text);
      const childId = data?.conversation?.id || "";
      if (childId) {
        markParentSpawned(conversationId, childId, Number(job?.depth) || 0);
      }
      writeFlushLog({ ok: true, status: res.status, childId, depth: Number(job?.depth) || 0 });
    } else {
      writeFlushLog({ ok: false, status: res.status, error: text.slice(0, 300) });
    }
  } catch (err) {
    writeFlushLog({ ok: false, error: err?.message || String(err) });
  }
  return true;
}

async function main() {
  const input = await readStdinJson();
  const dryRun = process.argv.includes("--dry-run");
  const conversationId = input.conversationId || "";

  // Step 0: Always flush any queued handoff spawn for this conversation first
  // (works for both automatic continuation turns and manual "交接" turns).
  if (!dryRun && conversationId) {
    const flushed = await flushPendingSpawn(conversationId);
    if (flushed) {
      outputAndExit({});
    }
  }

  const workspaceCwd = input.cwd || process.cwd();
  const config = loadConfig(workspaceCwd);
  if (!config.enabled) {
    outputAndExit({});
  }
  const forcePercentArgIdx = process.argv.indexOf("--simulate-percent");
  const simulatedPercent =
    forcePercentArgIdx >= 0 && process.argv[forcePercentArgIdx + 1]
      ? Number(process.argv[forcePercentArgIdx + 1])
      : null;
  const forceTokensArgIdx = process.argv.indexOf("--simulate-tokens");
  const simulatedTokens =
    forceTokensArgIdx >= 0 && process.argv[forceTokensArgIdx + 1]
      ? Number(process.argv[forceTokensArgIdx + 1])
      : null;

  // Guard 2: Only trigger when a normal turn finishes cleanly and no background tasks remain.
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    outputAndExit({});
  }
  if (input.fullyIdle === false) {
    outputAndExit({});
  }

  // Guard 3: Never loop if already inside a Stop-hook continuation turn.
  if (input.continuationActive === true) {
    outputAndExit({});
  }

  const markerPath = getMarkerPath(conversationId);
  const existingMarker = dryRun ? null : readMarker(markerPath);

  // Fast-path permanent lock check before reading usage.
  if (existingMarker && existingMarker.spawned !== false) {
    outputAndExit({});
  }

  let usage = null;
  if (Number.isFinite(simulatedPercent) || Number.isFinite(simulatedTokens)) {
    usage = {
      usedPercent: Number.isFinite(simulatedPercent) ? simulatedPercent : null,
      usedTokens: Number.isFinite(simulatedTokens) ? simulatedTokens : null,
      maxTokens: null,
      source: "simulated",
    };
  } else {
    usage =
      (await getUsageFromPowertools(conversationId)) ||
      getUsageFromTranscript(input.transcriptPath, input.modelName, config);
  }

  const thresholdPercent = Number(config.thresholdPercent) || 0;
  const thresholdTokens = Number(config.thresholdTokens) || 0;
  const hardThresholdPercent = Number(config.hardThresholdPercent) || 0;
  const hardThresholdTokens = Number(config.hardThresholdTokens) || 0;

  const percentHit =
    thresholdPercent > 0 &&
    usage &&
    Number.isFinite(usage.usedPercent) &&
    usage.usedPercent >= thresholdPercent;
  const tokensHit =
    thresholdTokens > 0 &&
    usage &&
    Number.isFinite(usage.usedTokens) &&
    usage.usedTokens >= thresholdTokens;

  if (!percentHit && !tokensHit) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { usage, thresholdPercent, thresholdTokens, pluginRoot: PLUGIN_ROOT },
      });
    }
    outputAndExit({});
  }

  const hardPercentHit =
    hardThresholdPercent > 0 &&
    Number.isFinite(usage.usedPercent) &&
    usage.usedPercent >= hardThresholdPercent;
  const hardTokensHit =
    hardThresholdTokens > 0 &&
    Number.isFinite(usage.usedTokens) &&
    usage.usedTokens >= hardThresholdTokens;
  const hardHit = hardPercentHit || hardTokensHit;

  // Step-up check if previously triggered for silent archive only.
  if (isBlockedByMarker(existingMarker, usage, config, hardHit)) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { blockedByMarker: true, existingMarker, usage, hardHit },
      });
    }
    outputAndExit({});
  }

  // Guard 5 (Soft-threshold idle pre-filter): if the last turn explicitly stopped
  // to wait for user input (e.g. ask_question or question prompt) and we haven't
  // hit the hard cap, skip without burning a 250K+ continuation turn.
  if (!hardHit && input.transcriptPath && isLastTurnWaitingForUser(input.transcriptPath)) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { skippedIdleSoft: true, usage },
      });
    }
    outputAndExit({});
  }

  // Guard 6: Skip subagent conversations & check auto-handoff depth.
  const { isSubagent, depth } = await fetchConversationMeta(input, conversationId);
  if (isSubagent) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { skippedSubagent: true, conversationId },
      });
    }
    outputAndExit({});
  }

  const maxDepth = Number(config.maxAutoHandoffDepth) || 0;
  const depthCapReached = maxDepth > 0 && depth >= maxDepth;

  const triggerReasons = [];
  if (percentHit) {
    triggerReasons.push(`上下文比例已达 ${usage.usedPercent}%（阈值 ${thresholdPercent}%）`);
  }
  if (tokensHit) {
    triggerReasons.push(
      `绝对 Token 已达 ${usage.usedTokens.toLocaleString("en-US")}（上限 ${thresholdTokens.toLocaleString("en-US")}）`
    );
  }
  const triggerSummary = triggerReasons.join("，且");

  if (!dryRun && markerPath) {
    try {
      const markerDir = path.dirname(markerPath);
      fs.mkdirSync(markerDir, { recursive: true });
      fs.writeFileSync(
        markerPath,
        JSON.stringify(
          {
            conversationId,
            spawned: false,
            hardHit,
            depth,
            triggeredAt: new Date().toISOString(),
            triggerCount: (Number(existingMarker?.triggerCount) || 0) + 1,
            thresholdPercent,
            thresholdTokens,
            percentHit,
            tokensHit,
            lastTriggeredPercent: usage.usedPercent,
            lastTriggeredTokens: usage.usedTokens,
            usage,
          },
          null,
          2
        ),
        "utf8"
      );
      pruneOldFiles(markerDir, ".json");
    } catch {
      // Non-fatal; continuationActive still prevents loops within this turn.
    }
  }

  const gitSnapshot = collectGitSnapshot(workspaceCwd);
  const fallbackHandoff = path.join(getAppDataDir(), "handoffs", "HANDOFF.md");
  const modelFlag =
    config.newSessionModel && config.newSessionModel !== "inherit"
      ? ` --model ${config.newSessionModel}`
      : "";
  const nextDepth = depth + 1;

  const projectConstraintsBlock =
    Array.isArray(config.projectConstraints) && config.projectConstraints.length > 0
      ? `本项目固定红线（来自 .agent/handoff.config.json，务必原样纳入第 2 节）：\n${config.projectConstraints.map((c) => `- ${c}`).join("\n")}`
      : "";

  const templateBlock = [
    "HANDOFF.md 精简格式（<=80行）：",
    "- 顶部元信息：Updated / Workspace / Branch & HEAD / From Conversation",
    "- `## 1. 当前总目标 (Goal)`",
    "- `## 2. 不可变红线与已拍板决策 (Pinned Constraints — 严禁删改，跨代原样保留)`（仅写本任务/本项目红线；若此前已承接过交接红线，原样保留不删改）",
    "- `## 3. 已完成进度 (Done)`",
    "- `## 4. 未完成与当前卡点 (In Progress / Blockers)`",
    "- `## 5. 新会话第一件事 (Next Action)`（必须写成新会话可直接执行的具体动作，禁止写“确认用户是否需要…/等待用户选择”）",
    "- `## 6. 按需参考文件 (Reference Files — 仅列未完成步骤实际会碰到的路径；新会话按需读取，禁止开局全量预读，已收尾文件勿列)`",
  ].join("\n");

  const severityNotice = hardHit
    ? `【硬阈值触发】${triggerSummary}（来源：${usage.source}）。请立即无条件执行交接，不要再展开新步骤。`
    : `【软阈值触发】${triggerSummary}（来源：${usage.source}）。若当前任务只剩最后 1 步即可收尾，可先收尾后立即交接；否则直接执行下方交接步骤。`;

  const spawnStep = depthCapReached
    ? `2) 已达连续自动交接深度上限（${depth}/${maxDepth} 代），为防失控**不要**运行 spawn_handoff.mjs，直接向用户说明已存档 HANDOFF.md 并请人工检视后说「交接」或「接着干」继续（手动交接会重置计数）。`
    : [
        `2) 根据当前任务状态选择模式并立即运行 spawn_handoff.mjs（不要先发“我将先保存…”等过渡废话，直接静默完成写入与脚本调用）：`,
        `   - 若仍有未完成任务：运行 node "${SPAWN_SCRIPT}" --state "<HANDOFF_PATH>" --title "[续] <简短任务标题>" --mode resume --depth ${nextDepth}${modelFlag}（新会话直接无缝续跑，绝不反问确认）；`,
        `   - 若当前任务已全部完成、仅等用户下达新指令：运行 node "${SPAWN_SCRIPT}" --state "<HANDOFF_PATH>" --title "[续] <简短任务标题>" --mode ready --depth ${nextDepth}${modelFlag}（脚本会自动无损提取你上一轮完整输出给新会话，新会话会直接保真呈现关键方案/命令并等待下一步指令）。`,
        `3) 用 1-2 句话回复用户：“${triggerSummary}，已自动存档；本轮结束后将立即在左侧列表最上方自动创建干净新会话「[续] <标题>」，直接点击进入即可。”（若脚本返回了 conversationId 链接也一并附上）。`,
      ].join("\n");

  const reason = [
    `[Auto-Handoff] ${severityNotice}`,
    `（已为你预采集 Git 状态并内联模板，**无需再读 SKILL.md，也无需重复跑 git status/branch/log**）`,
    `预采集 Git 事实：\n${formatGitBlock(gitSnapshot)}`,
    projectConstraintsBlock,
    `执行步骤（若当前处于 Orchestrator 只读 Plan Mode，请直接调用 exit_plan_mode 将步骤 1~2 移交执行模型完成）：`,
    `1) 提纯并写入 HANDOFF.md（项目内写 <workspace>/.agent/HANDOFF.md；无工作区写 ${fallbackHandoff}）。`,
    templateBlock,
    spawnStep,
  ]
    .filter(Boolean)
    .join("\n");

  outputAndExit({
    decision: "continue",
    reason,
  });
}

main().catch(() => {
  outputAndExit({});
});
