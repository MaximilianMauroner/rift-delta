# Getting retained games into Coach match review

**One ready game reached Chromium 30.23× faster with a warm model and spare quota.** In three paired offline Colab replays, the median from the first ladder poll to the displayed review fell from **73.42 to 2.43 seconds**. The slowest warm refresh took 2.44 seconds. Both paths made all four fixture requests. Neither needed a quota wait. The incremental path reused 7,572 existing timelines and recalculated player histories, including 49 games whose histories changed. The new review and 24 revised older reviews matched the reference in every checked representation.

**Ten queued games with two regions of history reached Chromium 39.11× faster.** Across three pairs on that same Colab host, the median fell from **165.61 to 4.23 seconds**, including the limiter’s real waits. Even a second, uncached review brought the total to just 5.20 seconds. This is the time to publish games already in the queue. Finding those games can take much longer.

**The request budget limits large batches.** With 100 arrivals and two regions of history on Colab, a full rebuild took **421.17 seconds** and an incremental refresh took **251.98 seconds**, a **1.67×** gain. The request budget alone needed at least 248 seconds. With simulated quota waits, processing through the browser took **164.22 and 5.45 seconds**, a **30.10×** gain. These offline runs use fixed weights and retained responses. They exclude live discovery, network transfers and training new models.

The [earlier experiment](pipeline-performance.md) identified repeated timeline processing as the largest avoidable cost. See [training through the first client result](pipeline-fit.md) for fresh Pro and Coach fits. There are two optional local serving paths. Use **incremental generations** when games arrive under an existing model. Use **a fixed index** when repeatedly starting a worker on the same release with its original evaluation probabilities. Ordinary flat-file serving remains available.

## What changes on a refresh

