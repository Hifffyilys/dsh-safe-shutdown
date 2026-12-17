# Changelog

## 0.2.1 — 2026-12-15

### Critical Fixes
- **Non-Swallowing Signal Forwarding (`plugin/lib/guardian.js`):**
  - Fixed `SIGTERM`, `SIGINT`, and `SIGHUP` signal handlers so they never swallow signals when other listeners exist. After capturing an emergency snapshot, the handler detaches itself and re-raises `process.kill(process.pid, signal)` (or yields cleanly to remaining listeners before re-raising), preserving native host exit codes and shutdown semantics.
- **True Two-Phase Atomic Restore (`restoreSnapshot` in `plugin/lib/guardian.js`):**
  - Replaced in-place directory copying with a strict staging-area commit protocol:
    1. Stages all target files into a hidden sibling temporary tree (`.restore-stage-<id>-<pid>-<ts>`).
    2. Verifies byte counts and SHA-256 digests of every staged file against `manifest.json` before touching live directories.
    3. Swaps live directories atomically via rename + backup rollback slot (`.restore-backup-<ts>`), rolling back automatically on any rename failure.

### Architectural Separation & New Modules
- **Three-Pillar Architecture:**
  1. **Daily Monitor & Checkpoints (`guardian.js` & `scripts/checkpoint.py`):** Continuous background state snapshots, pre-flight checks, and task-end checkpoints.
  2. **Independent Recovery Daemon (`plugin/lib/recovery.js` & `scripts/recovery_daemon.py`):** Independent lifecycle supervisor that detects unclean shutdowns, interrupted tasks, or corrupted state on startup/restart and orchestrates resume workflows—strictly bounded by user stop, uninstall, or revocation flags (`revoked.json` / `disabled`).
  3. **Multi-Platform Power & Energy Manager (`plugin/lib/power_manager.js`):** Real-time power telemetry observer (AC/Battery status, battery percentage, charging state, thermal/low-power mode, UPS/laptop lid/power source across Samsung Android, Windows, macOS, and Linux) plus anti-background-kill persistence, task-end convergence, self-minimize/hide, and auto-shutdown execution.
- **Multi-Agent End-to-End Adapters (`adapters/` & `SKILL.md`):**
  - First-class workflows and slash-command/CLI bridges for **DSH / DSH Go**, **OpenAI Codex CLI**, **Claude Code**, and **Google Antigravity**.


## [0.2.2] - 2026-12-15

- Hardened restore transaction journal: records each destructive rename phase before it occurs and restores partially moved directories on failure.
- Preserves recovery backups if rollback cannot be completed; returns the backup location for manual recovery.
- Rejects unsafe snapshot labels containing absolute paths or traversal components.
- Added visible foreground recovery monitor (`--watch`) with Ctrl+C and authorization-revocation handling; no automatic service installation or covert persistence.
- Replaced stealth / anti-termination wording with visible minimization and explicit user-controlled power actions.
- Corrected tamper test to accept early file-size rejection as a valid integrity failure.
- Clarified multi-agent adapters as instruction-level compatibility, not native vendor integration.

- Removed process/window hiding and detached anti-termination power dispatch from the Python CLI; real power actions now require `--confirm-power-action` and run through the foreground command path.
- Added manifest file-path traversal validation during restore staging.
- Added fault-injection coverage for failure after the live directory has moved to backup but before the staged directory is installed.
