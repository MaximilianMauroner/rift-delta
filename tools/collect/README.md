# Stratified ranked solo-queue collector

`collector.py` collects ranked solo-queue (queue 420) matches and timelines from one Riot platform for all tiers, Iron through Challenger. It runs continuously, stays inside development-key rate limits, and moves finished archives to an offload host. To cover several platforms, run one collector per platform. `sampling.ROUTING_BY_PLATFORM` lists the 15 supported platforms.

Live collection uses the Riot API. Run it only with authorization for that platform.

## Sampling design

- **Strata.** There are 31 strata: each division of Iron through Diamond (28) and Master, Grandmaster and Challenger (3). The allocation `equal_tier_v1` gives each tier an equal share of forward matches and splits that share equally across divisions. Low-population tiers are oversampled relative to the ladder. Use the archived league pages to reweight by population.
- **Seeds.** To enroll seeds, the collector picks the stratum that is furthest below its share of expected forward matches. Expected matches use the unique matches each seed found so far, so strata whose players share games (for example Challenger) get more seeds. For a division, it fetches one `entries/RANKED_SOLO_5x5/{tier}/{division}?page=N` page. For apex tiers, it fetches the full league and reuses it for `COLLECT_APEX_REFRESH_HOURS`. Seeds are a uniform sample of active entries. In a division, pages double and then bisect until the last page is known (`probe_page_N`). After that, pages are uniform (`uniform_page_N`).
- **No lookahead.** Each league response is archived as a `riot-rank-poll-v1` object before it seeds anything. Its `receivedAt` is the seed snapshot time. A forward window holds only games with `gameCreation` after the snapshot. The collector checks it again after the window closes, so games still in progress are included.
- **Retrospective window.** To get data before the first forward windows close, each new seed can also list up to `COLLECT_RETRO_PER_SEED` games from the 24 hours before the snapshot. These games have the `retrospective_stratified` regime. The snapshot rank can include their result, so exclude them from any analysis that conditions on rank. Forward work always runs first; retrospective games use spare request budget. Set `COLLECT_RETRO_PER_SEED=0` to turn this off.
- **Dedupe.** A match is fetched once. `seen_matches.txt` holds every archived ID. A match found by several seeds keeps all attributions. The archive row names the first forward attribution whose window contains the game, and the others go in `alsoDiscoveredBy`. A seed that finds an already archived match adds a `rediscovery` row.

## Output

Under `COLLECT_OUT_ROOT`:

| Path | Contents |
| --- | --- |
| `matches/<matchId>.json.gz` | `{schemaVersion: "riot-match-timeline-v1", match, timeline}`. Immutable. A retried write is byte-identical. |
| `rank-polls/rank-poll-<PLATFORM>-<utc>-<sha12>.json.gz` | `riot-rank-poll-v1` with one page. Apex pages hold the raw `LeagueListDTO`. Division pages hold the raw `LeagueEntryDTO[]` plus `division` and `page`. |
| `samples/samples-<PLATFORM>-<yyyymmdd>.jsonl` | One `riot-match-sample-v1` row for each archived match (`kind: "archive"`) or later rediscovery: regime, stratum, tier, division, seed PUUID, rank-poll file, snapshot time, window, and `gameCreation`. |
| `static/items-<version>.json` | Data Dragon item shapes. |
| `lobby-ranks/lobby-ranks-<PLATFORM>-<yyyymmdd>.jsonl` | One `riot-lobby-rank-v1` row per player of each archived match: Ranked Solo/Duo `entry` (null if unranked), `asOf`, `lagMs` after game end, and `source` (`ladder`, `cache` or `lookup`). See below. |
| `seen_matches.txt`, `state.json` | Dedupe index and resumable state: strata counters, active seeds, queued matches. |

Match and rank-poll archives move to `COLLECT_OFFLOAD_HOST:COLLECT_OFFLOAD_PATH`. Samples, static files, `state.json` and `seen_matches.txt` are copied there.

## Lobby ranks

`lobby_ranks.py` records the rank of all ten players of each new match, so rank cells can describe the lobby instead of only the seed. A player is answered from a league page the collector already fetched, then from a lookup made within 24 hours of the game, then by `league/v4/entries/by-puuid` on the platform host. Lookups run on a background thread with their own pacer for the platform host (80 per 124 s, leaving room for league pages), so match collection on the regional host keeps its pace. A lookup still queued 26 hours after the game ended is dropped and counted (`COLLECT_LOBBY_RANK_MAX_LAG_HOURS`). Ranks are read after the game, not before it, and cannot be backfilled; filter on `lagMs` for analyses that need rank close to game time. Set `COLLECT_LOBBY_RANKS=0` to turn this off. Counters are in `state.json` under `lobbyRanks.stats` and in `--summary`.

## Use the labels offline

`pnpm champions:build` and `pnpm analytics:game-state` read `samples/` beside or inside the archive path (or `--samples <dir>`). Both report the regime and tier mix of the matches they keep. Matches without a label count as `unknown`. Add `--exclude-regime retrospective_stratified` for any analysis that conditions on rank.

## Limits and failures

