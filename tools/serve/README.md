# Fit the local Pro and Coach models

Use Python 3.12 with NumPy, PyArrow, scikit-learn, ONNX and ONNX Runtime. The hybrid experiment also uses PyTorch 2.8, LightGBM, SciPy and onnxmltools. Run commands from the repository root. Set `DATA` to an existing private data directory. No step fetches provider data.

```sh
WORK=.agents/artifacts/model-audit
export OPENBLAS_NUM_THREADS=1
python -m tools.serve.lake --archive "$DATA/derived/soloq/mirror/EUW1" \
  --ranks "$DATA"/raw/riot-archive-euw1/lobby-ranks/*.jsonl \
  --pro "$DATA/raw/oracles-elixir" --out "$WORK/lake" --limit 500
python -m tools.serve.train --pro "$WORK/lake" --out "$WORK/models"
python -m tools.serve.train --soloq "$WORK/lake/soloq.parquet" --patch 16.21 \
  --ddragon "$DATA/raw/ddragon" --out "$WORK/models" --onnx
python -m tools.serve.evaluate_coach --soloq "$WORK/lake/soloq.parquet" \
  --ddragon "$DATA/raw/ddragon" --out "$WORK/models"
python -m tools.serve.inference_server --data-dir "$DATA" --models-dir "$WORK/models"
```

Repeat `--archive` to pool regions. Omit `--ranks` if no snapshots exist. The example limits the sample to 500 eligible matches in file order before sorting by creation time. The extractor preserves the evaluation exclusions. Coach fits one patch per manifest and excludes training games that overlap the final 20% by creation time. The Pro option `--through YYYY-MM-DD` includes the given date.

The service reads the manifest on startup. Check `/api/models/health` for the checkpoint indicator, training cutoff, sample size and patch. Missing manifest entries use the preview models. A declared checkpoint must pass its digest check. Only load a trusted local directory. Pickle can run code and hashes do not authenticate the manifest.

Keep snapshots, models, calibration results and histories private. To inspect browser data locally, run `python -m tools.serve.publish_artifacts --raw-dir "$DATA/raw" --models-dir "$WORK/models" --out-dir "$WORK/staging"`. Use the staging directory alone for aggregate output.

## Compare the timeline models

Use the [timeline exporter and packer](../soloq/nn/README.md) with the match IDs for the selected patch in the same lake. Place the resulting pack in `$WORK/packed`.

```sh
python tools/soloq/nn/hybrid.py --packed "$WORK/packed" \
  --lake "$WORK/lake/soloq.parquet" --out "$WORK/hybrid" --epochs 3
python tools/soloq/nn/export_hybrid.py --packed "$WORK/packed" --run "$WORK/hybrid"
```

The hybrid fits both branches on the first 65% by time and learns nonnegative combination weights on the next 15%. It discards games crossing either split. The last 20% provides development scores. The exporter checks variable-length ONNX results against native predictions. Timings cover both perspectives of one prepared match and exclude feature extraction, HTTP and UI work.

The hybrid runtime accepts packed inputs. The raw-match API uses the smaller timeline model for review and simulation. The two paths have different frame coverage and must be compared on matched frames before a switch.

## Simulate a Pro scenario

Post a JSON object to `/api/pro/simulate` with `patch`, distinct `teams` from the fitted snapshot, and a `format`. The service reports the training cutoff and returns 503 without a fitted Pro checkpoint. Each simulation samples the league, team and player ratings once and reuses them across fixtures. The default is 1,000 draws with seed 0. Set `samples` up to 5,000 or change `seed` to check sampling variation.

- For `swiss`, supply 16 teams in first-round pairing order. Later draws are uniform among legal pairings within each record and exclude rematches. Teams advance at three wins and leave at three losses. Deciding series use best of three.
- For `league`, supply the number of qualifying `slots`, an optional map of current `wins` by team, and the remaining `fixtures`. Each fixture has team names `a` and `b` and an optional `bestOf` of 1, 3 or 5. Ties are random. Each fixture reports the change in every team's qualification probability when A wins compared with B winning, holding other results and tiebreak draws fixed. Schedule difficulty compares opponents with the field mean in a neutral game.

These are hypothetical scenarios. They do not model league-specific tiebreak rules or validate the supplied first-round draw against tournament seeding.

## Check calibration over time

Run `python -m tools.serve.rolling_timeline --soloq "$WORK/lake/soloq.parquet" --ddragon "$DATA/raw/ddragon" --patch 16.21 --out "$WORK/rolling.json"` for each patch. The first sixth initializes the model. Each subsequent fold fits the raw-match head on games that ended before the fold started. Player and champion priors update as games finish, including earlier results in the same fold. The report gives every match equal weight and also shows unweighted frame loss. It breaks down calibration by region and game minute. A missing bucket means the sample had no frames in that bucket.

## Train the multi-region review model

