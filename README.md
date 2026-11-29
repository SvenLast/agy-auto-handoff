# agy-auto-handoff

**Antigravity 自动交接插件** —— 告别手动复制粘贴交接！当会话上下文达到**双阈值（默认比例 `65%` 或绝对 Token `250,000`，谁先到谁触发）**时，在当前轮次结束后自动提纯状态写入 `HANDOFF.md`，并自动在同项目下创建新会话无缝接棒。

## 核心特性

- **双阈值自动交接（专为程序开发调优）**：每个正常轮次结束时由 `Stop` Hook 自动检测上下文占用：
  - **200K 窗口模型**（如 Claude）：在 **65%（~130K tokens）** 触发，兼顾推理质量与交接余量。
  - **1M 窗口模型**（如 Gemini）：在 **250K tokens（25%）** 触发，避免拖到高延迟/高衰减区间才切会话。
- **6 道安全护栏**：仅在轮次正常结束且无后台任务时触发；每个会话最多自动触发一次；内置防死循环检查；任何异常静默放行，不打断正常开发。
- **不污染 Git 仓库**：项目内状态写入 `<workspace>/.agent/HANDOFF.md`，并自动追加到 `.git/info/exclude`。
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
  "newSessionModel": "pro",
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
- `newSessionModel`：自动创建新会话时使用的模型别名（`"pro"` / `"flash"` / `"flash_lite"`）。

## 手动口令

除了到达阈值自动触发，你也可以随时主动触发：

| 口令 | 效果 |
| :--- | :--- |
| **「交接」** / **「切新会话」** | 立刻存档 `HANDOFF.md` → 自动创建同项目新会话并启动执行 → 返回直达链接 |
| **「保存进度」** | 仅更新 `HANDOFF.md`，暂不开新会话 |
| **「接着干」** / **「恢复进度」** | 在任意新会话中自动读取 `HANDOFF.md` 接续开发 |
