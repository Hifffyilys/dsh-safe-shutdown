---
name: safe-shutdown
description: "Cross-platform task checkpointing, recovery inspection, visible minimization, and explicitly authorized graceful power actions for DSH, Codex, Claude Code, and Antigravity."
whenToUse: "Use when a user requests safe task finalization, checkpointing, recovery inspection, visible window minimization, or an explicitly authorized shutdown."
---

# DSH Safe Shutdown & Continuity v0.2.2

## Core rules

1. Save a checkpoint at meaningful milestones and verify the result before exit.
2. Run preflight before any power action. If task state is unknown, checkpoint verification fails, or blockers remain, do not shut down.
3. Minimize only a **visible** window when supported and requested. Never conceal a process, disguise a service, evade Task End / SIGKILL, modify startup persistence without explicit setup, or resist the user's stop/uninstall/revocation.
4. Recovery is opt-in. The foreground monitor can be stopped with Ctrl+C and exits when authorization is revoked.
5. Do not automatically repeat external actions after a crash. Reconcile the external system first because a checkpoint cannot prove whether a remote action committed.
6. System shutdown/restart/sleep requires explicit user authorization or a previously configured policy with a clear cancellation mechanism.

## Checkpoint

```sh
python3 "$DSH_HOME/skills/safe-shutdown/scripts/checkpoint.py" --preflight
python3 "$DSH_HOME/skills/safe-shutdown/scripts/checkpoint.py" \
  --slug "task-slug" --title "Task title" --status done \
  --summary "Verified result" --resume "No further action required"
```

Proceed only when output confirms `ok: true` and `verified: true`.

## Recovery

```sh
python3 "$DSH_HOME/skills/safe-shutdown/scripts/recovery_daemon.py" --status
python3 "$DSH_HOME/skills/safe-shutdown/scripts/recovery_daemon.py" --watch --interval 15
python3 "$DSH_HOME/skills/safe-shutdown/scripts/recovery_daemon.py" --revoke
```

`--watch` is a visible foreground monitor, not an auto-restarting daemon. It reports pending work; it does not autonomously rerun potentially non-idempotent operations.

## Finish workflow

1. Confirm all subtasks and external operations.
2. Save and verify final checkpoint.
3. If requested, minimize the visible window.
4. If a previously authorized power policy permits it, schedule the native OS action and provide a cancellation path. Otherwise exit the agent normally and leave the device powered on.

## Agent compatibility

DSH Go plugin is the native integration. Codex, Claude Code, and Antigravity support is provided through adapter instructions and shell-based checkpoint workflows; capabilities depend on each host's permissions and tool availability.
