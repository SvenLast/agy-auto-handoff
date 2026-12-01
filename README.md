# agy-auto-handoff

**Antigravity 自动交接插件** —— 告别手动复制粘贴交接！当会话上下文达到**软/硬双级阈值**时，在当前轮次结束后自动提纯状态写入 `HANDOFF.md`；若仍有未完成任务，自动在同项目下创建同模型新会话，**直接内联交接正文零冷启动续跑**，不再停下来反问确认。

## 核心特性

- **软/硬双级阈值 + 空闲预判（大幅减少无效中断）**：
  - **软阈值**（默认 `65%` 或 `250,000` tokens）：
    - 若上一轮刚调用 `ask_question` 或以提问结尾等待用户输入，Hook 直接静默放行，**不额外烧一轮 250K+ 的推理**；
    - 若当前任务只剩 1~2 步即可彻底收尾，允许先收尾再静默存档；
    - 若当前任务已全部完成、仅在等新指令，只静默存档不开空问新会话，后续同会话再增长 `+80K` tokens 或 `+15%` 时仍可触发。
  - **硬阈值**（默认 `80%` 或 `350,000` tokens）：无条件强制交接兜底，防止爆窗或严重上下文衰减。
- **砍掉交接前后冗余往返（省 Token + 提速）**：
  - **旧会话零前置调用**：Hook 命中阈值时由 Node 在 ~50ms 内预采集 `git branch / status / log` 并内联精简模板，旧会话无需再读 `SKILL.md` 也无需重复跑 git。
  - **新会话零冷启动**：`spawn_handoff.mjs` 直接将 `HANDOFF.md` 正文内联进新会话初始 Prompt（并告知无需读 `SKILL.md`），新会话第 1 轮开局直接执行任务。
- **强制自动续跑 + 跨代不可变红线**：
  - 要求新会话直接按第 5 节执行至完成，严禁反问“是否继续/请确认下一步”（仅遇 push、删库等越权高危操作才暂停）。
  - 第 2 节「不可变红线」要求跨代原样透传，防止连续交接 2~3 代后发生“传话失真”。
- **接力深度上限防失控**：默认 `maxAutoHandoffDepth: 3`，通过 `handoff-depth-N` 标签追踪自动接力代数，达到上限后自动降级为仅存档并提醒人工检视；手动说「交接」会重置代数。
- **继承当前模型 & 并发安全 & 轻量高性能**：
  - 默认 `newSessionModel: "inherit"`，自动继承当前会话正在使用的模型（回退 `"pro"`）；
  - 自动跳过子代理（Subagent）会话；
  - 开新会话时复制为按源会话 ID 隔离的 `.agent/handoffs/<convId>.md` 并自动追加到 `.git/info/exclude`；
  - 仅从 `transcript.jsonl` 尾部按块读取（64KB 起步），并自动清理 7 天前旧标记与快照。
- **可视化控制台（Antigravity 原生 MCP App）**：内置零外部依赖的本地 MCP Server 与单文件 UI，同时支持左侧全局导航与会话右侧辅助面板（自动同步暗色/亮色主题）：
  - 实时上下文水位进度条 + 一键交接 / 保存进度 / Dry-Run 模拟测试；
  - 交接血缘链与触发历史（支持一键解除触发锁、清理 7 天前旧标记）；
  - `HANDOFF.md` 与隔离快照在线编辑、第 2 节「不可变红线」提取预览，支持改完直接开新会话续跑；
  - 可视化阈值、模型策略与 `modelMaxTokens` 窗口表编辑器，保存即生效。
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
  "hardThresholdPercent": 80,
  "hardThresholdTokens": 350000,
  "retriggerStepPercent": 15,
  "retriggerStepTokens": 80000,
  "maxAutoHandoffDepth": 3,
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
- `thresholdPercent` / `thresholdTokens`：软阈值（默认 `65%` / `250,000` tokens，设为 `0` 可关闭对应项）。
- `hardThresholdPercent` / `hardThresholdTokens`：硬阈值（默认 `80%` / `350,000` tokens），命中后无条件强制交接。
- `retriggerStepPercent` / `retriggerStepTokens`：某次仅做“静默存档”未开新会话后，同会话上下文需再增长多少（默认 `+15%` 或 `+80,000` tokens）才允许再次触发。
- `maxAutoHandoffDepth`：连续自动交接的最大代数（默认 `3`，设为 `0` 不限制）；手动「交接」会重置计数。
- `newSessionModel`：自动创建新会话时使用的模型，支持 `"inherit"`（默认，继承当前会话模型）、模型别名（`"pro"` / `"flash"` / `"flash_lite"`）或具体模型 ID。

## 手动口令

除了到达阈值自动触发，你也可以随时主动触发：

| 口令 | 效果 |
| :--- | :--- |
| **「交接」** / **「切新会话」** | 立刻存档 `HANDOFF.md` → 自动创建同项目、同模型新会话并内联正文直接续跑 → 返回直达链接（同时重置自动接力深度） |
| **「保存进度」** | 仅更新 `HANDOFF.md`，暂不开新会话 |
| **「接着干」** / **「恢复进度」** | 在任意新会话中自动读取 `HANDOFF.md` 接续开发 |
