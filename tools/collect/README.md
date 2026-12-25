# Stratified ranked solo-queue collector

`collector.py` collects ranked solo-queue (queue 420) matches and timelines from one Riot platform for all tiers, Iron through Challenger. It runs continuously, paces requests using Riot’s advertised limits, and moves finished archives to an offload host. To cover several platforms, run one collector per platform. `sampling.ROUTING_BY_PLATFORM` lists the 15 supported platforms.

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
| `seen_matches.txt`, `state.sqlite3` | Dedupe index and local checkpoint with counters, active seeds and queued matches. |
| `state.json` | Portable snapshot on startup, every 15 minutes, before offload and on clean shutdown. Use `--summary` for current checkpoint data. |

The collector imports a legacy JSON snapshot when no SQLite checkpoint exists. Keep the database and its WAL together. Run manual offload only with the collector stopped. Periodic transfers run one at a time in the background.

Match and rank-poll archives move to `COLLECT_OFFLOAD_HOST:COLLECT_OFFLOAD_PATH`. Samples, static files, `state.json` and `seen_matches.txt` are copied there.

## Review refresh

The optional local path adds archived matches to a [versioned review store](../../docs/soloq/pipeline-refresh.md) with the current Coach weights. It preserves the sampling queues and routing limits. A pooled connection retry also waits for a new request slot. With both review directory settings unset, the collector writes its usual archives without a builder.

Use three separate, private locations on a Unix host.

1. Keep the collector's existing checkpoint, samples and staging files in `COLLECT_OUT_ROOT`. Each platform needs its own staging directory. It must be outside the lake's input globs.
2. Set `COLLECT_REVIEW_DATA_DIR` to an **existing absolute directory** containing a complete retained source tree, including `raw/ddragon`, existing matches and any historical lobby ranks. Use a copy when experimenting. Multiple regions may contribute to this tree. If staging previously doubled as a lake source such as `raw/riot-archive-na1`, first preserve its historical inputs in the retained tree and use separate staging. Keep historical rank observations in the same source order. The collector snapshots new, append-only rank files into `raw/review-<PLATFORM>/lobby-ranks/` under the lobby lock. Do not have a second writer edit those snapshots.
3. Set `COLLECT_REVIEW_ROOT` to a separate absolute directory for generations. Its parent must exist. Use the same root for all collectors contributing to one review dataset. Point `COLLECT_REVIEW_BUILDER` at the native `rift-ml-lake` binary or put it on `PATH`. Bootstrap the existing retained tree with the builder before relying on new arrivals. It applies the normal eligibility cutoff and evaluation exclusions.

Before enrolling a seed in review mode, the collector syncs the archived ladder poll and its directory. It compresses each match once and offers those bytes to a speculative parser over a bounded pipe. Before publication it records a recovery entry in `review-outbox.sqlite3`, writes a pending hard link or copy under `DATA/.review-pending/<PLATFORM>/`, and checkpoints the archive, samples, seen IDs and collector state. Only after durable sync does it admit the batch to `DATA/derived/soloq/mirror/<PLATFORM>/matches/` and finish the stream. The builder checks the archives against the complete retained inventory. A full pipe, large record or stopped stream falls back to reading the retained files. The builder receives an allowlist of runtime variables and the optional existing `RIFT_ML_MAX_CREATION_MS` setting. It never needs a provider key.

For each lobby-rank snapshot, the collector first verifies that the retained bytes are an exact prefix of the current log. It remembers both file identities only after the directory sync. Subsequent checkpoints in the same process skip unmodified pairs. A restart or a change to either file triggers another comparison. Keep both files on a local filesystem with reliable change timestamps.

The collector keeps its own platform on the sample even when a transferred player has a match from another platform. For example, an NA1 collector can retain an LA1 game under its original ID. The match and timeline must agree with the requested ID. Each discovery stays in its queue position until rejection or archival. A stop, key expiry or failed journal write leaves its attributions available for retry. The next run can fetch the pair again, and all prior requests still count.

| Optional variable | Default | Effect |
|---|---:|---|
| `COLLECT_REVIEW_BATCH_SIZE` | 100 | Archive count that triggers a checkpoint, from 1 to 128. A backlog can be reconciled in one file-based build. |
| `COLLECT_REVIEW_BATCH_MAX_AGE_SEC` | 900 | Start a refresh when the oldest archive reaches this age. The collector checks during local and shared quota waits. Requests in flight, other retry delays and an existing build can delay publication. |
| `COLLECT_REVIEW_WORKERS` | 0 | Choose up to six builder threads automatically, or set a positive count. |
| `COLLECT_REVIEW_MAX_PARTITIONS` | 64 | Merge encoded timeline groups when the next generation would exceed this cap, from 1 to 64. |
| `COLLECT_REVIEW_QUEUE_MIB` | 64 | Bound compressed bytes queued for speculative parsing, from 1 to 256 MiB. |
| `COLLECT_REVIEW_BUILD_TIMEOUT_SEC` | 1800 | Maximum time after stream termination or file-based launch. Also the offline flush budget. |
| `COLLECT_REVIEW_FLUSH_TIMEOUT_SEC` | 60 | Wait budget on clean collector shutdown. Unconfirmed items remain queued. |
| `COLLECT_REVIEW_RETRY_SEC`, `COLLECT_REVIEW_RETRY_MAX_SEC` | 30, 1800 | Initial and maximum delay for exponential retry after a failed build. |

For an isolated game, `COLLECT_REVIEW_BATCH_SIZE=1` requests immediate publication. For a busy queue, a shorter maximum age can release a partial group while the next game waits for quota. The refresh runs outside the pacing lock. It does not shorten a `Retry-After` delay or grant additional requests. Smaller groups increase the cost of rewriting player history and validating more generations.

