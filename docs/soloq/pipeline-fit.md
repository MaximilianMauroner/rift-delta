# From retained inputs to the first model result

This measures **fresh fitting** through authenticated use in Chromium on the same host as the model. All training and heavy ML work must run in a private Google Colab runtime. For arrivals under a fixed set of weights, see the [collection and refresh measurements](pipeline-refresh.md). The measurements describe the listed hardware and recipes. They cannot establish a training speedup across hosts or a live provider’s latency.

## Pro

Each run rebuilt game and series tables from the retained raw Pro source. The [driver](../../tools/ml/bench/train_to_client.py) compared chronological game and series membership, intervals and outcomes against the corresponding frozen tables before fitting all four Pro models. **16,154 games** is the earlier full corpus. **20,004 games** is the larger retained release. They contain 7,711 and 9,347 series respectively. Draft data was available for 16,056 and 19,897 games.

### Fresh Pro runs on Colab

The private high-memory instance reported an AMD EPYC 7B12, eight logical CPUs, 50.99 GiB RAM and Python 3.12.3. We restricted the process tree to CPUs 2 and 3, with one training thread and one worker. Run order was 16,154, 20,004, 20,004 and 16,154 games. Each fit used a fresh directory. We left filesystem caches intact.

| Wall seconds | 16,154 games, run 1 | Run 2 | 20,004 games, run 1 | Run 2 |
|---|---:|---:|---:|---:|
| Imports | 1.94 | 1.72 | 2.56 | 1.70 |
| Rebuild and compare tables | 3.63 | 3.29 | 4.94 | 4.78 |
| Fit, evaluate and export P1–P4 | 39.78 | 37.67 | 48.49 | 49.68 |
| Verify and package | 1.37 | 0.64 | 0.67 | 0.66 |
| Launch through displayed grade | 6.25 | 2.62 | 2.53 | 2.38 |
| **Total** | 52.97 | 45.93 | 59.18 | 59.21 |

The four intervals below are **inside** the fit row. Other work in that row includes reading the rebuilt inputs, evaluation, serialization and checking the trained game list and probabilities.

| Seconds within the fit | 16,154 games, run 1 | Run 2 | 20,004 games, run 1 | Run 2 |
|---|---:|---:|---:|---:|
| P1 chronological replay and model selection | 19.92 | 18.45 | 24.63 | 25.67 |
| P2 player ratings | 11.20 | 10.96 | 13.71 | 13.90 |
| P3 draft | 4.10 | 4.25 | 5.24 | 5.41 |
| P4 style | 1.74 | 1.65 | 2.02 | 2.08 |

Each corpus produced identical evaluation, served manifest, HTTP and displayed-text SHA-256 values across its two runs. Neither corpus needed a retry. The [Chromium fixture](../../tests/fixtures/coach/pro-client.mjs) mounts the actual Pro draft panel with ten picks, selects the side and clicks **Grade draft**. It checks the denial of an unauthenticated request, one cold worker, a live estimate, all ten champion grades and both percentages against the response. This includes the component and the real gateway. It excludes browsing to the panel and entering the ten picks.

### Historical shared CPU measurements

Before the switch to Colab, the same cohorts took 219.31 and 62.22 seconds for 16,154 games and 159.59 and 93.79 seconds for 20,004 games. The shared host's one-minute load average at the end of the smaller fit fell from 20.86 to 8.40 between runs. Hardware, load and caching differed from the Colab runs. We exclude these older totals from the [fresh timing evidence](pipeline-fit-timings.json).

## Coach

The full retained input is the frozen v0.3 lake. It contains **214,247 games, 6,401,100 frames, 243,458,466 events and 2,142,470 player histories** across 12 regions and patches 16.20–16.24. The run verifies that it contains no EUW1 games on patch 16.24. The new workspace links to an isolated directory containing only these four regular files. Reading and hashing all 11,729,077,839 input bytes is timed. No examples, tensors, model weights, decisions or predictions come from another Coach run. The original acquisition, conversion into frozen tables and staging the immutable input directory are outside the clock. The current mutable archive and default eligibility cutoff do not identify this exact cohort.

The [Coach driver](../../tools/ml/bench/coach_fit.py) uses the [compact recipe](../../tools/ml/rift_ml/coach_train.py). It extracts outcome-free examples and generates the timeline features, structures and player form from the staged inputs. C1 pretraining uses two epochs for the initial fit, one per temporal fold and two for each of five hidden-champion tests. C2 has width 32, four layers, one epoch and 60 trees. It uses the default adaptive tree sampling policy without a game limit. The larger research configuration uses width 128, 20 epochs and 1,000 trees. Its elapsed time cannot be inferred from this compact fit. The compact GPU path uses bfloat16 for neural work on the L4. When at least 5,000 training games qualify, C2 trains the neural model and the independent CPU trees concurrently. The stage timer counts this overlap once.

Each of five chronological folds excludes any earlier game still running at its cutoff. The driver checks the held-out game order and every scored frame index, verifies the fold files and combines their predictions for C3 and C5. It builds new decision rows, fits all three specialist models and checks rating stability. A new index binds the frozen inputs to these fresh out-of-fold predictions. The first client result is a held-out match on the production-built Coach review page through a local gateway and a cold worker.

### Full Coach run on Colab

The private runtime had an NVIDIA L4, a 2.20 GHz Intel Xeon with 12 logical CPUs and 52.96 GiB of RAM. The GPU driver reported 23,034 MiB and PyTorch reported 22,563 MiB available to the device. It ran Python 3.12.3, PyTorch 2.15.0 with CUDA 13.2, six training threads and four item-model workers. Neural training used batches of 32 with compilation disabled. The input directory was linked and read in full. The output directory started empty.

| Stage | Wall seconds |
|---|---:|
| Imports and setup | 5.03 |
| Read and verify the four input tables | 38.45 |
| Build C1 examples | 7.91 |
| Encode 6,401,877 rows | 154.13 |
| Fit C1 on 1,280,940 eligible examples | 48.31 |
| Fit, calibrate and evaluate the initial C2 | 611.67 |
| Train and score the five chronological folds | 1,132.12 |
| Evaluate C1 with champions held out | 101.54 |
| Merge and evaluate the out-of-fold predictions | 4.97 |
| Extract 30,650,768 decisions for C3 from 178,540 games | 134.03 |
| Rank paths, fit and evaluate C3 | 11,413.73 |
| Fit and evaluate C4 draft advice | 173.70 |
| Fit and evaluate C5 player ratings | 189.92 |
| Verify and package nine serving slots | 0.92 |
| Prepare and validate the review index | 98.38 |
| Interruption and input recheck | 46.39 |
| Launch through the displayed review | 13.94 |
| **Total elapsed** | 14,175.16 |

The first full run took **3 hours 56 minutes 15 seconds**. Ranking, fitting and checking C3 consumed 80.5% of the total, excluding decision extraction. The serving package occupied 56.59 MB and the index 91.98 MB. No browser retry was needed. Of the 13.94 seconds from restarting the driver through display, the review fetch took 3.09 seconds and rendering took 119 ms.

The linked-input check stopped the first driver immediately after index preparation. Only the overlay directory number had changed. The [recovery audit](pipeline-directory.json) checked the original boot, all 153 input file identities, 65 source digests and 493 output identities, and reread 11,729,077,839 bytes against the original SHA-256 values. The checks took 33.39 seconds of the 46.39 seconds charged to recovery. We preserved both private continuity records and verified they differ in exactly one directory number. The same monotonic clock spans both invocations. Every recorded stage through index preparation and the original predictions and package remained intact. The launch row includes reloading the runtime after recovery.

