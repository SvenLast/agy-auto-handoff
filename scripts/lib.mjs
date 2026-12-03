/**
 * Shared zero-dependency helpers for agy-auto-handoff scripts.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
export const CONFIG_PATH = path.join(PLUGIN_ROOT, "config.json");
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const TEN_MINUTES_MS = 10 * 60 * 1000;

export const DEFAULT_CONFIG = {
  enabled: true,
  thresholdPercent: 65,
  thresholdTokens: 250000,
  hardThresholdPercent: 80,
  hardThresholdTokens: 350000,
  retriggerStepPercent: 15,
  retriggerStepTokens: 80000,
  maxAutoHandoffDepth: 3,
  staleHandoffEnabled: true,
  staleIdleMinutes: 10,
  staleHandoffTokens: 100000,
  newSessionModel: "inherit",
  defaultMaxTokens: 200000,
  modelMaxTokens: {
    "gemini-pro-orchestrator": 1000000,
    "gemini-4": 1000000,
    "gemini-3": 1000000,
    "gemini-2.5": 1000000,
    "claude-": 200000,
    "gpt-5": 400000,
    "gpt-4": 128000,
    "o3": 200000,
  },
};

export function getAppDataDir() {
  return (
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity")
  );
}

export function getProjectConfigPath(cwd) {
  if (!cwd) return null;
  return path.join(path.resolve(cwd), ".agent", "handoff.config.json");
}

export function loadGlobalConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      modelMaxTokens: {
        ...DEFAULT_CONFIG.modelMaxTokens,
        ...(raw.modelMaxTokens || {}),
      },
    };
  } catch {
    return {
      ...DEFAULT_CONFIG,
      modelMaxTokens: { ...DEFAULT_CONFIG.modelMaxTokens },
    };
  }
}

export function loadProjectConfig(cwd) {
  const p = getProjectConfigPath(cwd);
  if (!p || !fs.existsSync(p)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

export function loadConfig(cwd = "") {
  const globalCfg = loadGlobalConfig();
  const projCfg = cwd ? loadProjectConfig(cwd) : null;
  if (!projCfg) {
    return { ...globalCfg, projectConstraints: [] };
  }
  const constraints = Array.isArray(projCfg.projectConstraints)
    ? projCfg.projectConstraints.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const merged = {
    ...globalCfg,
    modelMaxTokens: {
      ...globalCfg.modelMaxTokens,
      ...(projCfg.modelMaxTokens || {}),
    },
    projectConstraints: constraints,
  };
  for (const key of [
    "enabled",
    "thresholdPercent",
    "thresholdTokens",
    "hardThresholdPercent",
    "hardThresholdTokens",
    "retriggerStepPercent",
    "retriggerStepTokens",
    "maxAutoHandoffDepth",
    "staleHandoffEnabled",
    "staleIdleMinutes",
    "staleHandoffTokens",
    "newSessionModel",
    "defaultMaxTokens",
  ]) {
    if (projCfg[key] !== undefined && projCfg[key] !== null && projCfg[key] !== "") {
      merged[key] = projCfg[key];
    }
  }
  return merged;
}

export function ensureGitAgentExcludes(workspaceDir) {
  try {
    if (!workspaceDir) return;
    const excludePath = path.join(path.resolve(workspaceDir), ".git", "info", "exclude");
    if (!fs.existsSync(excludePath)) return;
    const existing = fs.readFileSync(excludePath, "utf8");
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const needed = [
      ".agent/HANDOFF.md",
      ".agent/handoffs/",
      ".agent/handoff.config.json",
    ].filter((entry) => !lines.includes(entry));
    if (needed.length === 0) return;
    const suffix =
      (existing.endsWith("\n") || existing.length === 0 ? "" : "\n") +
      needed.join("\n") +
      "\n";
    fs.appendFileSync(excludePath, suffix, "utf8");
  } catch {
    // Best-effort only.
  }
}

export function sanitizeId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

export function getMarkerPath(conversationId) {
  const safeId = sanitizeId(conversationId);
  if (!safeId) return null;
  return path.join(getAppDataDir(), "handoffs", ".triggered", `${safeId}.json`);
}

export function getLineagePath() {
  return path.join(getAppDataDir(), "handoffs", ".lineage.json");
}

/**
 * Local zero-HTTP lineage depth store so Stop hooks enforce `maxAutoHandoffDepth`
 * reliably even without `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`.
 */
