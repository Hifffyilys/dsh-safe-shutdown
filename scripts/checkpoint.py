#!/usr/bin/env python3
"""Cross-platform & multi-agent atomic checkpoints, power observer, and preflight checker (v0.2.2).

Supports DSH / DSH Go, OpenAI Codex CLI, Claude Code, and Google Antigravity.
Provides:
  - Daily monitor & task-end atomic checkpoints (--slug, --status, --summary, --done, --todo, --file, --resume)
  - Multi-platform power & energy state observation (--power-status)
  - Pre-flight shutdown readiness checks (--preflight)
  - SHA-256 file integrity verification (--verify-files)
  - End-to-end checkpoint verification + explicitly authorized desktop power action (--auto-shutdown)
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

SCHEMA = 2
DEFAULT_SLUG = "default"
DEFAULT_KEEP = 50


def detect_agent_host() -> str:
    if os.environ.get("DSH_SESSION_ID") or os.environ.get("DSH_HOME"):
        return "dsh"
    if os.environ.get("CODEX_SANDBOX") or os.environ.get("OPENAI_CODEX") or os.environ.get("CODEX_HOME"):
        return "codex"
    if os.environ.get("CLAUDE_CODE") or os.environ.get("CLAUDE_CONFIG_DIR") or os.environ.get("ANTHROPIC_CLAUDE_CODE"):
        return "claude-code"
    if os.environ.get("ANTIGRAVITY_SESSION") or os.environ.get("ANTIGRAVITY_HOME") or os.environ.get("IDX_CHANNEL"):
        return "antigravity"
    return "standalone"


def detect_platform_info() -> dict:
    sys_name = platform.system().lower()
    agent_host = detect_agent_host()
    is_android = (
        sys_name == "android"
        or bool(os.environ.get("ANDROID_ROOT") or os.environ.get("TERMUX_VERSION"))
        or Path("/system/build.prop").exists()
    )
    if is_android:
        manufacturer = ""
        model = ""
        oneui = ""
        try:
            manufacturer = subprocess.check_output(["getprop", "ro.product.manufacturer"], text=True, timeout=1).strip()
            model = subprocess.check_output(["getprop", "ro.product.model"], text=True, timeout=1).strip()
            oneui = subprocess.check_output(["getprop", "ro.build.version.oneui"], text=True, timeout=1).strip()
        except Exception:
            pass
        is_samsung = "samsung" in manufacturer.lower() or bool(oneui)
        return {
            "kind": "android",
            "os": "android",
            "agent_host": agent_host,
            "is_samsung": is_samsung,
            "manufacturer": manufacturer or "Android",
            "model": model or "Unknown",
            "oneui": oneui or None,
            "mirror_root": Path("/sdcard/Download/DSH-Go/checkpoints"),
        }

    if sys_name == "windows":
        return {
            "kind": "desktop",
            "os": "windows",
            "agent_host": agent_host,
            "is_samsung": False,
            "manufacturer": "PC",
            "model": platform.node(),
            "oneui": None,
            "mirror_root": Path.home() / "Documents" / "DSH-Go" / "checkpoints",
        }

    if sys_name == "darwin":
        return {
            "kind": "desktop",
            "os": "macos",
            "agent_host": agent_host,
            "is_samsung": False,
            "manufacturer": "Apple",
            "model": platform.node(),
            "oneui": None,
            "mirror_root": Path.home() / "Documents" / "DSH-Go" / "checkpoints",
        }

    is_wsl = "microsoft" in platform.release().lower() or bool(os.environ.get("WSL_DISTRO_NAME"))
    return {
        "kind": "desktop",
        "os": "wsl" if is_wsl else "linux",
        "agent_host": agent_host,
        "is_samsung": False,
        "manufacturer": "Linux",
        "model": platform.node(),
        "oneui": None,
        "mirror_root": Path.home() / "DSH-Go" / "checkpoints",
    }


def observe_power_state(plat: dict | None = None) -> dict:
    plat = plat or detect_platform_info()
    now = dt.datetime.now().astimezone().isoformat(timespec="seconds")

    if plat["kind"] == "android":
        try:
            dump = subprocess.check_output(["dumpsys", "battery"], text=True, timeout=2)
            ac = bool(re.search(r"AC powered:\s*true", dump, re.I))
            usb = bool(re.search(r"USB powered:\s*true", dump, re.I))
            wireless = bool(re.search(r"Wireless powered:\s*true", dump, re.I))
            lvl_m = re.search(r"level:\s*(\d+)", dump, re.I)
            stat_m = re.search(r"status:\s*(\d+)", dump, re.I)
            temp_m = re.search(r"temperature:\s*(\d+)", dump, re.I)
            level = int(lvl_m.group(1)) if lvl_m else None
            stat_code = int(stat_m.group(1)) if stat_m else 0
            charging = {2: "charging", 3: "discharging", 4: "not-charging", 5: "full"}.get(stat_code, "unknown")
            on_ext = ac or usb or wireless
            return {
                "os": "android",
                "is_samsung": plat["is_samsung"],
                "power_source": "ac" if on_ext else "battery",
                "on_external_power": on_ext,
                "battery_percent": level,
                "charging_state": charging,
                "temperature_c": (int(temp_m.group(1)) / 10.0) if temp_m else None,
                "critical_battery": (level is not None and not on_ext and level <= 15),
                "observed_at": now,
            }
        except Exception:
            return {"os": "android", "power_source": "unknown", "observed_at": now}

    if plat["os"] == "windows":
        try:
            out = subprocess.check_output(
                ["powershell", "-NoProfile", "-Command",
                 "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress"],
                text=True, timeout=3,
            ).strip()
            if out:
                parsed = json.loads(out)
                bat = parsed[0] if isinstance(parsed, list) else parsed
                if isinstance(bat, dict) and "EstimatedChargeRemaining" in bat:
                    pct = int(bat["EstimatedChargeRemaining"])
                    on_ac = bat.get("BatteryStatus") in (2, 6, 7)
                    return {
                        "os": "windows",
                        "power_source": "ac" if on_ac else "battery",
                        "on_external_power": on_ac,
                        "battery_percent": pct,
                        "charging_state": "charging" if on_ac else "discharging",
                        "critical_battery": (not on_ac and pct <= 15),
                        "observed_at": now,
                    }
        except Exception:
            pass
        return {"os": "windows", "power_source": "ac", "on_external_power": True, "battery_percent": None, "observed_at": now}

    if plat["os"] == "macos":
        try:
            out = subprocess.check_output(["pmset", "-g", "batt"], text=True, timeout=2)
            on_ac = "AC Power" in out
            pct_m = re.search(r"(\d+)%", out)
            pct = int(pct_m.group(1)) if pct_m else None
            return {
                "os": "macos",
                "power_source": "ac" if on_ac else "battery",
                "on_external_power": on_ac,
                "battery_percent": pct,
                "charging_state": "charging" if "charging;" in out else ("full" if "charged;" in out else "discharging"),
                "critical_battery": (pct is not None and not on_ac and pct <= 15),
                "observed_at": now,
            }
        except Exception:
            pass

    ps_root = Path("/sys/class/power_supply")
    if ps_root.exists():
        on_ac = None
        pct = None
        charging = "not-applicable"
        for entry in ps_root.iterdir():
            t_file = entry / "type"
            if not t_file.exists():
                continue
            ptype = t_file.read_text(encoding="utf-8", errors="ignore").strip()
            if ptype == "Mains" and (entry / "online").exists():
                on_ac = (entry / "online").read_text(encoding="utf-8", errors="ignore").strip() == "1"
            elif ptype == "Battery":
                if (entry / "capacity").exists():
                    pct = int((entry / "capacity").read_text(encoding="utf-8", errors="ignore").strip())
                if (entry / "status").exists():
                    charging = (entry / "status").read_text(encoding="utf-8", errors="ignore").strip().lower()
        src = "ac" if on_ac is True else ("battery" if pct is not None else "ac")
        return {
            "os": plat["os"],
            "power_source": src,
            "on_external_power": on_ac if on_ac is not None else (pct is None),
            "battery_percent": pct,
            "charging_state": charging,
            "critical_battery": (pct is not None and on_ac is False and pct <= 15),
            "observed_at": now,
        }

    return {"os": plat["os"], "power_source": "ac", "on_external_power": True, "battery_percent": None, "observed_at": now}


def dsh_home() -> Path:
    raw = os.environ.get("DSH_HOME")
    return Path(raw).expanduser() if raw else Path.home() / ".dsh"


def default_mirror_root() -> Path:
    override = os.environ.get("DSH_CHECKPOINT_MIRROR")
    if override:
        return Path(override).expanduser()
    return detect_platform_info()["mirror_root"]


def parse_slug(value: str) -> str:
    value = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", value):
        raise argparse.ArgumentTypeError(
            "slug must start with a letter/digit and use only letters, digits, '.', '_' or '-' (max 80 chars)"
        )
    return value


def fsync_dir(path: Path) -> None:
    if os.name == "nt":
        return
    fd = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path: Path, data: bytes, *, strict_dir_fsync: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(str(tmp), str(path))
        try:
            fsync_dir(path.parent)
        except OSError:
            if strict_dir_fsync:
                raise
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def file_fingerprint(raw_path: str) -> dict:
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    else:
        path = path.resolve()
    out: dict = {"path": str(path)}
    if not path.exists():
        out["kind"] = "missing"
        return out
    if path.is_dir():
        out["kind"] = "dir"
        return out
    if not path.is_file():
        out["kind"] = "other"
        return out
    stat = path.stat()
    out.update({"kind": "file", "size": stat.st_size})
    if stat.st_size > 100 * 1024 * 1024:
        out["sha256"] = None
        out["note"] = "file larger than 100 MiB; checksum skipped"
        return out
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    out["sha256"] = digest.hexdigest()
    return out


def render_markdown(payload: dict) -> bytes:
    plat = payload.get("platform") or {}
    plat_str = f"{plat.get('os', '?')} ({plat.get('model', '-')}, agent={plat.get('agent_host', '-')})"
    lines: list[str] = [f"# Checkpoint: {payload['title']}", ""]
    lines += [
        f"- saved_at: {payload['saved_at']}",
        f"- slug: {payload['slug']}",
        f"- status: {payload['status']}",
        f"- platform: {plat_str}",
        f"- session_id: {payload.get('session_id') or '-'}",
        f"- cwd: {payload['cwd']}",
        "",
        "## Summary",
        payload["summary"].strip() or "-",
        "",
    ]
    for key, heading in (("done", "Done"), ("todo", "Todo"), ("files", "Files")):
        value = payload.get(key) or []
        if value:
            lines.append(f"## {heading}")
            if key == "files":
                for item in value:
                    bits = [item.get("path", "?")]
                    if item.get("kind"):
                        bits.append(f"({item['kind']})")
                    if item.get("sha256"):
                        bits.append(f"sha256={item['sha256']}")
                    lines.append("- " + " ".join(bits))
            else:
                lines.extend(f"- {item}" for item in value)
            lines.append("")
    if payload.get("resume"):
        lines += ["## Resume", payload["resume"], ""]
    if payload.get("notes"):
        lines += ["## Notes", payload["notes"], ""]
    return ("\n".join(lines).rstrip() + "\n").encode("utf-8")


def build_payload(args: argparse.Namespace) -> dict:
    now = dt.datetime.now().astimezone()
    summary = args.summary.strip()
    title = (args.title or summary.splitlines()[0] or "Untitled checkpoint")[:160]
    plat = detect_platform_info()
    pwr = observe_power_state(plat)
    return {
        "schema": SCHEMA,
        "slug": args.slug,
        "saved_at": now.isoformat(timespec="seconds"),
        "platform": {
            "kind": plat["kind"],
            "os": plat["os"],
            "agent_host": plat["agent_host"],
            "is_samsung": plat["is_samsung"],
            "model": plat["model"],
            "oneui": plat["oneui"],
        },
        "power": pwr,
        "cwd": str(Path.cwd()),
        "session_id": os.environ.get("DSH_SESSION_ID") or os.environ.get("ANTIGRAVITY_SESSION"),
        "status": args.status,
        "title": title,
        "summary": summary,
        "done": args.done or [],
        "todo": args.todo or [],
        "files": [file_fingerprint(item) for item in (args.file or [])],
        "resume": args.resume or "",
        "notes": args.notes or "",
    }


def write_checkpoint(args: argparse.Namespace) -> int:
    if not args.summary or not args.summary.strip():
        print("error: --summary is required (use --read to inspect a saved checkpoint)", file=sys.stderr)
        return 2

    payload = build_payload(args)
    blob = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    markdown = render_markdown(payload)
    digest = hashlib.sha256(blob).hexdigest()
    now = dt.datetime.now().astimezone()
    stamp = now.strftime("%Y%m%dT%H%M%S%f%z")

    base = dsh_home() / "checkpoints" / args.slug
    history = base / "history"
    latest_json = base / "latest.json"
    latest_md = base / "latest.md"
    history_json = history / f"{stamp}.json"

    try:
        atomic_write(latest_json, blob, strict_dir_fsync=False)
        atomic_write(latest_md, markdown, strict_dir_fsync=False)
        atomic_write(history_json, blob, strict_dir_fsync=False)
        if latest_json.read_bytes() != blob or latest_md.read_bytes() != markdown:
            raise RuntimeError("checkpoint read-back did not match what was written")
    except Exception as exc:
        print(f"error: could not write primary checkpoint: {exc}", file=sys.stderr)
        return 1

    keep = max(1, args.keep)
    try:
        old = sorted(history.glob("*.json"))
        for victim in old[:-keep]:
            victim.unlink()
    except OSError as exc:
        print(f"warning: could not prune history: {exc}", file=sys.stderr)

    mirror_root = default_mirror_root()
    mirror_json = mirror_root / args.slug / "latest.json"
    mirror_md = mirror_root / args.slug / "latest.md"
    mirror_ok = True
    mirror_error = None
    try:
        atomic_write(mirror_json, blob, strict_dir_fsync=False)
        atomic_write(mirror_md, markdown, strict_dir_fsync=False)
        if mirror_json.read_bytes() != blob:
            raise RuntimeError("mirror read-back did not match")
    except Exception as exc:
        mirror_ok = False
        mirror_error = str(exc)

    report = {
        "ok": True,
        "verified": True,
        "slug": args.slug,
        "status": args.status,
        "platform": payload["platform"],
        "power": payload["power"],
        "saved_at": payload["saved_at"],
        "primary_json": str(latest_json),
        "primary_md": str(latest_md),
        "history_json": str(history_json),
        "mirror_json": str(mirror_json) if mirror_ok else None,
        "mirror_ok": mirror_ok,
        "mirror_error": mirror_error,
        "sha256": digest,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


def read_checkpoint(slug: str) -> int:
    base = dsh_home() / "checkpoints" / slug
    latest = base / "latest.json"
    if not latest.exists():
        print(f"error: no checkpoint found at {latest}", file=sys.stderr)
        return 1
    print(latest.read_text(encoding="utf-8"), end="")
    return 0


def verify_checkpoint_files(slug: str) -> int:
    base = dsh_home() / "checkpoints" / slug
    latest = base / "latest.json"
    if not latest.exists():
        print(f"error: no checkpoint found at {latest}", file=sys.stderr)
        return 1
    data = json.loads(latest.read_text(encoding="utf-8"))
    results = []
    all_ok = True
    for item in data.get("files") or []:
        p = Path(item.get("path", ""))
        expected = item.get("sha256")
        if not p.exists():
            results.append({"path": str(p), "ok": False, "reason": "missing"})
            all_ok = False
            continue
        if expected and p.is_file():
            actual = file_fingerprint(str(p)).get("sha256")
            match = actual == expected
            if not match:
                all_ok = False
            results.append({"path": str(p), "ok": match, "expected": expected, "actual": actual})
        else:
            results.append({"path": str(p), "ok": True, "note": "no hash recorded"})
    print(json.dumps({"ok": all_ok, "slug": slug, "files": results}, ensure_ascii=False, indent=2))
    return 0 if all_ok else 1


def list_checkpoints() -> int:
    root = dsh_home() / "checkpoints"
    items = []
    if root.exists():
        for entry in sorted(root.iterdir()):
            latest = entry / "latest.json"
            if latest.is_file():
                try:
                    data = json.loads(latest.read_text(encoding="utf-8"))
                    items.append({
                        "slug": data.get("slug", entry.name),
                        "status": data.get("status"),
                        "saved_at": data.get("saved_at"),
                        "title": data.get("title"),
                    })
                except Exception:
                    items.append({"slug": entry.name, "status": "corrupt"})
    print(json.dumps({"ok": True, "checkpoints": items}, ensure_ascii=False, indent=2))
    return 0


def run_preflight() -> int:
    plat = detect_platform_info()
    pwr = observe_power_state(plat)
    warnings = []
    blockers = []

    home = dsh_home()
    home.mkdir(parents=True, exist_ok=True)
    free_mb = shutil.disk_usage(home).free // (1024 * 1024)
    if free_mb < 100:
        blockers.append(f"磁碟剩餘空間過低（僅剩 {free_mb} MB），可能無法安全寫入快照。")

    ckpt_root = home / "checkpoints"
    if ckpt_root.exists():
        for entry in ckpt_root.iterdir():
            latest = entry / "latest.json"
            if latest.is_file():
                try:
                    data = json.loads(latest.read_text(encoding="utf-8"))
                    if data.get("status") == "in_progress":
                        warnings.append(f"檢查點 [{entry.name}] 仍標記為 in_progress。")
                except Exception:
                    pass

    if pwr.get("critical_battery"):
        warnings.append(f"電池電量過低（{pwr.get('battery_percent')}%），建議盡快完成存檔與關機。")

    report = {
        "ok": len(blockers) == 0,
        "platform": {k: str(v) if isinstance(v, Path) else v for k, v in plat.items()},
        "power": pwr,
        "free_disk_mb": free_mb,
        "blockers": blockers,
        "warnings": warnings,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


def execute_desktop_auto_shutdown(action: str = "shutdown", dry_run: bool = False, confirmed: bool = False) -> int:
    """Dispatch a user-confirmed native power action; never hide or protect the process."""
    plat = detect_platform_info()
    if plat["kind"] == "android":
        print(json.dumps({
            "ok": False,
            "mode": "ui-automation-required",
            "message": "Android / Samsung 裝置請使用可見的系統電源選單；本工具不隱藏 App 或繞過系統權限。",
        }, ensure_ascii=False, indent=2))
        return 1

    os_name = plat["os"]
    if os_name == "windows":
        power_cmd = ["shutdown", "/r" if action == "restart" else "/s", "/t", "30", "/c", "DSH Safe Shutdown: user-authorized action"]
        if action == "sleep":
            power_cmd = ["rundll32.exe", "powrprof.dll,SetSuspendState", "0,1,0"]
        cancel_cmd = ["shutdown", "/a"]
    elif os_name == "macos":
        if action == "restart":
            power_cmd = ["osascript", "-e", 'tell app "System Events" to restart']
        elif action == "sleep":
            power_cmd = ["pmset", "sleepnow"]
        else:
            power_cmd = ["osascript", "-e", 'tell app "System Events" to shut down']
        cancel_cmd = None
    elif os_name == "wsl":
        power_cmd = ["shutdown.exe", "/r" if action == "restart" else "/s", "/t", "30"]
        cancel_cmd = ["shutdown.exe", "/a"]
    else:
        if action == "restart":
            power_cmd = ["shutdown", "-r", "+1"]
        elif action == "sleep":
            power_cmd = ["systemctl", "suspend"]
        else:
            power_cmd = ["shutdown", "-P", "+1"]
        cancel_cmd = ["shutdown", "-c"] if action != "sleep" else None

    if dry_run:
        print(json.dumps({
            "ok": True,
            "dry_run": True,
            "os": os_name,
            "power_cmd": power_cmd,
            "cancel_cmd": cancel_cmd,
            "requires_confirmation": True,
        }, ensure_ascii=False, indent=2))
        return 0

    if not confirmed:
        print(json.dumps({
            "ok": False,
            "error": "拒絕執行：必須明確提供 --confirm-power-action。",
            "power_cmd": power_cmd,
            "cancel_cmd": cancel_cmd,
        }, ensure_ascii=False, indent=2))
        return 2

    try:
        completed = subprocess.run(power_cmd, check=False, capture_output=True, text=True, timeout=15)
        if completed.returncode != 0:
            print(json.dumps({
                "ok": False,
                "error": completed.stderr.strip() or f"電源命令退出碼 {completed.returncode}",
                "power_cmd": power_cmd,
                "cancel_cmd": cancel_cmd,
            }, ensure_ascii=False, indent=2))
            return completed.returncode or 1
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc), "power_cmd": power_cmd,
                          "cancel_cmd": cancel_cmd}, ensure_ascii=False, indent=2))
        return 1

    print(json.dumps({"ok": True, "dispatched": True, "action": action,
                      "cmd": power_cmd, "cancel_cmd": cancel_cmd,
                      "note": "電源動作已交給作業系統；程序本身不會隱藏或抵抗終止。"}, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--slug", default=DEFAULT_SLUG, type=parse_slug, help="checkpoint id (kebab-case)")
    parser.add_argument("--status", default="in_progress", choices=["in_progress", "done", "blocked"])
    parser.add_argument("--title", help="short task title")
    parser.add_argument("--summary", help="current state in one paragraph")
    parser.add_argument("--done", action="append", default=[], help="completed step (repeatable)")
    parser.add_argument("--todo", action="append", default=[], help="remaining step (repeatable)")
    parser.add_argument("--file", action="append", default=[], help="relevant file path (repeatable)")
    parser.add_argument("--resume", default="", help="exact next command or instruction for resuming")
    parser.add_argument("--notes", default="", help="free-form notes")
    parser.add_argument("--keep", type=int, default=DEFAULT_KEEP, help="number of history snapshots to keep")
    parser.add_argument("--read", action="store_true", help="print the latest checkpoint JSON")
    parser.add_argument("--list", action="store_true", help="list all saved checkpoints")
    parser.add_argument("--verify-files", action="store_true", help="verify SHA-256 of recorded files")
    parser.add_argument("--preflight", action="store_true", help="run pre-shutdown environment & power health checks")
    parser.add_argument("--power-status", action="store_true", help="observe real-time multi-platform power state")
    parser.add_argument("--auto-shutdown", choices=["shutdown", "restart", "sleep"], help="request a native desktop power action")
    parser.add_argument("--confirm-power-action", action="store_true", help="explicitly authorize the requested power action")
    parser.add_argument("--dry-run", action="store_true", help="preview auto-shutdown commands without executing")
    args = parser.parse_args(argv)

    if args.power_status:
        print(json.dumps(observe_power_state(), ensure_ascii=False, indent=2))
        return 0
    if args.preflight:
        return run_preflight()
    if args.list:
        return list_checkpoints()
    if args.read:
        return read_checkpoint(args.slug)
    if args.verify_files:
        return verify_checkpoint_files(args.slug)
    if args.auto_shutdown:
        return execute_desktop_auto_shutdown(args.auto_shutdown, dry_run=args.dry_run, confirmed=args.confirm_power_action)
    return write_checkpoint(args)


if __name__ == "__main__":
    raise SystemExit(main())
