"""Rescore pregame curves on the forward timeline folds, including missing-history ablations."""

import argparse
import json
from pathlib import Path

import numpy as np
from forward_review import folds
from train_review import fit_pregame, metrics, pregame, scale_priors

from tools.serve.pregame_history import history_slice


def evaluate(root, output=None):
    games = dict(np.load(root / "games.npz"))
    history = games["history"]
    y = games["wins"]
    forecasts = np.full((len(y), 4), np.nan)
    results = []
    for fit, tune, _, test in folds(games["creation"], games["end"]):
        params = fit_pregame(games, fit)
        scale = scale_priors(params, games, tune)
        champions = games["loadouts"][test, :, 0]
        full_input = history_slice(games, test)
        forecasts[test, :2] = pregame(params, champions, full_input)
        partial = full_input.copy()
        partial[:, 5:] = 0
        forecasts[test, 2] = pregame(params, champions, partial)[:, 1]
        no_rank = full_input.copy()
        no_rank[:, :, 16:18] = 0
        forecasts[test, 3] = pregame(params, champions, no_rank)[:, 1]
        results.append(
            {
                "games": int(test.sum()),
                "scale": scale,
                "history": metrics(forecasts[test, 1], y[test], np.ones(test.sum())),
            }
        )
    report = {"folds": results, "observedRanks": int(history[:, :, -1].sum())}
    full = (history[:, :, 0] > 0).all(axis=1)
    for name, col, mask in [
        ("champions", 0, True),
        ("history", 1, True),
        ("fullHistory", 1, full),
        ("alliesOnly", 2, True),
        ("noRanks", 3, True),
    ]:
        hit = np.isfinite(forecasts[:, col]) & mask
        if hit.any():
            report[name] = metrics(forecasts[hit, col], y[hit], np.ones(hit.sum()))
    if output is not None:
        np.save(output, forecasts[:, :2])
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--predictions", type=Path)
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(evaluate(args.root, args.predictions), indent=2, allow_nan=False)
    )