- Each routing host (for example `na1` and `americas`) has its own request budget: 18 per second and 92 per 124 seconds. HTTP 429 blocks that host for `Retry-After`. 5xx and network errors back off and retry.
- Platforms on the same routing value share its budget. NA1, BR1, LA1 and LA2 all fetch matches from `americas`. With `COLLECT_SHARED_DIR` set, every collector paces its routing host through one locked file in that directory, and a 429 blocks all of them. Collectors that run at the same time must use the same directory. Adding a platform therefore slows the other platforms on its routing value. It does not add match budget.
- HTTP 401, or HTTP 403 on 3 different resources in a row, means the key expired. The collector saves state, offloads, and sends one Discord alert for each key (config: `~/.config/claude-usage-alert/config.json`, or `DISCORD_ALERT_CONFIG`). With `COLLECT_SHARED_DIR` set, only the first collector to pause sends it. Then the process exits 0. A single 403 skips that request and logs its URL and Riot's response as `[WARN]`. After a key update, run `systemctl --user restart rift-delta-collect.target`, then `python3 tools/soloq/status.py`. The status shows `OK, running on the current key` for each healthy collector.
- If staging would exceed `COLLECT_MAX_DISK_BYTES` after an offload attempt, the collector pauses with a Discord alert.

## Commands

Run the offline tests:

```sh
python3 -B -m unittest discover -s tools/collect
```

Run a capped smoke collection into a scratch directory, with no offload:

```sh
COLLECT_ENV_FILE=/home/codex/work/rift-delta/.env COLLECT_OUT_ROOT="${TMPDIR:-/tmp}/agent-scratch/rift-delta/na-smoke" \
COLLECT_SEEDS_PER_PAGE=1 COLLECT_RETRO_PER_SEED=1 \
python3 -B tools/collect/collector.py --platform NA1 --no-offload --max-matches 30 --max-requests 400
```

Print a summary of matches by tier and regime, requests, and errors:

```sh
COLLECT_OUT_ROOT=/home/codex/work/rift-delta/data/raw/riot-archive-na1 python3 -B tools/collect/collector.py --summary
```

Install the service template ([unit file](../../ops/systemd/rift-delta-collect@.service)) and the target that groups its instances ([target](../../ops/systemd/rift-delta-collect.target)). The instance name is the lowercase platform. Each instance runs the copy in the main checkout, writes to `data/raw/riot-archive-<platform>`, and offloads to `/mnt/disk3/rift-delta/riot-archive-<platform>`:

```sh
cp ops/systemd/rift-delta-collect@.service ops/systemd/rift-delta-collect.target ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable rift-delta-collect.target rift-delta-collect@na1.service
systemctl --user start rift-delta-collect.target
journalctl --user -u rift-delta-collect@na1.service -f
```

Enable every supported platform, then start them:

```sh
for p in na1 br1 la1 la2 euw1 eun1 tr1 ru me1 kr jp1 oc1 sg2 tw2 vn2; do
  systemctl --user enable "rift-delta-collect@$p.service"
done
systemctl --user start rift-delta-collect.target
```

Other operations:

```sh
systemctl --user stop rift-delta-collect@na1.service      # stop one platform cleanly; state is saved
systemctl --user stop rift-delta-collect.target           # stop every platform
systemctl --user restart rift-delta-collect.target        # resume every enabled platform after a key update
python3 -B tools/collect/collector.py --offload-now        # with the service environment set
python3 -B tools/collect/collector.py --dry-run-discord    # print a redacted alert
```

The routing value comes from the platform.

## Status page

`status-page.py` writes a static page about the collectors to `~/.local/state/rift-delta-status/index.html`. **Unique games** counts distinct match IDs in the EUW1 backfill and regional `seen_matches.txt` files. The flow and hourly rates cover the regional collectors because the backfill has no tier samples. Choose **1h**, **24h**, or **All time** to see how many games each collector archived by tier. Select a region to isolate its contribution. Dot speed always reflects games archived in the last five minutes. Idle paths stop moving. Total accounts counts distinct players in the lobby ranks.

Collector details show the last 24 hours, the request budget, and any reason a collector is idle. `COLLECT_MAX_ACTIVE_SEEDS` limits how many players a collector follows at once. Each player adds future match checks. When the collector reaches the cap it stops enrolling players until a slot opens. Riot request limits still apply. Each run appends counters to `history.jsonl` in the same directory. Request rates use a baseline at least five minutes old.

[`rift-delta-status-page.timer`](../../ops/systemd/rift-delta-status-page.timer) runs the generator hourly. Visible tabs also request a snapshot every 30 seconds and on return. The generator indexes new archive rows in a private, rebuildable SQLite cache under `~/.cache/rift-delta-status/`. [`rift-delta-status-http.service`](../../ops/systemd/rift-delta-status-http.service) serves the directory with `busybox httpd` on `127.0.0.1:8797` (about 1.5 MB resident). Install both and publish the page to the tailnet only:

```sh
cp ops/systemd/rift-delta-status-page.service ops/systemd/rift-delta-status-page.timer ops/systemd/rift-delta-status-http.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now rift-delta-status-http.service rift-delta-status-page.timer
systemctl --user start rift-delta-status-page.service
tailscale serve --bg --https=8797 http://127.0.0.1:8797
```

The page has a form for a new Riot key. It posts to [`status-cgi/key`](status-cgi/key), which checks the key with one Riot request, writes `RIOT_API_KEY` to `.env` (mode 600), restarts `rift-delta-collect.target`, and records the save time in `key.json` to estimate when a development key expires. The endpoint accepts JSON only, from `STATUS_ALLOWED_ORIGIN`, sent by `STATUS_OWNER_LOGIN` (the `Tailscale-User-Login` header that `tailscale serve` sets). Put both values in `~/.config/rift-delta-status.env`. Without them, the form answers 503. Keep the loopback port private. The endpoint trusts local processes to supply the identity header.
