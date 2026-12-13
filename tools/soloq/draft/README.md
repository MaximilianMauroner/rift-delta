# Champion select

## Fit the masked board model

Use the private corpus from [Coach training](../../serve/README.md#train-the-multi-region-review-model). Keep the output separate from other models until the [Coach program](../../serve/coach_program.py) verifies the checkpoints.

```sh
python -m tools.serve.draft_train --root "$WORK" --ddragon "$DDRAGON" --out "$WORK/draft"
python -m tools.serve.draft_actions --root "$WORK" --ddragon "$DDRAGON" --out "$WORK/draft"
```

The board model uses champion strength, the shared loadout embeddings, and two neural networks fitted to allied and opposing pair residuals. The checkpoint stores the resulting lookup tables for all 45 pairs. Champion strength borrows information from the latest training patch’s kit traits. The lane adjustment uses gold at snapshots 12 and 16 of completed fitting games. It distinguishes a champion’s typical lane advantage from excess gold against a particular opponent. The scorer averages the adjusted and unadjusted logits. A chronological tuning window sets separate weights at each reveal stage. Sparse pair estimates shrink toward the single-champion model. A second fit estimates the contribution of prior champion experience and wins after adjusting for overall history. When available, pool records can include `recentGames`, `recentWins` and `daysSincePlayed`.

The board forecast ignores the current game’s postgame role assignments. It estimates each champion’s role distribution from earlier games. For each team it sums the probabilities of all ways the visible picks could occupy distinct roles, then penalizes unlikely combinations relative to typical teams with the same number of picks. The pick policy estimates champion frequency given a role, patch, optional rank, available champions and visible board. It uses recorded roles as training labels. Hovers enter the board estimate as uncertain picks. Users can override an inferred role.

The evaluation report compares each reveal stage with even odds and a regularized champion-only score in five expanding windows. It also reports a separate later test, full-board sensitivity to mastery and blue-side frequency, and the change in loss after removing each pair. The action report checks how often a proposed ban matched a later enemy pick and whether two independent game splits agree about risk and swap value. The 95% intervals resample paired game probes with both fits held fixed. They quantify probe uncertainty and exclude variation from retraining. Match records lack actual pick order, trades and declined alternatives. Treat these simulated scenarios as diagnostics.

## Earlier factorized model

The scripts use local Riot match archives and past-only player histories. They do not call Riot. The value model uses champion and role terms, allied pairs, same-role matchups, and aggregate past history. The value model selects regularization on the tuning set using two seeded training samples. The next-pick model uses champion frequency and co-occurrence from unordered drafts. It does not learn Riot's actual pick order.

Use the Python environment described in `tools/soloq/nn/requirements.txt` with scikit-learn installed. Run CPU-intensive commands under the shared lock:

```sh
flock /tmp/agent-scratch/rift-delta/heavy.lock nice -n 10 python tools/soloq/draft/build.py --archives /path/to/archives --history /path/to/history.npz --out /path/to/table.npz
flock /tmp/agent-scratch/rift-delta/heavy.lock nice -n 10 python tools/soloq/draft/train.py --table /path/to/table.npz --out /path/to/model.pkl
flock /tmp/agent-scratch/rift-delta/heavy.lock nice -n 10 python tools/soloq/draft/backtest.py --table /path/to/table.npz --model /path/to/model.pkl --out /path/to/backtest.json
```

The builder requires the frozen v5 model card and match list. Pass `--frozen` if they are not at its default path. It excludes EUW1 16.24, unlisted EUW1 games after fit, and final-exam games. Later games from other regions have no history fields because the supplied histories can include final-exam games. It never writes the final exam split to the table. The table stores champion IDs in blue then red role order, ban champion IDs and pick turns, past history features, and the blue outcome. Rank is not a prediction input.

To rank a pool, pass a JSON file to `python tools/soloq/draft/recommend.py --model /path/to/model.pkl --draft /path/to/draft.json`. Model files use Python pickle. Load only model files you trust.

```json
{
  "side": "blue",
  "pick_order": [
    {"side": "blue", "role": "TOP"},
    {"side": "red", "role": "TOP"},
    {"side": "red", "role": "JUNGLE"},
    {"side": "blue", "role": "JUNGLE"},
    {"side": "blue", "role": "MIDDLE"},
    {"side": "red", "role": "MIDDLE"},
    {"side": "red", "role": "BOTTOM"},
    {"side": "blue", "role": "BOTTOM"},
    {"side": "blue", "role": "UTILITY"},
    {"side": "red", "role": "UTILITY"}
  ],
  "own_slot": 3,
  "picks": [266, 24, 64],
  "bans": [555],
  "pool": {"11": {"games": 30, "wins": 17}, "20": {"games": 20, "wins": 11}}
}
```

`own_slot` is zero-based. `picks` contains champion IDs in the order of the preceding slots. Every slot needs its role, including future picks. Estimates average sampled completions and use average history for other players. The pool-gap and ban lists compare supported enemy champions against the best pool response in the same role. They use partial drafts, so their percentages are model scores rather than completed-draft forecasts.

The back-test uses a simulated pick order and a proxy pool containing the actual pick and three popular alternatives. The source history does not identify a player's full pool. The adjusted outcome comparison is observational and cannot establish that a recommendation causes a win. Rare-pick support is the number of training games for the champion and role.

## Compare player histories for postgame review

This experiment estimates a blue win from the ten champions, observed roles and prior player histories. Observed roles are a postgame proxy, not information guaranteed at champion select. Do not use this model for pick advice or live predictions.

Check the frozen files against the [evaluation registry](../../../docs/soloq/evaluation/registry.md) first. Use an existing output directory and pass directories of match archives in priority order. The first copy of each match ID wins.

```sh
lock=/tmp/agent-scratch/rift-delta/heavy.lock
flock "$lock" nice -n 10 python tools/soloq/draft/review_table.py --archives /path/to/matches --frozen /path/to/game-state-v5 --out /path/to/review.npz
flock "$lock" nice -n 10 python tools/soloq/draft/compare_review.py --table /path/to/review.npz --out /path/to/scores.json --model /path/to/review.pkl
```

The builder fits role averages and scales only on games that ended before the first UTC day of tuning. Histories update when games finish, including earlier games in the evaluation period. The models never fit on those evaluation games.

Use `--baseline-only` instead of `--model` to run the six-input baseline on tuning games only. The full run adds overall, recent and on-champion performance in turn. It selects by mean log loss across seeds. Each `paired` array gives the change from baseline and its lower and upper 95% match bootstrap bounds. Only a winner with an upper bound below zero reaches the check set. `--model` writes a new file only if check loss does not rise.

The pickle contains `names` in history column order, `history_vectorizer` for `draft_model.features(champions, history)` and `history_value` for the two fitted models. Use the same review table and role order. The report averages losses, not predictions. This file has no next-pick policy.
