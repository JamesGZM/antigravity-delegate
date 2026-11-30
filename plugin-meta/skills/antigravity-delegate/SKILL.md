---
name: antigravity-delegate
description: >-
  Orchestrate bounded child tasks across external coding agents (starting with
  CodexAdapter) using T3 Code's delegate_task workflow: capability probing,
  worktree isolation, background wake-up via delegate-wait, and interactive UI
  approvals/diffs.
---

# Antigravity Delegate Orchestration Guide

Use `antigravity-delegate` MCP tools when the user asks to delegate work to Codex, run an independent cross-model review, isolate parallel changes in a Git worktree, or enables collaborative Codex orchestration for the current conversation.

## Two-Tier Orchestration Model (User Opt-In + Brain Role Selection)

- **Tier 1 — Per-Conversation Opt-In (Controlled by User):**
  - Ordinary conversations stay in direct mode by default. Do NOT spawn Codex automatically unless the user asks to use Codex, delegate a task, or activate collaborative mode in the current conversation.
  - Enabling or disabling collaboration applies **only to the current conversation**.
- **Tier 2 — Scenario-Based Role Selection (Decided by Brain):**
  Once Codex collaboration is enabled in the conversation, choose the right role for each situation instead of forcing one fixed pattern:
  1. **Routine small work (1–2 files, straightforward Q&A):** Handle directly yourself without delegating.
  2. **Quality Gate / Reviewer (`role: "review"`, default `plan` read-only sandbox):** Best default after implementing key changes, refactors, or integrating `/swarm` worker outputs. Read-only inspection commands run without approval friction, worktree conflicts never happen, and Codex emits severity-ranked findings plus `Verdict: APPROVE` / `Verdict: REQUEST_CHANGES`.
     - **Verify before accepting & push back on false positives:** The main model owns the final code. Always cross-check Codex findings against real source files before editing; push back with evidence or ignore false positives/style nitpicks instead of chasing `APPROVE`.
     - **Cap review rounds:** Limit `role: "review"` follow-up loops to at most 2–3 rounds for Critical/Major findings; handle Minor or small doc nits directly without spawning another round.
  3. **Research / Second Opinion (`role: "research"`, read-only `plan` sandbox):** Use before hard architectural choices or when stuck after 2 self-fix attempts.
  4. **Executor / Test Author (`role: "implementation"` or `role: "test"`, `isolation: "shared"` or `"worktree"`):** Use for large self-contained modules, isolated `worktree` experimentation, writing tests, or debugging a failing test suite when the user wants Codex to run edits. Afterward, inspect `task_diff` (with `paths` filter if needed) and verify before accepting; use `task_followup` to fix gaps or `delivery: "steer"` to redirect an active turn.
  - **Testing division of labor:** The main model owns authoritative builds, full test suites, and disk-writing/engine/browser runtime checks (e.g., Godot, browsers, full test runs) and passes concise verified results into the Codex brief. Keep `role: "review"` Codex focused on deep code/logic/contract inspection plus pure read-only static checks (lint, architecture checks, in-memory validation); only delegate test authoring or test-debugging runs via `role: "test"` / `"implementation"` in a writable sandbox or worktree.
- **Native `/swarm` integration:** Swarm workers do NOT mount user MCP servers or the Delegate UI pane. Keep all `antigravity-delegate` calls in the main coordinator session (for example, let `/swarm` workers edit in parallel, then have the coordinator run a Codex `role: "review"` quality gate once workers finish).

## Core Discipline (Adapted from T3 Code)

1. **Ordinary tasks need no delegation** unless collaborative mode has been enabled in the current conversation and the subtask benefits from Codex review, second opinion, or execution.
2. **Probe capabilities once per session:** Call `orchestrator_capabilities` before your first `delegate_task` to verify local Codex CLI readiness, available models, dynamic options (`reasoningEffort`, `serviceTier`), and the user's panel-configured `defaults`. If unauthenticated, stop and ask the user to run `codex login` (never read or ask for raw credentials).
3. **Respect panel defaults vs. per-turn chat overrides:**
   - Global default model and options (`reasoningEffort`, `serviceTier`) are managed **only in the Delegate panel UI**. Never claim to change saved global defaults on disk.
   - Omit `target` completely (do not pass `{}` or `target.model` / `target.reasoningEffort` / `target.modelOptions`) to use the user's saved panel defaults automatically.
   - Only pass `target` (as a proper JSON object, never a JSON-encoded string) or `model` / `reasoningEffort` / `modelOptions` when the user explicitly requests a different model, effort, or speed for that task in chat.
