/**
 * Shared zero-dependency helpers for agy-auto-handoff scripts.
 */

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
  retriggerStepPercent: 15,
  retriggerStepTokens: 80000,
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

export function loadConfig() {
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