Use a private working directory and install [the model dependencies](requirements.txt) with Python 3.12. Set `DATA` to the retained data directory. The shared encoder tests read patches 16.22 and 16.23 from `DDRAGON`. No command collects new matches.

```sh
WORK=.agents/artifacts/coach-scale
export DDRAGON="$DATA/raw/ddragon"
export OPENBLAS_NUM_THREADS=1
python -m tools.serve.archive_index --data "$DATA" --out "$WORK"
python -m tools.serve.prepare_review --out "$WORK"
python -m tools.serve.review_corpus --data "$DATA" --out "$WORK"
python tools/soloq/nn/train_review.py --root "$WORK" --ddragon "$DDRAGON" --out "$WORK/models"
python -m tools.serve.inference_server --data-dir "$DATA" --models-dir "$WORK/models"
```

The index reads the SoloQ mirror, tower copies, regional Riot archives and champion archives. It applies the same exclusions as the single-patch lake, prefers copies with timelines and sorts by match creation. Rerun the first three commands after the archive changes. The index reuses unchanged files. Parquet chunks depend on their inputs and extractor version. Assembly replays all histories because late arrivals can change later priors. Keep the cache, model bundle and lookup keys private. Run one writer per directory.

The fit uses completed games before the 96th percentile of creation times. It drops games that cross a split. The following 2% supplies separate windows for blend weights and a monotone calibration curve. The final 2% measures forward performance. Set `--split 0.8 0.9` for different boundaries. Each evaluated patch needs a matching catalog and training examples. The report distinguishes regions with match data from those with timelines.

The shared encoder learns champion, item, rune, shard and spell associations from training loadouts. Only this fitting step reads final inventory. Review inputs replay purchases and removals from the timeline. Prior games must end before the next game starts. Rank snapshots must predate creation. The service looks up precomputed histories for retained games. Other reviews can supply partial pregame histories and lobby ranks.

The champion prior estimates how much to shrink each effect from the variation in earlier game results. The history model calibrates evidence separately for one-sided and two-sided coverage.

The raw review model uses a compact causal Transformer and LightGBM with the same feature extractor for training and serving. The neural network learns the match outcome, a three-frame bootstrap and next-frame changes in gold, kills, dragons and towers. With `--pressure`, both branches also use historical frames to learn how defenders, resources and structures affect a siege. Both branches score both sides. The opening point uses the pregame estimate. The final partial frame is shown in reviews and excluded from scoring. Simulations hold subsequent actions fixed. When the patch catalog covers both items, a purchase swap adjusts direct stats while the item is held and preserves the observed health fraction. Other swaps keep the observed combat stats. Passives and fights are not replayed. Treat the difference as model sensitivity.

The manifest selects the raw model for match review. Other checkpoints in the directory keep their own training scope. Draft and build responses can include similar champions by loadout. Similarity does not change win forecasts.

### Evaluate the checkpoint

```sh
python -m tools.serve.validate_entities --root "$WORK" --ddragon "$DDRAGON" --out "$WORK/entity-validation.json"
python -m tools.serve.review_values --root "$WORK" --models "$WORK/models" --out "$WORK/values.json" --limit 100
python -m tools.serve.role_gold --root "$WORK" --models "$WORK/models" --out "$WORK/role-gold.json"
python -m tools.serve.compare_reviews --root "$WORK" --models "$WORK/models" --reference "$REFERENCE" --out "$WORK/comparison.json"
```

Set `REFERENCE` to an earlier fitted service directory. The comparison uses matched timestamps and equal game weights. Check the training patches before interpreting the result. The entity diagnostic holds out entire games containing Ezreal, Kai'Sa or Yunara. It scores player choices, not wins. The role study uses recorded lane assignments for postgame analysis only. The hybrid excludes those lane assignments from its forecasts.

## Rebuild the Coach specialists together

Use a private working directory on a machine with local Riot data and matching Data Dragon catalogs. Install [the Python dependencies](requirements.txt) and run from the repository root.

```sh
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=2
export DDRAGON="$DATA/raw/ddragon"
OUT=.agents/artifacts/coach-complete
python -m tools.serve.coach_program --data "$DATA" --work "$OUT" --workers 2
```

Add `--extract-only` to refresh the archive index and features. The program never collects games or activates a checkpoint. Use one writer per directory. The private cache includes player keys and raw paths. Keep the whole directory outside version control.

The program seals a list of later non-EUW holdout IDs in `corpus/reserve.json` when available. It rejects any overlap with training on subsequent refreshes. The separate EUW evaluation remains reserved. The list alone cannot certify that another study has never used the games. Check existing training lists and the [evaluation registry](../../docs/soloq/evaluation/registry.md) before making a scorecard claim.

To hold back newly arrived games, pass `--reference-index` with the previous development index in a separate directory. The first nonempty difference becomes `corpus/late-arrivals.json`. Every refresh excludes those match IDs before assembling histories, even if a timeline arrives later. These games can predate the training window. Treat them as a retrospective sample only.