4. **Send a self-contained brief:** Delegated children do NOT inherit parent chat history. Include exact file paths, constraints, and verification expectations in `task`.
5. **Pick the right `role` and `isolation`:**
   - `role: "review"` or `"research"` -> defaults to read-only `plan` sandbox with `runtimeMode: "auto-accept-edits"` (`approvalPolicy: "on-request"`), so read-only inspection commands run without pausing for approval while writes/network remain blocked.
   - `role: "implementation"` or `"test"` -> defaults to `auto-accept-edits` (`workspace-write`, `on-request`).
   - Only pass `runtimeMode: "approval-required"` when the user explicitly asks for supervised command-by-command approval.
   - `runtimeMode: "full-access"` (granular unsandboxed execution) is **blocked by default** by the `auto` Access Ceiling. Only pass `runtimeMode: "full-access"` when the user explicitly requests it AND has raised **Access Ceiling** to `Full access (unsandboxed)` in the Delegate panel UI.
   - `isolation: "worktree"` -> creates a clean detached Git worktree from `HEAD` (uncommitted edits in the parent workspace are NOT included — use `isolation: "shared"` when reviewing uncommitted local edits). Never manually create worktrees in shell commands when delegating; let `delegate_task` manage `isolation: "worktree"`.
6. **Follow `mode: "async"` + zero-polling wake-up:**
   - Leave `mode: "async"` (default). `delegate_task` and `task_followup` immediately return `taskId`, render an inline task card, and provide `watchCommand`.
   - **Open the persistent side pane once (`open_delegate_panel`):** Inline task cards live inside their individual chat tool step and get collapsed by Antigravity as subsequent tools run. Right after the first `delegate_task` in a conversation returns `taskId`, call `open_delegate_panel({ taskId })` once (you can run it alongside starting `delegate-wait` in the next turn) so Antigravity opens the persistent `Delegate` right side pane that live-tracks all follow-up rounds, timelines, diffs, and approvals across the conversation.
   - **Never parallelize `delegate_task` or `task_followup` with `delegate-wait`:** Wait for `delegate_task` / `task_followup` (note its argument is `prompt`, not `message`) to succeed and return a fresh `watchCommand` before running `delegate-wait` in the next turn.
   - Run `watchCommand` via `run_command` as a background task (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 300`), then end your turn if no other independent work remains.
   - For multiple parallel delegated tasks, pass comma-separated IDs (with optional per-task turn lock `:turn`) to one watcher: `node "<delegate-wait.mjs>" --data-dir "<dataDir>" --task-id id1:2,id2:1`.
   - **Lossless large outputs:** If a completed result reports `summaryTruncated: true` with `fullSummaryPath`, read `fullSummaryPath` directly via `read_file` for the complete verbatim response (or use `task_read` with `view: "messages" | "activity"` or `itemId` + `textOffset`).
   - **Re-watch after approval:** If `delegate-wait` wakes you with `reason: "approval_needed"`, prompt the user to approve/decline on the card or panel. Once the user replies or confirms approval, call `task_status` — if the task is still active (`running` / `starting`), re-run `watchCommand` in the background so completion still wakes you.
7. **Follow-ups vs. fresh reviews:**
   - Use `task_followup` (`prompt: "..."`) on the same `taskId` to continue a settled thread or `delivery: "steer"` to redirect an active running thread.
   - Start a new `delegate_task` for an independent second-opinion review.
   - Use `task_cancel` to stop a delegated task you no longer need.
8. **Compliance guardrails:** Never ask the child or user to bypass sandboxes or read auth files. Worktree `Apply to Workspace` and `Discard Worktree` actions stay strictly user-triggered on the UI card/panel. If a task pauses with `workState: "waiting_for_approval"`, tell the user they can approve or decline directly on the inline task card or the Delegate panel (`open_delegate_panel`).