export function recordLineageEdge(parentId, childId, depth) {
  const safeChild = sanitizeId(childId);
  if (!safeChild) return;
  const p = getLineagePath();
  try {
    let map = {};
    if (fs.existsSync(p)) {
      map = JSON.parse(fs.readFileSync(p, "utf8")) || {};
    }
    const cutoff = Date.now() - SEVEN_DAYS_MS;
    for (const [k, v] of Object.entries(map)) {
      if (v && Number(v.createdMs) > 0 && Number(v.createdMs) < cutoff) {
        delete map[k];
      }
    }
    map[safeChild] = {
      parentId: sanitizeId(parentId) || "",
      depth: Math.max(0, Math.floor(Number(depth) || 0)),
      createdMs: Date.now(),
    };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(map, null, 2), "utf8");
  } catch {
    // Best-effort lineage persistence.
  }
}

export function getLocalHandoffDepth(conversationId) {
  const safeId = sanitizeId(conversationId);
  if (!safeId) return 0;
  const p = getLineagePath();
  try {
    if (!fs.existsSync(p)) return 0;
    const map = JSON.parse(fs.readFileSync(p, "utf8"));
    const rec = map?.[safeId];
    return Number.isFinite(Number(rec?.depth)) ? Number(rec.depth) : 0;
  } catch {
    return 0;
  }
}