### Read the evidence

- `corpus/coverage.json` counts raw events, terminal partial frames, rank observations and games with ten histories. The rank join uses the latest eligible lobby snapshot or solo queue ladder page received strictly before creation. Mastery, session length, streaks and repeat teammates use completed games. The current lane estimate uses past role frequencies. A probable off-role game does not prove autofill.
- `forward.json` contains five expanding chronological evaluations. The first sixth supplies initial history. Each fold separates fitting, blending, calibration and evaluation by both start and end times. The per-frame array leaves warm-up games and overlaps missing. The final review fit uses earlier out-of-fold predictions to estimate separate reliability curves for ordinary and late frames, interpolating from minutes 30 to 40. Read `calibrated.json` for the same five windows with this second pass. Fold one uses its first calibration alone. Later folds fit the second pass only on completed games from earlier windows. Read `adjusted.json` for the final forecast. After the first fold, it corrects earlier errors by game phase using prior odds, one- and four-frame changes, siege pressure, resources and objective timers. Each correction learns only from completed games with earlier out-of-fold predictions. The opening forecast stays fixed. Compare `models/review-evaluation.json` separately. The fitted checkpoint and the five earlier fits have different training sets.
- `draft/draft-evaluation.json` compares masked and complete boards against two baselines. `draft/draft-actions.json` measures stability and enemy exposure under simulated reveal orders. The board model combines outcome estimates with historical lane gold at snapshots 12 and 16. Only completed training games supply those gaps. The current board needs no lane assignments. The archive omits actual picks in order and rejected trades.
- `models/choice/validation.json` compares pregame choices and each completed slot with the earlier prediction, including placebo, lead balance and overlap diagnostics. An estimate for a complete page includes all three shards. Never interpret it as a single-shard effect. Waiting requires an observed shop snapshot with comparable gold and inventory. Shared option estimates can change rankings within a patch but cannot qualify a choice without direct evidence. The hidden-champion diagnostic tests whether adding first-item details improves a forecast beyond game state alone. It averages role and patch estimates. Unsupported cells remain descriptive.
- `rating/ratings-report.json` distinguishes coverage across the corpus from results on later games. Rank comparisons require observed ranks. Impact fits nonnegative event and economy weights to out-of-fold changes in log odds for three game phases. The fit emphasizes changes near even odds. Attribution uses exact Shapley values for small windows and sampled permutations for larger windows. The ledger reports shared credit and unexplained movement separately. Individual credit is descriptive.
- `gold.json` uses recorded lanes for postgame research. It estimates the change associated with 500 extra gold at fixed unspent gold, experience and objectives, with champion-specific slopes shrunk toward the role. `values.json` reports scaling and objective sensitivities at observed states. Neither report establishes causal effects.
- `evidence.json` records development checks with hashes of their input reports. Passing them does not promote a model. Reused games cannot confirm a new release.

### Run individual studies

The shared cache stores historical champion practice, recent form and inferred lane fit for each appearance. Only games ending before that appearance can contribute. New checkpoints accept callers with incomplete history. Check `alliesOnly` and `noRanks` in the history study alongside the complete-history subset.

Set `ROOT="$OUT/corpus"`. Keep the same match IDs, frame order and extraction version for every study. Changing the game archive, frames or item events invalidates earlier forecasts. Rerun the forward study before fitting the specialists. Keep its prediction arrays together with `alignment.npz` and `adjusted.json` so the trainers can verify their hashes. Run `review_coverage` for a full raw field audit. It checks each required economy, position, damage and combat field before zero filling. The counts in `field-coverage.json` separate training frames from terminal snapshots. A missing player counts once, separately from absent fields in an otherwise present record.

```sh
python -m tools.serve.review_coverage --root "$ROOT" --workers 2
python tools/soloq/nn/history_review.py --root "$ROOT" --out "$OUT/history.json"
python tools/soloq/nn/forward_review.py --root "$ROOT" --pressure "$ROOT" --ddragon "$DDRAGON" --out "$OUT"
python tools/soloq/nn/train_review.py --root "$ROOT" --pressure "$ROOT" --ddragon "$DDRAGON" --oof "$OUT/oof.npy" --out "$OUT/models"
python -m tools.serve.choice_extract --root "$ROOT" --ddragon "$DDRAGON" --out "$OUT/shop"
python -m tools.serve.choice_model --root "$ROOT" --extracted "$OUT/shop" --ddragon "$DDRAGON" --out "$OUT/models/choice" --oof "$OUT/adjusted.npy"
```

Use `personalMatches` on draft or build requests to supply the player's earlier results. Provide `gameCreation`, `gameEndTimestamp`, `championId`, `win`, and available role, matchup, performance and loadout evidence. Set `asOfMs` when replaying an earlier decision. The service excludes undated games and games ending at or after the cutoff. Without a recorded end it checks the creation time only. Supply only completed games in that case. The profile endpoint takes the same records under `matches`.
