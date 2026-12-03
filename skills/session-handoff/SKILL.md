---
name: session-handoff
description: >-
  Automates session handoff and resumption for daily interactive development.
  Use when the user says "交接", "切新会话", "开新会话继续", "保存进度", "上下文快满了",
  "handoff", or asks to continue in a fresh conversation; also use when the user
  says "接着干", "继续上次的", "恢复进度", or "resume" to pick up from a saved
  HANDOFF.md state file.
---

# Session Handoff & Auto-Resume

Eliminates manual copy-paste handoffs between conversations by persisting a
high-signal state file and automatically spawning the next conversation via
Antigravity's local `ConversationService`.

## Where to Store `HANDOFF.md`

1. **Inside a workspace / project**: write to `<workspace>/.agent/HANDOFF.md`.
   - If `<workspace>/.git/info/exclude` exists and does not already contain
     `.agent/HANDOFF.md` / `.agent/handoffs/`, append them to `.git/info/exclude`
     so handoff files never pollute `git status` or `.gitignore`.
   - When `spawn_handoff.mjs` spawns a successor conversation, it automatically
     copies `HANDOFF.md` to an isolated snapshot `<workspace>/.agent/handoffs/<from-conv-id>.md`
     so parallel sessions in the same repo never overwrite each other.
2. **No active workspace**: write to `~/.gemini/antigravity/handoffs/HANDOFF.md`.

## Mode A: Handoff (Save State & Spawn Fresh Session)

Trigger: user says "交接", "切新会话", "开新会话继续", "上下文快满了", "handoff",
or when triggered automatically by the bundled `Stop` hook.
(If the user only says "保存进度" without wanting a new session yet, complete
Steps 1–2 and skip Step 3.)

### Step 1: Collect Current Ground Truth
- If inside a git repo, run a quick read-only check (`git branch --show-current`,
  `git status --short`, `git log -n 3 --oneline`) so the handoff reflects actual
  disk/repo state rather than memory.

### Step 1.5: Choose Spawn Mode (`resume` vs `ready`)
Always spawn a fresh clean conversation so the user does not stay in an
overloaded context:
- **`--mode resume`** (default): when unfinished work remains — the new session
  immediately executes Section 5 ("Next Action") without asking confirmation.
- **`--mode ready`**: when the user's latest request is already 100% done — `spawn_handoff.mjs`
  automatically extracts the parent session's last substantive assistant output
  losslessly from `transcript.jsonl` (saving `<convId>.last-output.md` and
  inlining up to 6,000 chars + back-links to the original conversation). The new
  session runs with zero tool calls and faithfully presents the key conclusions,
  troubleshooting steps, commands/configs, and pending items without losing
  critical details, then ends with a 1-line ready prompt.

### Step 2: Write Compact `HANDOFF.md` (Target <= 80 lines)
Overwrite the target `HANDOFF.md` with distilled state only—**never** dump raw
chat transcripts or noisy logs. Use this exact structure:

```markdown
# Session Handoff

- **Updated**: <YYYY-MM-DD HH:mm>
- **Workspace**: <absolute workspace path or "None">
- **Branch / HEAD**: <branch> @ <short-sha> (or "N/A")
- **From Conversation**: <current conversation ID>

## 1. 当前总目标 (Goal)
<1-3 sentences describing the end goal>

## 2. 不可变红线与已拍板决策 (Pinned Constraints — 严禁删改，跨代原样保留)
<If continuing from a prior handoff, copy all existing pinned constraints verbatim; only append newly confirmed constraints, never drop or weaken them.>
- <Confirmed architecture/implementation choices>
- <Explicitly rejected approaches or "do NOT touch" constraints>

## 3. 已完成进度 (Done)
- <Completed items with concrete file paths / commits / verification status>

## 4. 未完成与当前卡点 (In Progress / Blockers)
- <Open issues, failing tests, or pending decisions>

## 5. 新会话第一件事 (Next Action)
<Must be concrete actions the new session executes by itself without asking the
user. Never write "confirm whether the user wants...".>
1. <Exact, immediately executable first step>
2. <Subsequent step>

## 6. 按需参考文件 (Reference Files — 仅列未完成步骤会碰到的路径，禁止开局全量预读)
- `<absolute-or-repo-relative path>` — <why it matters; omit already-finished files>
```

### Step 3: Automatically Spawn the Next Conversation
Run the bundled helper script [spawn_handoff.mjs](../../scripts/spawn_handoff.mjs)
(resolve its absolute path relative to this `SKILL.md` file):

```bash
node "<PLUGIN_ROOT>/scripts/spawn_handoff.mjs" \
  --state "<ABSOLUTE_PATH_TO_HANDOFF_MD>" \
  --title "[续] <简短任务标题>"
```

Optional flags:
- `--model inherit|pro|flash|flash_lite|<model-id>` (defaults to `newSessionModel`
  in [config.json](../../config.json), initially `"inherit"` which automatically
  reuses the current conversation's active model and falls back to `"pro"`).
- `--depth <N>` (auto-handoff chain generation; omitted or `0` for manual
  handoffs so manual triggers reset the chain depth).
- `--dry-run` (prints payload without calling the API).

`spawn_handoff.mjs` inlines the `HANDOFF.md` body directly into the new
conversation's initial prompt so the successor starts executing immediately on
turn 1 without an extra `read_file` round-trip.

If the local API call is blocked by the terminal sandbox (connection refused /
HTTP 403), inform the user or rerun outside the sandbox; if it still cannot
connect, tell the user the `HANDOFF.md` path is ready and they can open a new
chat and simply say "接着干".

### Step 4: Deliver Handoff Confirmation
Reply concisely with:
1. Confirmation that `HANDOFF.md` was saved (clickable `file://` link).
2. If `spawn_handoff.mjs` returned `deferred: true`, inform the user that the
   new session `[续] <title>` will be created immediately at the top of the
   sidebar list as soon as this turn finishes (so it always sorts above the
   original conversation). If `conversationId` was returned directly, include
   the clickable link `[点击进入新会话：<title>](conversation://<new-conversation-id>)`.

## Mode B: Resume (Pick Up Saved State)

Trigger: user says "接着干", "继续上次的", "恢复进度", "resume".

1. Locate and read `HANDOFF.md`:
   - Check `<workspace>/.agent/HANDOFF.md` first (when in a workspace).
   - Fallback to `~/.gemini/antigravity/handoffs/HANDOFF.md`.
2. If inside a git repo, check `git status --short` to verify current working
   tree matches the handoff.
3. Briefly confirm the Goal + Next Action in 2–3 lines, then immediately execute
   Section 5 ("新会话第一件事") without re-summarizing the entire file.

## Automatic Threshold Handoff (`Stop` Hook)

The plugin registers a `Stop` hook in `hooks.json` that executes
[auto_handoff_hook.mjs](../../scripts/auto_handoff_hook.mjs) after each normal
turn completes (skipping subagent conversations and soft-threshold idle turns
waiting for user input). Edit [config.json](../../config.json) to adjust
soft thresholds `thresholdPercent` (`65`) / `thresholdTokens` (`250000`),
hard thresholds `hardThresholdPercent` (`80`) / `hardThresholdTokens` (`350000`),
`retriggerStepPercent` (`15`) / `retriggerStepTokens` (`80000`),
`maxAutoHandoffDepth` (`3`), `enabled`, or `newSessionModel` (`"inherit"`).
