#!/usr/bin/env sh
set -eu

SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DEST="${DSH_HOME:-$HOME/.dsh}/skills/samsung-safe-shutdown"

mkdir -p "$DEST"
cp -R "$SRC/SKILL.md" "$SRC/README.md" "$SRC/LICENSE" "$SRC/scripts" "$DEST/"
chmod +x "$DEST/scripts/checkpoint.py"

printf 'Installed skill to %s\n' "$DEST"
