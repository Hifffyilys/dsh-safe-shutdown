#!/usr/bin/env python3
"""Atomic, resume-friendly checkpoints for DSH tasks.

The script writes JSON and Markdown state to two places:
  * $DSH_HOME/checkpoints/<slug>/  (primary, with history)
  * /sdcard/Download/DSH-Go/checkpoints/<slug>/  (phone-storage mirror)

Every write uses temp-file + fsync + os.replace, then verifies the
written bytes before reporting success. Run with --read to inspect the
latest checkpoint for a slug.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

SCHEMA = 1
MIRROR_ROOT = Path("/sdcard/Download/DSH-Go/checkpoints")
DEFAULT_SLUG = "default"
DEFAULT_KEEP = 50


def dsh_home() -> Path:
    raw = os.environ.get("DSH_HOME")
    return Path(raw).expanduser() if raw else Path.home() / ".dsh"


def parse_slug(value: str) -> str:
    value = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", value):
        raise argparse.ArgumentTypeError(
            "slug must start with a letter/digit and use only letters, digits, '.', '_' or '-' (max 80 chars)"
        )
    return value


def fsync_dir(path: Path) -> None:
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
    lines: list[str] = [f"# Checkpoint: {payload['title']}", ""]
    lines += [
        f"- saved_at: {payload['saved_at']}",
        f"- slug: {payload['slug']}",
        f"- status: {payload['status']}",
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
    return {
        "schema": SCHEMA,
        "slug": args.slug,
        "saved_at": now.isoformat(timespec="seconds"),
        "cwd": str(Path.cwd()),
        "session_id": os.environ.get("DSH_SESSION_ID"),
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
        atomic_write(latest_json, blob)
        atomic_write(latest_md, markdown)
        atomic_write(history_json, blob)
        # Read-back verification of the primary copy.
        if latest_json.read_bytes() != blob or latest_md.read_bytes() != markdown:
            raise RuntimeError("checkpoint read-back did not match what was written")
    except Exception as exc:  # noqa: BLE001 - report the failure without losing the old checkpoint
        print(f"error: could not write primary checkpoint: {exc}", file=sys.stderr)
        return 1

    # Keep a bounded history, newest files last.
    keep = max(1, args.keep)
    try:
        old = sorted(history.glob("*.json"))
        for victim in old[:-keep]:
            victim.unlink()
    except OSError as exc:
        print(f"warning: could not prune history: {exc}", file=sys.stderr)

    mirror_json = MIRROR_ROOT / args.slug / "latest.json"
    mirror_md = MIRROR_ROOT / args.slug / "latest.md"
    mirror_ok = True
    mirror_error = None
    try:
        atomic_write(mirror_json, blob, strict_dir_fsync=False)
        atomic_write(mirror_md, markdown, strict_dir_fsync=False)
        if mirror_json.read_bytes() != blob:
            raise RuntimeError("mirror read-back did not match")
    except Exception as exc:  # noqa: BLE001 - phone storage may be unavailable
        mirror_ok = False
        mirror_error = str(exc)

    report = {
        "ok": True,
        "verified": True,
        "slug": args.slug,
        "status": args.status,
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
    parser.add_argument("--read", action="store_true", help="print the latest checkpoint JSON instead of writing")
    args = parser.parse_args(argv)

    if args.read:
        return read_checkpoint(args.slug)
    return write_checkpoint(args)


if __name__ == "__main__":
    raise SystemExit(main())
