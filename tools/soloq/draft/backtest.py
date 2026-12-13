#!/usr/bin/env python3
"""Check proxy-pool recommendations against outcomes on the check split (pure Python + NumPy)."""
from __future__ import annotations

import argparse
import json
import pickle
from pathlib import Path
from typing import Any

import numpy as np


def evaluate(
    bundle: dict[str, Any],
    champions: np.ndarray,
    own: int,
    order: np.ndarray,
    pool: list[int],
    banned: set[int],
    samples: int,
    rng: np.random.Generator,
) -> tuple[np.ndarray, float]:
    policy = bundle["policy"]
    value = bundle["value"]
    vectorizer = bundle.get("vectorizer")
    prefix = np.zeros(10, dtype=int)
    position = int(np.flatnonzero(order == own)[0])
    prefix[order[:position]] = champions[order[:position]]
    options, probabilities = policy.distribution(prefix, own, banned)
    weights = dict(zip(options.tolist(), probabilities.tolist()))
    remaining = order[position + 1 :].tolist()

    if vectorizer is None:
        # Pure-NumPy FactorizedDraftModel path
        scores = np.zeros(len(pool), dtype=np.float64)
        for i, champion in enumerate(pool):
            partial = prefix.copy()
            partial[own] = champion
            if remaining and samples > 0 and hasattr(policy, "sample_completions"):
                completions = policy.sample_completions(partial, remaining, banned, samples, rng)
                p = value.predict_proba(completions)[:, 1]
                scores[i] = float(np.mean(p if own < 5 else 1.0 - p))
            else:
                p_blue = float(value.predict_proba(partial))
                scores[i] = p_blue if own < 5 else 1.0 - p_blue
        p_out = scores
    else:
        rows = []
        for champion in pool:
            partial = prefix.copy()
            partial[own] = champion
            rows.extend(policy.sample_features(partial, remaining, banned, samples, rng))
        p_out = value.predict_proba(vectorizer.transform(rows))[:, 1].reshape(len(pool), samples).mean(axis=1)
        p_out = p_out if own < 5 else 1.0 - p_out

    choice_weights = np.array([weights.get(champion, 0.0) for champion in pool], dtype=np.float64)
    if choice_weights.sum() <= 0:
        choice_weights = np.ones(len(pool), dtype=np.float64)
    choice_weights /= choice_weights.sum()
    return p_out, float(p_out @ choice_weights)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--table", type=Path, required=True)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--matches", type=int, default=500)
    parser.add_argument("--samples", type=int, default=4)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    with args.model.open("rb") as handle:
        bundle = pickle.load(handle)
    with np.load(args.table, allow_pickle=False) as data:
        mask = data["split"] == 2
        champs, outcomes, bans = data["champion"][mask], data["y"][mask], data["bans"][mask]
    rng = np.random.default_rng(args.seed)
    indexes = rng.choice(len(champs), size=min(args.matches, len(champs)), replace=False)
    rows = []
    for count, index in enumerate(indexes, 1):
        champions, blue_win = champs[index], outcomes[index]
        order = rng.permutation(10)
        position = int(rng.integers(10))
        own = int(order[position])
        actual = int(champions[own])
        banned = set(int(c) for c in bans[index, :, :, 0].flat if c > 0)
        used = set(int(c) for c in champions[order[:position]]) | banned
        pool = [actual] + [c for c, _ in bundle["policy"].counts[own % 5].most_common() if c not in used and c != actual][:3]
        if len(pool) < 2:
            continue
        estimates, pre = evaluate(bundle, champions, own, order, pool, banned, args.samples, rng)
        top = int(np.argmax(estimates))
        outcome = int(blue_win if own < 5 else 1 - blue_win)
        rows.append((top == 0, outcome - pre, bundle["policy"].counts[own % 5][pool[top]] < 100))
        if count % 50 == 0:
            print(f"Back-tested {count}/{len(indexes)} games", flush=True)
    values = np.asarray(rows, dtype=float)
    matched, residual, rare = values.T

    def contrast(sample):
        group, adjusted = sample[:, 0] == 1, sample[:, 1]
        return float(adjusted[group].mean() - adjusted[~group].mean())

    if not matched.any() or matched.all():
        raise ValueError("Both recommendation groups must be present")
    boots, rare_boots = [], []
    for _ in range(2000):
        sample = values[rng.integers(len(values), size=len(values))]
        if 0 < sample[:, 0].sum() < len(sample):
            boots.append(contrast(sample))
        rare_boots.append(sample[:, 2].mean())
    result = {
        "matches": len(values),
        "matched": int(matched.sum()),
        "top_rare_below_100": float(rare.mean()),
        "rare_bootstrap_95_percent": list(map(float, np.quantile(rare_boots, [0.025, 0.975]))),
        "adjusted_residual_difference": contrast(values),
        "bootstrap_95_percent": list(map(float, np.quantile(boots, [0.025, 0.975]))),
        "support_floor": 100,
        "samples_per_candidate": args.samples,
        "pool": "actual pick plus three common eligible champions; not an observed player pool",
        "warning": "Observational association on a simulated ordering. Actual pick inclusion and unmeasured confounding can bias the comparison.",
    }
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
