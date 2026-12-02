#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server for the agy-auto-handoff UI Console (MCP App).
 * Serves `ui://agy-auto-handoff/console.html` and exposes app-backed tools for:
 *   1. Visual config management (config.json)
 *   2. Handoff lineage & trigger marker history (unlock / prune)
 *   3. HANDOFF.md & snapshot viewing/editing + direct spawn
 *   4. Live context gauge & interactive Dry-Run tester
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  CONFIG_PATH,
  DEFAULT_CONFIG,
  PLUGIN_ROOT,
  ensureGitAgentExcludes,
  findLatestTranscriptEntry,
  getAppDataDir,
  getMarkerPath,
  getProjectConfigPath,
  getTranscriptPath,
  loadGlobalConfig,
  loadProjectConfig,
  pruneOldFiles,
  sanitizeId,
} from "./lib.mjs";

const APP_URI = "ui://agy-auto-handoff/console.html";
const UI_HTML_PATH =
  process.env.HANDOFF_CONSOLE_HTML ||
  path.join(PLUGIN_ROOT, "ui", "dist", "console.html");
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "auto_handoff_hook.mjs");
const SPAWN_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "spawn_handoff.mjs");

function readConsoleHtml() {
  if (!fs.existsSync(UI_HTML_PATH)) {
    return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h3>Auto Handoff Console UI bundle not found</h3><p>Expected: ${UI_HTML_PATH}</p></body></html>`;
  }
  return fs.readFileSync(UI_HTML_PATH, "utf8");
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

function getTriggeredDir() {
  return path.join(getAppDataDir(), "handoffs", ".triggered");
}

function listMarkers() {
  const dir = getTriggeredDir();
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, "utf8"));
      const stat = fs.statSync(full);
      const id = data.conversationId || name.replace(/\.json$/, "");
      items.push({
        id,
        spawned: data.spawned !== false,
        hardHit: Boolean(data.hardHit),
        depth: Number(data.depth) || 0,
        triggerCount: Number(data.triggerCount) || 1,
        triggeredAt: data.triggeredAt || stat.mtime.toISOString(),
        spawnedAt: data.spawnedAt || null,
        childConversationId: data.childConversationId || null,
        usedTokens: data.lastTriggeredTokens ?? data.usage?.usedTokens ?? null,
        usedPercent: data.lastTriggeredPercent ?? data.usage?.usedPercent ?? null,
        maxTokens: data.usage?.maxTokens ?? null,
        source: data.usage?.source || "unknown",
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Skip malformed marker.
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items;
}

async function fetchRecentConversations() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return [];
  try {
    const res = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify({ pageSize: 30, includeArchived: true }),
        signal: AbortSignal.timeout(1500),
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.conversations) ? data.conversations : [];
  } catch {
    return [];
  }
}

function getLatestBrainSession(config) {
  const brainDir = path.join(getAppDataDir(), "brain");
  if (!fs.existsSync(brainDir)) return null;
  let newest = null;
  for (const name of fs.readdirSync(brainDir)) {
    const txPath = path.join(brainDir, name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = fs.statSync(txPath);
      if (!st.isFile()) continue;
      if (!newest || st.mtimeMs > newest.mtimeMs) {
        newest = { id: name, txPath, mtimeMs: st.mtimeMs };
      }
    } catch {
      // Ignore dirs without transcript.
    }
  }
  if (!newest) return null;
  const entry = findLatestTranscriptEntry(
    newest.txPath,
    (e) => (Number(e?.input_tokens) || 0) + (Number(e?.cache_read_tokens) || 0) > 0
  );
  const usedTokens = entry
    ? (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0)
    : 0;
  const model = entry?.model || "";
  const maxTokens = resolveMaxTokens(model, config);
  const usedPercent =
    maxTokens > 0 ? Number(((usedTokens / maxTokens) * 100).toFixed(1)) : 0;
  const markerPath = getMarkerPath(newest.id);
  let marker = null;
  if (markerPath && fs.existsSync(markerPath)) {
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } catch {
      marker = null;
    }
  }
  return {
    conversationId: newest.id,
    model: model || "unknown",
    usedTokens,
    maxTokens,
    usedPercent,
    updatedAt: new Date(newest.mtimeMs).toISOString(),
    locked: Boolean(marker && marker.spawned !== false),
    depth: Number(marker?.depth) || 0,
  };
}

function collectProjectFiles(workspace) {
  const files = [];
  const add = (filePath, kind, label) => {
    try {
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) return;
      const st = fs.statSync(resolved);
      if (!st.isFile()) return;
      files.push({
        path: resolved,
        kind,
        label,
        size: st.size,
        updatedAt: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Ignore inaccessible file.
    }
  };
  add(path.join(workspace, ".agent", "HANDOFF.md"), "workspace", "HANDOFF.md（最新入口）");
  const snapDir = path.join(workspace, ".agent", "handoffs");
  if (fs.existsSync(snapDir)) {
    for (const name of fs.readdirSync(snapDir)) {
      if (name.endsWith(".md")) {
        add(path.join(snapDir, name), "snapshot", `会话快照: ${name}`);
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function discoverProjects() {
  const wsMap = new Map();

  const registerWs = (wsPath, mtimeMs = 0) => {
    try {
      const resolved = path.resolve(wsPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
      const prev = wsMap.get(resolved) || 0;
      if (mtimeMs >= prev) wsMap.set(resolved, mtimeMs);
    } catch {
      // Ignore invalid workspace.
    }
  };

  // 1. Current cwd if it looks like a project
  if (
    fs.existsSync(path.join(process.cwd(), ".git")) ||
    fs.existsSync(path.join(process.cwd(), ".agent"))
  ) {
    registerWs(process.cwd(), Date.now());
  }

  // 2. Workspaces referenced in recent transcripts
  const brainDir = path.join(getAppDataDir(), "brain");
  if (fs.existsSync(brainDir)) {
    const dirs = fs
      .readdirSync(brainDir)
      .map((name) => {
        const p = path.join(brainDir, name, ".system_generated", "logs", "transcript.jsonl");
        try {
          return { p, mtimeMs: fs.statSync(p).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 16);

    for (const d of dirs) {
      try {
        const fd = fs.openSync(d.p, "r");
        const buf = Buffer.allocUnsafe(4096);
        const n = fs.readSync(fd, buf, 0, 4096, 0);
        fs.closeSync(fd);
        const head = buf.subarray(0, n).toString("utf8");
        const m = /Workspace:\s*([^\r\n\\"]+(?:\\\\[^\r\n\\"]+)*)/.exec(head);
        if (m && m[1]) {
          registerWs(m[1].replace(/\\\\/g, "\\").trim(), d.mtimeMs);
        }
      } catch {
        // Best-effort discovery.
      }
    }
  }

  const projects = [];
  for (const [workspace, mtimeMs] of wsMap.entries()) {
    const projCfg = loadProjectConfig(workspace);
    const files = collectProjectFiles(workspace);
    const latestFileMs = files[0]?.mtimeMs || 0;
    projects.push({
      workspace,
      name: path.basename(workspace) || workspace,
      configPath: getProjectConfigPath(workspace),
      hasCustomConfig: Boolean(projCfg),
      projectConfig: projCfg || {},
      files,
      sortMs: Math.max(mtimeMs, latestFileMs),
    });
  }
  projects.sort((a, b) => b.sortMs - a.sortMs);
  return projects;
}

function saveProjectConfig(args) {
  const workspace = String(args.workspace || "").trim();
  if (!workspace) {
    throw new Error("workspace is required");
  }
  const resolved = path.resolve(workspace);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`workspace directory not found: ${resolved}`);
  }
  const cfgPath = getProjectConfigPath(resolved);
  if (args.reset) {
    if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
    return { reset: true, configPath: cfgPath, projectConfig: {} };
  }

  const next = {};
  if (typeof args.enabled === "boolean") next.enabled = args.enabled;
  for (const [k, min, max] of [
    ["thresholdPercent", 0, 100],
    ["thresholdTokens", 0, 5000000],
    ["hardThresholdPercent", 0, 100],
    ["hardThresholdTokens", 0, 5000000],
    ["maxAutoHandoffDepth", 0, 20],
  ]) {
    if (args[k] !== undefined && args[k] !== null && args[k] !== "") {
      const n = Number(args[k]);
      if (Number.isFinite(n)) next[k] = Math.min(max, Math.max(min, Math.floor(n)));
    }
  }
  if (typeof args.newSessionModel === "string" && args.newSessionModel.trim()) {
    next.newSessionModel = args.newSessionModel.trim();
  }
  if (Array.isArray(args.projectConstraints)) {
    const cleaned = args.projectConstraints
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (cleaned.length > 0) next.projectConstraints = cleaned;
  }

  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  ensureGitAgentExcludes(resolved);
  return { reset: false, configPath: cfgPath, projectConfig: next };
}

function isAllowedHandoffPath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  const resolved = path.resolve(targetPath);
  if (!resolved.toLowerCase().endsWith(".md")) return false;
  const globalDir = path.resolve(path.join(getAppDataDir(), "handoffs"));
  if (resolved.startsWith(globalDir + path.sep)) return true;
  const norm = resolved.replace(/\\/g, "/").toLowerCase();
  if (norm.endsWith("/.agent/handoff.md") || norm.includes("/.agent/handoffs/")) {
    return true;
  }
  return false;
}

async function buildDashboardState() {
  const config = loadGlobalConfig();
  const markers = listMarkers();
  const convs = await fetchRecentConversations();
  const convMap = new Map(convs.map((c) => [c.id, c]));

  const lineage = markers.map((m) => {
    const c = convMap.get(m.id);
    const child = m.childConversationId ? convMap.get(m.childConversationId) : null;
    return {
      ...m,
      title: c?.annotations?.title || c?.state?.summary?.slice(0, 48) || m.id.slice(0, 8),
      childTitle:
        child?.annotations?.title ||
        (m.childConversationId ? m.childConversationId.slice(0, 8) : null),
    };
  });

  const projects = discoverProjects();
  const currentSession = getLatestBrainSession(config);

  return {
    config,
    lineage,
    projects,
    currentSession,
    pluginRoot: PLUGIN_ROOT,
    generatedAt: new Date().toISOString(),
  };
}

function validateAndSaveConfig(patch) {
  const current = loadGlobalConfig();
  const next = {
    ...DEFAULT_CONFIG,
    ...current,
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    thresholdPercent: clampNum(patch.thresholdPercent, 0, 100, current.thresholdPercent),
    thresholdTokens: clampNum(patch.thresholdTokens, 0, 5000000, current.thresholdTokens),
    hardThresholdPercent: clampNum(
      patch.hardThresholdPercent,
      0,
      100,
      current.hardThresholdPercent
    ),
    hardThresholdTokens: clampNum(
      patch.hardThresholdTokens,
      0,
      5000000,
      current.hardThresholdTokens
    ),
    retriggerStepPercent: clampNum(
      patch.retriggerStepPercent,
      0,
      100,
      current.retriggerStepPercent
    ),
    retriggerStepTokens: clampNum(
      patch.retriggerStepTokens,
      0,
      2000000,
      current.retriggerStepTokens
    ),
    maxAutoHandoffDepth: clampNum(
      patch.maxAutoHandoffDepth,
      0,
      20,
      current.maxAutoHandoffDepth
    ),
    newSessionModel:
      typeof patch.newSessionModel === "string" && patch.newSessionModel.trim()
        ? patch.newSessionModel.trim()
        : current.newSessionModel,
    defaultMaxTokens: clampNum(
      patch.defaultMaxTokens,
      10000,
      10000000,
      current.defaultMaxTokens
    ),
    modelMaxTokens: current.modelMaxTokens,
  };

  if (patch.modelMaxTokens && typeof patch.modelMaxTokens === "object") {
    const cleaned = {};
    for (const [k, v] of Object.entries(patch.modelMaxTokens)) {
      const key = String(k || "").trim();
      const cap = Number(v);
      if (key && Number.isFinite(cap) && cap > 0) {
        cleaned[key] = Math.floor(cap);
      }
    }
    if (Object.keys(cleaned).length > 0) {
      next.modelMaxTokens = cleaned;
    }
  }

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

function clampNum(val, min, max, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function runNodeScript(scriptPath, args, stdinText = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: process.env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) =>
      resolve({ status: -1, stdout, stderr: err.message })
    );
    child.on("close", (code) => resolve({ status: code ?? 0, stdout, stderr }));
    if (stdinText) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

const TOOLS = [
  {
    name: "open_handoff_console",
    title: "Auto Handoff Console",
    description:
      "Open the interactive Auto Handoff console UI to manage thresholds, inspect handoff lineage, edit HANDOFF.md & pinned constraints, and run dry-runs.",
    inputSchema: { type: "object", properties: {} },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Auto Handoff" },
          { type: "global", title: "Auto Handoff" },
        ],
      },
    },
  },
  {
    name: "handoff_get_state",
    description: "Fetch live config, handoff lineage, discovered HANDOFF.md files, and latest session telemetry.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_save_config",
    description: "Validate and persist agy-auto-handoff config.json.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        thresholdPercent: { type: "number" },
        thresholdTokens: { type: "number" },
        hardThresholdPercent: { type: "number" },
        hardThresholdTokens: { type: "number" },
        retriggerStepPercent: { type: "number" },
        retriggerStepTokens: { type: "number" },
        maxAutoHandoffDepth: { type: "number" },
        newSessionModel: { type: "string" },
        defaultMaxTokens: { type: "number" },
        modelMaxTokens: { type: "object" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_save_project_config",
    description: "Save or reset per-project overrides and projectConstraints in <workspace>/.agent/handoff.config.json.",
    inputSchema: {
      type: "object",
      required: ["workspace"],
      properties: {
        workspace: { type: "string" },
        reset: { type: "boolean" },
        enabled: { type: "boolean" },
        thresholdPercent: { type: "number" },
        thresholdTokens: { type: "number" },
        hardThresholdPercent: { type: "number" },
        hardThresholdTokens: { type: "number" },
        maxAutoHandoffDepth: { type: "number" },
        newSessionModel: { type: "string" },
        projectConstraints: { type: "array", items: { type: "string" } },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_unlock_session",
    description: "Remove a session trigger lock or prune markers older than 7 days.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        pruneOld: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_read_file",
    description: "Read an allowed HANDOFF.md or isolated handoff snapshot file.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string" } },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_save_file",
    description: "Save edited content to an allowed HANDOFF.md or snapshot file.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_dry_run",
    description: "Run auto_handoff_hook.mjs in --dry-run mode with simulated tokens/percent.",
    inputSchema: {
      type: "object",
      properties: {
        tokens: { type: "number" },
        percent: { type: "number" },
        conversationId: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "handoff_spawn_now",
    description: "Immediately spawn a new handoff conversation from the given HANDOFF.md file.",
    inputSchema: {
      type: "object",
      required: ["statePath"],
      properties: {
        statePath: { type: "string" },
        title: { type: "string" },
        model: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "open_handoff_console" || name === "handoff_get_state") {
    const state = await buildDashboardState();
    return {
      content: [
        {
          type: "text",
          text: `Auto Handoff console loaded (enabled=${state.config.enabled}, soft=${state.config.thresholdPercent}%/${state.config.thresholdTokens}, hard=${state.config.hardThresholdPercent}%/${state.config.hardThresholdTokens}, lineage=${state.lineage.length}, projects=${state.projects.length}).`,
        },
      ],
      structuredContent: state,
    };
  }

  if (name === "handoff_save_config") {
    const saved = validateAndSaveConfig(args);
    return {
      content: [{ type: "text", text: "Global config saved." }],
      structuredContent: { ok: true, config: saved },
    };
  }

  if (name === "handoff_save_project_config") {
    try {
      const saved = saveProjectConfig(args);
      const projects = discoverProjects();
      return {
        content: [{ type: "text", text: saved.reset ? "Project config reset to global defaults." : "Project config saved." }],
        structuredContent: { ok: true, ...saved, projects },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      };
    }
  }

  if (name === "handoff_unlock_session") {
    let removed = 0;
    if (args.pruneOld) {
      const dir = getTriggeredDir();
      const before = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
      pruneOldFiles(dir, ".json");
      const after = fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
      removed = Math.max(0, before - after);
    } else if (args.conversationId) {
      const p = getMarkerPath(args.conversationId);
      if (p && fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed = 1;
      }
    }
    const state = await buildDashboardState();
    return {
      content: [{ type: "text", text: `Unlocked/pruned ${removed} marker(s).` }],
      structuredContent: { ok: true, removed, lineage: state.lineage },
    };
  }

  if (name === "handoff_read_file") {
    if (!isAllowedHandoffPath(args.path)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Access denied: path is not an allowed HANDOFF markdown file." }],
      };
    }
    const resolved = path.resolve(args.path);
    const content = fs.existsSync(resolved) ? fs.readFileSync(resolved, "utf8") : "";
    return {
      content: [{ type: "text", text: `Read ${resolved} (${content.length} chars).` }],
      structuredContent: { ok: true, path: resolved, content },
    };
  }

  if (name === "handoff_save_file") {
    if (!isAllowedHandoffPath(args.path)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Access denied: path is not an allowed HANDOFF markdown file." }],
      };
    }
    const resolved = path.resolve(args.path);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, String(args.content ?? ""), "utf8");
    return {
      content: [{ type: "text", text: `Saved ${resolved}.` }],
      structuredContent: { ok: true, path: resolved, savedAt: new Date().toISOString() },
    };
  }

  if (name === "handoff_dry_run") {
    const cliArgs = ["--dry-run"];
    if (Number.isFinite(Number(args.tokens)) && Number(args.tokens) > 0) {
      cliArgs.push("--simulate-tokens", String(Math.floor(Number(args.tokens))));
    }
    if (Number.isFinite(Number(args.percent)) && Number(args.percent) > 0) {
      cliArgs.push("--simulate-percent", String(Number(args.percent)));
    }
    const convId = sanitizeId(args.conversationId) || "dry-run-sim";
    const stdinObj = {
      conversationId: convId,
      transcriptPath: getTranscriptPath(convId) || "",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    };
    const res = await runNodeScript(HOOK_SCRIPT, cliArgs, JSON.stringify(stdinObj));
    let parsed = null;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      parsed = { raw: res.stdout, stderr: res.stderr };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(parsed) }],
      structuredContent: { ok: res.status === 0, result: parsed },
    };
  }

  if (name === "handoff_spawn_now") {
    if (!isAllowedHandoffPath(args.statePath)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid statePath: must be an allowed HANDOFF markdown file." }],
      };
    }
    const cliArgs = ["--immediate", "--state", path.resolve(args.statePath)];
    if (args.title && String(args.title).trim()) {
      cliArgs.push("--title", String(args.title).trim());
    }
    if (args.model && String(args.model).trim()) {
      cliArgs.push("--model", String(args.model).trim());
    }
    const res = await runNodeScript(SPAWN_SCRIPT, cliArgs);
    if (res.status !== 0) {
      return {
        isError: true,
        content: [{ type: "text", text: res.stderr || res.stdout || "Spawn failed." }],
        structuredContent: { ok: false, error: res.stderr || res.stdout },
      };
    }
    let parsed = {};
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      parsed = { raw: res.stdout };
    }
    return {
      content: [{ type: "text", text: `Spawned ${parsed.conversationId || ""}` }],
      structuredContent: parsed,
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
  };
}

// --- Minimal JSON-RPC 2.0 over stdio (newline-delimited) ---
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "agy-auto-handoff-console",
            version: "1.0.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: "2.0", id, result });
      return;
    }

    if (method === "resources/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: "Auto Handoff Console",
              description: "Interactive console for agy-auto-handoff",
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
      return;
    }

    if (method === "resources/read") {
      if (params?.uri !== APP_URI) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Resource not found: ${params?.uri}` },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: "text/html;profile=mcp-app",
              text: readConsoleHtml(),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
      return;
    }

    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    }
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleRequest(msg);
    } catch {
      // Ignore malformed line.
    }
  }
});
