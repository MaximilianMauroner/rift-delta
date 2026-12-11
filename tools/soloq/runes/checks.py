#!/usr/bin/env python3
"""Evaluate one preselected rune pair and compare effects across patches."""
from __future__ import annotations

import argparse
import json

import numpy as np
import pandas as pd
from sklearn.model_selection import GroupShuffleSplit

from estimate import contrast


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--champion', required=True, type=int)
    ap.add_argument('--role', required=True, type=str.upper)
    ap.add_argument('--treatment', choices=['keystone', 'page'], default='keystone')
    ap.add_argument('--a', required=True)
    ap.add_argument('--b', required=True)
    ap.add_argument('--output', required=True)
    args = ap.parse_args()
    d = pd.read_pickle(args.data)
    d = d[(d.champion == args.champion) & (d.role == args.role)].copy().reset_index(drop=True)
    estimate = lambda frame: contrast(frame, args.treatment, args.a, args.b)
    overall = estimate(d)
    left, right = next(GroupShuffleSplit(n_splits=1, test_size=0.5, random_state=17).split(d, groups=d.player))
    shuffled = d.copy()
    shuffled[args.treatment] = np.random.default_rng(17).permutation(shuffled[args.treatment].to_numpy())
    patches = {patch: estimate(part) for patch, part in d.groupby('patch')}
    supported = [(patch, result) for patch, result in sorted(patches.items()) if result]
    changes = []
    for (old, first), (new, second) in zip(supported, supported[1:]):
        difference = second['effect'] - first['effect']
        se = float(np.hypot(first['se'], second['se']))
        changes.append(dict(old=old, new=new, effect=difference, low=difference - 1.96 * se,
                            high=difference + 1.96 * se))
    result = dict(champion=args.champion, role=args.role, treatment=args.treatment,
                  a=args.a, b=args.b, overall=overall, halves=[estimate(d.iloc[left]), estimate(d.iloc[right])],
                  placebo=estimate(shuffled), patches=patches, patch_changes=changes)
    with open(args.output, 'w', encoding='utf8') as f:
        json.dump(result, f, indent=2)
        f.write('\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
