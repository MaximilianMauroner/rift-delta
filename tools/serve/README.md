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

The raw review model uses a compact causal Transformer and LightGBM with the same feature extractor for training and serving. The neural network learns the match outcome, a three-frame bootstrap and next-frame changes in gold, kills, dragons and towers. Both branches score both sides. The opening point uses the pregame estimate. The final partial frame is shown in reviews and excluded from scoring. A simulated purchase or champion swap holds recorded combat statistics and subsequent play fixed. Treat the difference as model sensitivity.

The manifest selects the raw model for match review. Other checkpoints in the directory keep their own training scope. Draft and build responses can include similar champions by loadout. Similarity does not change win forecasts.

### Evaluate the checkpoint

```sh
python -m tools.serve.validate_entities --root "$WORK" --ddragon "$DDRAGON" --out "$WORK/entity-validation.json"
python -m tools.serve.review_values --root "$WORK" --models "$WORK/models" --out "$WORK/values.json" --limit 100
python -m tools.serve.role_gold --root "$WORK" --models "$WORK/models" --out "$WORK/role-gold.json"
python -m tools.serve.compare_reviews --root "$WORK" --models "$WORK/models" --reference "$REFERENCE" --out "$WORK/comparison.json"
```

Set `REFERENCE` to an earlier fitted service directory. The comparison uses matched timestamps and equal game weights. Check the training patches before interpreting the result. The entity diagnostic holds out entire games containing Ezreal, Kai'Sa or Yunara. It scores player choices, not wins. The role study uses recorded lane assignments for postgame analysis only. The hybrid excludes those lane assignments from its forecasts.
