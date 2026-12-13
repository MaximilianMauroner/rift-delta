"""Estimate postgame gold sensitivities conditional on the recorded lane assignments."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.special import expit
from sklearn.linear_model import LogisticRegression

from .review_features import DAMAGE, ECON, OBJECTIVES, STATS
from .schemas import ROLES


def role_gold(root, model):
    report = json.loads((model / "review-evaluation.json").read_text())
    with np.load(root / "games.npz") as data:
        counts = data["counts"]
        train = data["end"] < report["cutoff"]
        test = data["creation"] >= report["testStart"]
        y = data["wins"]
    raw = np.load(root / "frames.npy", mmap_mode="r")
    if len(raw) != counts.sum() or len(y) != report["games"]:
        raise ValueError("Cache does not match model coverage")
    ids = np.repeat(np.arange(len(y)), counts)
    k = 1 + len(ECON) + len(STATS) + len(DAMAGE)
    controls = [2, 4, 5, 6, 7, *range(k + 10, k + 10 + len(OBJECTIVES))]
    result = []
    for minute in range(5, 46, 5):
        mask = np.abs(raw[:, 0] - minute) < 0.09
        frame = raw[mask]
        matches = ids[mask]
        fit, held = train[matches], test[matches]
        if fit.sum() < 100 or not held.any():
            continue
        x = np.column_stack([frame[:, k : k + 10] / 1000, frame[:, controls]])
        scale = np.maximum(1, x[fit].std(axis=0))
        beta = (
            LogisticRegression(C=0.1, fit_intercept=False, max_iter=300, tol=1e-7)
            .fit(x[fit] / scale, y[matches[fit]])
            .coef_[0]
            / scale
        )
        logits = x[held] @ beta
        lead = frame[held, 1]
        for band, group in (
            ("behind", lead < -1500),
            ("even", abs(lead) <= 1500),
            ("ahead", lead > 1500),
        ):
            if not group.any():
                continue
            z = logits[group, None]
            pp = 100 * (expit(z + 0.5 * beta[:5]) - expit(z))
            result.append(
                {
                    "minute": minute,
                    "band": band,
                    "fitGames": int(fit.sum()),
                    "testGames": len(z),
                    "meanDeltaPp": dict(zip(ROLES, pp.mean(0).tolist(), strict=True)),
                }
            )
    return {
        "definition": "Postgame association of 500 extra gold earned by a blue player at fixed unspent gold, lane XP, levels, CS and objectives. Uses recorded positions. Not a causal effect or a live input.",
        "cells": result,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "models", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(role_gold(args.root, args.models), indent=2, allow_nan=False)
    )
