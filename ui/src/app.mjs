import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const $ = (id) => document.getElementById(id);
let state = null;
let toastTimer = null;

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

function fmtNum(n) {
  return Number.isFinite(Number(n)) ? Number(n).toLocaleString("en-US") : "-";
}

function fmtTime(iso) {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --- Tabs ---
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    $(`tab-${btn.dataset.tab}`).classList.remove("hidden");
  });
});

// --- Renderers ---
function renderOverview() {
  if (!state) return;
  const cfg = state.config || {};
  const s = state.currentSession;
  const pill = $("statusPill");
  pill.textContent = cfg.enabled ? "自动交接已启用" : "自动交接已暂停";
  pill.className = `pill ${cfg.enabled ? "ok" : "warn"}`;

  $("ovSoftTok").textContent = fmtNum(cfg.thresholdTokens);
  $("ovHardTok").textContent = fmtNum(cfg.hardThresholdTokens);
  $("ovSoftPct").textContent = cfg.thresholdPercent ?? "-";
  $("ovHardPct").textContent = cfg.hardThresholdPercent ?? "-";

  if (!s) {
    $("ovModel").textContent = "暂无记录";
    $("ovSessionMeta").textContent = "未检测到本地会话日志";
    return;
  }

  $("ovModel").textContent = s.model || "unknown";
  $("ovSessionMeta").textContent = `会话 ${s.conversationId.slice(0, 8)} · 更新于 ${fmtTime(s.updatedAt)} · 接力深度 ${s.depth}/${cfg.maxAutoHandoffDepth || "∞"}${s.locked ? " · 已交接锁定" : ""}`;

  const tokCap = Math.max(cfg.hardThresholdTokens || 350000, s.usedTokens || 1);
  const tokRatio = Math.min(100, Math.round(((s.usedTokens || 0) / tokCap) * 100));
  $("ovTokVal").textContent = `${fmtNum(s.usedTokens)} / ${fmtNum(s.maxTokens)}`;
  const tokBar = $("ovTokBar");
  tokBar.style.width = `${tokRatio}%`;
  tokBar.className = `bar-fill ${
    cfg.hardThresholdTokens > 0 && s.usedTokens >= cfg.hardThresholdTokens
      ? "hard"
      : cfg.thresholdTokens > 0 && s.usedTokens >= cfg.thresholdTokens
        ? "soft"
        : ""
  }`;

  const pctRatio = Math.min(100, Math.round(s.usedPercent || 0));
  $("ovPctVal").textContent = `${s.usedPercent ?? 0}%`;
  const pctBar = $("ovPctBar");
  pctBar.style.width = `${pctRatio}%`;
  pctBar.className = `bar-fill ${
    cfg.hardThresholdPercent > 0 && s.usedPercent >= cfg.hardThresholdPercent
      ? "hard"
      : cfg.thresholdPercent > 0 && s.usedPercent >= cfg.thresholdPercent
        ? "soft"
        : ""
  }`;
}

