"""Estimate postgame gold sensitivities conditional on the recorded lane assignments."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy import sparse
from scipy.special import expit
from sklearn.linear_model import LogisticRegression

from .review_features import DAMAGE, ECON, OBJECTIVES, STATS
from .schemas import ROLES


def holder_design(champions, gold, fit):
    """Within-role deviations from the training mean. Shrink rare champions toward role slopes."""
    n = len(gold)
    roles = np.tile(np.arange(5), 2)
    mean = gold[fit].reshape(-1, 5).mean(0)
    centered = (gold - mean[roles]) / 1000
    vocab, keys = np.unique(champions * 5 + roles, return_inverse=True)
    observed = keys.reshape(n, 10)
    signs = np.tile(np.repeat([1.0, -1.0], 5), n)
    rows = np.repeat(np.arange(n), 10)
    has = sparse.csr_matrix((signs, (rows, observed.ravel())), shape=(n, len(vocab)))
    deviation = sparse.csr_matrix(
        (signs * centered.ravel(), (rows, observed.ravel())), shape=has.shape
    )
    return sparse.hstack([has, deviation], format="csr"), vocab, observed


def role_gold(root, model):
    report = json.loads((model / "review-evaluation.json").read_text())
    with np.load(root / "games.npz") as data:
        champions = data["loadouts"][:, :, 0]
        counts = data["counts"]
        train = data["end"] < report["cutoff"]
        test = data["creation"] >= report["testStart"]
        y = data["wins"]
    raw = np.load(root / "frames.npy", mmap_mode="r")
    if len(raw) != counts.sum() or len(y) != report["games"]:
        raise ValueError("Cache does not match model coverage")
    gold_path = root / "player-gold.npy"
    gold = np.load(gold_path, mmap_mode="r") if gold_path.exists() else None
    ids = np.repeat(np.arange(len(y)), counts)
    k = 1 + len(ECON) + len(STATS) + len(DAMAGE)
    controls = [2, 4, 5, 6, 7, *range(k + 10, k + 10 + len(OBJECTIVES))]
    result = []
    by_holder = []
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
        if gold is not None:
            individual = gold[mask]
            np.testing.assert_allclose(
                individual[:, :5] - individual[:, 5:], frame[:, k : k + 5], atol=1
            )
            design, vocab, key = holder_design(champions[matches], individual, fit)
            # Fit one symmetric role baseline plus champion/role intercepts and gold interactions.
            full = sparse.hstack([x / scale, design * 0.1], format="csr")
            joint = LogisticRegression(
                C=0.1, fit_intercept=False, max_iter=300, tol=1e-6
            ).fit(full[fit], y[matches[fit]])
            coefs = joint.coef_[0]
            slope = coefs[:5] / scale[:5]
            extra = 0.1 * coefs[-len(vocab) :]
            z = joint.decision_function(full[held])
            support = np.bincount(key[fit].ravel(), minlength=len(vocab))
            for side in range(2):
                sign = 1 - 2 * side
                for role in range(5):
                    ids_for_role = key[held, role + side * 5]
                    values = 100 * (
                        expit(sign * z + 0.5 * (slope[role] + extra[ids_for_role]))
                        - expit(sign * z)
                    )
                    for band, select in (
                        ("even", abs(lead) <= 1500),
                        ("ahead", sign * lead > 1500),
                        ("behind", sign * lead < -1500),
                    ):
                        for idx in np.unique(ids_for_role[select]):
                            obs = values[select & (ids_for_role == idx)]
                            by_holder.append(
                                {
                                    "championId": int(vocab[idx] // 5),
                                    "role": ROLES[role],
                                    "minute": minute,
                                    "band": band,
                                    "side": "red" if side else "blue",
                                    "fitPlayers": int(support[idx]),
                                    "testGames": len(obs),
                                    "meanDeltaPp": float(obs.mean()),
                                }
                            )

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
        "championRoles": by_holder,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "models", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(role_gold(args.root, args.models), indent=2, allow_nan=False)
    )