export function getTranscriptPath(conversationId) {
  const safeId = sanitizeId(conversationId);
  if (!safeId) return null;
  return path.join(
    getAppDataDir(),
    "brain",
    safeId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
}

/**
 * Tail-reads parsed JSONL entries from the last `maxBytes` of `filePath`
 * in chronological order (oldest -> newest within the tail window).
 */
export function readTailTranscriptEntries(filePath, maxBytes = 262144) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    const win = Math.min(maxBytes, stat.size);
    const startPos = stat.size - win;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(win);
    const bytesRead = fs.readSync(fd, buf, 0, win, startPos);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    const firstIdx = startPos > 0 ? 1 : 0;
    const entries = [];
    for (let i = firstIdx; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Skip partial/malformed line.
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Tail-reads a JSONL file in expanding chunks (64KB -> 256KB -> 1MB -> full)
 * and returns the latest parsed entry matching `predicate(entry)`.
 */
export function findLatestTranscriptEntry(filePath, predicate) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;

    fd = fs.openSync(filePath, "r");
    const windows = [65536, 262144, 1048576, stat.size];
    let lastWindow = 0;

    for (const rawWin of windows) {
      const win = Math.min(rawWin, stat.size);
      if (win <= lastWindow) continue;
      lastWindow = win;

      const startPos = stat.size - win;
      const buf = Buffer.allocUnsafe(win);
      const bytesRead = fs.readSync(fd, buf, 0, win, startPos);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split(/\r?\n/);
      const firstIdx = startPos > 0 ? 1 : 0;

      for (let i = lines.length - 1; i >= firstIdx; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (predicate(entry)) return entry;
      }

      if (win >= stat.size) break;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return null;
}

/**
 * Detects subagent conversations purely from the first 4KB of transcript.jsonl
 * (0.2ms, zero HTTP): interactive conversations always open with USER_INPUT,
 * whereas Antigravity subagents start with SYSTEM_SDK/SYSTEM messages only.
 */
export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  let fd;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return false;
    const win = Math.min(4096, stat.size);
    fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(win);
    const n = fs.readSync(fd, buf, 0, win, 0);
    const head = buf.subarray(0, n).toString("utf8");
    const firstLine = head.split(/\r?\n/)[0]?.trim();
    if (!firstLine) return false;
    try {
      const firstEntry = JSON.parse(firstLine);
      if (firstEntry?.type === "USER_INPUT") return false;
      if (firstEntry?.type === "SYSTEM_MESSAGE" && !head.includes('"type":"USER_INPUT"')) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function mapOrchestratorModelId(plannerModel) {
  const lower = String(plannerModel || "").toLowerCase();
  if (lower.includes("neon")) return "gemini-pro-orchestrator-neon";
  if (lower.includes("argon")) return "gemini-pro-orchestrator-argon";
  return "gemini-pro-orchestrator";
}

/**
 * Resolves the user's primary model (including Orchestrator mode) from transcript.jsonl.
 * - Detects Orchestrator sessions (exit_plan_mode / enter_plan_mode / "Plan mode is off"
 *   / "[plan review]" after any explicit non-Orchestrator model switch) and maps them
 *   back to the exact CreateConversation Orchestrator ID (`gemini-pro-orchestrator-neon`,
 *   `gemini-pro-orchestrator-argon`, or `gemini-pro-orchestrator`).
 * - Otherwise prefers the latest turn's opening PLANNER_RESPONSE model over any
 *   cheaper execution model.
 */
export function getLatestTranscriptModel(transcriptPath) {
  const entries = readTailTranscriptEntries(transcriptPath, 524288);
  if (entries.length > 0) {
    let lastUserIdx = -1;
    let lastSwitchIdx = -1;
    let lastSwitchTo = "";
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e?.type === "USER_INPUT") {
        lastUserIdx = i;
        if (typeof e.content === "string") {
          const m = /changed setting `Model Selection` from .*? to ([^\r\n.]+)/i.exec(e.content);
          if (m && m[1]) {
            lastSwitchIdx = i;
            lastSwitchTo = m[1].trim();
          }
        }
      }
    }

    // Identify the latest turn's primary/planner model.
    let primaryModel = "";
    if (lastUserIdx >= 0) {
      for (let i = lastUserIdx + 1; i < entries.length; i++) {
        const e = entries[i];
        if (e?.type === "PLANNER_RESPONSE" && typeof e.model === "string" && e.model.trim()) {
          primaryModel = e.model.trim();
          break;
        }
      }
    }
    if (!primaryModel) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (typeof e?.model === "string" && e.model.trim()) {
          primaryModel = e.model.trim();
          break;
        }
      }
    }

    // Check if the user explicitly switched to Orchestrator, or if Orchestrator
    // protocol activity occurred after the latest model setting change.
    const explicitOrch = lastSwitchTo && /orchestrator/i.test(lastSwitchTo);
    let sawOrchProtocolAfterSwitch = false;
    let plannerModelInOrch = "";

    for (let i = Math.max(0, lastSwitchIdx); i < entries.length; i++) {
      const e = entries[i];
      const hasPlanTool =
        Array.isArray(e?.tool_calls) &&
        e.tool_calls.some(
          (tc) => tc?.name === "exit_plan_mode" || tc?.name === "enter_plan_mode"
        );
      const hasPlanSys =
        e?.type === "SYSTEM_MESSAGE" &&
        typeof e.content === "string" &&
        (e.content.includes("Plan mode is off:") || e.content.includes("[plan review]"));
      if (hasPlanTool || hasPlanSys) {
        sawOrchProtocolAfterSwitch = true;
        if (hasPlanTool && typeof e.model === "string" && e.model.trim()) {
          plannerModelInOrch = e.model.trim();
        }
      }
    }

    if (explicitOrch || sawOrchProtocolAfterSwitch) {
      return mapOrchestratorModelId(
        plannerModelInOrch || (explicitOrch ? lastSwitchTo : primaryModel)
      );
    }

    if (primaryModel) return primaryModel;
  }

  const entry = findLatestTranscriptEntry(
    transcriptPath,
    (e) => typeof e?.model === "string" && e.model.trim().length > 0
  );
  return entry ? entry.model.trim() : "";
}