The initial fit and five folds included 546.03 seconds of CPU tree fitting and 483.67 seconds of neural training. **452.47 seconds overlapped.** Their combined elapsed intervals occupied 577.23 seconds. They are part of the stages above. Separate training would also change CPU contention, so this overlap alone cannot establish time saved. The initial fit spent 115.00 seconds fitting trees and 125.33 seconds fitting the neural network.

| Chronological fold | Training games | Held-out games | Scored frames | Wall seconds |
|---|---:|---:|---:|---:|
| 1 | 35,623 | 35,708 | 998,051 | 163.27 |
| 2 | 71,276 | 35,706 | 1,029,314 | 200.79 |
| 3 | 106,943 | 35,709 | 1,054,785 | 236.10 |
| 4 | 142,474 | 35,708 | 1,060,112 | 244.56 |
| 5 | 178,265 | 35,709 | 1,052,123 | 287.39 |
| **Combined** | Overlapping training sets | **178,540** | **5,194,385** | **1,132.12** |

Across the 178,540 games, pregame log loss was 0.69264 using champions alone and 0.68567 with player history. Expected calibration error was 0.00699 and 0.00895 respectively. The in-game predictions had a frame-weighted log loss of 0.52287 and calibration error of 0.00536. The scores describe this particular compact fit on retained games. They do not establish that it should replace a served model.

The first fit saved 141 item groups. It returned 5,448 direct item comparisons for the first legendary purchase, 7,929 for the second and 7,197 for the third. Of 1,664 first-purchase recommendations, 1,633 were Descriptive, seven Strong, 16 Lean and eight Toss-up. None used the Transferred tier. With 173 champions split across five held-out groups, log loss was 0.693125 versus 0.693139 for the baseline. This difference is small. The 64 randomized checks averaged −0.017 percentage points. For the two most common items, the mean lead difference fell from −165.55 gold to 0.03 after adjustment.

C4 scored 42,852 test games. Its draft log loss was 0.69095, compared with 0.69132 without interactions. C5 checked 107,120 player ratings. Flipping the win label changed none of them, and doubling only the duration input made no difference to the tested predictors. The largest discrepancy between the attributed and actual probability swings in 12 replayed games was below 10⁻¹⁵.

### What survived the eight-worker run

The second L4 fit started with the same four input tables and the revised item code. We raised the item worker limit from four to eight. **The last retained checkpoint is the end of fold five.** Colab ended the session before we downloaded a completed fit or its final browser report. The live log showed extraction of 30,650,768 decisions. We cannot tell whether the job finished, how long the item fits took, or whether the second serving package and browser result agreed with the first.

The [saved checkpoint](pipeline-progress.json) records the same table digests, training recipe, neural precision, training examples, encoded rows, native binaries and initial C2 scores as the first run. The measured request latency differs. All five prediction file digests agree, covering 178,540 held-out matches and 5,194,385 frames. The checkpoint retains the digests of the second run's prediction files. The first run's prediction files are also retained privately.

| Time in seconds | First fit | Second fit through fold five |
|---|---:|---:|
| Setup through initial C2 evaluation | 865.51 | 856.12 |
| Five chronological folds | 1,132.12 | 1,154.27 |
| **Elapsed through fold five** | **1,997.63** | **2,010.38** |

During the second run, 463.02 seconds of the 491.92 seconds of neural C2 training overlapped the 552.83 seconds of CPU tree work. These are nested intervals. The item worker limit affects later stages.

**A 20× full-fit improvement over the first run would require a displayed review within 708.76 seconds.** The second run had already exceeded that time before any item fitting. The [checkpoint checker](../../tools/ml/bench/train_repeat.py) rejects missing folds, changed predictions or the addition of a total, a serving package or a client result to this partial record. The separate item experiments below describe their own workloads. We have no measured end-to-end speedup for a fresh Coach fit.

### C1 example extraction

The [reader](../../tools/ml/rift_ml/entities/__init__.py) processes complete games in frame order. It reads only the needed columns. A trailing game can span several batches. We combine the match columns once, ignore repeated copies of an item in the same slot and game, and sort distinct nonzero items per player. Decoding the next frame batch overlaps one pending block of CPU work. Patches, champion IDs and player choices stay raw until the vocabulary for the particular training window is known. Role assignments, future frames and outcomes from other games cannot enter the profile.

On the same six-thread L4 host, the [comparison](pipeline-examples.json) processed all **2,142,470** player examples twice. With the new reader first, it took 7.56 seconds and the original took 176.34. With the order reversed the original took 176.06 seconds and the new reader took 7.60. The ratio of medians is **23.25× for this stage**. The comparator checked every column and row in order, including every float32 bit of the ten profile fields. Both runs produced the same digest. The [boundary tests](../../tools/ml/tests/test_columnar_examples.py) include repeated minutes, tied final frames, unknown matches, signed and duplicate item IDs, missing minutes, all-zero inventories and changed match outcomes.

### Direct item comparisons

The [fold check](../../tools/ml/rift_ml/choices/estimator.py) counts which match folds contain each of the four combinations of item and outcome. Each combination must occur in at least two folds. Otherwise holding out its only fold would leave a training arm without a win or a loss. Checking all four counts before fitting avoids starting a series of regressions that would fail at a later fold. The check uses the same match assignment, after eligibility and affordability have been applied. Supported pairs still fit all the models and compute the full influence function.

The [four runs](pipeline-direct.json) used 152,473 first legendary purchases in the same order, drawn from 2,588,942 decisions in 15,146 games across two regions. The driver supplied fixed C1 embeddings. This sample uses ordinary purchase features without the full run's held-out offsets. Each run covered two patches and all five roles. All **4,546 attempts**, including 1,631 successful estimates, produced the same sequence of results. The complete model export for those ten groups also matched. The old check started 33,139 logistic fits and the new check started 24,465.

| Wall seconds | Original, first | Early check, first | Early check, second | Original, second |
|---|---:|---:|---:|---:|
| Inside direct comparisons | 101.86 | 91.24 | 93.21 | 101.24 |
| Complete groups including direct comparisons | 164.96 | 154.74 | 162.41 | 164.31 |

The ratio of medians was **1.10×** for direct comparisons and **1.04×** for the measured group fits. The latter includes transfer checks and instrumentation. Both exclude loading inputs and exporting the model. The two pairs used fresh Python processes on CPUs 0 and 1 of the high-memory CPU Colab instance, with one worker and one BLAS thread. The two timing rows overlap.

The [Newton solver check](pipeline-solver.json) kept the early fold check enabled on both sides. The previous loop recomputed the loss at the accepted point at the beginning of each new step. The new loop keeps the accepted loss, coefficients and logits, including after a line search halves a step. It also prepares the diagonal indices once per fit. In separate untimed audits all 24,465 solves matched byte for byte for coefficients, Hessians and residuals. The direct effects and exported groups matched the preceding study.

| Wall seconds | Revised, first | Previous, first | Previous, second | Revised, second |
|---|---:|---:|---:|---:|
| Inside direct comparisons | 85.21 | 91.26 | 92.14 | 89.26 |
| Complete groups including direct comparisons | 148.31 | 154.53 | 155.91 | 155.01 |

With the same sample and CPU limits, direct comparisons went from a median 91.70 to 87.23 seconds (**1.05×**). The complete groups took 155.22 and 151.66 seconds (**1.02×**). These are small changes over two pairs. The tests cover backtracking, unidentifiable fits and a stalled line search.

### Ranking item paths