function renderLineage() {
  const list = state?.lineage || [];
  $("linCount").textContent = String(list.length);
  const box = $("lineageList");
  if (list.length === 0) {
    box.innerHTML = `<div class="muted">暂无自动交接触发记录。</div>`;
    return;
  }
  const maxD = state?.config?.maxAutoHandoffDepth || 0;
  box.innerHTML = list
    .map((item) => {
      const statusPill = item.spawned
        ? `<span class="pill ok">已开新会话</span>`
        : `<span class="pill warn">仅静默存档 (${item.triggerCount}次)</span>`;
      const tierPill = item.hardHit
        ? `<span class="pill err">硬阈值</span>`
        : `<span class="pill info">软阈值</span>`;
      const depthText = maxD > 0 ? `深度 ${item.depth}/${maxD}` : `深度 ${item.depth}`;
      const chainLine = item.childConversationId
        ? `<div class="mono muted">→ 接棒会话：${escapeHtml(item.childTitle || item.childConversationId)} (${escapeHtml(item.childConversationId.slice(0, 8))})</div>`
        : "";
      return `
        <div class="lineage-item">
          <div class="between">
            <strong>${escapeHtml(item.title)}</strong>
            <div class="row">${tierPill}${statusPill}<span class="pill">${escapeHtml(depthText)}</span></div>
          </div>
          <div class="muted mono">ID: ${escapeHtml(item.id.slice(0, 8))} · ${fmtTime(item.triggeredAt)} · ${fmtNum(item.usedTokens)} tokens (${item.usedPercent ?? "-"}%)</div>
          ${chainLine}
          <div class="row">
            <button class="btn sm danger" data-unlock="${escapeHtml(item.id)}">解除触发锁</button>
          </div>
        </div>
      `;
    })
    .join("");

  box.querySelectorAll("[data-unlock]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-unlock");
      btn.disabled = true;
      try {
        const res = await app.callServerTool({
          name: "handoff_unlock_session",
          arguments: { conversationId: id },
        });
        if (res.structuredContent?.lineage) {
          state.lineage = res.structuredContent.lineage;
          renderLineage();
        }
        toast("已解除该会话的触发锁");
      } catch (e) {
        toast("解除失败：" + (e?.message || e));
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function updateConstraintsPreview(md) {
  const box = $("constraintsPreview");
  const ul = $("constraintsList");
  const m = /##\s*2\.[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n##\s*3\.|$)/.exec(md || "");
  if (!m) {
    box.classList.add("hidden");
    return;
  }
  const bullets = m[1]
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("-") || l.startsWith("*"))
    .map((l) => l.replace(/^[-*]\s*/, ""));
  if (bullets.length === 0) {
    box.classList.add("hidden");
    return;
  }
  ul.innerHTML = bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("");
  box.classList.remove("hidden");
}

function getSelectedProject() {
  const projects = state?.projects || [];
  const ws = $("projectSelect").value;
  return projects.find((p) => p.workspace === ws) || projects[0] || null;
}

function renderProjectPanel() {
  const projects = state?.projects || [];
  const pSel = $("projectSelect");
  const prevWs = pSel.value;
  if (projects.length === 0) {
    pSel.innerHTML = `<option value="">未发现本地项目工作区</option>`;
    $("projectPathHint").textContent = "";
    $("projectConfigCard").classList.add("hidden");
    $("fileSelect").innerHTML = `<option value="">暂无快照</option>`;
    $("fileEditor").value = "";
    $("constraintsPreview").classList.add("hidden");
    return;
  }
  $("projectConfigCard").classList.remove("hidden");
  pSel.innerHTML = projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.workspace)}">${escapeHtml(p.name)}${p.hasCustomConfig ? " [已自定义]" : ""} (${p.files.length} 快照)</option>`
    )
    .join("");
  if (prevWs && projects.some((p) => p.workspace === prevWs)) {
    pSel.value = prevWs;
  }
  renderSelectedProjectDetails();
}

function renderSelectedProjectDetails() {
  const proj = getSelectedProject();
  if (!proj) return;
  $("projectPathHint").textContent = proj.workspace;
  const badge = $("projBadge");
  badge.textContent = proj.hasCustomConfig ? "已启用项目级覆写" : "继承全局默认";
  badge.className = `pill ${proj.hasCustomConfig ? "info" : ""}`;

  const pc = proj.projectConfig || {};
  $("projSoftTok").value = pc.thresholdTokens ?? "";
  $("projHardTok").value = pc.hardThresholdTokens ?? "";
  $("projModel").value = pc.newSessionModel ?? "";
  $("projMaxDepth").value = pc.maxAutoHandoffDepth ?? "";
  $("projConstraints").value = Array.isArray(pc.projectConstraints)
    ? pc.projectConstraints.join("\n")
    : "";

  const files = proj.files || [];
  const sel = $("fileSelect");
  const prev = sel.value;
  if (files.length === 0) {
    sel.innerHTML = `<option value="">本项目暂无 HANDOFF.md / 会话快照</option>`;
    $("filePathHint").textContent = "";
    $("fileEditor").value = "";
    $("constraintsPreview").classList.add("hidden");
    return;
  }
  sel.innerHTML = files
    .map(
      (f) =>
        `<option value="${escapeHtml(f.path)}">${escapeHtml(f.label)} (${fmtTime(f.updatedAt)})</option>`
    )
    .join("");
  if (prev && files.some((f) => f.path === prev)) {
    sel.value = prev;
  }
  void loadSelectedFile();
}

async function loadSelectedFile() {
  const filePath = $("fileSelect").value;
  $("filePathHint").textContent = filePath || "";
  if (!filePath) return;
  try {
    const res = await app.callServerTool({
      name: "handoff_read_file",
      arguments: { path: filePath },
    });
    const content = res.structuredContent?.content ?? "";
    $("fileEditor").value = content;
    updateConstraintsPreview(content);
  } catch (e) {
    toast("读取文件失败：" + (e?.message || e));
  }
}