/**
 * Losslessly extracts the parent conversation's last substantive assistant
 * response right BEFORE the handoff trigger (skipping the Stop-hook continuation
 * turn or manual "交接" meta-turn itself).
 */
export function extractLastSubstantiveOutput(transcriptPath) {
  const entries = readTailTranscriptEntries(transcriptPath, 524288);
  if (entries.length === 0) return "";

  const isAutoHandoffTrigger = (e) =>
    e?.type === "SYSTEM_MESSAGE" &&
    typeof e.content === "string" &&
    (e.content.includes("[Auto-Handoff]") ||
      e.content.includes("[Auto-Handoff 已自动触发]"));

  const isManualHandoffTrigger = (e) => {
    if (e?.type !== "USER_INPUT" || typeof e.content !== "string") return false;
    const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(e.content);
    const req = (m ? m[1] : e.content).trim();
    return /^(交接|切新会话|开新会话继续|保存进度|上下文快满了|handoff)[。！!.\s]*$/i.test(req);
  };

  // Find the boundary where the current handoff turn started.
  let boundaryIdx = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isAutoHandoffTrigger(entries[i]) || isManualHandoffTrigger(entries[i])) {
      boundaryIdx = i;
      break;
    }
  }

  // Pick the most recent final (non-tool-call) substantive assistant response
  // before the handoff boundary; if none, fall back to any non-empty content.
  let fallback = "";
  for (let i = boundaryIdx - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type !== "PLANNER_RESPONSE" || typeof e.content !== "string") continue;
    const text = e.content.trim();
    if (!text) continue;
    if (/已自动存档至.*HANDOFF\.md|本轮结束后将立即在左侧列表最上方/.test(text)) {
      continue;
    }
    const hasToolCalls = Array.isArray(e.tool_calls) && e.tool_calls.length > 0;
    if (!hasToolCalls) {
      return text;
    }
    if (!fallback) fallback = text;
  }
  return fallback;
}

export function isLastTurnWaitingForUser(transcriptPath) {
  const entry = findLatestTranscriptEntry(
    transcriptPath,
    (e) => e?.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)
  );
  if (!entry || !Array.isArray(entry.tool_calls)) return false;
  return entry.tool_calls.some(
    (tc) => tc?.name === "ask_question" || tc?.name === "request_user_input"
  );
}

/**
 * Collects compact git ground-truth in ~50ms so the model does not need to spend
 * a high-context tool turn running git commands before writing HANDOFF.md.
 */
export function collectGitSnapshot(cwd) {
  const dir = cwd || process.cwd();
  const runGit = (args) => {
    try {
      return execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }).trim();
    } catch {
      return null;
    }
  };

  if (runGit(["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return { isGit: false };
  }
  const branch = runGit(["branch", "--show-current"]) || "(detached)";
  const head = runGit(["rev-parse", "--short", "HEAD"]) || "";
  const rawStatus = runGit(["status", "--short"]) || "";
  const statusLines = rawStatus ? rawStatus.split(/\r?\n/) : [];
  const status =
    statusLines.length > 30
      ? [...statusLines.slice(0, 30), `... (+${statusLines.length - 30} more)`].join("\n")
      : rawStatus || "(clean)";
  const log = runGit(["log", "-n", "3", "--oneline"]) || "";

  return { isGit: true, branch, head, status, log };
}

export function extractHandoffDepth(tags) {
  if (!Array.isArray(tags)) return 0;
  let maxDepth = 0;
  for (const tag of tags) {
    const m = /^handoff-depth-(\d+)$/.exec(String(tag || ""));
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxDepth) maxDepth = n;
    }
  }
  return maxDepth;
}

export function pruneOldFiles(dirPath, ext, maxAgeMs = SEVEN_DAYS_MS) {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    const cutoff = Date.now() - maxAgeMs;
    for (const name of fs.readdirSync(dirPath)) {
      if (ext && !name.endsWith(ext)) continue;
      const full = path.join(dirPath, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      } catch {
        // Best-effort cleanup.
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}
