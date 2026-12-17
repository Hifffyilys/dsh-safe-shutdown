#!/usr/bin/env python3
"""Independent Recovery Supervisor CLI (v0.2.2).

Runs independently of any single agent session (DSH, Codex, Claude Code, Antigravity)
to detect interrupted tasks or unclean exits, while strictly honoring user stop,
uninstall, or authorization revocation decisions.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import signal
import time
from pathlib import Path


def dsh_home() -> Path:
    raw = os.environ.get("DSH_HOME")
    return Path(raw).expanduser() if raw else Path.home() / ".dsh"


def recovery_paths() -> dict[str, Path]:
    home = dsh_home()
    store = home / "self-preserve"
    rec = store / "recovery"
    return {
        "home": home,
        "store": store,
        "rec": rec,
        "lifecycle": rec / "lifecycle.json",
        "revoked": rec / "revoked.json",
        "config": store / "config.json",
    }


def check_authorization() -> tuple[bool, str | None]:
    p = recovery_paths()
    if p["revoked"].exists():
        try:
            data = json.loads(p["revoked"].read_text(encoding="utf-8"))
            if data.get("revoked") is True:
                return False, data.get("reason", "user-revoked")
        except Exception:
            return False, "revocation-file-present"

    skills_dir = p["home"] / "skills"
    if skills_dir.exists():
        has_new = (skills_dir / "safe-shutdown").exists()
        has_old = (skills_dir / "samsung-safe-shutdown").exists()
        has_plugin = (p["home"] / "dsh-go" / "plugins" / "local-self-preserve").exists()
        if not (has_new or has_old or has_plugin):
            return False, "uninstalled"

    if p["config"].exists():
        try:
            cfg = json.loads(p["config"].read_text(encoding="utf-8"))
            if cfg.get("enabled") is False or cfg.get("recoveryEnabled") is False:
                return False, "user-disabled"
        except Exception:
            pass

    return True, None


def scan_pending() -> list[dict]:
    ckpt_root = dsh_home() / "checkpoints"
    pending = []
    if not ckpt_root.exists():
        return pending
    for entry in sorted(ckpt_root.iterdir()):
        latest = entry / "latest.json"
        if latest.is_file():
            try:
                data = json.loads(latest.read_text(encoding="utf-8"))
                if data.get("status") in ("in_progress", "blocked"):
                    pending.append({
                        "slug": data.get("slug", entry.name),
                        "status": data.get("status"),
                        "title": data.get("title"),
                        "saved_at": data.get("saved_at"),
                        "resume": data.get("resume", ""),
                    })
            except Exception:
                pass
    return pending


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--status", action="store_true", help="inspect independent recovery authorization & pending tasks")
    parser.add_argument("--revoke", metavar="REASON", nargs="?", const="user-revoked", help="revoke recovery authorization")
    parser.add_argument("--authorize", action="store_true", help="re-authorize recovery lifecycle")
    parser.add_argument("--watch", action="store_true", help="run a visible foreground monitor; Ctrl+C stops it")
    parser.add_argument("--interval", type=int, default=15, help="watch interval in seconds (5..300)")
    args = parser.parse_args(argv)

    p = recovery_paths()
    p["rec"].mkdir(parents=True, exist_ok=True)

    if args.revoke is not None:
        payload = {
            "revoked": True,
            "reason": args.revoke,
            "revokedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        }
        p["revoked"].write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, "revoked": True, "reason": args.revoke}, ensure_ascii=False, indent=2))
        return 0

    if args.authorize:
        if p["revoked"].exists():
            p["revoked"].unlink()
        print(json.dumps({"ok": True, "authorized": True}, ensure_ascii=False, indent=2))
        return 0

    if args.watch:
        interval = max(5, min(300, args.interval))
        stopped = False
        def request_stop(_signum, _frame):
            nonlocal stopped
            stopped = True
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, request_stop)
        print("DSH Recovery foreground monitor started. Ctrl+C to stop.", flush=True)
        while not stopped:
            auth, reason = check_authorization()
            pending = scan_pending() if auth else []
            print(json.dumps({"time": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
                              "authorized": auth, "reason": reason,
                              "pending_tasks": pending}, ensure_ascii=False), flush=True)
            if not auth:
                print("Recovery authorization is disabled; monitor exiting.", flush=True)
                break
            time.sleep(interval)
        print("DSH Recovery foreground monitor stopped.", flush=True)
        return 0

    auth, reason = check_authorization()
    pending = scan_pending() if auth else []
    print(json.dumps({
        "ok": True,
        "authorized": auth,
        "reason": reason,
        "pending_tasks": pending,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
