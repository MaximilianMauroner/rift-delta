# How quickly can a newly collected game reach match review?

This page records the prototype. The [implemented pipeline and measured browser timings](pipeline-refresh.md) cover durable refreshes, verification, rollback, client updates and fixed-release startup. The [full training measurements](pipeline-fit.md) time fresh Pro and Coach models separately from refreshes and the 640-game control.

**A local data refresh was 26.3× faster with the model already loaded and provider waits simulated.** Replaying 100 retained games through collection, processing and the review client took 66.70 seconds with a full rebuild and 2.54 seconds with incremental, streamed processing. A second batch from a different sampling window was 22.9× faster. The collector and parser ran together. The worker reused timelines for existing games and recomputed player histories in game order.

**With real rate-limit waits, the gain was 1.26×.** The same offline replay took 313.78 seconds with a full rebuild and 249.68 seconds with the stream. Most of the time went to waiting for the next allowed request. For the historical 855.265-second arrival interval, the estimated gain is 1.10×. A separate local fit of all five Coach components took 242.77 seconds through first client use. Live collection and fresh training still lack a demonstrated 20× gain.

**Start by eliminating the rebuild of historical timelines.** Keep the current release checks and publish one consistent version of the review data. Smaller releases can make the first visible answer much quicker, but later arrivals changed most of those answers in the [per-game replay](#can-smaller-releases-make-a-game-available-20-times-sooner).

These are isolated experiments on retained data. No provider, production service, release or bucket was changed. The [aggregate evidence](pipeline-timings.json) includes individual times, checks and input fingerprints. The original workspace retains the offline harness and logs in `.agents/artifacts/pipeline-speed/`. From the repository root, run `bash .agents/artifacts/pipeline-speed/replay-local.sh audit` to verify the arithmetic and parity records.

## Matched wall times

| Start and finish | Full rebuild | Prototype | Speedup | Paired range |
|---|---:|---:|---:|---:|
| Archived files to typed review, active worker | 85.49 s | 2.78 s | 30.8× | 22.9–39.1× |
| Replayed intake to rendered review, sequential stages | 67.43 s | 4.39 s | 15.3× | 13.0–18.2× |
| Replayed intake to rendered review, streamed stages | 66.70 s | 2.54 s | **26.3×** | 26.0–27.9× |
| Same stream with fresh serving processes | 69.29 s | 4.42 s | 15.7× | 15.5–15.7× |
| Same stream with standard-library JSON, active worker | 72.26 s | 3.79 s | 19.1× | 13.3–19.7× |
| Same stream with real pacing waits, active worker | 313.78 s | 249.68 s | 1.26× | 1 pair |

Each row compares a full rebuild with incremental processing. Compare times within a row. The archived-files runs faced more host contention, which helps explain their slower rebuilds. The paired ranges reflect repeat timings on one batch.

The streaming comparison used four alternating pairs. Full rebuilds took 65.83, 66.44, 71.50 and 66.96 seconds. Incremental refreshes took 2.43, 2.56, 2.56 and 2.52 seconds. Median process CPU time fell from 116.66 to 3.92 CPU-seconds. Newly published data fell from 415.30 to 17.83 MB, including the prototype's new facts and excluding the tiny release descriptor in both arms. The review request and render took about 0.37 seconds either way. **Rebuilding historical games dominated the wait.**

The parent build took 64.07 seconds once. The harness staged local models and catalogs in 1.97 seconds, verified the parent outputs in 0.89 seconds, sealed and checked working inputs in 3.42 seconds, then spent 3.88 seconds starting and exercising the service. These are separate setup measurements. Active-worker timings assume those resources already exist. In the fresh-process comparison, worker, gateway and client startup begin with the batch and compete for the same two CPUs. Assets and the previous generation are still local.

A separate repeat rebuilt the parent from the mirror in a fresh directory, then measured 64.94 seconds for the full rebuild and 2.45 seconds for the stream (26.5×). The model and data digests and all 124 rendered reviews matched. This confirmation is separate from the four paired trials above.

### Does this also work for forward sampling?

The last 100 games all came from retrospective sampling, which looks up past games. To check a different workload, I grouped eligible arrivals in hundreds from the end of the archive and chose the most recent complete group from forward sampling, which follows players after an initial rank snapshot. This group had 6,273 previous games and 100 different arrivals. The two cohorts share some historical data and use the same fixed model.

In two alternating pairs with simulated waits, the reference took 71.66 and 65.96 seconds. The stream took 3.40 and 2.60 seconds. The medians were **68.81 seconds and 3.00 seconds, a 22.9× speedup**. The paired gains were 21.1× and 25.3×. These trials used a different pair of logical CPUs on the shared host. The matches and history files were byte-identical. All 195,006 frames and 7,222,534 events matched in value. Of the 100 incoming games, 99 started earlier than the latest game already present. Histories changed in 3,346 older games. All 100 new reviews and 24 affected older reviews matched the reference in HTTP bytes, decoded values and React output.

The median time from discovery to archival in this group was **12,504 seconds**. The batch arrived over 394 seconds because many games had been discovered well before that interval. Both times are historical observations. Adding them would double-count some waiting.

## What ran

The comparison starts from the working tree after the earlier performance changes, based on commit `843fd4362`. Both sides of a pair used the same two logical CPUs, code for inference, catalog, patch, model weights, client and validation checks. The host was shared. Repeated pairs alternate which side goes first. Ratios divide the two median wall times. Stage medians need not sum to the median total. The repeats cover machine variability within each batch. Other regions, patches and batch sizes need separate measurements.

- Of 7,725 mirrored NA1 archives, all 7,573 shared with the frozen v0.3 lake had timelines and recorded arrival times. The first 7,473 formed the previous release. The last 100 in archive order formed the change. The batch size follows the [service](../../ops/systemd/rift-delta-collect@.service) default of offloading every 100 archives. This experiment counts eligible games. It does not imply a retrain after every offload.
- The full arm runs the current release build of `rift-ml-lake` against all 7,573 inputs. Both refresh arms use the same experimental local publication and serving harness, including a Rust worker that can swap datasets without reloading model weights. Each new file gets hashed, copied to sealed memory, read back and checked. A private candidate passes the repository's readiness, draft and build checks before an atomic swap. The nine v0.3 model slots stay pinned. There is no separate out-of-fold predictions file in this regional fixture.
- The authenticated request goes through the local Railway server to the native worker and back through `coachClient.review`. It must return live model output, all ten players, the requested match and a timeline within the normal six-second request limit. We request the last arrival, then separately recheck a previously cached game whose history changed. The wider timer ends after React renders the timeline, decisive moments and player ratings to static markup. It excludes browser layout and paint.
- The offline collector starts with known IDs, recorded discoveries and in-memory match and timeline responses reconstructed from retained JSON. The timer includes pacing logic, response decoding, eligibility and attribution checks, gzip archives, sample and seen-ID writes, SQLite checkpoint and final JSON state. Only the last intake comparison includes real limiter waits. The other intake trials use a virtual clock. Discovery polling, rank collection, history backfill, network waits, cross-host offload and remote publication are outside the replay.

## Why old timelines can stay in place

An event in an existing match is unchanged when another game arrives late. A player's history before that same match can change. Of the 100 incoming games, 98 started before the latest game already present. The earliest insertion reached back across 4,083 prior games. A full rebuild changed **12,938 player rows across 3,446 old games**, including history counts, skill and performance residuals. None of the 74 non-overlapping 100-game batches tested was strictly chronological.

The prototype keeps the old frame and event files immutable. It stores the match row, per-player inputs and causal rank inputs needed by the history calculation. On refresh it sorts those facts by game creation time and match ID, then replays the existing history code over the combined set. It writes complete matches and history plus just the new timeline partition. An index resolves old timelines from the verified parent. This preserves order within a game. A consumer that reads a single flat table in global order still needs a merge or a compatible partition reader.

The streaming variant also passes the same serialized envelope to the native parser while the collector compresses and archives it. Parsing is speculative until the archive and checkpoint succeed. Only the new facts are published. History replay overlaps the new timeline writes. In the ML environment both arms used the optional `orjson` encoder. The streamed variant also used it to decode successful responses. The service’s system Python lacked that package, so we disabled it in both collector paths for a sensitivity test. Those runs used another pair of CPUs during heavier host activity. The difference between rows cannot be attributed entirely to JSON handling.

## Correctness checks

- The combined matches and player history files were byte-identical to the full rebuild. All 233,037 frames and 8,593,191 events matched in schema and value when compared in their old and new partitions. Each partition preserved the order from the reference. Physical files differ.
- Both replay arms archived the same 100 compressed inputs, made 200 fixture requests and persisted the same sampling and checkpoint contents apart from run timestamps. The replay reconstructed the historical JSON. The newly compressed bytes can differ from historical gzip files.
- All 100 additions and 24 affected older games matched the stock serving binary at the HTTP byte and typed-client levels. The three React components produced identical markup for all 124 comparisons. All 24 older answers differed from their pre-refresh versions. The harness refused overlapping data, a missing generation and a candidate with an unsupported default patch, and kept the previous answers available.

## Limits imposed by collection and training

### Waiting for data

The collector's initial limits are 18 calls per second and 92 per 124 seconds per routing host. The fixture started with an empty quota window, received no limit headers and accrued 248 seconds of virtual wait for 200 successful responses. Actual header limits, retries, discovery, network time and other callers can change that figure. Keep the existing shared pacing and backoff.

The retained NA1 collector state recorded 47,633 routing requests and 7,737 archived games. This counter covers a broader set than the frozen lake. Collecting that many new games through the same endpoints requires at least 15,474 responses for the matches and timelines alone. Even if every other request were free, that would reduce the request count by at most **3.08×**. The counters do not say how many calls were avoidable or how much time those calls took.

In a separate pair the real limiter waited on the same local responses, using the system clock. It spent 246.29 seconds waiting in the rebuild and 246.47 seconds waiting in the stream. The resulting **1.26×** includes that waiting and the client render. After the final collector checkpoint, 65.61 seconds remained for the rebuild and 1.51 seconds for the stream. Part of the streaming work had already happened while collecting. The transport stayed offline. A stopped process interrupted the first rebuild attempt, so the two completed arms used separately initialized warm services.

The measured gap from the previous archive to the last of the next 100 eligible games was 855.265 seconds. The final game alone waited 620.718 seconds from discovery to archival. In a serial schedule with that same gap, adding **only post-archive processing** gives (855.265 + 85.494) / (855.265 + 2.779) = **1.096×**. This counterfactual assumes immediate processing after archival and an active service. The recorded interval already includes collection. It is not a measured live request.

For a common extra delay `d`, the streamed local ratio becomes `(66.698 + d) / (2.539 + d)`. Twentyfold speed requires `d ≤ 0.84 s`. With the observed pacing, a 20× result would have to complete the entire batch in 15.69 seconds. Waiting for quota alone took more than four minutes.

### Can smaller releases make a game available 20 times sooner?

I replayed the recorded discovery and archive times for each of the latest 100 games to estimate **the time from discovering a match ID to displaying a review for that game**. Historical timestamps supply idle gaps. Measured local work supplies processing, validation, publication, authenticated requests and React rendering. A single worker takes all available arrivals once both the timer has expired and the worker is free. Each group finishes before the next one starts. The client queries every game once in arrival order, then reads all 100 again after the last group.

| Publication policy | Releases | Median to first review | First answers changed later | Median to matching review | Data written |
|---|---:|---:|---:|---:|---:|
| Full rebuild at 100 games | 1 | 766.16 s | 0 | 766.16 s | 415 MB |
| Incremental refresh at 100 games | 1 | 694.45 s | 0 | 694.45 s | 50 MB |
| Start 10 seconds after the oldest waiting game | 42 | 21.24 s | 73 | 626.04 s | 1,855 MB |
| Start as soon as the worker is free | 94 | 13.50 s | 80 | 616.49 s | 4,148 MB |

The first answer earns credit as a matching review only when its HTTP bytes, decoded values and rendered markup equal the final full rebuild. Otherwise the matching column uses the timed second read. This models one refresh at the end. Some corrections could be available between the two reads. The final versions each matched all 124 reference reviews, including 24 older games.

The immediate policy appears **56.8× faster** if we compare only median time to the first response. With the final recheck, the ratio of medians for equivalent reviews was **1.24×**. Sending the first response immediately would require a product decision about showing provisional data, versioning it and updating it when older games arrive.

**Could an earlier correction have reached 20×?** The median deadline for this replay was 766.16 / 20 = **38.31 seconds** after discovery. I rebuilt each release and checked every version available before that deadline for games whose first answer changed. I counted an exact match as soon as the worker switched versions, even if the request and render would have taken it past the deadline. The 10-second timer could deliver the final answer in time for **16 of 100** games. The immediate policy could do so for **17 of 100**. Those counts include 22 and 103 checks of later versions, respectively. Neither schedule got half the games to the target, even under that optimistic assumption.

Repeating the policies in reverse order on another pair of CPUs gave a median of 772.23 seconds for the full rebuild. Immediate release again changed 80 first answers. Its median was 14.52 seconds at the first read and 615.79 seconds with matching answers, a 1.25× improvement. The first run's Python process wrote and validated all four results before a change to the running shell wrapper caused a syntax error on exit. The reverse-order run used the corrected wrapper. Both sets of timings are in the evidence.

The per-game prototype stores each group's frames and events once but rewrites the complete facts, matches and history on every release. This explains the extra writes compared with the streamed batch, which publishes only new facts. The timed sizes exclude the small release descriptors. The reader retained indexes for up to 100 prior timeline partitions, validated that new IDs were disjoint and rejected an overlapping snapshot. It assumes fixed dependencies and a single writer. Production would also need recovery and compaction.

Across the latest 7,500 eligible games, the archived sample records show why one batch is a poor proxy for user waiting time. Median discovery to archival was 6.45 seconds for 3,285 retrospective games and 1,573.83 seconds for 4,215 forward games. Together the median was 172.54 seconds. With the same arrivals and groups of 100, median discovery to group availability was 951.63 seconds. Even if processing and delivery then became free, a constant baseline processing cost would have to exceed roughly 2,499 seconds per group for the median to improve 20×. This bound holds the arrival schedule fixed. Timestamp differences cannot attribute the delay to individual causes.

### Fitting fresh weights

A continuous local CPU control started before Python imports, ran the standard `--coach` recipe on 640 retained NA1 games, then staged a local release with the four retained Pro slots and issued a fresh authenticated typed review. All nine manifests were checked. Training and evaluation took 234.77 seconds, the local artifact manager and release checks took 4.58 seconds for 43 files, and the client process took 3.42 seconds to its first mapped result. This uses the local world model configuration of width 32, one epoch and 60 trees. The Colab plan uses width 128, 20 epochs and 1,000 trees. No full-size training speedup was measured.

| Measured stage within training | Seconds | Next experiment |
|---|---:|---|
| Champion and world models (C1 and C2) | 86.24 | Isolate the five out-of-fold fits, which consumed 43.31 seconds here. Share immutable features and give each fold private roles, seeds, device buffers and outputs. |
| Items and runes (C3) | 82.26 | Profile 30,060 direct comparisons (37.53 seconds) and transfer gates (23.19 seconds). Compare the existing Parquet path against the default in-memory fit, preserving support and uncertainty. |
| Draft (C4) | 32.24 | Start when C1 and the match table are ready, if resources allow. |
| Ratings (C5) | 7.92 | Run alongside C3 once the required models and predictions are sealed. |

The four rows alone total 208.66 seconds. A 20× fit-to-client target allows **12.14 seconds total**. The substage timings overlap their parent stages. Follow up in the [training pipeline](../../tools/ml/rift_ml/pipeline.py), [specialist fits](../../tools/ml/rift_ml/specialists.py), [out-of-fold loop](../../tools/ml/rift_ml/world_model/products.py) and [Colab stage plan](../../tools/ml/colab/runner.py). Measure the complete path again after each change.

The [fold splitter](../../tools/ml/rift_ml/contracts/metrics.py) partitions unique start times and excludes training games that had yet to finish at the boundary. On the 214,247-game retained cohort, appending the last 100 games in *chronological* order changed all five training sets and all five scoring sets. A cache needs identical membership, features, recipe, seeds and code. Changing the fold policy or reusing stale predictions changes the evaluation.

## First use and release visibility

With the matching 214,247-game lake and out-of-fold probabilities, the stock lazy service hit the client's six-second timeout. Diagnostic runs with a longer deadline completed in a median 12.37 seconds. A separate prototype stored row locations, player form and per-game probabilities in a 221.76 MB index. Its first requests took 3.89, 4.64 and 4.83 seconds under the normal deadline. Twenty-one distinct responses matched the reference bytes and client values. Once warm, 20 other distinct requests on the original worker had a 461 ms median and 771 ms p95. Repeating one cached game understates that cost.

The [current reader](../../worker/ml-serve/src/lake.rs) indexes all four tables and computes player form on first use. The index prototype took 244.71 seconds to build and verify once under shared disk pressure, including 209.91 seconds hashing inputs. Reload agreed on all four tables' row locations, 2,142,470 player forms and 178,540 distinct out-of-fold probabilities. A changed input, bad index digest and truncated index were rejected. At the observed median savings of 7.73 seconds per cold request, a separate 244.71-second preparation pass would take about 32 starts to recover. A local file stamp is only a change detector. Bind a production index to authenticated immutable source and release digests. Emit row locations during the original write and share the publication integrity pass to avoid another full scan.

A separate local rotation test changed the generation pointer from A to B. The [supervisor](../../scripts/model-inference-supervisor.mjs) continued serving A, an existing [client](../../src/domains/coach/client.ts) cached capabilities for A and a new client advertised B. After a controlled drain the worker served B but the original client still reported A. The supervisor intentionally keeps its generation until restart and normally drains after five idle minutes. Publishing files alone does not establish when a user sees the new release.

## Implementation order and acceptance criteria

1. **Keep the refresh independent of training.** In the [collector](../../tools/collect/collector.py) emit an idempotent record only after durable archival. Carry the archive and parent digests, actual match ID, patch and parser version. Bound speculative parsing and recover from the archive after interruption. Preserve coverage, pacing and checkpoint recovery.
2. **Make the [lake](../../worker/ml-lake/src/lib.rs) safe for multiple generations.** Version eligibility, catalogs, rank observations, history logic, schema and source precedence. Resolve duplicate IDs exactly like the full index. Rebuild when a prior winner changes, a dependency changes, or a chain cannot be verified. Compact partitions off the request path and include that work in sustained-throughput results. Use the single-update stream for the first implementation. The multiple-release experiment shows why rewriting every player's history per arrival is expensive.
3. **Publish a coherent [serving snapshot](../../worker/ml-serve/src/app.rs).** Bind model, data, index, probabilities, patch and catalog together. Reject stale or missing dependencies. Validate a new match and a changed old match alongside the existing [release checks](../../scripts/model-artifacts.mjs). Switch atomically, isolate caches, refresh client capabilities, let in-flight requests finish on their original snapshot and retain rollback. Preserve authentication, the six-second deadline and normal idle shutdown.
4. **Measure time in the collection queue.** Split discovery-to-archive time into pending work by sampling regime, time waiting for an allowed request, transport, retries and local writes. Preserve the same coverage and shared request limits. Separate time waiting to form a batch from processing time and track revisions to earlier answers.
5. **Recheck end to end.** Repeat on multiple regions, changing rank data, duplicate and incomplete records, interrupted transfers, successive batches and concurrent traffic. Compare against full builds and stock reviews. Verify chronological evaluations separately. Record discovery, archive, transfer, validation, release, first matching client response and browser paint per generation, with warm and idle p50/p95, CPU, peak memory, bytes and compaction cost. Claim live 20× only after comparable complete cycles demonstrate it.
