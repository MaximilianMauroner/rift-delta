#!/usr/bin/env python3
"""Evaluate one preselected rune pair and compare effects across patches (pure Python + NumPy)."""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from typing import Any

import numpy as np

from estimate import _as_rows, _load_table, contrast


def group_split_halves(rows: list[dict[str, Any]], seed: int = 17) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    players = sorted({str(r.get('player', i)) for i, r in enumerate(rows)})
    rng = np.random.default_rng(seed)
    perm = rng.permutation(len(players))
    mid = len(players) // 2
    left_players = {players[idx] for idx in perm[:mid]}
    left = [r for i, r in enumerate(rows) if str(r.get('player', i)) in left_players]
    right = [r for i, r in enumerate(rows) if str(r.get('player', i)) not in left_players]
    return left, right


def evaluate_pair(
    rows: Any,
    champion: int,
    role: str,
    treatment: str,
    a: str,
    b: str,
    seed: int = 17,
) -> dict[str, Any]:
    scoped = [
        r for r in _as_rows(rows)
        if int(r.get('champion', -1)) == int(champion)
        and str(r.get('role', '')).upper() == role.upper()
    ]
    overall = contrast(scoped, treatment, a, b, seed=seed)
    left, right = group_split_halves(scoped, seed=seed)

    rng = np.random.default_rng(seed)
    treatments = [r.get(treatment) for r in scoped]
    perm = rng.permutation(len(treatments))
    shuffled = [{**r, treatment: treatments[int(perm[i])]} for i, r in enumerate(scoped)]

    by_patch: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in scoped:
        by_patch[str(r.get('patch', ''))].append(r)
    patches = {patch: contrast(part, treatment, a, b, seed=seed) for patch, part in sorted(by_patch.items())}
    supported = [(patch, res) for patch, res in sorted(patches.items()) if res]
    changes = []
    for (old, first), (new, second) in zip(supported, supported[1:]):
        difference = float(second['effect']) - float(first['effect'])
        se = float(np.hypot(first['se'], second['se']))
        changes.append(dict(
            old=old,
            new=new,
            effect=difference,
            low=difference - 1.96 * se,
            high=difference + 1.96 * se,
        ))
    return dict(
        champion=champion,
        role=role,
        treatment=treatment,
        a=a,
        b=b,
        overall=overall,
        halves=[contrast(left, treatment, a, b, seed=seed), contrast(right, treatment, a, b, seed=seed)],
        placebo=contrast(shuffled, treatment, a, b, seed=seed),
        patches=patches,
        patch_changes=changes,
    )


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
    rows = _load_table(args.data)
    result = evaluate_pair(rows, args.champion, args.role, args.treatment, args.a, args.b)
    with open(args.output, 'w', encoding='utf8') as f:
        json.dump(result, f, indent=2)
        f.write('\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
