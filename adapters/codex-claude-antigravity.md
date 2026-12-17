# Multi-Agent Workflow Adapters (v0.2.2)

This directory provides portable workflow instructions for DSH / DSH Go, OpenAI Codex CLI, Claude Code, and Google Antigravity. These are instruction-level adapters, not vendor-certified native plugins.

## Shared workflow

1. Before long work, create `in_progress` checkpoints at milestones.
2. At completion, run `checkpoint.py --preflight`, write a final `done` checkpoint, and verify `ok=true` plus `verified=true`.
3. Minimize only a visible window if the user requests it. Do not hide processes, evade Task End, install covert persistence, or block user termination.
4. Shutdown/restart/sleep only when the user explicitly authorizes the action or a clearly configured policy permits it. Keep a cancellation route.
5. After a crash, inspect pending checkpoints and reconcile external state before retrying any operation that might have committed already.

## Codex CLI

Add the following to the relevant `AGENTS.md` or user instructions:

```text
For safe task finalization, run the installed safe-shutdown checkpoint.py --preflight.
Write a final checkpoint with status=done and verify ok=true and verified=true.
Do not retry non-idempotent external operations without checking their current state.
Only perform shutdown/restart/sleep if explicitly authorized; otherwise exit normally.
Minimize visible windows only. Never hide processes or resist user termination.
```

## Claude Code

Add equivalent rules to `CLAUDE.md` or a project command. Use the same checkpoint and authorization checks.

## Google Antigravity

Install/copy this skill into the workspace's supported skills directory and add the shared workflow to workspace rules. Actual discovery and shell permissions depend on the installed Antigravity version.

## DSH / DSH Go

Install the plugin with the included installer. Use `/safe-check`, `/safe-save`, `/safe-status`, `/safe-recover`, and scheduled power commands only under the configured authorization policy.
