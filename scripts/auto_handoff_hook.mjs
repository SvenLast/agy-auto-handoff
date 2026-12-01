#!/usr/bin/env node
/**
 * Antigravity Stop Hook: automatically triggers session handoff when context
 * utilization reaches or exceeds the configured thresholdPercent (default 75%).
 *
 * Portable across Windows, macOS, and Linux with zero hardcoded user paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PLUGIN_ROOT, "config.json");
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

function getAppDataDir() {
  return (
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity")
  );
}

function loadConfig() {
  const defaults = {
    enabled: true,
    thresholdPercent: 65,
    thresholdTokens: 250000,
    newSessionModel: "pro",
    defaultMaxTokens: 200000,
    modelMaxTokens: {
      "gemini-4": 1000000,
      "gemini-3": 1000000,
      "gemini-2.5": 1000000,
      "claude-": 200000,
      "gpt-5": 400000,
      "gpt-4": 128000,
      "o3": 200000,
    },
  };
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return {
      ...defaults,
      ...raw,
      modelMaxTokens: { ...defaults.modelMaxTokens, ...(raw.modelMaxTokens || {}) },
    };
  } catch {
    return defaults;
  }
}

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
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const raw = fs.readFileSync(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const inputTokens = Number(entry.input_tokens) || 0;
      const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
      const usedTokens = inputTokens + cacheReadTokens;
      if (usedTokens > 0) {
        const model = entry.model || fallbackModel || "";
        const maxTokens = resolveMaxTokens(model, config);
        const usedPercent = Number(((usedTokens / maxTokens) * 100).toFixed(1));
        return { usedPercent, usedTokens, maxTokens, source: "transcript" };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function getMarkerPath(conversationId) {
  const safeId = String(conversationId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return null;
  return path.join(getAppDataDir(), "handoffs", ".triggered", `${safeId}.json`);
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

  // Guard 4: Trigger at most once per conversation.
  if (!dryRun && markerPath && fs.existsSync(markerPath)) {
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
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(
        markerPath,
        JSON.stringify(
          {
            conversationId,
            triggeredAt: new Date().toISOString(),
            thresholdPercent,
            thresholdTokens,
            percentHit,
            tokensHit,
            usage,
          },
          null,
          2
        ),
        "utf8"
      );
    } catch {
      // Non-fatal; continuationActive still prevents loops within this turn.
    }
  }

  const fallbackHandoff = path.join(getAppDataDir(), "handoffs", "HANDOFF.md");
  const modelFlag = config.newSessionModel ? ` --model ${config.newSessionModel}` : "";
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