The [path estimator](../../tools/ml/rift_ml/choices/build_paths.py) groups alternatives by the common purchases through their first divergence from the reference. Only alternatives with identical observations and match folds share a fit. The reference arm is evaluated once per group. Up to 32 continuation weight vectors can be reused within that group. A path that ends at the fork leaves subsequent purchases unrestricted. For constrained paths the calculation keeps games that ended before the next purchase. It still normalizes weights among the players who could make that purchase.

The [ranking code](../../tools/ml/rift_ml/choices/serve.py) counts how many observations in each arm could have positive weight, including games ending early. Effective buyer count can only be smaller. With no transfer donors a path needs at least 40 in each arm to qualify for anything beyond Descriptive. The code can also stop after the fork when the measured share, overlap or balance rules exclude every reportable tier. Fits with more than 50,000 legendary purchases can read distinct roles in separate worker processes. Each process opens its own files in slot order.

The [effect audit](../../tools/ml/bench/train_paths.py) disables the early exclusions and compares every candidate independently. It covers the effect size, uncertainty, effective buyer count, fork, both retained counts, maximum weight, share, overlap and imbalance. A second check verifies that each successful estimate the screens would drop fails the stated rule. The timed runs enable the screens and compare every exported path summary. Their clocks include reading the role files, worker startup, estimation and collecting results. The common Parquet partition and the separate exhaustive audit are excluded.

The [paired measurements](pipeline-paths.json) used 420,655 legendary purchases from the same 15,146 games. Across **3,891 candidates**, 3,053 estimates succeeded. Every estimate matched the independent reference, with 3,632 propensity calls in place of 12,614 during the exhaustive audit. Of the successes, 1,212 failed the observation bound and 840 failed the share, overlap or balance rule. These counts can overlap. Both implementations returned exactly the same 1,155 summaries, including 1,141 Descriptive, nine Lean and five Toss-up results.

| Ranking 420,655 purchases | First pass | Reverse pass | Median | Relative speed |
|---|---:|---:|---:|---:|
| Independent comparisons, one worker | 105.66 s | 106.84 s | 106.25 s | 1.00× |
| Shared comparisons, one worker | 22.52 s | 23.20 s | 22.86 s | 4.65× |
| Shared comparisons, four workers | 8.65 s | 8.49 s | 8.57 s | **12.40×** |

These runs used CPUs 0–5 of the CPU Colab instance and one BLAS thread per worker. The second pass ran the three methods in reverse order. The shared comparisons used the revised Newton solver. A preceding comparison with the earlier solver took 108.26 seconds for independent ranking and 9.31 seconds with four workers. **12.40× applies to this ranking step alone.** The count of successful estimates is larger than the count of summaries because multiple alternatives can feed a single recommendation.

We also reranked the first full Coach model's **4,958,110 legendary purchases** with its original out-of-fold predictions on the L4 host. Four workers ranked 1,664 groups in 176.39 seconds after partitioning. The 1,653 returned summaries matched the original C3 export exactly, including 1,412 Descriptive, 148 Lean, 20 Strong and 73 Toss-up results. This check shared the machine with untimed tests. It establishes agreement with the saved model. The first fit did not separately time that ranking step.

### Four or eight item workers

The [worker test](pipeline-workers.json) timed the complete item fit from a decision file through export. Each trial used the same eight logical CPUs on the high-memory CPU Colab instance, the same source and fixed embeddings, and 2,588,942 decisions from 15,146 games. All 139 group manifests and the final model matched across four fresh fits. The exporter wrote 281 cell entries and 278 arrays each time.

| Worker limit | First pair | Reverse pair | Median elapsed | Median CPU time | Median peak memory |
|---|---:|---:|---:|---:|---:|
| Four | 336.20 s | 340.15 s | 338.17 s | 1,279.95 s | 2.47 GiB |
| Eight | 294.08 s | 289.32 s | 291.70 s | 2,039.05 s | 3.88 GiB |

Eight workers ran first, then four, four and eight. The higher limit saved **46.47 seconds** at the median, or **13.7%** of elapsed time. It used 59.3% more CPU time and 57.5% more peak memory. Peak memory sums resident sizes sampled every 100 ms across the process tree, which can count shared pages more than once. On a dedicated runtime with enough memory, use eight for shorter elapsed time. Four costs less CPU time on this sample. The comparison includes at most five concurrent roles and excludes decision extraction and the subsequent validation tests. The full Coach fit has different hardware, many more games and held-out predictions.

### Parallel checks for spurious item effects

After fitting C3, the [diagnostic](../../tools/ml/rift_ml/choices/validation.py) shuffles which of two items each buyer chose and estimates the adjusted difference again. It checks that 64 randomized estimates are centered near zero. The [comparison](pipeline-placebo.json) selected the 17,498 purchases of the two most common first legendary items among 152,473 purchases in the two-region sample. All twelve trials returned the same 64 estimates, in the same order, byte for byte.

| Median of two trials | Original loop | Revised loop, one worker | Revised loop, four workers |
|---|---:|---:|---:|
| Threads, discarded | 19.05 s | 18.75 s | 27.10 s |
| Processes, selected | 19.47 s | 19.66 s | 6.26 s |

Each experiment started with the original loop, then four workers and then one. It repeated those trials in reverse. The process version was **3.11× faster** than its reference. Median CPU time increased from 19.63 to 23.77 seconds and median peak resident memory across processes increased from 0.50 to 1.05 GiB. Those clocks include worker startup and all five match folds for every draw. They exclude loading the decisions, fitting the initial model and running other checks.

The parent generates the permutations from the original seed. Each process prepares its own fold matrices once per block of at most 16 draws. The parent collects blocks in submission order and propagates any fitting error. It applies the centering rule once to all results. The automatic path uses up to four processes within `RIFT_ML_WORKERS` for 10,000 or more observations and at least 16 draws. Smaller checks stay serial. These thresholds limit overhead and have not been tuned across sample sizes.

### Interrupted historical runs

The second shared-VM attempt hit a memory allocation error **after encoding and before any training**. Linux refused a copy-on-write mapping for the 43,532,763,600-byte tensor. The [reader](../../tools/ml/rift_ml/world_model/games_io.py) and the benchmark now request a read-only mapping when role assignments live separately. For this one recovery, we retained the original report and checkpoint, reviewed the two reader changes, and updated only their source digests in the local recovery record. We verified all five preprocessing outputs against their saved file identities, plus the same inputs, assets, other sources, binaries and machine boot. The original timing file still had SHA-256 `8f99b2a520cc4b1b8ea1872f24860584be3b5f07b2965b36091b752848d1c727` at restart. The clock includes **101.24 seconds** from the end of encoding through recovery. Ordinary `--resume` rejects source changes. The partial run recorded 2,595.74 seconds through C1, including recovery. We stopped it during C2, before it could produce a full fit. The Colab run starts fresh from all four tables. No local checkpoint, fitted weight or elapsed interval carries over.

### Small control and recovery checks

The [five GPU controls](pipeline-exports.json) used 640 games each, six training threads and four C3 workers on the L4. They took 88.41, 85.37, 86.96, 85.91 and 89.06 seconds through Chromium, with no retries. The first run used the earlier example generator. The next four used the batched reader. The fifth used the revised path ranking, logistic solver and randomized checks. All five chronological prediction files, 91,075 decisions by count, evaluation results, returned HTTP bytes and displayed reviews agreed. These short fits do not use the large-cohort role policy or concurrent trees.

The first two runs produced different C3 package digests. The 260 entries and 248 arrays matched, including every array byte. The workers had inserted their results in a different order. The [exporter](../../tools/ml/rift_ml/choices/serve.py) now sorts dictionary keys and archive entries while preserving option and array order. Re-exporting the first two models matched the final three fresh fits byte for byte. All 135 saved group digests also matched across the last three fits.

