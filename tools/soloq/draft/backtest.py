#!/usr/bin/env python3
"""Check proxy-pool recommendations against outcomes on the check split."""
import argparse
import json
import pickle
from pathlib import Path

import numpy as np
from draft_model import features


def evaluate(bundle, champions, own, order, pool, banned, samples, rng):
    policy, vectorizer, value = bundle['policy'], bundle['vectorizer'], bundle['value']
    prefix = np.zeros(10, dtype=int)
    position = int(np.flatnonzero(order == own)[0])
    prefix[order[:position]] = champions[order[:position]]
    options, probabilities = policy.distribution(prefix, own, banned)
    weights = dict(zip(options, probabilities))
    rows = []
    for champion in pool:
        for _ in range(samples):
            filled = prefix.copy()
            filled[own] = champion
            for slot in order[position + 1:]:
                available, p = policy.distribution(filled, slot, banned)
                filled[slot] = rng.choice(available, p=p)
            rows.append(features(filled))
    p = value.predict_proba(vectorizer.transform(rows))[:, 1].reshape(len(pool), samples).mean(axis=1)
    p = p if own < 5 else 1 - p
    choice_weights = np.array([weights.get(champion, 0) for champion in pool])
    choice_weights /= choice_weights.sum()
    return p, float(p @ choice_weights)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--table', type=Path, required=True)
    parser.add_argument('--model', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--matches', type=int, default=500)
    parser.add_argument('--samples', type=int, default=4)
    parser.add_argument('--seed', type=int, default=42)
    args = parser.parse_args()
    with args.model.open('rb') as f:
        bundle = pickle.load(f)
    with np.load(args.table, allow_pickle=False) as data:
        mask = data['split'] == 2
        champs, outcomes, bans = data['champion'][mask], data['y'][mask], data['bans'][mask]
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
        used = set(champions[order[:position]]) | banned
        # Actual plus the most common eligible choices is a proxy, not the player's pool.
        pool = [actual] + [c for c, _ in bundle['policy'].counts[own % 5].most_common() if c not in used and c != actual][:3]
        if len(pool) < 2:
            continue
        estimates, pre = evaluate(bundle, champions, own, order, pool, banned, args.samples, rng)
        top = int(np.argmax(estimates))
        outcome = int(blue_win if own < 5 else 1 - blue_win)
        rows.append((top == 0, outcome - pre, bundle['policy'].counts[own % 5][pool[top]] < 100))
        if count % 50 == 0:
            print(f'Back-tested {count}/{len(indexes)} games', flush=True)
    values = np.asarray(rows, dtype=float)
    matched, residual, rare = values.T
    def contrast(sample):
        group, adjusted = sample[:, 0] == 1, sample[:, 1]
        return float(adjusted[group].mean() - adjusted[~group].mean())
    if not matched.any() or matched.all():
        raise ValueError('Both recommendation groups must be present')
    boot_samples = [values[rng.integers(len(values), size=len(values))] for _ in range(2000)]
    boots = [contrast(sample) for sample in boot_samples if 0 < sample[:, 0].sum() < len(sample)]
    rare_boots = [sample[:, 2].mean() for sample in boot_samples]
    result = {'matches': len(values), 'matched': int(matched.sum()), 'top_rare_below_100': float(rare.mean()),
              'rare_bootstrap_95_percent': list(map(float, np.quantile(rare_boots, [.025, .975]))),
              'adjusted_residual_difference': contrast(values),
              'bootstrap_95_percent': list(map(float, np.quantile(boots, [.025, .975]))),
              'support_floor': 100, 'samples_per_candidate': args.samples,
              'pool': 'actual pick plus three common eligible champions; not an observed player pool',
              'warning': 'Observational association on a simulated ordering. Actual pick inclusion and unmeasured confounding can bias the comparison.'}
    args.out.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))

if __name__ == '__main__':
    main()
