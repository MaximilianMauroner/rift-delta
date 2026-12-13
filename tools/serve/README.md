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