A historical 640-game CPU control with one training thread took **469.65 seconds** through Chromium and needed no retry. It scored 15,557 held-out frames for 533 games. Replaying all 91,075 decisions through the revised C3 fit and reloading its 135 saved groups matched the original control's 260 cell entries and 248 arrays exactly. These numbers describe the small control only. The [historical 242.77-second control](pipeline-performance.md#fitting-fresh-weights) used different input and client boundaries.

The [role comparison](pipeline-roles.json) forces the large-cohort storage policy on those 640 games. The original approach wrote the inferred role and the share of games played off role into every frame. The revised path packs frames once on the CPU and recomputes only those values per game for each chronological split. Every split reads its own prior, using only earlier completed UTC days. With at least 2,000 games, set `RIFT_ML_MMAP_DIR` to a private scratch directory to use this policy in a CPU Colab fit. The benchmark and the regular `--device cuda` command set it automatically.

An early packed implementation broke assignment ties differently in float64. We stopped the first full measurement while fitting C2 and restarted from the four verified inputs. Its incomplete elapsed time is excluded. Both paths now use the same float32 solver. They preserve the original vote precision even with half-precision staging. The [comparison driver](../../tools/ml/bench/train_roles.py) matched all 630 eligible primary lobbies and their frames, six tree matrix and label comparisons, the C2 model manifest, calibration scores and all five held-out prediction files byte for byte. It also checked the final fold-specific roles. In this control, 46 role indicators legitimately changed after the primary fit. Reading those final indicators as if they were the initial fit would give the wrong comparison. The check demonstrates agreement on this control only.

The [choice tests](../../tools/ml/tests/test_native_choices.py) interrupt a multi-worker fit after two groups, compare the resumed model to the in-memory fit and reject a changed manifest. The [prediction tests](../../tools/ml/tests/test_c2_prior_batching.py) compare 1,107 requested predictions across two batches in their original order. The [clock tests](../../tools/ml/tests/test_pipeline_timing.py) check elapsed recovery time and substitution of measured inputs or outputs.

## A visitor using Pro and Coach

The [combined release](pipeline-joint.json) contained the four fresh Pro slots from the first 20,004-game fit and the five fresh Coach slots from the first full fit. Both authenticated browser checks returned the same grades, probability curve and rendered results as the separate runs. Preparing an index for this particular combination took **95.80 seconds** and occupied 91.98 MB. These measurements do not add together the two training clocks.

The [twelve visits](pipeline-visit.json) used one new gateway and browser per visit on the L4 host. A single authenticated tab opened Pro Matches and graded a draft, then opened a Coach review, or did the same tasks in reverse. Each row gives the middle of three complete visits. The two page times come from that same visit and include any retries.

| Opened first | Reader | First page | Second page | Both pages | Deadline misses over three visits |
|---|---|---:|---:|---:|---:|
| Pro | Flat | 7.753 s | 5.733 s | 13.486 s | 0 |
| Pro | Indexed | 2.769 s | 1.016 s | 3.786 s | 0 |
| Coach | Flat | 12.450 s | 0.899 s | 13.349 s | 3 |
| Coach | Indexed | 2.945 s | 0.883 s | 3.829 s | 0 |

With Pro first, the index made the median visit **3.56× faster**. With Coach first it was **3.49× faster**. Every flat visit starting with Coach retried once. The six indexed visits finished in 3.77–3.86 seconds with no retries. At those median savings, the preparation cost is recovered after 10 cold starts with Pro first or 11 with Coach first. Many visitors can share one running worker, so these numbers apply to cold starts only.

