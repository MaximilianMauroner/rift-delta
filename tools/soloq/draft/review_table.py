"""Reconstruct the offline postgame review inputs from retained Riot archives."""
import argparse
import json
from collections import Counter
from functools import partial
from multiprocessing import Pool
from pathlib import Path

import numpy as np

from build import load_frozen, match_part, parse_draft
from player_history import (FEATURE_NAMES, PERFORMANCE_NAMES, PERFORMANCE_DETAIL_NAMES, Match,
                            history_arrays, performance_scales, raw_performance)

NAMES = FEATURE_NAMES + PERFORMANCE_NAMES + PERFORMANCE_DETAIL_NAMES

DAY = 86_400_000


def read_review(path, frozen, cutoff):
    match_id = path.name.removesuffix('.json.gz')
    data = match_part(path)
    if data['metadata']['matchId'] != match_id:
        raise ValueError(f'Archive ID mismatch: {path}')
    info = data['info']
    row, reason = parse_draft(match_id, info, frozen)
    if row is None:
        return None, reason
    _, region, patch, created, split, _, order, _, y = row
    start, end = int(info['gameStartTimestamp']), int(info['gameEndTimestamp'])
    if not created <= start < end:
        raise ValueError(f'Invalid timestamps: {path}')
    if split in (0, 4) and end >= cutoff:
        return None, 'purged_training'
    ordered = [info['participants'][i] for i in order]
    players = [(p['puuid'], int(p['championId']), p['teamPosition'], bool(p['win'])) for p in ordered]
    if len({p[0] for p in players}) != 10:
        raise ValueError(f'Duplicate player: {path}')
    minutes = max(info['gameDuration'], 60) / 60
    stats = np.asarray([raw_performance(p, minutes) for p in ordered])
    return (Match(match_id, region, patch, start, end, players, stats), created, split, y), None


def build_table(rows, cutoff):
    ordered = sorted(rows, key=lambda row: (row[0].start, row[0].match_id))
    matches, created, split, y = zip(*ordered)
    fit = [m for m, _, code, _ in ordered if code in (0, 4)]
    if not fit or any(m.end >= cutoff for m in fit):
        raise ValueError('History normalization requires earlier training games')
    table = history_arrays(matches, performance_scales(fit), performance_detail=True)
    return dict(table, created=np.asarray(created), split=np.asarray(split), y=np.asarray(y),
                end=np.asarray([m.end for m in matches]), cutoff=cutoff)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', nargs='+', type=Path, required=True)
    parser.add_argument('--frozen', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    frozen = load_frozen(args.frozen)
    card = json.loads((args.frozen / 'model-card.json').read_text())
    cutoff = card['splits']['earlyStop']['firstGameCreation'] // DAY * DAY
    paths = {}
    for root in args.archives:
        for path in root.glob('*.json.gz'):
            paths.setdefault(path.name, path)
    if not paths:
        raise ValueError('No match archives found')
    rows, skipped = [], Counter()
    read = partial(read_review, frozen=frozen, cutoff=cutoff)
    with Pool(3) as pool:
        for i, (row, reason) in enumerate(pool.imap(read, sorted(paths.values()), chunksize=512), 1):
            if row is None:
                skipped[reason] += 1
            else:
                rows.append(row)
            if i % 10000 == 0:
                print(f'Read {i}/{len(paths)}', flush=True)
    table = build_table(rows, cutoff)
    np.savez_compressed(args.out, **table)
    split = table['split'].tolist()
    print(json.dumps({'archives': len(paths), 'skipped': skipped, 'cutoff': cutoff, 'splits': Counter(split),
                      'players': {k: len({p[0] for m, _, s, _ in rows if s == k for p in m.players})
                                  for k in set(split)}}, indent=2))


if __name__ == '__main__':
    main()