### Offline recovery and inspection

Run these commands on a private copy with the collector stopped. Supply the actual platform and keep the original collection settings, including lobby and backfill policy. The explicit flush needs no provider credential and performs no offload.

```sh
export COLLECT_OUT_ROOT="$STAGING" COLLECT_REVIEW_DATA_DIR="$DATA" COLLECT_REVIEW_ROOT="$STORE"
export COLLECT_REVIEW_BUILDER="$PWD/worker/target/release/rift-ml-lake"
python3 -B tools/collect/collector.py --platform NA1 --no-static --no-offload --review-flush
python3 -B tools/collect/collector.py --platform NA1 --summary
```

Keep the outbox, checkpoint databases and their WAL files together. Restart recovers interrupted batches and journals, and restores unarchived discoveries to the pending queue. For a partial sample or deduplication line, it appends the missing suffix only if a single journal entry matches the prefix and its archive passes the identity and digest checks. An ambiguous line or missing or conflicting archive needs recovery from the exact retained original. Never edit a published generation to repair it.

After an interruption, a staging file, a line in `seen_matches.txt` or a rediscovery alone cannot establish sampling attribution. An unpublished archive needs its original `kind: "archive"` sample or a matching journal entry. Recovery stops if that sample is absent without a journal, duplicated or inconsistent with the journal. Restore the original sample or journal from the same collector, then retry `--review-flush`. Never reconstruct a seed or rank window from a filename. A confirmed publication can repair a missing seen ID even after offload.

A successful flush also reconciles rank-only changes if there is an existing head. A new empty outbox alone does not bootstrap an existing mirror. Offload checks the retained files before moving originals. Budget space separately for the mirror and generations, which outlive staging. No automatic generation pruning runs.

The `review` section of `--summary` includes entry counts, recent batches and unresolved problems. The process also writes `review-refresh.json`. Durations are in seconds. Recent p50 and p95 use up to 2,048 samples per metric. Inspect `pending` and `archiveLatency` by sampling regime, `requests` for quota, transport, decoding and backoff, `retries` for reconnects and HTTP retries, and `localWrite` and `batch` for local work, queue age and publication. Transport and limiter durations can overlap work on another thread. A 429 adds its block to the next quota wait. Published entries count confirmed source archives, including ineligible matches. Check `eligibleArchives` and the manifest counts for actual coverage. A builder receipt establishes durable data publication. Use `pnpm review:control status "$STORE"` to check the last validated serving generation.

## Lobby ranks

`lobby_ranks.py` records the rank of all ten players of each new match, so rank cells can describe the lobby instead of only the seed. A player is answered from a league page the collector already fetched, then from a lookup made within 24 hours of the game, then by `league/v4/entries/by-puuid` on the platform host. Lookups run on a background thread with their own pacer for the platform host (80 per 124 s, leaving room for league pages), so match collection on the regional host keeps its pace. A lookup still queued 26 hours after the game ended is dropped and counted (`COLLECT_LOBBY_RANK_MAX_LAG_HOURS`). Ranks are read after the game, not before it, and cannot be backfilled; filter on `lagMs` for analyses that need rank close to game time. Set `COLLECT_LOBBY_RANKS=0` to turn this off. Counters are in `state.json` under `lobbyRanks.stats` and in `--summary`.

Each platform keeps its own process, pacers, restart boundary and offload schedule. The collector rebuilds a heap of check times and an active-player index from the saved seed list on startup. Equal check times keep enrollment order. Portable JSON snapshots encode queues in batches of 512 and atomically replace the previous file.

The lobby worker and collector share one private temporary SQLite rank cache per process. Its page cache targets 24 MiB. Larger ladders can spill to the SQLite temporary directory, so allow temporary disk space there. The database grows with distinct players until exit and is automatically removed on close. It never goes to the offload host. Rank eligibility still uses the distance from game end, so older observations remain available to historical games. Pending lookups and counters still resume from collector state. No systemd or checkpoint migration is needed.

## Use the labels offline

`pnpm champions:build` and `pnpm analytics:game-state` read `samples/` beside or inside the archive path (or `--samples <dir>`). Both report the regime and tier mix of the matches they keep. Matches without a label count as `unknown`. Add `--exclude-regime retrospective_stratified` for any analysis that conditions on rank.

## Limits and failures

- Each host starts at 18 per second and 92 per 124 seconds. Valid Riot headers set a 90% budget with extra time per window. Lobby lookups retain their lower cap. HTTP 429 blocks that host for `Retry-After`. 5xx and network errors back off and retry.
- Platforms on the same routing value share its budget. NA1, BR1, LA1 and LA2 all fetch matches from `americas`. With `COLLECT_SHARED_DIR` set, every collector paces its routing host through one locked file in that directory, and a 429 blocks all of them. Collectors that run at the same time must use the same directory. Adding a platform therefore slows the other platforms on its routing value. It does not add match budget.
- Riot's regional hosts can take minutes to accept a new key. For the first five minutes after startup, HTTP 401 is retried with growing delays and logged as `[WARN]`. After that, HTTP 401 means the key expired. HTTP 403 on 3 different resources in a row always does. The collector saves state, offloads, and sends one Discord alert for each key (config: `~/.config/claude-usage-alert/config.json`, or `DISCORD_ALERT_CONFIG`). With `COLLECT_SHARED_DIR` set, only the first collector to pause sends it. Then the process exits 0. A single 403 skips that request and logs its URL and Riot's response as `[WARN]`. After a key update, run `systemctl --user restart rift-delta-collect.target`, then `python3 tools/soloq/status.py`. The status shows `OK, running on the current key` for each healthy collector.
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
