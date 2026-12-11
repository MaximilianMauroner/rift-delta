# Champion-select prototype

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
