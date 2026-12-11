# Train and compare the timeline Transformer

The timeline Transformer is a second game-state model. It reads a match as one sequence of minute frames and events and gives a win probability at every minute frame. Its purpose is single-game review. Game-state v5 (LightGBM) stays the model for Scaling.

This page shows how to train Tier 1 (about 1.3 million parameters) and compare it with v5 on the same minute frames.

## Rules the tools enforce

- `export-matches.ts` exports only the matches on the match-ID list you pass, for one platform and patch per run.
- `export-matches.ts` refuses an embargoed scope (`GAME_STATE_EMBARGOES`, now EUW1 16.24). It skips an embargoed match on the list and counts the match as `embargoed`.
- The match filter and the minute frames are the v5 ones. The exporter stops if a frame differs from `extractMinuteStateFrames`.
- `views.py` gives each match on the frozen v5 list, of the v5 platform and patch, the v5 split of its `gameCreation`: `fit`, `earlyStop`, `calibrate`, or `test`. `train.py` and `score.py` stop unless every split has the match and frame counts of the frozen v5 model card.
- Every other match is extra training data. An extra match must come from another platform, or it must be created no later than the last `fit` match. `views.py` refuses any other match, so no training game from the v5 platform shares days with `earlyStop`, `calibrate`, or `test`.
- `train.py` trains on `fit` and the extra matches, and picks the kept model on `earlyStop`. Make every choice on `earlyStop`.
- `score.py` scores `test` only with `--include-test`, and writes a line to `test-scores.jsonl` each time. Score `test` once per registered configuration.

## Before you start

You need Node 24, pnpm, and Python 3.12 or later with the packages in `requirements.txt` and `tools/analytics/requirements-ml.txt`. Training expects a CUDA GPU. Every tool also runs on a CPU.

The commands use these directories:

- `$MIRROR` holds `matches/<matchId>.json.gz` and `static/items-16.23.1.json`.
- `$FROZEN` is the frozen v5 directory, `data/derived/soloq/frozen/game-state-v5`.
- `$DDRAGON` is `data/raw/ddragon`.
- `$WORK` is an empty directory outside the repository.

## Copy the match archives to the training machine

Skip this section if the training machine holds the mirror.

1. On the machine that holds the mirror, start the read-only proxy. The proxy listens only on `127.0.0.1:8791`.

	```sh
	MIRROR_ROOT=data/derived/soloq/mirror node tools/soloq/mirror-proxy.mjs
	```

	To keep the proxy running, install `ops/systemd/rift-delta-mirror-proxy.service` as a user unit.

2. On the training machine, open an SSH tunnel to the proxy.

	```sh
	ssh -f -N -o ExitOnForwardFailure=yes -L 8791:127.0.0.1:8791 <mirror host>
	```

3. Fetch the archives on the list. You can stop the script and run it again. It skips the archives that are already there.

	```sh
	tools/soloq/nn/fetch-mirror.sh EUW1 $FROZEN/dataset-match-ids.txt $MIRROR
	```

## Build the corpus

1. Export one record per match, once per platform and patch. `--items` takes a collector `items-<version>.json` or a Data Dragon `item.json`. Each record also holds the v5 model input row of every minute frame.

	```sh
	pnpm exec tsx tools/soloq/nn/export-matches.ts --archives $MIRROR/matches \
		--ids $IDS/EUW1-16.23.txt --items $DDRAGON/16.23.1/item.json \
		--platform EUW1 --patch 16.23 --out $WORK/export --workers 8
	```

	The ID list of the v5 platform and patch holds the frozen v5 list and may add unseen matches created no later than the last `fit` match.

2. Pack all scopes into one NumPy shard per UTC game day. Give the champion file of the newest patch, so every champion has base stats.

	```sh
	python3 tools/soloq/nn/pack_shards.py --export $WORK/export/EUW1/16.23 $WORK/export/EUW1/16.22 $WORK/export/NA1/16.23 \
		--champions $DDRAGON/16.24.1/championFull.json --out $WORK/packed
	```

`pack-manifest.json` lists a content hash per shard. The loader checks each hash.

## Build the player-history file

Read the local match archives for both platforms. The builder keeps queue 420, skips remakes and embargoed scopes, and never decodes timelines.

