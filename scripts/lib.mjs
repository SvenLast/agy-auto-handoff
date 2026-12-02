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

export const DEFAULT_CONFIG = {
  enabled: true,
  thresholdPercent: 65,
  thresholdTokens: 250000,
  hardThresholdPercent: 80,
  hardThresholdTokens: 350000,
  retriggerStepPercent: 15,
  retriggerStepTokens: 80000,
  maxAutoHandoffDepth: 3,
  newSessionModel: "inherit",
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
      // If we started mid-file, drop the first line as it may be truncated.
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
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return null;
}

export function getLatestTranscriptModel(transcriptPath) {
  const entry = findLatestTranscriptEntry(
    transcriptPath,
    (e) => typeof e?.model === "string" && e.model.trim().length > 0
  );
  return entry ? entry.model.trim() : "";
}

/**
 * Inspects the latest assistant response in transcript.jsonl to detect if the
 * agent just stopped explicitly waiting for user input (high-precision filter).
 */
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
