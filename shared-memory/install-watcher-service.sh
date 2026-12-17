#!/usr/bin/env bash
# N37: install the aiwb-memory snapshot watcher as a systemd user service. Idempotent — safe to re-run.
# The watcher commits every memory-file change to git so a clobber (by any tool/model) stays recoverable.
# Runs independently of the gateway's per-turn workers, so it watches the files once and survives restarts.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "node not found on PATH; cannot install the watcher service." >&2
  exit 1
fi
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/aiwb-memory-snapshot.service"
mkdir -p "$UNIT_DIR"

cat > "$UNIT" <<EOF
[Unit]
Description=aiwb memory snapshot watcher (N37) - commits memory changes to git for recoverability
After=openclaw-gateway.service

[Service]
Type=simple
ExecStart=$NODE $DIR/memory-snapshot-watch-main.js
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now aiwb-memory-snapshot.service
echo "aiwb-memory-snapshot.service installed and started ($NODE $DIR/memory-snapshot-watch-main.js)."
