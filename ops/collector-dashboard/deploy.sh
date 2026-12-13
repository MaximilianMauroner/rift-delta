#!/usr/bin/env bash
# Install an application package. Fleet Hub owns the HTTP listener and refresh schedule.
set -euo pipefail
cd "$(dirname "$0")"
host="${1:-coding}"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
(cd web && bun install --frozen-lockfile && bun run check)
go test ./...
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$build/run" .
ssh "$host" 'set -eu; umask 077; mkdir -p ~/.local/state/fleet-hub/apps/.rift-delta-new ~/.config/systemd/user'
scp -q "$build/run" app.json web/dist/index.html "$host:.local/state/fleet-hub/apps/.rift-delta-new/"
scp -q fleet-hub-index.{service,timer} "$host:.config/systemd/user/"
ssh "$host" 'set -eu
  cd ~/.local/state/fleet-hub/apps
  chmod 700 .rift-delta-new/run
  if test -d rift-delta; then mv rift-delta ".rift-delta-$(date +%s)"; fi
  mv .rift-delta-new rift-delta
  systemctl --user daemon-reload
  systemctl --user enable --now fleet-hub-index.timer
  systemctl --user restart fleet-hub.service
  curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:8790/healthz'
