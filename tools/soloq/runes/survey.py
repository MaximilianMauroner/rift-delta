#!/usr/bin/env python3
"""Summarize supported rune contrasts and patch changes from a decision table."""
from __future__ import annotations

import argparse
import json

import numpy as np
import pandas as pd

from estimate import contrast


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--treatment', choices=['keystone', 'page'], default='page')
    ap.add_argument('--minimum', type=int, default=100)
    ap.add_argument('--limit', type=int, help='Limit champion-role groups for a diagnostic run')
    args = ap.parse_args()
    d = pd.read_pickle(args.data)
    groups = sorted(d.groupby(['champion', 'role']), key=lambda pair: -len(pair[1]))
    if args.limit is not None:
        groups = groups[:args.limit]
    contrasts, changes = [], []
    for (champion, role), frame in groups:
        counts = frame[args.treatment].value_counts()
        supported = counts[counts >= args.minimum].index.tolist()
        if len(supported) < 2:
            continue
        baseline = str(supported[0])
        for choice in supported[1:]:
            choice = str(choice)
            result = contrast(frame, args.treatment, choice, baseline)
            if result is None:
                continue
            result.update(champion=int(champion), role=role)
            contrasts.append(result)
            by_patch = []
            for patch, part in sorted(frame.groupby('patch')):
                estimate = contrast(part, args.treatment, choice, baseline)
                if estimate:
                    by_patch.append((patch, estimate))
            for (old, a), (new, b) in zip(by_patch, by_patch[1:]):
                delta = b['effect'] - a['effect']
                se = float(np.hypot(a['se'], b['se']))
                changes.append(dict(champion=int(champion), role=role, a=choice, b=baseline,
                                    old=old, new=new, effect=delta, low=delta - 1.96 * se,
                                    high=delta + 1.96 * se, old_games=a['n'], new_games=b['n']))
    discordant = sum((x['raw'] > 0) != (x['effect'] > 0) for x in contrasts)
    output = dict(treatment=args.treatment, minimum=args.minimum, groups=len(groups),
                  supported_contrasts=len(contrasts), raw_direction_disagreements=discordant,
                  contrasts=contrasts, patch_changes=changes)
    with open(args.output, 'w', encoding='utf8') as f:
        json.dump(output, f, indent=2)
        f.write('\n')
    print(f'{len(contrasts)} contrasts, {discordant} raw direction disagreements, {len(changes)} patch changes')


if __name__ == '__main__':
    main()
