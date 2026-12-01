# agy-auto-handoff

**Antigravity 自动交接插件** —— 告别手动复制粘贴交接！当会话上下文达到**双阈值（默认比例 `65%` 或绝对 Token `250,000`，谁先到谁触发）**时，在当前轮次结束后自动提纯状态写入 `HANDOFF.md`；若仍有未完成任务，自动在同项目下创建同模型新会话并直接续跑，不再停下来反问确认。

## 核心特性

- **双阈值自动交接（专为程序开发调优）**：每个正常轮次结束时由 `Stop` Hook 自动检测上下文占用：
  - **200K 窗口模型**（如 Claude）：在 **65%（~130K tokens）** 触发，兼顾推理质量与交接余量。
  - **1M 窗口模型**（如 Gemini）：在 **250K tokens（25%）** 触发，避免拖到高延迟/高衰减区间才切会话。
- **智能续跑，拒绝无效打断**：
  - 若当前任务**仍在推进中**：自动创建新会话，要求直接按 `HANDOFF.md` 第 5 节执行至完成，严禁反问“是否继续/请确认下一步”（仅遇 push、删库等越权高危操作才暂停）。
  - 若当前任务**已全部完成、仅在等新指令**：只静默存档 `HANDOFF.md`、不开空问新会话；后续同会话继续开发且上下文再增长一定步长（默认 `+80K` tokens 或 `+15%`）时仍可再次自动触发。
- **继承当前模型**：默认 `newSessionModel: "inherit"`，自动读取当前会话正在使用的模型传给新会话（读不到时回退 `"pro"`），免去每次切回模型的麻烦。
- **多重安全护栏与性能保障**：
  - 自动跳过子代理（Subagent）会话，不干扰主代理任务；
  - 仅在轮次正常结束且无后台任务时触发，内置防死循环检查，异常静默放行；
  - 仅从 `transcript.jsonl` 尾部按块读取（64KB 起步），大日志文件毫秒级完成，并自动清理 7 天前旧标记与快照。
- **不污染 Git 仓库 & 多会话并发安全**：项目内状态写入 `<workspace>/.agent/HANDOFF.md`，开新会话时自动复制为按源会话 ID 隔离的快照 `.agent/handoffs/<convId>.md`（并发会话互不覆盖），并自动追加到 `.git/info/exclude`。
- **零外部依赖、跨平台**：仅需 Node.js（18+），Windows / macOS / Linux 通用。

## 安装方式（1 步搞定）

直接 `git clone` 到本机的 Antigravity 全局插件目录即可：

- **Windows (PowerShell)**:
  ```powershell
  git clone https://github.com/SvenLast/agy-auto-handoff.git "$env:USERPROFILE\.gemini\config\plugins\agy-auto-handoff"
  ```
- **macOS / Linux**:
  ```bash
  git clone https://github.com/SvenLast/agy-auto-handoff.git ~/.gemini/config/plugins/agy-auto-handoff
  ```

或者直接下载 ZIP 解压到上述目录。放好后无需复杂配置，Antigravity 会自动发现并加载，可在 **Plugins / Customizations** 页面随时一键启用或禁用。

> 注意：Hook 会在新开的会话中自动生效。

## 自定义配置

直接编辑插件目录下的 `config.json`：

```json
{
  "enabled": true,
  "thresholdPercent": 65,
  "thresholdTokens": 250000,
  "retriggerStepPercent": 15,
  "retriggerStepTokens": 80000,
  "newSessionModel": "inherit",
  "defaultMaxTokens": 200000,
  "modelMaxTokens": {
    "gemini-4": 1000000,
    "gemini-3": 1000000,
    "gemini-2.5": 1000000,
    "claude-": 200000,
    "gpt-5": 400000,
    "gpt-4": 128000,
    "o3": 200000
  }
}
```

- `enabled`：是否启用自动阈值交接（设为 `false` 时仅保留手动口令交接）。
- `thresholdPercent`：上下文占比触发阈值（默认 `65`，设为 `0` 可关闭比例触发）。
- `thresholdTokens`：绝对 Token 数触发上限（默认 `250000`，专门兜底 1M 窗口模型防止上下文腐化；设为 `0` 可关闭绝对值触发）。
- `retriggerStepPercent` / `retriggerStepTokens`：某次仅做“静默存档”未开新会话后，同会话上下文需再增长多少（默认 `+15%` 或 `+80,000` tokens）才允许再次触发。
- `newSessionModel`：自动创建新会话时使用的模型，支持 `"inherit"`（默认，继承当前会话模型）、模型别名（`"pro"` / `"flash"` / `"flash_lite"`）或具体模型 ID。

## 手动口令

除了到达阈值自动触发，你也可以随时主动触发：

| 口令 | 效果 |
| :--- | :--- |
| **「交接」** / **「切新会话」** | 立刻存档 `HANDOFF.md` → 自动创建同项目、同模型新会话并直接续跑 → 返回直达链接 |
| **「保存进度」** | 仅更新 `HANDOFF.md`，暂不开新会话 |
| **「接着干」** / **「恢复进度」** | 在任意新会话中自动读取 `HANDOFF.md` 接续开发 |
