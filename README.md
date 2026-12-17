# DSH Safe Shutdown & Continuity (v0.2.2)

Cross-platform, multi-agent task checkpointing and **user-controlled** graceful exit / power management for DSH, Codex, Claude Code, and Antigravity.

**Repository:** <https://github.com/Hifffyilys/dsh-safe-shutdown> · **Release:** <https://github.com/Hifffyilys/dsh-safe-shutdown/releases/tag/v0.2.2>

One-command installers are provided for POSIX shells and Windows PowerShell. They install the portable skill and checkpoint/recovery scripts on that machine and, when `dsh` is available, link the DSH Go native plugin. Codex, Claude Code, and Antigravity are supported through instruction-level adapters (see below), not automatic installation.

## Safety model

- Visible window minimization only. The project does **not** hide processes, disguise services, resist Task End / SIGKILL, reinstall itself, or bypass OS permissions.
- Recovery is opt-in and visible. `--watch` runs in the foreground and exits on Ctrl+C, revocation, or disabled authorization. No service or autostart entry is installed automatically.
- Shutdown/restart/sleep are destructive system actions. Configure them explicitly and retain a cancellation path. Unknown task state, failed checkpoint verification, or active blockers must prevent shutdown.
- Checkpoints preserve work; they do not preserve a running model or guarantee that an interrupted external action was not already performed. Reconcile external state before retrying.
- Validate power actions on a disposable machine or a non-primary device before enabling them on a primary device.

## v0.2.2 changes

1. Transactional restore records each rename phase before destructive operations and rolls back both partially moved and installed directories. If rollback itself fails, the backup is preserved and its path is returned instead of being deleted.
2. Snapshot source labels are checked against absolute paths and traversal components.
3. Recovery daemon adds an explicit foreground `--watch` mode with Ctrl+C and authorization-revocation handling; it does not auto-install or self-persist.
4. Power plans now describe visible minimization rather than stealth hiding or anti-termination behavior.
5. Smoke test accepts the correct early size-mismatch rejection as well as SHA-256 mismatch.

## Install

POSIX / macOS / Linux / Android shell environment:
```sh
sh install.sh
```
Windows PowerShell:
```powershell
.\install.ps1
```

Both installers copy the portable skill and its scripts. They do not install services or autostart entries. The release page also carries the source packages, the complete technical dossier, and the LaTeX archive.

## Verify

```sh
node --test plugin/test/smoke.test.mjs
python3 -m py_compile scripts/checkpoint.py scripts/recovery_daemon.py
python3 scripts/checkpoint.py --preflight
python3 scripts/recovery_daemon.py --status
```

Optional visible monitor (Ctrl+C to stop):
```sh
python3 scripts/recovery_daemon.py --watch --interval 15
```

## Agent adapters

See `adapters/codex-claude-antigravity.md`. Adapter files provide workflow instructions, not vendor-certified native integrations.

## Documentation

- [v0.2.2 complete technical dossier](docs/v0.2.2-complete.md)
- [v0.2.2 LaTeX archive](docs/v0.2.2-archive.tex)
- [v0.2.2 release](https://github.com/Hifffyilys/dsh-safe-shutdown/releases/tag/v0.2.2)

## License

MIT.
