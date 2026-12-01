#!/usr/bin/env node
/**
 * Antigravity Stop Hook: automatically triggers session handoff when context
 * utilization reaches or exceeds the configured dual thresholds
 * (default 65% or 250,000 tokens).
 *
 * Portable across Windows, macOS, and Linux with zero hardcoded user paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_ROOT,
  findLatestTranscriptEntry,
  getAppDataDir,
  getMarkerPath,
  loadConfig,
  pruneOldFiles,
} from "./lib.mjs";

const SKILL_PATH = path.join(PLUGIN_ROOT, "skills", "session-handoff", "SKILL.md");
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
 *   `retriggerStepTokens` above the previous watermark.
 */
function isBlockedByMarker(marker, usage, config) {
  if (!marker) return false;
  if (marker.spawned !== false) return true;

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
 * Guard 5: Skip child/subagent conversations.
 * Only called after thresholds are hit so normal turns incur zero HTTP overhead.
 */
async function isSubagentConversation(input, conversationId) {
  if (input.parentConversationId) return true;
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken || !conversationId) return false;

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
    if (!res.ok) return false;
    const conv = await res.json();
    return Boolean(conv?.metadata?.parentConversationId);
  } catch {
    return false;
  }
}

function outputAndExit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(0);
}

async function main() {
  const config = loadConfig();
  if (!config.enabled) {
    outputAndExit({});
  }

  const input = await readStdinJson();
  const dryRun = process.argv.includes("--dry-run");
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

  const conversationId = input.conversationId || "";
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

  // Step-up check if previously triggered for silent archive only.
  if (isBlockedByMarker(existingMarker, usage, config)) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { blockedByMarker: true, existingMarker, usage },
      });
    }
    outputAndExit({});
  }

  // Guard 5: Skip subagent conversations (only queried after thresholds hit).
  if (await isSubagentConversation(input, conversationId)) {
    if (dryRun) {
      outputAndExit({
        decision: "allow_stop",
        debug: { skippedSubagent: true, conversationId },
      });
    }
    outputAndExit({});
  }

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

  const fallbackHandoff = path.join(getAppDataDir(), "handoffs", "HANDOFF.md");
  const modelFlag =
    config.newSessionModel && config.newSessionModel !== "inherit"
      ? ` --model ${config.newSessionModel}`
      : "";
  const reason = [
    `[Auto-Handoff 已自动触发] ${triggerSummary}（来源：${usage.source}）。`,
    `请立即按照 session-handoff 技能（${SKILL_PATH}）执行 Mode A 自动交接：`,
    `0) 先判断：用户最近的指令是否已全部完成、当前只是在等用户下达新指令？若是，则只写 HANDOFF.md 静默存档（第 5 节写“待用户下达新指令”），**不要**运行 spawn_handoff.mjs、不要开新会话，回复一句话说明已存档即可，后续步骤全部跳过；若仍有未完成的任务，继续下面步骤。`,
    `1) 若在 Git 仓库中，快速核对 git branch / git status / git log；`,
    `2) 提纯并写入 HANDOFF.md（项目内写 <workspace>/.agent/HANDOFF.md 并追加到 .git/info/exclude；无工作区写 ${fallbackHandoff}）。第 5 节「Next Action」必须写成新会话可直接执行的具体动作，禁止写“确认用户是否需要…/等待用户选择”；`,
    `3) 运行 node "${SPAWN_SCRIPT}" --state "<HANDOFF_PATH>" --title "[续] <简短任务标题>"${modelFlag} 自动创建同项目新会话并启动接棒；`,
    `4) 在回复中向用户提供新会话的可点击链接，并简短说明“${triggerSummary}，已自动存档并开启下一会话”。`,
  ].join("\n");

  outputAndExit({
    decision: "continue",
    reason,
  });
}

main().catch(() => {
  outputAndExit({});
});