```sh
python3 tools/soloq/nn/player_history.py \
	--archives $MIRROR_ROOT/EUW1/matches $MIRROR_ROOT/NA1/matches \
	--out $WORK/history.npz --workers 3
```

Each player's inputs use only games that ended at or before the current match started. The six values describe history size, champion experience, champion win rate, first-time champion, role share, and off-role play. The JSON manifest beside the file records counts, sources, embargoes, feature names, the code commit, and the file hash.

Add `--performance` to append eight values for past in-game performance relative to the role average: `kda`, `csPerMin`, `goldPerMin`, `damagePerMin`, `visionPerMin`, `laneAdvantage`, `killParticipation`, and `csAdvantage`. Each past game's stat becomes a z-score for that game's `teamPosition`, clipped to [-4, 4]. Each value is the sum of those scores divided by the stat's observed-game count plus 5. Missing challenge values do not count. Per-minute values use at least one minute of game duration.

The builder computes global per-role scaling constants over all kept games in a first pass, including games later than the current match. These constants are not fitted separately for each chronological split. The manifest records the constants and whether `--performance` was used. Only completed past games contribute to each player's sums and counts. Without the flag, the file retains the original six values.

Add `--performance-detail` with `--performance` for 30 values covering past in-game performance, recent form, and per-champion performance relative to the role average. The 16 new values use the same clipped z-scores. Recent form decays each stat's sum and weight by 0.8 per completed game, then divides the sum by the weight plus 2. Per-champion performance divides each stat's sum for the current champion by its observed-game count plus 3. Missing stats add no observation, but recent form still decays. The manifest records the option and these constants.

Pass the same `--history $WORK/history.npz` to training and scoring. The loader joins by match and champion ID and stops on a missing match or a different champion set.

## Score v5 on the same frames

The v5 run kept no predictions for `earlyStop` and `calibrate`. Extract the v5 dataset again, then apply the frozen model.

```sh
pnpm exec tsx tools/analytics/extract-dataset.ts --archives $MIRROR/matches \
	--out $WORK/dataset --patch 16.23 --workers 8
python3 tools/soloq/nn/score_v5.py --dataset $WORK/dataset --frozen $FROZEN --out $WORK/v5-predictions.npz
```

`score_v5.py` exits with an error unless each log loss matches the frozen model card to within 1e-9.

## Train and score a configuration

1. Train at least three seeds. Each run prints the two checks, then one line per early-stop evaluation, two per epoch by default. The saved model is a moving average of the trained weights.

	```sh
	for seed in 1 2 3; do
		python3 tools/soloq/nn/train.py --packed $WORK/packed --frozen $FROZEN \
			--out $WORK/runs/aware-$seed --seed $seed
	done
	```

	Add `--variant blind` for the model without champion ID, champion base stats, keystone, and summoner spells. That model still reads items.

	The model always reads the platform and the patch of the match in its draft token. These options change the model or its loss:

	| Option | Effect |
	|---|---|
	| `--history FILE` | Adds the file's six, fourteen, or thirty pre-game player-history values to each slot token. Scoring requires the history file when the saved model uses it. |
	| `--history-dropout P` | During training, masks each player's whole standardised history with probability `P`, using the same mask in both side views; defaults to `0.0`. |
	| `--inactive` | Adds whether each player's experience and position stayed unchanged, plus the consecutive inactive-frame count divided by 10. Scoring reads the option from the saved model. |
	| `--v5-features` | Each frame token also reads the 150 values of the v5 model input row. |
	| `--aux-weight W` | Adds three auxiliary heads on the frame states, each with loss weight `W`: the map zone of each player at the next minute frame (an 8 by 8 grid), the gold and experience each player gains until then, and which side takes the next elite monster within 180 s. |
	| `--label-smoothing S` | Trains toward `y * (1 - S) + S / 2`. |
	| `--fit-fraction F` | Trains on a random share `F` of the training matches, for a learning curve. For one seed, a smaller share is part of every larger one. |

2. Score each run. `score.py` fits the minute calibrator on `calibrate` and writes `predictions.npz` to the run directory.

	```sh
	python3 tools/soloq/nn/score.py --packed $WORK/packed --frozen $FROZEN --run $WORK/runs/aware-1
	```

