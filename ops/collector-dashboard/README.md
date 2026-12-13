# Collector dashboard

The dashboard serves the collector flow, regional counts, and Riot key form.
It publishes a Fleet Hub report every 30 seconds. The web app talks directly
to its own Go server. Fleet receives aggregate counts and alerts.

## Deploy on the Coding VM

1. Set the owner login in `FLEET_HUB_LOGIN` and the hub origin in
   `FLEET_HUB_ORIGIN` in the existing private `~/.config/fleet/hub.env`.
2. Run `ops/collector-dashboard/deploy.sh coding` from the Mac.
3. On the first deployment, run the following command on the VM.

   ```sh
   sudo tailscale serve --bg --https=8798 http://127.0.0.1:8798
   ```

Open [Rift Delta](https://coding.tailbc92d.ts.net/rift-delta) in Fleet.
Check `systemctl --user status rift-delta-dashboard.service` if the report expires.

The service reads the collectors under `~/work/rift-delta`. It reuses the
existing key record, counters, and index in `~/.local/state/fleet-hub`.
The existing `fleet-hub-index.timer` runs this binary with `index` every
five minutes. Deploy this service before upgrading Fleet to the hook version.

## Test locally

Run these commands from this directory. The key rotation test uses a mock
Riot server, a temporary environment file, and a fake service runner.

```sh
(cd web && bun install --frozen-lockfile && bun run check)
go test -race ./...
go vet ./...
```
