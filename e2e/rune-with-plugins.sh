#!/bin/sh
set -eu
BIN="${OPENCODE_DESKTOP_BIN:-/Applications/OpenCode.app/Contents/MacOS/OpenCode}"
if [ -n "${OPENCODE_DRIVE_PLUGIN_DIR:-}" ]; then
  exec "$BIN" --plugin-dir "$OPENCODE_DRIVE_PLUGIN_DIR" "$@"
fi
exec "$BIN" "$@"