3. Compare the seeds with v5 on `earlyStop`.

	```sh
	python3 tools/soloq/nn/compare.py --baseline $WORK/v5-predictions.npz \
		--candidate $WORK/runs/aware-*/predictions.npz --split earlyStop --field raw \
		--out $WORK/aware-earlyStop.json
	```

`--field raw` compares the side-neutral V before any calibrator. This is the number that picked v5. `--field p` compares the calibrated probabilities.

To screen a blend, fit bucket-specific logistic stackers on `earlyStop` and compare them on `calibrate`:

```sh
python3 tools/soloq/nn/blend.py --baseline $WORK/v5-predictions.npz \
	--candidate $WORK/runs/aware-*/predictions.npz --out $WORK/blend.json
```

The script averages the Transformer runs' raw probabilities before fitting. It compares Transformer-only, v5-only, and both logits with intercepts in five-minute buckets through minute 35, then one bucket through minute 99. The paired intervals resample calibrate matches with the fitted coefficients fixed. The script does not use `test`.

## Train on Colab

`colab-screen.ipynb` trains the runs of the extended-data screen on a Colab GPU, one at a time, and scores each run without `test`. It checks out the code at the commit pinned in its first cell.

1. Give the notebook the corpus in one of two ways:
	- Copy `$WORK/packed` to `MyDrive/rift-delta-nn/packed2`, and copy `model-card.json` and `dataset-match-ids.txt` from `$FROZEN` to `MyDrive/rift-delta-nn/frozen`.
	- Or encrypt a tar of `packed2/` and `frozen/` with `openssl enc -aes-256-cbc -pbkdf2 -iter 200000`, split it into parts, and upload the parts. The notebook then asks for a transfer key: base64 of the JSON object `{"urls": [...], "sha256": [...], "passphrase": "..."}`. It downloads, checks and decrypts the parts, and copies the corpus to Drive.
2. Open [the notebook in Colab](https://colab.research.google.com/github/MaximilianMauroner/rift-delta/blob/feat/soloq-nn-tier1/tools/soloq/nn/colab-screen.ipynb), choose a GPU runtime, and select **Runtime > Run all**.

The notebook copies each finished run to `MyDrive/rift-delta-nn/runs3/<run>`. Run it again after a disconnect; it skips the finished runs. On a GPU without native bfloat16, such as the T4, `train.py` trains in float16 with a gradient scaler.

## Read the comparison

A difference is the candidate's log loss minus the baseline's log loss. A negative difference favours the candidate. The 95% interval comes from a paired bootstrap over matches. The interval covers the choice of matches. The interval does not cover the choice of seed, so the table lists the seed spread next to it.

`compare.py` calls a configuration better only if both conditions hold:

- The mean difference over the seeds is at least 0.002 below zero.
- The interval of the mean difference lies below zero.

The paired noise on `earlyStop` is about 0.001, so a smaller gain gets the verdict "no difference shown".

## What the checks prove

`train.py` runs `checks.py` on 32 `earlyStop` matches before the first step and on the kept model. Both checks run in float32.

- **Future leakage.** The check replaces every frame and event after the middle frame of each match. Each logit at or before the middle frame must stay exactly the same.
- **Side symmetry.** V of a match and V of the same match seen from the other side must sum to 1 within 1e-5. The side swap mirrors positions as `(x, y) -> (14870 - y, 14870 - x)` in whole map units, so two swaps return the same batch.

## Run the tests

```sh
node --import tsx --test tests/soloqNnExport.test.ts tests/soloqMirrorProxy.test.mjs tests/soloqNnPython.test.mjs
```

`tests/soloqNnPython.test.mjs` runs the Python tests in this directory. The tests in `test_model.py` need PyTorch. Without PyTorch they are skipped, which is the case in CI.

## Differences from the v1 specification

- The auxiliary heads are optional and use simple targets: an 8 by 8 map grid for movement, the gold and experience gain to the next minute frame for economy, and the next elite monster within 180 s for the objective head.
- An item enters as a learned embedding of its ID. The Data Dragon item statistics are not joined.
- Time enters each token as Fourier features of the timestamp and the time since the previous token. The attention has no rotary positions.
- The model reads the platform and the patch, but not the rank.

## Champion-select prototype

See [the draft prototype](../draft/README.md) for table generation, model training, recommendation, and the observational back-test.
