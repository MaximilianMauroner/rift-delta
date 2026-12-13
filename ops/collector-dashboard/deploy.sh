#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
host="${1:-coding}"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
(cd web && bun install --frozen-lockfile && bun run check)
go test ./...
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$build/dashboard" .
ssh "$host" 'test -f ~/.config/fleet/hub.env && mkdir -p ~/.local/share/rift-delta ~/.config/systemd/user'
scp -q "$build/dashboard" "$host:.local/share/rift-delta/dashboard.new"
scp -q rift-delta-dashboard.service fleet-hub-index.{service,timer} "$host:.config/systemd/user/"
ssh "$host" 'set -e
  mv ~/.local/share/rift-delta/dashboard.new ~/.local/share/rift-delta/dashboard
  systemctl --user daemon-reload
  systemctl --user enable --now fleet-hub-index.timer
  systemctl --user start fleet-hub-index.service
  systemctl --user enable rift-delta-dashboard.service
  systemctl --user restart rift-delta-dashboard.service
  curl -fsS --retry 5 --retry-connrefused http://127.0.0.1:8798/healthz'