All visits checked the same ten files from the matched 5,387-game snapshot, the 3,039-game season view, the selected game and all ten picks, the grade and the displayed review. The [procedure](#verify-the-combined-private-release) includes both page loads, clicks and rendering over loopback. It excludes login, browser launch, reading time and the public network.

## Measurement and reproduction

The **historical** machine was a shared Linux x86-64 VM with an Intel Core i7-6700K reported at 4.00 GHz, six logical CPUs, 19.5 GiB RAM and Python 3.12.3. No GPU was used. Pro ran with one training thread, one worker and CPU affinity 2,3. Coach used two training threads and two workers on CPUs 1,3. Affinity does not reserve the cores. Other workloads shared the CPU, memory and disk. Filesystem caches were left intact.

The monotonic clock starts before importing the ML stack and opening the training data. It includes preprocessing, fitting, evaluation, model export, verification, the local serving package, gateway, worker and Chromium startup, authenticated API calls, any client retries and DOM checks after two animation frames. It stops before teardown. For each product only the other product's slots come from the retained companion. The server verifies all nine slots. The driver rejects a reused work directory for a new run. Compiling native programs, building client assets, provisioning dependencies, publication or download of a remote release and live provider traffic are outside these times.

The [aggregate timings](pipeline-fit-timings.json) retain unrounded intervals, host load, coverage, model and response digests and retry counts. Each `stages` list sums to its own `totalSec`. The `details` timings are nested. The optional CPU times include exited children only. Peak RSS is the larger of the driver and child process high-water marks reported by Linux, not a simultaneous total. It can include file mappings. For an interrupted process the peak only covers the final invocation.

### Prepare a private Colab runtime

Use separate private runtimes for Pro and Coach, one after the other. Allocate a high-memory CPU runtime for Pro and an L4 GPU runtime with at least 50 GiB RAM and adequate scratch storage for Coach. The encoded frame file alone is 43.53 GB. Use a fresh private directory and check free space before staging inputs. Do not copy credentials, mounted drives, unfiltered project directories or the whole artifacts tree. The [runtime check](../../tools/ml/rift_ml/compute.py) rejects training on the coding VM, including small fits and resumes.

Open each session with the [Colab runner](../../tools/ml/colab/runner.py), never with `colab new`: a session opened by hand has no time limit. With the plan below the runner opens a session, holds it, and stops it after 8 hours at the latest (`--total-limit-h`). It must keep running the whole time, so leave it in its own terminal. It starts only while the account has no other session, so finish Pro before Coach. The limit applies to each session: both together may take 16 hours, and about 19 in the worst case, when saving and stopping also take as long as they can. It saves nothing of the work below: download the outputs before the limit. If it ends with "still open and costs money", it holds nothing: run the stop command it shows.

With the authenticated Colab CLI, use a unique session name for each job. From the controller, stage the source and retained inputs only. The [table transfer](../../tools/ml/colab/stage_tables.py) reads each original file sequentially at a capped rate and verifies its [expected size and SHA-256](../../tools/ml/colab/coach-tables.json) on the Coach runtime. Repeating the transfer after disconnection resumes at the last received byte. Use an existing Colab SSH identity or set `COLAB_SSH_IDENTITY` to its path. Keep the sessions private and supervised until the outputs have been checked and copied.

```bash
set -euo pipefail
umask 077
cat > hold.json <<'JSON'
{"remote_root": "/content", "setup": [], "stages": [
  {"name": "ready", "command": "mkdir -p ready && date > ready/at", "outputs": ["ready"]}]}
JSON
```

In its own terminal, for Pro:

```bash
python3 -B tools/ml/colab/runner.py --plan hold.json --keep-session \
  --session "$PRO_SESSION" --gpu none --high-mem --out "$PRO_SESSION-runner"
```

In its own terminal, for Coach, once the Pro session is stopped:

```bash
python3 -B tools/ml/colab/runner.py --plan hold.json --keep-session \
  --session "$COACH_SESSION" --gpu L4 --out "$COACH_SESSION-runner"
```

In another terminal, while the runner holds the Coach session:

```bash
ionice -c 3 nice -n 19 python3 -B tools/ml/colab/stage_tables.py \
  --session "$COACH_SESSION" --lake "$COACH_LAKE" --mib-per-sec 6
```

All commands below through the artifact audits run **on Colab**, from the repository root at `/content/rift-fit`. Supply the current source, both package manifests and lockfile, app build inputs, tests, scripts, ML package and benchmark drivers. Install the [pinned ML environment](../../tools/ml/pyproject.toml) with the explicit Python interpreter. Colab can have a different default interpreter. Use the same binaries and prebuilt browser assets in every paired experiment.

```bash
set -euo pipefail
umask 077
cd /content/rift-fit
df -h /content
export PYTHONPATH="$PWD/tools/ml" PYTHONDONTWRITEBYTECODE=1
python3 -B -c 'from rift_ml.compute import require_colab; require_colab()'
uv venv --python /usr/bin/python3.12 .venv
uv pip install --no-cache --python .venv/bin/python -r tools/ml/pyproject.toml onnxscript
npm install --prefix /content/tooling --no-audit --no-fund node@24.21.0 pnpm@11.16.0
export PATH="/content/tooling/node_modules/.bin:$PWD/.venv/bin:$PATH"
pnpm install --frozen-lockfile
node node_modules/playwright-core/cli.js install --with-deps chromium --only-shell
PY="$PWD/.venv/bin/python"
export ORT_DYLIB_PATH=$(realpath .venv/lib/python3.12/site-packages/onnxruntime/capi/libonnxruntime.so.*)
export NODE_ENV=production TSX_TSCONFIG_PATH="$PWD/tsconfig.app.json"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_MAX_THREADS=1
export RIFT_ML_READ_GAMES=native RIFT_ML_COMPILE=0
unset RIFT_ML_MAX_TREE_GAMES RIFT_ML_TREE_STRIDE RIFT_ML_NATIVE RIFT_ML_MAX_CREATION_MS
unset RIOT_API_KEY DISCORD_ALERT_CONFIG
mkdir -p "$PWD/scratch"
export TMPDIR="$PWD/scratch"
BIN="$PWD/bin"
export RIFT_ML_NATIVE_DIR="$BIN"
BENCH="$PWD/tools/ml/bench"
CATALOG="$PWD/kit-catalog"
MODELS="$PWD/fixed"
```

Stage the verified native release binaries in `bin`. Pro needs `rift-ml-serve`. Coach also needs `rift-ml-encode` and `rift-ml-choices`. The [refresh suite](pipeline-refresh.md#reproduce-the-offline-runs-in-colab) needs `rift-ml-lake` as well. If building new binaries, run the following in Colab with the pinned Rust toolchain installed. Record their digests separately from the retained release.

```bash
cargo +1.98.0 build --manifest-path worker/Cargo.toml --release --locked \
  -p rift-ml-lake -p rift-ml-encode -p rift-ml-choices -p rift-ml-serve -j 2
BIN="$PWD/worker/target/release"
export RIFT_ML_NATIVE_DIR="$BIN"
```

### Verify the native release on Colab

The [native checks](pipeline-native.json) used a fresh release build on the high-memory CPU runtime. The 64 Rust sources and manifests matched the working tree. Formatting, Clippy with warnings denied and all 88 tests in the four ML crates passed, including five retained-artifact tests and seven server checks. The measured binaries and the rebuild have different digests. The report lists them separately.

The Python checks passed 25 native lake, encoding and purchase tests, 17 lake and contract tests, 13 Pro tests and nine selected server tests. The collector passed 88 tests. The server comparison used the five retained Coach models, four full Pro models from the 20,004-game fit and the 225,494 held-out rows matching the 7,573-game lake. Across 128 requests including error handling, all status codes, keys, strings and value types matched. The largest numerical difference was 0.00000401 with tolerance 0.0001. The checks also exercised a slim export, an ONNX choice head, missing data and remounting a restored model.

On the L4 runtime, the combined fresh release passed eight native serving tests. On the full 214,247-game lake, all 108 responses across seven routes agreed with the Python service, with a maximum numeric difference of 0.00000597. This included 54 successful responses and 54 error responses.

The [application tests](../../tools/ml/tests/test_e2e_integration.py) also check the difference between a supported draft and a supported item setup. Only patches 16.23 and 16.24 supplied item decisions from the held-out folds. A locked pick on 16.22 returned the ten role estimates with no setup, and asking for builds returned HTTP 422. On 16.24 the same top pick received valid runes, shards, summoner spells and a build. A separate mid matchup changed the recommended spells with an explicit reason and preserved the starting items. We kept the original 16.22 starter comparison for the release that covers that patch.

Eight of nine application tests passed on the first attempt. The original ninth test expected a setup on 16.22. It passed separately with the patch and missing-evidence checks above. In the initial training and encoding suite, 150 tests passed and two passed on recheck. The v2 encoder comparison needed the v2 embeddings for its 600 earlier games. The unknown-patch test now checks both strict native rejection and automatic skipping with counts.

The final private CPU Colab check passed **202 tests in ten files**. The first group below passed 77 timing and capture checks, the second passed 38 example and prediction checks, and the third passed 87 item, encoding, audit, draft and ratings checks. One additional test, `test_publish`, skipped because the separate patch 16.23 version 6 champion and version 5 game-state products were unavailable. The totals exclude earlier runs.

The downloaded logs matched their remote SHA-256 values. The ten test files, 53 Python modules in `rift_ml` and 28 Python files in `bench` matched the working tree. The native encoder and purchase extractor matched the binaries from the full L4 fit.

To reproduce those groups, use the private Colab setup above in a Git checkout. Include the timing reports in `docs/soloq`, the Colab notebook, Data Dragon files and the measured `rift-ml-encode` and `rift-ml-choices` binaries. Under `.agents/artifacts`, supply the 640-game control lake as `ml-lake-smoke`, the full C1 catalog in `models-full/c1_entities`, and the matching v2 inputs in `models-v2`. The latter include `c1_entities/embeddings.npz`, `c2_world/metadata.json`, `work/soloq` and `work/oof_c2.parquet`. The last two groups can run concurrently in separate shells on the indicated CPU sets. These tests include small fits and belong on Colab.

```bash
export RIFT_SMOKE_DIR="$PWD/.agents/artifacts/ml-lake-smoke" RIFT_DATA_DIR="$PWD/data"
export RIFT_ML_WORKERS=1 RIFT_ML_THREADS=1 RAYON_NUM_THREADS=4
"$PY" -B -m pytest -q -ra tools/ml/tests/{test_pipeline_timing,test_capture_fit}.py
taskset -c 2,3,6,7 "$PY" -B -m pytest -q -ra \
  tools/ml/tests/{test_c1_c2,test_columnar_examples,test_c2_prior_batching}.py
taskset -c 0,1,4,5 "$PY" -B -m pytest -q -ra \
  tools/ml/tests/{test_c3_choices,test_native_choices,test_native_encode,test_audit_fixes,test_c4_c5_serve}.py
```

Run these checks outside the timed interval. Supply a complete nine-slot checkpoint directory in `MODELS`, a matching kit catalog in `CATALOG` and a flat four-table lake in `LAKE`. For the Python comparison put the corresponding held-out predictions in `oof_c2.parquet` alongside the lake directory. The two servers use the same release. The optional slim export check needs an original P2 posterior in that release. A copy already trimmed for serving cannot exercise that check.

```bash
export RIFT_TEST_MODELS_ROOT="$MODELS" RIFT_TEST_REQUIRE_RETAINED=1
export RIFT_ML_EXTRA_ROOT="$MODELS" RIFT_ML_PYTHON="$PY"
export RIFT_DATA_DIR="$PWD/data" RIFT_KIT_CATALOG="$CATALOG" RIFT_ML_LAKE="$LAKE"
export RIFT_ML_SERVE_BIN="$BIN/rift-ml-serve"
parts=(-p rift-ml-lake -p rift-ml-serve -p rift-ml-encode -p rift-ml-choices)
cargo +1.98.0 fmt --manifest-path worker/Cargo.toml "${parts[@]}" -- --check
cargo +1.98.0 clippy --release --locked --manifest-path worker/Cargo.toml -j 5 \
  "${parts[@]}" --all-targets -- -D warnings
cargo +1.98.0 test --release --locked --manifest-path worker/Cargo.toml -j 5 \
  "${parts[@]}" -- --nocapture
"$PY" -B -m pytest -q -rs tools/ml/tests/test_native_serve.py \
  -k 'fixed_review_index or slim_serving_bundle or extra or remount or degraded or c3_onnx'
"$PY" -B -m unittest discover -s tools/collect
```

In the Rust tests, `RIFT_TEST_REQUIRE_RETAINED=1` makes a missing checkpoint, manifest, selected Python environment or serving dependency a failure. The [artifact tests](../../worker/ml-serve/tests/artifacts.rs) compare LightGBM scores against Python, load C2 through ONNX Runtime and exercise draft recommendations. The [socket test](../../worker/ml-serve/tests/hardening.rs) requires the selected release to report readiness. Check the Python skip summary separately. A run with missing inputs cannot confirm parity.

### Pro on CPU Colab

Stage the five compatible Coach companion slots under `fixed`. Each `pro-data<size>/raw` contains the Leaguepedia JSON, LoL Esports schedule JSON and Oracle’s Elixir CSVs for that corpus. Each `pro-lake<size>` contains the corresponding frozen game and series Parquet tables. Use an existing panel build or create it once before timing. Select two available logical CPUs and keep them fixed. The following order reverses which cohort runs first.

```bash
node --import tsx tests/fixtures/coach/pro-client.mjs "$PWD/panel"
export RIFT_ML_THREADS=1 RIFT_ML_WORKERS=1 RAYON_NUM_THREADS=2
for n in 16-1 20-1 20-2 16-2; do
  size=${n%-*}
  taskset -c 2,3 "$PY" -B -u "$BENCH/train_to_client.py" pro \
    --work "pro$n" --data "pro-data$size" --retained "pro-lake$size" \
    --bin "$BIN" --companion "$MODELS" --catalog "$CATALOG" --browser-dist panel --patch 16.24
  "$PY" -B "$BENCH/train_check.py" "pro$n/timings.json" --artifacts
done
```

### Coach on GPU Colab

Stage the four compatible Pro serving slots under `companion`, the catalog, and the five patch-specific Data Dragon directories under `data/raw/ddragon`. Use a retained production client build in `dist` or build it once before timing. Confirm that CUDA is available. The fresh run reads and hashes the four immutable files in `tables`. Without `--link-tables`, copying the tables is part of the measured interval. Use `--materialized-roles` to reproduce the earlier role storage policy.

For one fresh fit with the current code, use the commands below with a new work directory. On the measured L4, `RIFT_ML_THREADS=6` controls training threads, `RAYON_NUM_THREADS=6` controls native CPU parallelism and `RIFT_ML_WORKERS` limits the item processes. Leave BLAS at one thread per process. The GPU trains C1 and the neural part of C2. Independent C2 trees run on the CPU. The item work uses CPU processes, with at most five roles during path ranking and at most four processes during the randomized checks. Increasing the limit to eight helps only the parts that have enough independent work. Check available RAM before increasing it.

For a **new paired experiment**, stage the original item sources **before** starting the first fit. The private benchmark archive contains `pre-paths/{build_paths,serve}.py`, `pre-support/estimator.py` and `pre-placebo/validation.py`. Use a disposable Colab source tree and keep a separate copy of the current four files. Verify the SHA-256 values of the original and revised files against the first and second entries of each module in the [checkpoint report](pipeline-progress.json). The original hashes come from the first continuity record and the revised hashes from the second launch's input checks. Both runs need the same paths for all measured sources. Running the current tree twice tests repeatability but cannot reproduce this particular comparison.

```bash
node --input-type=module -e 'import {build} from "vite"
await build({publicDir:false,build:{emptyOutDir:false,outDir:process.argv[1]}})' "$PWD/dist"
"$PY" -c 'import torch; print(torch.cuda.get_device_name()); assert torch.cuda.is_bf16_supported()'
export RIFT_ML_THREADS=6 RIFT_ML_WORKERS=4 RAYON_NUM_THREADS=6
# Keep the directory entry open across both measurements on overlay filesystems.
exec {tables_fd}<"$PWD/tables"
coach=("$PY" -B -u "$BENCH/train_to_client.py" coach --device cuda --work coach-full1
  --data data --bin "$BIN" --companion companion --catalog "$CATALOG"
  --browser-dist dist --retained tables --link-tables)
"${coach[@]}"
"$PY" -B "$BENCH/train_check.py" coach-full1/timings.json --artifacts
```

After an interruption, keep the same private work area, environment and runtime boot. Use `"${coach[@]}" --resume` in the same shell. The clock includes all elapsed time since the last durable stage in `interruptionAndRecovery`. Inputs, source, binaries, assets and completed outputs are checked before reuse. An interrupted world fit can reuse the immutable encoded tensor. With materialized roles it must regenerate that tensor. A partly completed C3 fit verifies each saved group before reuse. Never reuse another run’s examples, shards, predictions or weights in a fresh timing.

Colab can present a different inode number for an overlay directory even while all the underlying files keep their identity. A linked fit checks both. Keep the directory descriptor open during a long fit. Close it with `exec {tables_fd}<&-` when the last comparison finishes.

If a **stopped** full fit failed the linked-input check after `prepareIndex`, first inspect the failure and the original continuity record. The [directory recovery tool](../../tools/ml/bench/train_directory.py) is only for a change in the directory's inode number. The same runtime boot, original symlink target, exact four filenames, device, directory size, modification and change times, program sources, input file identities, completed outputs and timing digest must still match. The tool checks all file identities before and after hashing the four tables against the frozen digests. It retains the old and revised records, the original timing file and a receipt in a new private sibling directory. The sole change in the revised record is the directory number. Normal resume checks still apply.

```bash
"$PY" -B "$BENCH/train_directory.py" --migrate coach-full1 --retained tables
"${coach[@]}" --resume
"$PY" -B "$BENCH/train_check.py" coach-full1/timings.json --artifacts
```

To compare the item changes across complete fits, keep the first work directory and its private continuity record. On the same Colab runtime, restore the current versions of the four item files. Raise the worker limit from four to eight. Give the second fit an empty work directory. Check available disk first. The [pair checker](../../tools/ml/bench/train_repeat.py) reconstructs the last browser checkpoint from each completed timing file and matches it to its private continuity record. It rejects a different boot, input file identity, training recipe, client build, overlapping timers or changes to any other measured source. It audits both sets of private outputs, including each serving manifest and the predictions and scores. The variable C2 request latency is excluded from the score comparison.

```bash
df -h /content
export RIFT_ML_THREADS=6 RIFT_ML_WORKERS=8 RAYON_NUM_THREADS=6
"$PY" -B -u "$BENCH/train_to_client.py" coach --device cuda --work coach-full2 \
  --data data --bin "$BIN" --companion companion --catalog "$CATALOG" \
  --browser-dist dist --retained tables --link-tables
"$PY" -B "$BENCH/train_check.py" coach-full2/timings.json --artifacts
"$PY" -B "$BENCH/train_repeat.py" --compare coach-full1/timings.json coach-full2/timings.json \
  --out repeat.json
```

For regular training on the same Colab runtime, the [pipeline](../../tools/ml/rift_ml/pipeline.py) accepts the GPU option directly. Use a fresh private work directory and a separate output directory. With `--reuse-lake`, the existing `soloq` directory supplies the training tables. The command produces all five Coach slots, predictions and evaluation. Use the timing driver above for checkpoint recovery, client measurements and the private artifact audit.

```bash
mkdir regular-work
ln -s "$PWD/tables" regular-work/soloq
"$PY" -B -u -m rift_ml.pipeline --coach --device cuda --reuse-lake \
  --data-dir "$PWD/data" --work-dir "$PWD/regular-work" --models-dir "$PWD/regular-models"
```

In a separate 640-game run the regular GPU command matched the final measured control's five serving manifest hashes, all held-out predictions and all evaluation scores. The comparison excluded variable request latency and compared the merged prediction table by value. For standalone C1, `python -m rift_ml.entities` uses the same batched reader and admits only games that ended strictly before its cutoff. On this control the earlier generator selected 3,690 player examples. All 14 saved arrays matched after two training epochs.

The artifact audit hashes every input table again, including files with unchanged timestamps. It reconstructs the five splits from the underlying game intervals, checks all held-out match and frame IDs against the encoded index, compares the separate and merged predictions and recomputes log loss and calibration error from retained outcomes. It checks the decision count, group manifests, serving index, evaluations and model files. It compares served payloads with the newly trained slots, allowing for the omitted P2 training posterior. This separate audit occurs after the first client result.

### Keep the timing records during a fit

The [capture tool](../../tools/ml/bench/capture_fit.py) follows an existing Coach fit in the foreground. Start it **on the controller** once the driver has logged its first stage. Set `DRIVER_PID` to the Python driver's process ID on Colab, `COACH_SESSION` to the existing session and `COLAB_SSH_IDENTITY` to your SSH identity file. Adjust the remote work directory to match the job. Keep this terminal open while supervising the fit.

```bash
set -euo pipefail
umask 077
[[ "$DRIVER_PID" =~ ^[1-9][0-9]*$ ]]
capture=$(mktemp -d "$PWD/.agents/artifacts/coach-clock.XXXXXXXX")
colab ssh -s "$COACH_SESSION" -i "$COLAB_SSH_IDENTITY" -- \
  "cd /content/rift-fit && PYTHONPATH=tools/ml python3 -B -u tools/ml/bench/capture_fit.py --emit coach-full1 --pid $DRIVER_PID" \
  | python3 -B tools/ml/bench/capture_fit.py --save "$capture/records"
```

Each numbered directory contains a matched pair of private files, `timings.json` and `.continuity.json`. The latter contains machine and input identifiers. Keep both out of version control. The reader samples every two seconds, so fast stages can share a snapshot. Later records retain the earlier elapsed intervals. A disconnect before completion returns an error and leaves the saved pairs intact. To attach again, use a fresh destination. If the job already finished, omit `--pid` to retrieve its last pair only.

The stream preserves timing evidence. It does not keep a runtime alive, restart training, transfer weights or restore a lost machine. Run the separate artifact checks and retain the actual model and prediction outputs before releasing the runtime.

We [replayed two archived checkpoints](pipeline-capture.json) from the completed L4 fit through a private CPU Colab connection. We delayed the second continuity write to test the interval when the files disagreed. All four saved files matched their originals byte for byte. Ending the stream at the first checkpoint returned an error with the first two files intact. The [tests](../../tools/ml/tests/test_capture_fit.py) also reject a changed boot, elapsed stage, item group, digest or final browser result. This exercise used saved records and did not retrain the model.

### Verify the combined private release

The two fit timers each include a compatible companion so both products can start independently. To test all nine freshly trained slots together, transfer only `pro20-1/timings.json`, the four `pro20-1/serving/p*` slot directories and `panel/panel.js` from the private Pro runtime to `joint-input` on the Coach runtime. Preserve those relative paths. Verify the transfer digest before use. The [combined check](../../tools/ml/bench/train_joint.py) exports the fresh Coach heads alongside only the four fresh Pro slots, checks the nine manifest digests, prepares a new index and replays both authenticated browser fixtures. It rejects a changed response, grade, curve or rendered result.

```bash
"$PY" -B -u "$BENCH/train_joint.py" --work joint-full --coach coach-full1 \
  --pro joint-input/pro20-1 --panel joint-input/panel --catalog "$CATALOG" \
  --browser-dist dist --bin "$BIN"
```

For the [paired visits](../../tools/ml/bench/train_visit.py), supply the retained public snapshot whose model configuration hash equals the SHA-256 of the trained P1 `model.json`. Set `PUBLIC_RANKINGS` to its root. Keep the timed client build and its original files unchanged. Include the following snapshot files.

- Use `ranking-summary.json`, both team and player directories in `entities`, and `matches/index.json`.
- Under `scopes`, supply `all.json`, `season-2026.json` and the three `season-2026-split-*.json` files.
- Under `matches`, supply `all.json` and `season-2026.json`. Under `matches/pages`, include `all-2026000050.json` and the three pages from `season-2026-2026000047.json` to `season-2026-2026000049.json`.

The full catalog has 5,387 games. The matches page opens on the 2026 season with 3,039 games. The runner checks the actual catalog, first series and first game's ID, patch, teams and picks against the all-season snapshot. It verifies the publication metadata and compares the digest of the ten ranking files requested during each visit. The first game has team picks in role order without the original sequence of turns or bans. The fixture selects the first team as blue. A separate calculation checks the exact game, series, patch, teams, sides, roles and ten champions submitted by that page against the snapshot.

```bash
cp -a dist visit-dist
cp -a public/team-logos public/league-icons public/logo.svg public/logo.png public/icons.svg \
  public/favicon.ico public/favicon.svg public/favicon.png public/site.webmanifest \
  public/apple-touch-icon.png visit-dist/
"$PY" -B -u "$BENCH/train_visit.py" --joint joint-full --lake coach-full1/soloq \
  --catalog "$CATALOG" --bin "$BIN" --dist visit-dist --data "$PUBLIC_RANKINGS" \
  --pairs 3 --out visits.json
```

The [visitor](../../tests/fixtures/coach/visit-client.mjs) starts a new gateway and browser for every trial. It confirms both anonymous requests are denied and no worker has started. A single authenticated tab navigates directly to both pages in sequence. The first request starts the worker. The second uses that worker. The timer begins immediately before navigation and ends after the final response, content checks and two animation frames. It includes automated clicks, page loads and any retries. Login, browser installation and launch, human reading time, remote network latency and provider calls are outside the clock. Playwright routing blocks external requests and disables HTTP caching.

Each pair uses the same binary and the same nine-slot release. The flat worker opens the tables directly. The indexed worker receives the prepared receipt for those tables and predictions. The runner alternates the order of the readers and the first product. Three pairs per navigation order give twelve visits in all. If a browser request reaches the normal six-second Coach or ten-second Pro timeout, the fixture repeats the navigation immediately and charges the entire interrupted attempt to that visit. The checker reconciles every interval to the continuous clock and compares the two clients' outputs across all visits.

### Controls and evidence

Run the [C1 comparison](../../tools/ml/bench/train_examples.py) in both orders on the same GPU host with no other timed task running. Each clock includes the input reads and example construction. Comparison and digest calculation are outside that timer.

```bash
"$PY" -B "$BENCH/train_examples.py" --lake tables --out final-examples-1.json --reverse
"$PY" -B "$BENCH/train_examples.py" --lake tables --out final-examples-2.json
```

For the item comparisons, use the same retained two-region flat lake as the 100-arrival replay. Supply the original C1 embeddings in `EMBEDDINGS`. In a private CPU Colab workspace, build the decision file once with the four-thread native extractor. This comparison uses no fitted C2 offsets.

```bash
export C3_LAKE="$WORK/mixed/run-0/flat" RIFT_ML_THREADS=4 RAYON_NUM_THREADS=4
"$PY" -B - <<'PY'
import os
from pathlib import Path
import pyarrow.parquet as pq
from rift_ml.compute import require_colab
from rift_ml.choices.extract import extract_native

require_colab()
lake = Path(os.environ["C3_LAKE"])
assert pq.ParquetFile(lake / "matches.parquet").metadata.num_rows == 15146
out = extract_native(lake, Path("data/raw/ddragon"), out=Path("decisions.parquet"), threads=4)
assert pq.ParquetFile(out).metadata.num_rows == 2588942
PY
export RIFT_ML_THREADS=1 RIFT_ML_WORKERS=1 PYTHONHASHSEED=0
direct=(taskset -c 0,1 "$PY" -B -u "$BENCH/train_direct.py" --lake "$C3_LAKE"
  --decisions decisions.parquet --ddragon data/raw/ddragon --embeddings "$EMBEDDINGS")
"${direct[@]}" --out direct.json
"${direct[@]}" --audit-solver --out solver-audit.json
export RIFT_ML_THREADS=4 RIFT_ML_WORKERS=4
paths=(taskset -c 0-5 "$PY" -B -u "$BENCH/train_paths.py" --decisions decisions.parquet)
"${paths[@]}" --workers 1 --audit-effects --out path-audit.json
"${paths[@]}" --workers 1 --out serial.json
"${paths[@]}" --workers 4 --out parallel.json
```

Each command starts a fresh process. To compare earlier implementations use the same driver, change `PYTHONPATH` to the directory containing the corresponding `rift_ml` package and choose distinct output paths. Check the recorded source digests first. The original independent path ranking used `build_paths.py` and `serve.py` from commit `843fd4362` with the previously optimized solver. For direct comparisons keep the remainder of the package fixed and vary only `choices/estimator.py`. The two intermediate estimator versions are retained with the private benchmark sources. Run comparisons serially, alternating the order of the variants on the second pass. Keep audits in separate files.

On the same eight-CPU Colab instance, run the [worker comparison](../../tools/ml/bench/train_workers.py) against those decisions and embeddings. Use the final item code for all four fits. Keep the CPU set and one BLAS thread per worker fixed. Each process starts without saved groups. The driver sets `RIFT_ML_WORKERS` to the requested count and includes partitioning, path ranking, every group checkpoint and final export. It verifies all saved model files outside the timer.

```bash
export RIFT_ML_THREADS=4 RAYON_NUM_THREADS=4 PYTHONHASHSEED=0
for run in workers8 workers4 reverse4 reverse8; do
  taskset -c 0-7 "$PY" -B -u "$BENCH/train_workers.py" \
    --lake "$C3_LAKE" --decisions decisions.parquet --ddragon data/raw/ddragon \
    --embeddings "$EMBEDDINGS" --workers "${run: -1}" --out "$run.json"
done
"$PY" -B "$BENCH/train_check.py" pipeline-workers.json --compare-workers \
  workers8.json workers4.json reverse4.json reverse8.json
```

For the [randomized check](../../tools/ml/bench/train_placebo.py), use the same decisions and the final logistic solver. Each private source directory below contains a copy of the `rift_ml` package. Only `choices/validation.py` changes. Use `ORIGINAL` for the serial reference, `THREADED` for the rejected implementation and `PROCESS` for the final source. Check the three SHA-256 values against the report first. Run from the same directory as the worker test.

```bash
reports=()
for candidate in "$THREADED" "$PROCESS"; do
  for arm in old four one one four old; do
    src="$candidate"
    n=1
    if [[ "$arm" == old ]]; then src="$ORIGINAL"; fi
    if [[ "$arm" == four ]]; then n=4; fi
    out="placebo-trial-${#reports[@]}.json"
    PYTHONPATH="$src:$PWD/tools/ml" taskset -c 0-7 "$PY" -B -u "$BENCH/train_placebo.py" \
      --decisions decisions.parquet --workers "$n" --out "$out"
    reports+=("$out")
  done
done
"$PY" -B "$BENCH/train_check.py" pipeline-placebo.json --compare-placebos "${reports[@]}"
```

On the GPU runtime, use the saved full decision file with its actual held-out offsets. A Coach fit now saves only the per-group files in `c3_decisions.parquet.shards`, so write the combined file first by calling `extract_native` with that run's tables and `oof_c2.parquet`, without `sharded`. A folder without a current `manifest.json` is refused: extract those decisions again. Do not extract to a path that a fit is still reading. The following check compares the reconstructed summaries with all path cells in the original five-slot Coach model.

```bash
"$PY" -B -u "$BENCH/train_paths.py" --decisions coach-full1/c3_decisions.parquet \
  --workers 4 --model coach-full1/models/c3_choices --out fullpaths.json
```

For the 640-game CPU control, use the [same subset](pipeline-performance.md#fitting-fresh-weights) on Colab. The [role comparison](../../tools/ml/bench/train_roles.py) forces the packed path in a separate refit. A GPU control uses the full Coach command above with `--retained control-tables` and a fresh work directory.

```bash
export RIFT_ML_THREADS=1 RIFT_ML_WORKERS=1
taskset -c 3 "$PY" -B "$BENCH/train_to_client.py" coach --bin "$BIN" \
  --companion companion --catalog "$CATALOG" --patch 16.24 --work control \
  --data data --retained control-tables --browser-dist dist
taskset -c 4 "$PY" -B "$BENCH/train_roles.py" --refit data --source control --work roles
"$PY" -B "$BENCH/train_check.py" control.json --compare-control \
  control/timings.json roles/verification.json
```

To reproduce the export comparison, use the same 640-game GPU control twice in fresh directories. This compares the private model values, re-exports them in temporary directories, verifies both sets of saved artifacts and writes only the aggregate results. Earlier control directories can precede the last two canonical exports.

```bash
"$PY" -B "$BENCH/train_check.py" pipeline-exports.json --compare-exports \
  gpu-control3/timings.json gpu-control4/timings.json
```

Download the reports and retain the private model and prediction outputs separately. Verify successful reads before stopping each dedicated runtime. Then press Ctrl-C in the terminal of the runner. It stops the session and confirms that; if it reports that the session may still be running, use the command it names. Confirm with `colab sessions`. If Colab is unavailable, stop and report the blocker. Never move a fit or a replay onto the coding VM.

Only small report checks need to run outside Colab. The [checker](../../tools/ml/bench/train_check.py) supports an individual timing file, combining five reports, or checking the published evidence and [ledger](../model-program.md) without any arguments. These checks cover elapsed sums, duplicate runs, chronology counts, slot coverage and browser evidence. The no-argument `train_repeat.py` check verifies the interrupted run through fold five only. A complete comparison requires `--compare` with both private fit directories on the same Colab runtime. These checks cannot establish model quality or recreate the private inputs.

```bash
python3 -B tools/ml/bench/train_check.py examples.json --compare-examples \
  final-examples-1.json final-examples-2.json
python3 -B tools/ml/bench/train_check.py combined.json --combine \
  pro16-1.json pro16-2.json pro20-1.json pro20-2.json coach-full1.json
python3 -B tools/ml/bench/train_check.py
python3 -B tools/ml/bench/train_directory.py
python3 -B tools/ml/bench/train_repeat.py
python3 -B tools/ml/bench/train_visit.py
```
