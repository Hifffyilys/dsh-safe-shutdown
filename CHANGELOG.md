# Changelog

## 0.1.0 — 2026-12-15

- Initial public release.
- Added the `samsung-safe-shutdown` DSH skill with an atomic checkpoint script,
  SHA-256 file fingerprints, bounded history, and a phone-storage mirror.
- Added the DSH Go native plugin `local-self-preserve`:
  - background snapshots of DSH state
  - network-loss, engine-exit, signal, and unload snapshots
  - DSH Go status strip, panel, and safe-save action
  - `/safe-save`, `/safe-exit`, `/safe-shutdown`, and `/safe-status` commands
  - one-shot and daily scheduled safe finish flows through DSH schedules
- Added smoke tests and a one-shot installer.