function renderModelRow(prefix = "", cap = 200000) {
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td><input type="text" class="m-prefix" value="${escapeHtml(prefix)}" placeholder="如 gemini-4" /></td>
    <td><input type="number" class="m-cap" value="${escapeHtml(cap)}" min="10000" step="10000" /></td>
    <td><button class="btn sm danger m-del">删除</button></td>
  `;
  tr.querySelector(".m-del").addEventListener("click", () => tr.remove());
  return tr;
}

function renderSettings() {
  const cfg = state?.config;
  if (!cfg) return;
  $("cfgEnabled").checked = Boolean(cfg.enabled);
  $("cfgSoftPct").value = cfg.thresholdPercent ?? 65;
  $("cfgSoftTok").value = cfg.thresholdTokens ?? 250000;
  $("cfgHardPct").value = cfg.hardThresholdPercent ?? 80;
  $("cfgHardTok").value = cfg.hardThresholdTokens ?? 350000;
  $("cfgStepPct").value = cfg.retriggerStepPercent ?? 15;
  $("cfgStepTok").value = cfg.retriggerStepTokens ?? 80000;
  $("cfgMaxDepth").value = cfg.maxAutoHandoffDepth ?? 3;
  $("cfgModel").value = cfg.newSessionModel || "inherit";

  const tbody = $("modelTableBody");
  tbody.innerHTML = "";
  for (const [k, v] of Object.entries(cfg.modelMaxTokens || {})) {
    tbody.appendChild(renderModelRow(k, v));
  }
}

function renderAll(newState) {
  if (!newState) return;
  state = newState;
  renderOverview();
  renderLineage();
  renderProjectPanel();
  renderSettings();
}

// --- MCP App Lifecycle ---
const app = new App({ name: "Auto Handoff Console", version: "1.0.0" }, {});

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    renderAll(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// --- Event bindings ---
$("btnRefresh").addEventListener("click", async () => {
  try {
    const res = await app.callServerTool({ name: "handoff_get_state", arguments: {} });
    if (res.structuredContent) renderAll(res.structuredContent);
    toast("已刷新");
  } catch (e) {
    toast("刷新失败：" + (e?.message || e));
  }
});

$("btnTriggerHandoff").addEventListener("click", async () => {
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: "交接" }] });
    toast("已向当前会话发送「交接」指令");
  } catch (e) {
    toast("发送失败：" + (e?.message || e));
  }
});

$("btnTriggerSave").addEventListener("click", async () => {
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: "保存进度" }] });
    toast("已向当前会话发送「保存进度」指令");
  } catch (e) {
    toast("发送失败：" + (e?.message || e));
  }
});

$("btnDryRun").addEventListener("click", async () => {
  $("btnDryRun").disabled = true;
  try {
    const res = await app.callServerTool({
      name: "handoff_dry_run",
      arguments: {
        tokens: Number($("dryTokens").value),
        percent: Number($("dryPercent").value),
      },
    });
    const out = res.structuredContent?.result || {};
    const badge = $("dryBadge");
    badge.classList.remove("hidden");
    if (out.decision === "continue") {
      badge.className = "pill warn";
      badge.textContent = "将触发自动交接";
    } else {
      badge.className = "pill ok";
      badge.textContent = "静默放行";
    }
    const pre = $("dryOut");
    pre.classList.remove("hidden");
    pre.textContent = out.reason || JSON.stringify(out, null, 2);
  } catch (e) {
    toast("Dry-Run 失败：" + (e?.message || e));
  } finally {
    $("btnDryRun").disabled = false;
  }
});

$("btnPruneOld").addEventListener("click", async () => {
  try {
    const res = await app.callServerTool({
      name: "handoff_unlock_session",
      arguments: { pruneOld: true },
    });
    if (res.structuredContent?.lineage) {
      state.lineage = res.structuredContent.lineage;
      renderLineage();
    }
    toast(`已清理 ${res.structuredContent?.removed ?? 0} 条 7 天前旧标记`);
  } catch (e) {
    toast("清理失败：" + (e?.message || e));
  }
});

$("projectSelect").addEventListener("change", () => renderSelectedProjectDetails());

$("btnSaveProjectConfig").addEventListener("click", async () => {
  const proj = getSelectedProject();
  if (!proj) return;
  const constraints = $("projConstraints")
    .value.split(/\r?\n/)
    .map((l) => l.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean);
  const args = {
    workspace: proj.workspace,
    projectConstraints: constraints,
  };
  if ($("projSoftTok").value !== "") args.thresholdTokens = Number($("projSoftTok").value);
  if ($("projHardTok").value !== "") args.hardThresholdTokens = Number($("projHardTok").value);
  if ($("projModel").value.trim()) args.newSessionModel = $("projModel").value.trim();
  if ($("projMaxDepth").value !== "") args.maxAutoHandoffDepth = Number($("projMaxDepth").value);
  try {
    const res = await app.callServerTool({
      name: "handoff_save_project_config",
      arguments: args,
    });
    if (res.structuredContent?.projects) {
      state.projects = res.structuredContent.projects;
      renderProjectPanel();
    }
    toast(`已保存项目「${proj.name}」的独立配置`);
  } catch (e) {
    toast("保存失败：" + (e?.message || e));
  }
});

$("btnResetProjectConfig").addEventListener("click", async () => {
  const proj = getSelectedProject();
  if (!proj) return;
  try {
    const res = await app.callServerTool({
      name: "handoff_save_project_config",
      arguments: { workspace: proj.workspace, reset: true },
    });
    if (res.structuredContent?.projects) {
      state.projects = res.structuredContent.projects;
      renderProjectPanel();
    }
    toast(`项目「${proj.name}」已恢复继承全局默认`);
  } catch (e) {
    toast("重置失败：" + (e?.message || e));
  }
});

$("fileSelect").addEventListener("change", () => void loadSelectedFile());
$("btnReloadFile").addEventListener("click", () => void loadSelectedFile());
$("fileEditor").addEventListener("input", () => updateConstraintsPreview($("fileEditor").value));

$("btnSaveFile").addEventListener("click", async () => {
  const filePath = $("fileSelect").value;
  if (!filePath) return;
  try {
    await app.callServerTool({
      name: "handoff_save_file",
      arguments: { path: filePath, content: $("fileEditor").value },
    });
    toast("HANDOFF.md 已保存");
  } catch (e) {
    toast("保存失败：" + (e?.message || e));
  }
});

$("btnSpawnFromFile").addEventListener("click", async () => {
  const filePath = $("fileSelect").value;
  if (!filePath) return;
  $("btnSpawnFromFile").disabled = true;
  try {
    await app.callServerTool({
      name: "handoff_save_file",
      arguments: { path: filePath, content: $("fileEditor").value },
    });
    const res = await app.callServerTool({
      name: "handoff_spawn_now",
      arguments: {
        statePath: filePath,
        title: $("spawnTitle").value.trim() || "[续] 接棒继续开发",
        model: $("spawnModel").value.trim() || undefined,
      },
    });
    const box = $("spawnResult");
    box.classList.remove("hidden");
    if (res.isError || !res.structuredContent?.ok) {
      box.textContent = "创建失败：" + (res.structuredContent?.error || res.content?.[0]?.text || "未知错误");
      toast("创建新会话失败");
    } else {
      const d = res.structuredContent;
      box.textContent = `已创建新会话：${d.title} (ID: ${d.conversationId}，模型: ${d.model})`;
      toast("新会话已创建并启动续跑");
    }
  } catch (e) {
    toast("创建失败：" + (e?.message || e));
  } finally {
    $("btnSpawnFromFile").disabled = false;
  }
});

$("btnAddModelRow").addEventListener("click", () => {
  $("modelTableBody").appendChild(renderModelRow("", 200000));
});

$("btnSaveConfig").addEventListener("click", async () => {
  const modelMaxTokens = {};
  $("modelTableBody")
    .querySelectorAll("tr")
    .forEach((tr) => {
      const k = tr.querySelector(".m-prefix").value.trim();
      const v = Number(tr.querySelector(".m-cap").value);
      if (k && Number.isFinite(v) && v > 0) modelMaxTokens[k] = Math.floor(v);
    });
  try {
    const res = await app.callServerTool({
      name: "handoff_save_config",
      arguments: {
        enabled: $("cfgEnabled").checked,
        thresholdPercent: Number($("cfgSoftPct").value),
        thresholdTokens: Number($("cfgSoftTok").value),
        hardThresholdPercent: Number($("cfgHardPct").value),
        hardThresholdTokens: Number($("cfgHardTok").value),
        retriggerStepPercent: Number($("cfgStepPct").value),
        retriggerStepTokens: Number($("cfgStepTok").value),
        maxAutoHandoffDepth: Number($("cfgMaxDepth").value),
        newSessionModel: $("cfgModel").value.trim() || "inherit",
        modelMaxTokens,
      },
    });
    if (res.structuredContent?.config) {
      state.config = res.structuredContent.config;
      renderOverview();
      renderSettings();
    }
    toast("配置已保存并立即生效");
  } catch (e) {
    toast("保存失败：" + (e?.message || e));
  }
});

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    if (!caps?.message) {
      $("convActionsCard").classList.add("hidden");
    }

    // Fallback load if launched directly before tool result arrives.
    if (!state) {
      try {
        const res = await app.callServerTool({ name: "handoff_get_state", arguments: {} });
        if (res.structuredContent) renderAll(res.structuredContent);
      } catch {
        // Wait for ontoolresult.
      }
    }
  } catch (err) {
    const pill = $("statusPill");
    pill.textContent = "连接宿主失败";
    pill.className = "pill err";
    toast("MCP App 初始化失败：" + (err?.message || err));
  }
})();
