# Collector dashboard

Fleet Hub serves the [Rift Delta page](https://coding.tailbc92d.ts.net/rift-delta).
The package contains a standalone page, a registration and a short-lived command.
It needs no separate HTTP server or Tailscale port.

## Deploy

Install a Fleet Hub release with hosted application support first.
Run `ops/collector-dashboard/deploy.sh coding` from the Mac.
The script registers the four collector instances, the five-minute index and
the daily pre-registration counter with Fleet Hub. It installs missing unit
files, adopts existing definitions and preserves local overrides and enabled
states. Only the Hub restarts. On a new machine, provision the collector
environment and enable the collection target as described in the collector
guide before enabling the desired instances and schedules in Services.

Open [Services](https://coding.tailbc92d.ts.net/services?project=rift-delta)
for instance metrics, searchable logs, run history and lifecycle controls.
Edit app.json to change the registered platforms. Removing an instance
from the registry does not stop the underlying collector.

Fleet calls `run snapshot` every minute. It stores the latest report in its local
database. The dashboard reads that snapshot through the sandbox bridge.
The key form sends the new key on stdin to `run key`. Riot can take
minutes to activate a new key, so the open page repeats the check for up to five
minutes. Only a successful key change restarts collectors. The existing five-minute timer calls `run index`.

The command reads collector state under `~/work/rift-delta`. It reuses the
existing index, key fingerprint and rate counters in `~/.local/state/fleet-hub`.
Check `journalctl --user -u fleet-hub.service` if a report expires.

## Test locally

The key tests use a mock Riot server and a fake service runner.

```sh
(cd web && bun install --frozen-lockfile && bun run check)
go test -race ./...
go vet ./...
```
