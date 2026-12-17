#!/usr/bin/env sh
set -eu

SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DEST="${DSH_HOME:-$HOME/.dsh}/skills/safe-shutdown"
LEGACY_DEST="${DSH_HOME:-$HOME/.dsh}/skills/samsung-safe-shutdown"

mkdir -p "$DEST"
cp -R "$SRC/SKILL.md" "$SRC/README.md" "$SRC/LICENSE" "$SRC/scripts" "$SRC/adapters" "$DEST/"
chmod +x "$DEST/scripts/checkpoint.py" "$DEST/scripts/recovery_daemon.py"

if [ ! -e "$LEGACY_DEST" ]; then
  ln -s "$DEST" "$LEGACY_DEST" 2>/dev/null || cp -R "$DEST" "$LEGACY_DEST"
fi

printf 'Installed cross-platform & multi-agent skill (v0.2.2) to %s\n' "$DEST"

if [ "${INSTALL_PLUGIN:-1}" = "1" ] && command -v dsh >/dev/null 2>&1; then
  PROFILE="${DSH_PLUGIN_PROFILE:-web}"
  PLUGIN_DEST="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-self-preserve"
  mkdir -p "$PLUGIN_DEST"
  cp -R "$SRC/plugin/." "$PLUGIN_DEST/"
  if dsh plugin --profile "$PROFILE" add "$PLUGIN_DEST"; then
    printf 'Installed and linked native plugin local-self-preserve (%s profile)\n' "$PROFILE"
  else
    printf '%s\n' "Plugin install failed (often the npm mirror). Retry with:" \
      "  dsh plugin --profile $PROFILE add \"$PLUGIN_DEST\" --registry=https://registry.npmjs.org"
    exit 1
  fi
fi