1. The [collector](../../tools/collect/README.md#review-refresh) archives matches, records sampling attribution and checkpoints its queue. A speculative parser receives the same gzip bytes while collection continues. A durable outbox and a retained mirror allow offline recovery after interruption. The model weights stay fixed.
2. The [native builder](../../worker/ml-lake/src/review.rs) verifies the previous generation and reconciles every eligible source. It resolves competing archives in the flat builder's file-stem and source order, preferring the most frames and retaining the first tie for the actual match ID. Streamed data must match an archive on disk. A changed winning envelope triggers a full rebuild. An unexpectedly missing eligible game blocks publication.
3. New frame and event rows are appended in their own immutable partition. The builder retains the per-game inputs to the original history calculation. It orders those inputs by creation time and match ID, incorporates rank observations strictly before each game's creation and rewrites complete match and player-history tables. A late match can therefore revise an older answer. Changes to the parser, cutoff, schema, catalog or history logic invalidate reuse. A damaged parent can be rebuilt only with an independently verified record of prior coverage.
4. The builder syncs the files, names the generation by the SHA-256 of its manifest and atomically replaces `head.json`. A separate [local supervisor](../../scripts/review-refresh.mjs) validates the requested generation against the current nine model manifests, kit catalog and supported patches. It exercises readiness, draft, builds and real reviews privately before switching. In-flight requests keep their original snapshot. The warm worker shares the verified weights and unchanged timeline indexes. Each generation owns its own history, player-form, review and product caches.
5. The gateway forwards the snapshot's `X-Rift-Review-Generation` response header. An active review page waits on authenticated `GET /api/coach/review/updates?after=<digest>` and repeats its current lookup after a switch. Hidden tabs stop waiting. A versioned missing-match response can become a real review without navigating. Rollback withdraws games missing from the older snapshot. A transient failure leaves the last live answer visible.

Updates wait for up to 20 seconds, with a limit of 1,024 concurrent waiters per supervisor. They consume no inference permit. A stopped worker stays asleep while clients wait. If the requested digest changes while stopped, subscribers receive a refresh hint and a normal request starts validation. The supervisor advertises only the validated generation while running. The client keeps its six-second review deadline. There is no assumption that the first request can always finish within it.

### When a rank file can be skipped

The [source inventory](../../worker/ml-lake/src/review/sources.rs) records each log's relative path, content digest, earliest relevant observation and local file identity. On Unix, a verified parent can supply the digest for an unchanged file. Identity includes device, inode, length, modification time and change time with nanoseconds. A file with no observations or with every observation at or after the **latest creation in the new cohort** needs no parsing. If a later game crosses that boundary, the builder reads the file again. It preserves source order for ties. An error associated with a player prevents skipping that file, since a new game may introduce the player. New or modified logs are read and hashed again. The builder rechecks the inventory before publication.

## Run a private replay on Colab

Run all heavy ML work, including the native build, archive conversion, full parity replays and index preparation, inside private Google Colab. The [project instructions](../../AGENTS.md) prohibit fallback to the coding VM. Use only authorized retained data and no provider credentials. Keep the gateway and Chromium on loopback inside the runtime. In this guide, a local worker means a process on the same host as the gateway. The original measurements on the shared coding VM are historical.

Use private, absolute paths and an existing matched set of nine compatible model slots, a kit catalog and the ONNX Runtime shared library. Keep model directories immutable and use one supervisor per writable review store. These are local files in a trusted filesystem. Digests detect corruption and mismatched inputs. They do not authenticate a writer who can replace both data and its pointer. Both paths reject precomputed C5 replay files. The local lazy supervisor rejects a mixture of these options with external inference or model bucket settings.

Build both binaries from the repository root with the pinned Rust toolchain.

```sh
umask 077
cargo +1.98.0 build --manifest-path worker/Cargo.toml --release --locked \
  -p rift-ml-lake -p rift-ml-serve -j 2
BIN="$PWD/worker/target/release"
export RIFT_MODELS="$MODELS" RIFT_KIT_CATALOG="$CATALOG"
: "${ORT_DYLIB_PATH:?Set the ONNX Runtime library path in the Colab setup}"
export MODEL_INFERENCE_MODE=lazy MODEL_INFERENCE_BINARY="$BIN/rift-ml-serve"
export MODEL_REVIEW_ENABLED=true MODEL_DEFAULT_PATCH=16.24
```

Choose the default patch for your release. The example uses the retained v0.3 release. Set `MODEL_SUPPORTED_PATCHES` to a comma-separated list when serving several configured patch labels. Keep the [private web authentication and session configuration](../../README.md#open-the-private-coach-pages). Use the matching frontend build in `dist` or set `RAILWAY_DIST_DIR` to its absolute path. The offline commands below show how to build into a fresh private directory. The examples use a local gateway bound to loopback.

### Changing retained data

`DATA` contains the complete retained source tree and Data Dragon files. `STORE` is a private writable directory outside the web root. Keep the flat lake and any out-of-fold predictions separate. Bootstrap once, then use the collector settings or rerun the same builder command when the retained tree changes.

```sh
unset RIFT_LAKE RIFT_REVIEW_INDEX
export RIFT_REVIEW_ROOT="$STORE"
"$BIN/rift-ml-lake" --data-dir "$DATA" --review-root "$STORE" --workers 2
pnpm review:control status "$STORE"
HOST=127.0.0.1 PORT=3000 node scripts/railway-server.mjs
```

The [eligibility rules](../../worker/ml-lake/src/soloq.rs) apply unchanged. The default `RIFT_ML_MAX_CREATION_MS` is `1797070329045` for the frozen evaluation cohort. With a positive cutoff, non-EUW games created or started on December 12, 2026 UTC are also excluded. Setting the cutoff to `0` changes the eligible population and lifts that date window. EUW1 patch 16.24 remains embargoed. Keep evaluation and other datasets in separate stores. The measurements here leave the cutoff at its default.

The normal flat build still accepts `--out-dir`. A review generation has **complete matches and history, partial timelines**. Its manifest lists prior timeline partitions in order and ends with `"self"`. Do not pass a partitioned generation to a consumer expecting four complete flat tables. The default maximum of 64 partitions bounds the chain. The next update concatenates encoded row groups, preserving order within each game. To force a full chronological rebuild, include `--compact` in the builder command. A lower `--max-partitions` from 1 to 64 makes automatic merges more frequent.

The [collector settings](../../tools/collect/README.md#review-refresh) are separate from the gateway settings. Set `COLLECT_REVIEW_DATA_DIR="$DATA"`, `COLLECT_REVIEW_ROOT="$STORE"` and `COLLECT_REVIEW_BUILDER="$BIN/rift-ml-lake"` for the process that archives games. Use a separate staging directory for each collecting platform. The collector takes its first opportunity to seal a group when it reaches **100 archives or 900 seconds**, whichever comes first. It checks the age about once a second during local and shared quota waits, outside the pacing lock. An in-flight request, a different retry delay or an ongoing build can still delay publication.

**Choose the batch size for the expected arrivals.** The one-game timings use `COLLECT_REVIEW_BATCH_SIZE=1`. The ten-game timings use `10`. With the default batch of 100, a lone game can wait up to the configured age plus any ongoing work. For bursts, set `COLLECT_REVIEW_BATCH_MAX_AGE_SEC` to how long the oldest archived game should wait for more arrivals. Neither setting changes the request budget. Each refresh still writes complete history, checks the candidate and counts towards the partition cap. Arrivals during a build can be grouped together. Use larger batches to reduce CPU, writes and the number of revisions a player sees. The five-minute idle shutdown still applies. A long gap between arrivals can leave the next request paying the cold-start cost.

After signing in, open `/coach/review/<matchId>` for a retained game. A successful incremental review returns the digest in `X-Rift-Review-Generation`. Check the requested and last validated digests with `pnpm review:control status "$STORE"`. The validated entry can be empty until the first request starts the worker. A newly built parent or a one-time rebuild after an incompatible builder upgrade has a separate cost from subsequent updates.

For another local producer, `--stream` accepts a sequence of little-endian 32-bit byte lengths and payloads, then a zero length **only after the archive and checkpoint are durable**. Send an exact gzip member or its uncompressed JSON envelope. The cap is 128 frames, 32 MiB per frame and 256 MiB total, counting the larger of compressed and expanded bytes. EOF before zero fails. Non-streamed inputs are still discovered from the retained tree. The builder's only standard output on success is a JSON object with `version: 1` and `generation`. A second region can publish while a stream is open. The slower builder checks the latest parent under an exclusive lock before reconciling.

### Inspect, roll back and resume

`head.json` is the latest builder result. `active.json` records the last validated generation, its model and catalog binding, and the previous validated digest for that binding. `pin.json` overrides the requested generation until follow mode is restored. A requested generation can differ from the last validated one while the worker is stopped, validating, or rejecting corrupt data.

```sh
pnpm review:control status "$STORE"
pnpm review:control rollback "$STORE"
pnpm review:control pin "$STORE" "$DIGEST"
pnpm review:control follow "$STORE"
```

Choose one operation at a time. Pin and rollback request a switch. Check status and the authenticated response header before considering it live. A rejected warm candidate leaves the previous worker in service. Cold startup can retry the last validated generation and its predecessor for the same binding. Directory notifications are backed by periodic reconciliation. Keep the retained archives, rank files and all referenced generations, including rollback targets. There is no automatic deletion. See [collector recovery](../../tools/collect/README.md#offline-recovery-and-inspection) for incomplete batches.

### Fixed lake with evaluation probabilities

Use a flat `LAKE` containing all four tables. The worker looks for `oof_c2.parquet` beside the configured lake directory. Keep that path as configured when the lake is a symlink. The index output must be a **new absolute directory** with an existing private parent.

```sh
unset RIFT_REVIEW_ROOT RIFT_REVIEW_INDEX
export RIFT_LAKE="$LAKE"
"$BIN/rift-ml-serve" --prepare-review-index "$INDEX" > "$WORK/prepared.json"
RECEIPT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["receipt"])' "$WORK/prepared.json")
export RIFT_REVIEW_INDEX="$INDEX/$RECEIPT.json"
HOST=127.0.0.1 PORT=3000 node scripts/railway-server.mjs
```

The [index](../../worker/ml-serve/src/lake/indexed.rs) stores row spans, ten pregame player forms per game and available out-of-fold probabilities. Preparation checks every reloaded span, form and probability against the original reader. A digest-pinned receipt binds the index to the reader and form code, model manifests, kit catalog and source files. Startup checks the index, evaluation data and original file identities. The receipt lists a SHA-256 digest for every 256 KiB block of the four tables, and reads authenticate those blocks on demand. Receipts from before version 2 also held a whole-table digest that nothing compared; the worker refuses them, so prepare a new index. Changed source metadata invalidates reuse even on a cached answer. After replacing or moving data, changing dependencies or updating weights, prepare a new index. Unset `RIFT_REVIEW_INDEX` to return to the ordinary flat reader.

## What the measurements include

The [timings](pipeline-refresh-timings.json) retain the individual trials, checksums, publication costs, request deadline misses and resource samples. [Check the summaries](../../tools/ml/bench/review_check.py) and the model ledger checksum with `python3 -B tools/ml/bench/review_check.py` from the repository root. Pass an individual harness output path to validate a new run separately. These checks use the Python standard library. Repeating the comparisons themselves requires the private inputs below.

The baseline is the local flat builder and serving binary **after the previous speed work**, based on `843fd4362`. Both sides use the same nine retained v0.3 model slots, patch configuration, typed client and gateway. The collector uses the same sampling rules and fixture responses on both sides, with refresh disabled for the full rebuild. The worker, builder and their children share the same two logical CPUs in both arms of each trial. Virtual pairs start with the full rebuild. Elapsed pairs start with incremental refresh. The order alternates within each series. Ratios divide medians. p95 uses the nearest rank, so it is the slowest run in a three- or four-run group. The trials measure repeatability on particular inputs. They cannot establish the distribution of live traffic.

Each run identifies the exact binaries by digest. The first ladder experiment predates per-file rank checks and the ladder poll durability barrier. The next revision added rank reuse and is recorded as `discovery` and `mixed10Initial`. The current revision also uses the CPU-specific SHA-256 implementation in `ring`. The revised ladder and batch experiments on the private CPU Colab instance are `discoveryColab`, `displayFinal`, `mixed10` and `mixedColab`. The two earlier series using those same native programs are `discoveryFinal` and `mixed`. The earlier single-region, sustained, startup and lifecycle trials remain in the evidence. All paired refresh trials use the same original flat binaries.

The CPU Colab instance reported an AMD EPYC 7B12, eight logical CPUs and 50.99 GiB RAM. Each replay ran on CPUs 0 and 1 with two builder workers. A separate GPU Colab instance ran the fixed-index experiment on two Intel Xeon CPU threads. The earlier trials ran on a shared six-thread Intel Core i7-6700K VM. Linux, the Node 24 client, the same browser build and offline model assets were used throughout the Chromium comparisons. Ratios compare runs within one host, never between machines.

1. Unless a ladder poll is specified, the clock starts immediately before the collector receives the first recorded discovery for the batch. It issues the normal match and timeline requests to an in-process fixture, applies the limiter, parses the responses, resolves attribution, compresses and archives the records, and saves the samples, seen IDs and SQLite and JSON checkpoints. It uses no provider key or remote endpoint. The fixture starts with available quota and supplies no headers. In virtual runs the limiter advances a simulated clock. In elapsed runs it actually sleeps. Historical discovery and arrival intervals are recorded separately and are never added to these timers.
2. The incremental arm includes its outbox, retained mirror, durability barriers, builder, candidate checks, switch and client notification. The full arm rebuilds all four tables and starts a fresh stock worker to load them. Each trial already has an authenticated local gateway. A warm incremental run starts on a verified parent. An idle run starts with no native worker. Neither includes one-time creation of the previous release. For example, the 7,473-game parent took 97.57 seconds to build in the four-pair disk experiment.
3. The first lookup requests the last arrival. Validation normally exercises that same game, so the public lookup can hit its cache. This work is inside the timer. The second lookup, when present, requests a different arrival that validation did not warm. `twoReviewsSec` includes both. Each request keeps the app's six-second deadline. When it expires, the harness retries the request or reloads the page immediately. The timer includes all attempts. A real user can take longer to retry.
4. The static React timer ends after the real client decodes a live answer and renders the timeline, decisive moments and ratings to markup. The Chromium timer includes opening a new tab in a running local browser, loading the production page, checking the response against the requested game and generation, and waiting for the visible text and **every point** on the probability curve. Two animation frames allow a rendering opportunity. This measures a browser on loopback. It excludes physical display scan-out.
5. After timing, the [replay](../../tools/ml/bench/review_refresh.py) compares collector output, full match and history file digests, Arrow schema, row order within each partition, all frame and event values, merged row groups, and full chronological compaction. It checks every incoming review and up to 24 randomly selected changed older games against the stock worker, including HTTP body bytes, typed values and component markup. These exhaustive checks are outside the measured user path.

The main cohort is all 7,573 NA1-prefixed archives in the NA1 mirror that have a timeline in the frozen lake. The final 100 in archive order are retrospective samples. The forward cohort ends at the newest all-forward group of 100 when counting backwards in hundreds and contains 6,373 games. It shares some history with the main cohort. The two regional fixtures have no out-of-fold file or live lobby-rank calls. A separate [regional test](../../tools/ml/bench/review_regions.py) exercises independent NA1 and EUW1 arrivals. [Native tests](../../tools/ml/tests/test_native_lake.py) cover rank-only changes, duplicate precedence, incomplete streams, concurrent publication and damaged parents.

The optional **ladder poll** starts before enrollment. It replays the original 700-entry Grandmaster ladder, fixes the stratum and draw to select the recorded player, and reconstructs a one-ID response from the sample. It uses one seed, one retrospective game and immediate publication. The timestamp of the recorded ladder response sets the historical sampling window. Wall time still advances normally. One platform call and three routing calls exercise the two host limiters. The harness verifies the entire archived ladder except its new random poll ID, and verifies both references to the new poll filename before normalizing it for comparison. This tests a specific ready-to-fetch game. It does not estimate how long a sampling service would take to find it.

CPU seconds and peak resident memory cover the local process tree sampled from Linux `/proc`, including the measurement driver. Summed resident memory can count shared pages more than once. Sampling can miss short peaks. Bytes count the new output directory, including incremental metadata. They exclude unchanged referenced files, the collector's own archive, temporary storage and model weights. A memory-backed work directory removes most storage latency and **cannot survive a host restart**. The disk trials retain the normal sync calls. Other processes competed for disk bandwidth, so compare pairs within a run.

### With elapsed quota waits

The two columns of total times include the quota waits shown alongside them. The 100-game comparisons use the same 200 fixture responses. All browser rows use disk storage and the normal production client bundle.

| Start and finish | Full total | Warm total | Speedup | Full wait | Warm wait |
|---|---:|---:|---:|---:|---:|
| Ladder to Chromium, Colab, three pairs | 73.42 s | 2.43 s | 30.23× | 0 s | 0 s |
| 10 queued IDs, two regions, Colab, three pairs | 165.61 s | 4.23 s | 39.11× | 0.79 s | 0.78 s |
| 100 queued IDs, NA1, Colab, one pair | 332.12 s | 250.81 s | 1.32× | 245.85 s | 246.17 s |
| 100 queued IDs, two regions, Colab, one pair | 421.17 s | 251.98 s | 1.67× | 245.48 s | 245.89 s |
| Ladder to Chromium, earlier host, three pairs | 92.14 s | 3.43 s | 26.88× | 0 s | 0 s |
| 100 queued IDs, two regions, earlier host, one pair | 437.04 s | 253.13 s | 1.73× | 245.59 s | 246.20 s |
| Ladder, rank-aware revision, three pairs | 90.99 s | 4.10 s | 22.21× | 0 s | 0 s |
| Ladder, initial revision, one pair | 89.20 s | 6.27 s | 14.22× | 0 s | 0 s |
| One queued ID to Chromium | 123.87 s | 5.48 s | 22.62× | 0 s | 0 s |
| 100 queued IDs to Chromium, first run | 393.32 s | 259.41 s | 1.52× | 245.77 s | 240.77 s |
| Same 100 to Chromium, repeat | 325.40 s | 255.24 s | 1.27× | 245.64 s | 245.05 s |
| Same 100 to static React | 338.18 s | 253.10 s | 1.34× | 245.72 s | 246.05 s |

With the initial 92-request allowance per 124 seconds, request 185 cannot start until 248 seconds into collection. Processing and writing some games during that time reduces the actual number of seconds spent asleep. On the Colab NA1 run, even free processing and delivery could only improve 332.12 seconds to 248 seconds, **1.34×**. The 20× target would require 16.61 seconds including collection. The portion after the archive checkpoint fell from 83.79 seconds to 2.51 seconds. There were no live network calls, other quota users, retries due to provider errors, cross-host offloads or new training in this comparison.

The Colab ladder series took 73.42, 71.51 and 73.98 seconds for full builds and 2.43, 2.44 and 2.40 seconds for warm refreshes. The three paired gains ranged from 29.27× to 30.84×. The median full build through publication alone took 70.94 seconds, or 29.21× the entire warm path. Median process-tree CPU time fell from 131.92 to 3.08 seconds and new output fell from 415.30 to 15.76 MB. The parent took 76.07 seconds to build once. There were no deadline misses. The complete response digest and the digests of the original poll, collector records and four rebuilt tables matched the earlier series.

In the earlier ladder series with the same native binaries, full builds took 93.75, 92.14 and 90.21 seconds. The paired warm updates took 3.13, 3.43 and 4.14 seconds. All three comparisons exceeded 20×, ranging from 21.78× to 30.00×. The median full build through publication alone took 88.28 seconds, **25.75×** the entire warm path. Median process-tree CPU time fell from 163.92 to 4.45 seconds. New output fell from 415.30 to 15.79 MB. The parent took 104.90 seconds to build once. No request in this series missed its deadline. The harness recovered from interruptions after trials 5 and 6, including a second interrupted attempt at trial 7. It kept the completed trials, verified the inputs and repeated the unfinished work.

The earlier shared-host ladder and two-region 100-game runs preceded a correction to startup recovery. It requires a matching sampling record or a published outbox entry before an archive left on disk can count as seen. Their timed intervals began after startup with confirmed inputs and no orphaned files. The [collector tests](../../tools/collect/test_refresh.py) exercise missing, duplicated and conflicting records separately.

The preceding rank-aware series took 90.99, 91.81 and 89.66 seconds for full builds and 4.10, 3.47 and 7.83 seconds for incremental refreshes. The last pair was about 11.45× faster. One incremental request in the separate parity audit needed a retry. The initial ladder run had three parent warmup misses outside timing. Building the 7,572-game parent for the rank-aware run took 119.31 seconds.

The one-game case exercised all 7,572 previous games and revised 49 earlier histories. The new review and 24 affected older reviews matched the full build. The historical record for this particular game has a **620.718-second discovery-to-archive delay**. This replay feeds the collector an available game immediately. The 100 historical arrivals span 853.50 seconds from first archive to last, and the forward cohort has a 12,503.62-second median delay from discovery to archive. Real sampling and queue delays can greatly exceed the time to refresh a model.

### With simulated quota waits

These runs isolate local work. The limiter advances its own clock instead of sleeping. Medians and p95 are in seconds. The idle column includes launching a new incremental worker. The last column compares both paths through a second, different lookup, including its render. A single arrival supplies no second new game.

| Workload and renderer | Pairs | Full median | Warm median | Warm p95 | Speedup | Idle median | Through two |
|---|---:|---:|---:|---:|---:|---:|---:|
| Ladder, Chromium, Colab | 3 | 79.10 | 2.97 | 3.46 | 26.65× | 3.91 | — |
| 10, two regions, Chromium, Colab | 3 | 161.37 | 5.05 | 6.85 | 31.97× | 4.93 | 26.34× |
| 100, NA1, Chromium, Colab | 3 | 79.79 | 4.64 | 4.73 | 17.18× | 5.68 | 13.53× |
| 100, two regions, Chromium, Colab | 3 | 164.22 | 5.45 | 5.79 | 30.10× | 6.70 | 24.74× |
| Ladder, Chromium, earlier host | 1 | 89.93 | 3.86 | 3.86 | 23.31× | 47.26 | — |
| 100, two regions, Chromium, earlier host | 3 | 192.41 | 6.75 | 9.16 | 28.50× | 10.56 | 23.72× |
| Ladder, rank-aware revision | 1 | 92.03 | 3.34 | 3.34 | 27.52× | 7.43 | — |
| Ladder, initial revision | 3 | 88.58 | 4.03 | 5.87 | 21.97× | 7.20 | — |
| One queued ID, Chromium | 3 | 93.02 | 3.32 | 3.98 | 28.03× | 7.27 | — |
| 100, Chromium, first run | 3 | 100.70 | 5.44 | 5.48 | 18.51× | 9.27 | 15.52× |
| 100, Chromium, repeat | 3 | 84.25 | 12.29 | 19.88 | 6.86× | 7.25 | 6.26× |
| 100, static React, disk | 4 | 81.41 | 5.65 | 13.91 | 14.40× | 7.73 | 13.78× |
| 100, static React, memory | 3 | 75.88 | 3.25 | 3.66 | 23.35× | 5.92 | 21.69× |
| 100 forward, static React, memory | 3 | 80.50 | 4.35 | 4.69 | 18.51× | 8.08 | 17.86× |
| 12 transfers, Chromium, memory | 1 | 5.01 | 2.69 | 2.69 | 1.86× | 5.00 | 1.45× |

Storage variability matters. In the earlier host's ladder run with a stopped worker, 41.10 of the 47.26 seconds passed **before the collector finished its checkpoint**. The first page load still finished without a retry. The stage counters cannot attribute all the pre-checkpoint delay to a single operation. The forced merge in the same series took 36.36 seconds under disk pressure.

The repeated 100-game series had warm browser runs of 5.85, 19.88 and 12.29 seconds. In the last, 6.36 seconds went to the collector's sync barrier. The idle runs happened under lighter contention. The first experiment also overlapped another disk workload. Both sets of results are retained. The transfer fixture has only 80 previous games, so there is little historical work to avoid.

One full rebuild in the repeated 100-game browser series required a timed retry. Each of the two series had one parent warmup miss outside timing. The queued one-game run had two setup misses before merge and compaction and one incremental miss in the separate parity audit. All measured deadline misses are charged to the associated timer. The aggregate file separates setup, timed and audit counts.

### Resource use and repeated updates

For 100 NA1 arrivals on Colab, the three Chromium pairs with simulated waits used a median 142.61 CPU seconds for a rebuild and 7.12 for a warm update. New output fell from 415.30 to 21.31 MB. Peak process-tree memory rose from 1.79 to 1.93 GB. The initial 7,473-game parent took 80.28 seconds. A forced merge took 6.96 seconds, and a complete rebuild with the incremental format took 75.66 seconds. All 100 incoming and 24 sampled older answers matched the stock reader. Those 24 came from 3,446 earlier games with changed histories.

The four disk pairs with a static React render and simulated waits isolate the effect of processing 100 arrivals. Each refresh reused 7,473 existing timelines. It sent 10.32 MB through the parser pipe for 84.67 MB of raw envelopes. No remote transfer is included.

| Median across four pairs | Full rebuild | Warm refresh |
|---|---:|---:|
| Time to first render | 81.41 s | 5.65 s |
| CPU time | 133.73 s | 6.21 s |
| Peak resident memory | 1.45 GB | 1.57 GB |
| Newly published files | 415.30 MB | 21.34 MB |
| Second, uncached fetch | 304 ms | 279 ms |

This saved 95% of CPU time and 95% of output bytes at the cost of roughly 120 MB of extra peak memory. The warm p95 was 13.91 seconds on disk. A stopped incremental worker took a median 7.73 seconds including collection. When the limiter actually waited, the end-to-end times were 338.18 and 253.10 seconds. Only the part **after** the collector checkpoint was 20.05× faster, 89.81 versus 4.48 seconds. The actual elapsed ratio was **1.34×**.

The same disk experiment forced an automatic merge at a one-partition cap. It took 7.83 seconds through the first review. Reprocessing everything with `--compact` took 110.55 seconds. A separate [sustained run](../../tools/ml/bench/review_steady.py) started with 6,923 previous games and added 65 groups of ten with one worker and simulated waits. At the normal partition cap, group 64 merged in 13.09 seconds. The next group produced two partitions. All 65 timed updates together consumed 197.58 seconds, 219.71 CPU seconds and 1.46 GB of new files. Median batch time was 2.54 seconds, p95 was 4.84 seconds and peak memory was 2.52 GB. No review missed its deadline.

**Earlier answers really do change.** In that sustained run, 53 of the 65 sampled first answers changed after later arrivals. At the final snapshot all 65 agreed with a fresh build. On the main batch, 3,446 previous games gained different player histories. All 100 incoming reviews and all 24 sampled affected reviews matched the reference after the switch. All 24 sampled older answers changed. The table audit covered 233,037 frames and 8,593,191 events. The forward fixture changed 3,346 earlier histories, matched all 124 comparisons and covered 195,006 frames and 7,222,534 events.

The two-region test started with 64 EUW1 and 64 NA1 games and added 16 from each. One region supplied a stream and the other supplied retained files. Of the 128 earlier games, 102 had revisions to history. All 56 sampled reviews matched along with 4,714 frames and 179,807 events. The separate transfer case kept the collector's NA1 attribution for all 12 LA1 game IDs. All 36 comparisons matched.

### Two regions and historical rank files

The larger fixture adds 7,573 EUW1 games to the 7,573 NA1 games. The [input selector](../../tools/ml/bench/review_inputs.py) takes the first eligible EUW1 timelines from patch 16.23 in the frozen lake that are available in the mirror before the December 12 cutoff. All new arrivals in these runs come from NA1. Both regions contribute to the chronological rebuild. All 36 retained daily rank logs, totaling 584,070,997 bytes, are available to both arms. Every observation in those logs was too late for the eligible games. This measures the cost of checking and safely skipping the logs. The next section tests earlier ranks that change results.

**Ten arrivals on Colab.** All three pairs made 20 fixture requests per arm with elapsed waits. The full builds took 182.68, 165.61 and 160.81 seconds. The paired warm updates took 4.24, 4.23 and 4.19 seconds. Paired gains ranged from 38.42× to 43.08×. Even ending the reference clock before starting the stock worker gives 38.43×. Including a second, uncached review on both sides gave 166.57 and 5.20 seconds, a 32.04× gain. No trial or audit lookup missed its deadline.

The 15,136-game parent took 160.43 seconds to build once. Median process-tree CPU time fell from 298.06 to 4.88 seconds and new output from 821.03 to 32.02 MB. The update changed histories in 183 earlier games. All ten arrivals and 24 sampled revised answers matched the stock reader. Both sets of four final tables matched the earlier host’s checksums after full compaction. With simulated waits, merging the partitions took 6.94 seconds and rebuilding them from scratch took 156.85 seconds. In the original archive these ten games arrived over 33.75 seconds, with a median 1,829.57 seconds between discovery and archival. The paired replay begins with all ten discoveries already available.

**100 arrivals on Colab.** Both arms made 200 fixture requests. With real quota waits, the browser displayed the last game in 421.17 and 251.98 seconds. The collector finished its checkpoint at 248.31 and 248.36 seconds. The work left after that checkpoint fell from 172.86 to 3.62 seconds. Including a second uncached review gave 422.57 and 253.23 seconds. Even free processing could only improve the complete run by 1.70×. A 20× result would require the first review by 21.06 seconds.

With simulated waits, all three pairs improved by 29.11× to 31.13×. Median CPU time fell from 295.30 to 8.11 CPU seconds and new output from 821.03 to 37.14 MB. The 15,046-game parent took 186.94 seconds to prepare once. A forced merge took 9.89 seconds and rebuilding the incremental format took 167.90 seconds. The audit covered 450,450 frames and 17,033,155 events. All 100 arrivals and 24 sampled reviews from the 3,446 changed histories matched the flat build. The same 124 responses matched the earlier host's digest. No lookup missed its deadline during warmup, timing or the audit.

**100 arrivals on the earlier host.** With elapsed waits, the browser displayed the final game in 437.04 seconds after a full rebuild and 253.13 seconds after a warm refresh. Only 4.78 seconds remained after the incremental collector checkpoint, compared with 188.33 seconds on the full path. Some processing overlapped collection. Even instantaneous local processing would leave at least 248 seconds of collection against a 21.85-second target for 20×.

Across three pairs with simulated waits, the median CPU costs were 326.58 and 10.84 CPU seconds, and new files occupied 821.03 and 37.20 MB. The 15,046-game bootstrap took 238.49 seconds. The forced merge took 43.46 seconds and a complete chronological rebuild with the incremental format took 189.90 seconds. All 13 trials finished without a timed retry. The process stopped during the later audit. The harness verified the inputs and repeated that audit, which required one retry for each reader. All 100 new and 24 affected older reviews matched. The update changed histories for 3,446 earlier games. The table comparison covered all 450,450 frames and 17,033,155 events.

The first ten-arrival series used the rank-aware worker before the SHA-256 change. With elapsed waits, three paired browser runs took a median **237.78 seconds for a full rebuild and 5.53 seconds for a warm update**, a **42.98×** improvement. Even stopping the reference clock before startup and delivery gave 41.05×. Including a second, uncached arrival gave 35.78×. The median full and warm CPU times were 348.34 and 7.30 CPU seconds. The update wrote 32.08 MB compared with 821.03 MB for the full rebuild. Creating the initial 15,136-game parent took 280.12 seconds.

With simulated waits, that first comparison took 194.09 and 5.01 seconds. An idle worker took 11.15 seconds including collection. It needed one retry on each of three cold trials. The elapsed full builds incurred two retries in total, the warm updates none. There were eight more misses during untimed warmup and one during the audit. After an interruption the harness resumed after trial 16 of 17. All ten incoming reviews and all 24 sampled older answers matched the full build. The ten arrivals changed histories in 183 previous games.

### Earlier rank observations

The [rank check](../../tools/ml/bench/review_ranks.py) selected all 1,890 eligible NA1 games in the retained tower copy with a timeline and at least one pregame rank before the December 12 exclusion. It started with 1,880 games and the December 10 NA1 rank log. Flushing the December 11 log with no new games revised **978 player rows in 517 games**, with zero new frame or event rows. A second flush returned the same generation. After ten further arrivals the final rank timestamp, availability, rating and player identity matched the frozen v0.3 lake for every one of the **18,900 player slots**. All 5,142 observed ranks predated their games. The remaining 13,758 were still missing.

Both stages matched fresh flat builds, including all 57,194 final frames and 2,117,258 events. One review after the rank-only update matched the stock worker. After the new games arrived, all ten new reviews and all 16 older reviews with revised histories matched in HTTP bytes, typed values and component markup. The test also rolled back and resumed. It used one CPU, private memory-backed working files and simulated pacing.

The rank-aware and current builds produced identical collector digests, rank-only review bytes and table counts. The current build's final comparison required one deadline retry on the stock worker and two on the incremental worker. The first exercise needed none.

### Open pages and recovery

The [browser lifecycle test](../../tools/ml/bench/review_lifecycle.py) opened one tab on a previous game and another on a game that had yet to arrive. The first tab displayed three distinct probability curves across the original version and two waves of 50. The second started with a missing game. The test stopped the speculative stream after its second checkpoint, then ran the offline flush. All 50 queued archives reached the new generation, which matched the full rebuild. A corrupt candidate was rejected. Rolling back removed the incoming answer and following the head restored it. The two tabs also followed a switch after the idle worker stopped.

The Colab run checked 15 browser responses and 105 concurrent requests across three generations. With simulated waits the first change appeared after 3.40 seconds. After the interruption, the older review changed after 5.50 seconds and the incoming game appeared after 5.71 seconds. Both tabs recovered from two requests that failed while the catalog was deliberately unavailable. A fresh gateway then started with the corrupt version still pinned. It rejected that version, separately verified the saved fallback and returned the matching answer with no deadline miss. The operator's pin and the last validated receipt both remained intact.

Three earlier repetitions each checked 14 browser responses. All 206, 568 and 209 concurrent requests, respectively, kept the expected HTTP bytes for their generation. Each run used one warm worker and spawned a second only after idle shutdown. With simulated waits, the first update took 5.71, 39.13 and 8.02 seconds. The second coincided with heavy disk contention. The recovered update took 11.14, 10.18 and 9.89 seconds for the older game, and 11.79, 10.38 and 10.09 seconds for the incoming game. These are recovery exercises, including an extra collector audit and restart. One setup request outside the browser missed its deadline on the first repetition. The third exercise deliberately failed the idle restart. Both open tabs recovered after the startup cooldown without reloading. The test observed two failed requests during the interruption.

### Publishing during a quota wait

The [quota-wait exercise](../../tools/ml/bench/review_wait.py) used two open Chromium tabs, 90 previous games, two incoming games, a batch size of 100 and a maximum age of two seconds. A fixture returned HTTP 429 on the second match with a 20-second `Retry-After`. The current build received that response 2.81 seconds into collection. The first review appeared at **11.48 seconds**, during the wait. The checkpoint still contained the pending discovery for the second game. The limiter waited **20.53 seconds** before retrying. An explicit final flush delivered the second game at **33.12 seconds**.

The earlier rank-aware run displayed the games at 2.88 and 21.32 seconds, with a 20.25-second retry delay. Both exercises used a single CPU. The current build ran at reduced scheduling priority on a busy host. The age threshold starts the flush and gives no guarantee of a visible answer within two seconds. Each run made five fixture calls, used one worker and matched all three browser answers and both intermediate datasets to independent full builds. Diagnostic requests outside the browser missed six deadlines on the current run and three on the earlier run.

### First review after idle shutdown

The [idle experiment](../../tools/ml/bench/review_idle.py) uses the **same 15,146-game generation** for both workers. It copies the two partitions from the first update in `mixed10Initial` into a separate private store. It shortens the gateway's idle timeout to five seconds, waits for the worker to stop and checks the spawn count after every new page load. The timer starts at navigation and ends after the review renders in Chromium. Each load pays for its own new worker. The two workers alternate order across three pairs.

| First review after shutdown | Earlier SHA-256 reader | Current reader |
|---|---:|---:|
| Game used by startup validation, median | 8.69 s | 5.64 s |
| Different game, median | 8.63 s | 5.43 s |
| Slowest navigation with retries | 21.87 s | 5.81 s |
| First attempts within six seconds | 0 of 6 | 6 of 6 |
| Timed deadline misses, including retries | 8 | 0 |
| Median CPU seconds per navigation | 13.59 | 8.64 |

Both workers completely verified the files and model manifests. The [shared digest implementation](../../worker/ml-lake/src/checksum.rs) produces the same SHA-256 bytes and lowercase hex format. The two requested answers matched the stock rebuild in response bytes, typed values and component markup. The earlier worker missed three further deadlines during untimed setup and the current worker missed one. Disk contention was particularly high during the slowest attempt. These six successful navigations do not guarantee every cold request will finish in time.

### Fixed-release startup

The [startup experiment](../../tools/ml/bench/review_startup.py) uses 214,247 games, 2,142,470 player forms and 178,540 saved evaluation probabilities. All 21 selected reviews matched in response bytes, typed values and markup across three alternating pairs, including 11 games with saved probabilities. This test begins with an authenticated gateway, stopped worker and an existing fixed lake. It ends on the first successful static React render.

| Private Colab, two Xeon CPU threads | Original flat reader | Prepared index |
|---|---:|---:|
| Cold median | 14.63 s | 2.53 s |
| Cold p95 | 14.73 s | 2.55 s |
| First attempts within six seconds | 0 of 3 | 3 of 3 |
| Total cold deadline misses, including retries | 6 | 0 |
| Median peak process-tree memory | 3.38 GB | 1.42 GB |
| Warm median, 60 other lookups | 391 ms | 367 ms |
| Warm p95 | 561 ms | 544 ms |

The prepared index made the first successful render **5.78× faster** on the Xeon. Preparing and validating the index took 97.35 seconds, including 72.81 seconds hashing the source tables. It occupied 91.98 MB. At the observed median saving, preparation broke even after 8.05 starts, during the ninth cold start. This is the retained release. The [visitor measurement](pipeline-fit.md#a-visitor-using-pro-and-coach) uses different weights, a new index and the full browser.

| Historical shared Core i7 | Original flat reader | Prepared index |
|---|---:|---:|
| Cold median | 16.36 s | 3.82 s |
| Cold p95 | 24.31 s | 3.82 s |
| First attempts within six seconds | 0 of 3 | 3 of 3 |
| Total cold deadline misses, including retries | 8 | 0 |
| Median peak process-tree memory | 3.37 GB | 1.41 GB |
| Warm median, 60 other lookups | 351 ms | 341 ms |
| Warm p95 | 560 ms | 547 ms |

On the earlier machine cold first use was **4.28× faster**. The same receipt with the earlier compatible worker gave 3.94×, with a slightly slower warm median of 312 ms versus 303 ms. There is no consistent warm gain. Preparation read 11.73 GB of source tables and took 149.34 seconds, including 121.77 seconds hashing. The receipt and index occupy 91.98 MB. At a median saving of 12.54 seconds, about 12 cold starts recover that preparation time.

On the smaller lake with 7,573 games and no saved probabilities, both readers met every deadline and matched all 21 reviews in three pairs. Cold medians were 2.65 and 2.61 seconds. At that small difference it would take roughly 269 starts to recover the 11.05 seconds of preparation. An earlier single pair with only three queries actually favored the flat reader, 2.72 versus 5.25 seconds. Keep this option for repeated starts on large, immutable releases.

The small check surfaced one retained kill with the victim also present in the assists. C5 emitted two identical death shares for that victim. The [client](../../src/domains/coach/client.ts) combines that exact pair for display, preserving total credit and the response bytes. [Regression tests](../../tests/coachDraftReview.test.ts) cover other duplicates and different values. No score or model weight changed.

#### Comparing answers across CPUs

The two hosts produced **different answers with the same unmodified flat worker**. We repeated the earlier indexed worker on the Xeon with the original release binding. Its 21 checks matched the updated worker and flat reference there in HTTP bytes, typed reviews and React markup. This extra pair is a correctness control only. We then copied the 21 matches with their original pregame form columns, timelines and saved predictions into a private fixture. The flat worker reproduced the full Xeon fingerprint on the Xeon. Both the flat worker and the updated indexed worker reproduced the historical Core i7 fingerprint on a separate Colab AMD EPYC 7B12. The reference executable, inputs, client and ONNX Runtime library were identical in this diagnostic. The machines differ in instruction sets and environment. We did not isolate a particular instruction.

The [evidence](pipeline-refresh-timings.json) retains the separate digests under `startupControl`. All 21 HTTP and typed digests and 20 rendered results differed across hosts. The largest change in the 661 curve probabilities was 0.0000000274. The 210 pairs of player scores and 63 decisive moment selections agreed. Of 3,027 credited events, 93 moved between shared and individual credit in 19 games. The largest such swing was below **0.0000027 percentage points**. The attribution rule uses the sign of the swing, so even a very small change around zero can alter the displayed list. Death costs also appear at full precision. This is a real display difference across CPUs. All speed comparisons require exact agreement on one host.

The diagnostic compares the original HTTP and typed values separately. It aligns credits by source event ID, adds contributions with Blue positive and Red negative, and checks switches between team and individual allocation. It preserves duplicate shares in the sum. All remaining fields retain their original ordering, with exact comparisons for non-numeric values. The recorded maximum numeric differences are below the native comparison tolerance of 0.0001. The [checker](../../tools/ml/bench/review_check.py) reconstructs both host fingerprints from the three digests per query and checks the aggregate counts. Recomputing numeric differences needs the private response records.

## Reproduce the offline runs in Colab

Use Bash from the repository root in the [private Colab environment](pipeline-fit.md#prepare-a-private-colab-runtime). Use the same `BIN`, `MODELS`, `CATALOG` and `ORT_DYLIB_PATH` as above. Set `PY` to that environment's Python executable, `REFERENCE` to the directory containing both **pre-change** release binaries, `LAKE` to the eligible v0.3 lake beside its evaluation probabilities, and `DATA` to the private mirror with Data Dragon. The evidence records the binary digests. Compiling a new reference on a different revision changes the baseline.

Use a private working area with enough space for several complete datasets. Run one timed workload at a time on the same pair of available CPUs. The commands below assume CPUs 0 and 1 are available. Each experiment creates a new directory. No API connection, credentials, offload or deployment are needed.

```bash
set -euo pipefail
umask 077
unset RIFT_ML_MAX_CREATION_MS
WORK=$(mktemp -d)
BENCH="$PWD/tools/ml/bench"
export PYTHONPATH="$PWD/tools/ml"
"$PY" -B -c 'from rift_ml.compute import require_colab; require_colab()'
export NODE_ENV=production TSX_TSCONFIG_PATH="$PWD/tsconfig.app.json"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
node --input-type=module -e 'import {build} from "vite"
await build({publicDir:false,build:{emptyOutDir:false,outDir:process.argv[1]}})' "$WORK/dist"
runner=(taskset -c 0,1 "$PY" -B)
"${runner[@]}" "$BENCH/review_inputs.py" --work "$WORK/inputs" --data-dir "$DATA" --lake "$LAKE" --with-extra --with-ranks
release=(--models "$MODELS" --catalog "$CATALOG" --bin "$BIN" --reference "$REFERENCE" --patch 16.24)
sources=(--samples "$DATA/derived/soloq/mirror/NA1/samples" --ddragon "$DATA/raw/ddragon" --workers 2)
standard=("${release[@]}" "${sources[@]}" --archives "$WORK/inputs/primary")
replay=("${runner[@]}" "$BENCH/review_refresh.py")
browser=(--browser-dist "$WORK/dist")
mixed=(--additional-archives "$WORK/inputs/extra" --rank-history "$WORK/inputs/ranks")

"${replay[@]}" "${standard[@]}" --work "$WORK/disk" --pairs 4 --cold --paced
"${replay[@]}" "${standard[@]}" --work "$WORK/display" --pairs 3 --cold --paced "${browser[@]}"
"${replay[@]}" "${standard[@]}" --work "$WORK/single" --pairs 3 --arrivals 1 --cold --paced "${browser[@]}"
"${replay[@]}" "${standard[@]}" --work "$WORK/discovery" --pairs 3 --arrivals 1 --cold --paced 3 \
  "${browser[@]}" --rank-polls "$DATA/derived/soloq/mirror/NA1/rank-polls"
"${replay[@]}" "${standard[@]}" --work "$WORK/mixed" --pairs 3 --cold --paced "${browser[@]}" "${mixed[@]}"
"${replay[@]}" "${standard[@]}" --work "$WORK/mixed10" --pairs 3 --arrivals 10 --cold --paced 3 "${browser[@]}" "${mixed[@]}"
taskset -c 4 "$PY" -B "$BENCH/review_wait.py" "${release[@]}" --work "$WORK/wait" \
  --samples "$DATA/derived/soloq/mirror/NA1/samples" --ddragon "$DATA/raw/ddragon" --workers 1 \
  --archives "$WORK/inputs/transfer" --arrivals 2 "${browser[@]}"
"${runner[@]}" "$BENCH/review_lifecycle.py" "${standard[@]}" --work "$WORK/tabs" \
  --from-replay "$WORK/display" "${browser[@]}"
"${runner[@]}" "$BENCH/review_steady.py" "${standard[@]}" --work "$WORK/steady" \
  --batches 65 --arrivals 10 --max-partitions 64
"${runner[@]}" "$BENCH/review_regions.py" "${release[@]}" --data-dir "$DATA" --lake "$LAKE" \
  --work "$WORK/regions" --workers 2
taskset -c 4 "$PY" -B "$BENCH/review_ranks.py" "${release[@]}" --data-dir "$DATA" --lake "$LAKE" \
  --work "$WORK/earlier-ranks" --workers 1
"${runner[@]}" "$BENCH/review_startup.py" "${release[@]}" --work "$WORK/startup" \
  --lake "$LAKE" --pairs 3 --queries 21
"${runner[@]}" "$BENCH/review_startup.py" "${release[@]}" --work "$WORK/reuse" \
  --lake "$LAKE" --pairs 3 --queries 21 --index "$WORK/startup/index/"*.json
"${runner[@]}" "$BENCH/review_startup.py" "${release[@]}" --work "$WORK/small" \
  --lake "$WORK/disk/run-0/flat" --pairs 3 --queries 21
python3 -B "$BENCH/review_check.py" "$WORK/display/timings.json"
```

For the idle comparison, set `PREVIOUS` to a directory with a compatible incremental worker built before the digest implementation changed. The original flat binary has no incremental reader. Set `IDLE_REPLAY` to the completed ten-arrival working directory. The published comparison used the earlier worker's replay. Both workers read the exact same copy.

```bash
"${runner[@]}" "$BENCH/review_idle.py" --work "$WORK/idle" --from-replay "$IDLE_REPLAY" \
  --samples "$DATA/derived/soloq/mirror/NA1/samples" --models "$MODELS" --catalog "$CATALOG" \
  --bin "$BIN" --previous "$PREVIOUS" "${browser[@]}" --pairs 3
python3 -B "$BENCH/review_check.py" "$WORK/idle/idle.json"
```

For the memory-backed sensitivity checks, use a sufficiently large private tmpfs. The retained inputs and models can stay on disk. Keep the results private. The run directories contain raw archived data and individual match IDs.

```bash
RAM=$(mktemp -d /dev/shm/rift-review.XXXXXXXX)
"${replay[@]}" "${standard[@]}" --work "$RAM/memory" --pairs 3 --cold
"${replay[@]}" "${release[@]}" "${sources[@]}" --archives "$WORK/inputs/forward" \
  --work "$RAM/forward" --pairs 3 --cold
"${replay[@]}" "${release[@]}" "${sources[@]}" --archives "$WORK/inputs/transfer" \
  --work "$RAM/transfer" --pairs 1 --arrivals 12 --cold "${browser[@]}"
```

The [input selector](../../tools/ml/bench/review_inputs.py) checks the expected frozen population and creates links only. It also prepares a transfer case with 80 prior NA1 games and 12 LA1 IDs from the same collector. The [client fixture](../../tests/fixtures/coach/review-client.mjs) uses the regular authenticated gateway and React components. The [browser driver](../../tests/fixtures/coach/review-browser.mjs) restricts requests to the local app. The [lifecycle test](../../tools/ml/bench/review_lifecycle.py) intentionally interrupts its own stream and corrupts a private candidate copy. Expect diagnostic messages for both failures. The live reader should keep serving the previous validated snapshot.

The paired harness writes `timings.json` after each completed trial. For an interrupted experiment with that file present, repeat the same command with `--resume`. Reuse only its private work directory. The harness checks the input fingerprints, binary digests, original parent and retained flat output before continuing. Other harnesses use fresh directories.
