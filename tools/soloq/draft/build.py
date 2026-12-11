#!/usr/bin/env python3
"""Build a draft table from local match archives and past-only history."""
import argparse
import json
import sys
from collections import Counter
from multiprocessing import Pool
from pathlib import Path

import numpy as np

sys.path.insert(1, str(Path(__file__).resolve().parents[1] / 'nn'))
from player_history import match_part
from views import load_frozen

ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
FROZEN = Path(__file__).resolve().parents[3] / 'data/derived/soloq/frozen/game-state-v5'


def init_worker(frozen, after_check_only=False):
    global FROZEN_VIEW, AFTER_CHECK_ONLY
    FROZEN_VIEW = frozen
    AFTER_CHECK_ONLY = after_check_only


def read_one(path):
    match_id = path.name.removesuffix('.json.gz')
    return parse_draft(match_id, match_part(path)['info'], FROZEN_VIEW, AFTER_CHECK_ONLY)


def parse_draft(match_id, info, frozen, after_check_only=False):
    platform = match_id.split('_')[0]
    patch = '.'.join(info['gameVersion'].split('.')[:2])
    created = int(info['gameCreation'])
    # Later EUW games include the final exam. Later cross-region games can train
    # draft models, but their supplied histories may contain final-exam results.
    if platform == frozen.platform and (created > frozen.last_game_creation[2] or patch == '16.24'):
        return None, 'later_or_embargo'
    if after_check_only and created <= frozen.last_game_creation[2]:
        return None, 'before_or_during_check'
    listed = platform == frozen.platform and patch == frozen.patch and match_id in frozen.match_ids
    if not listed and platform == frozen.platform and created > frozen.last_game_creation[0]:
        return None, 'late_extra'
    split = int(np.searchsorted(frozen.last_game_creation, created)) if listed else 4
    players = info['participants']
    if info['queueId'] != 420 or len(players) != 10 or any(p.get('gameEndedInEarlySurrender') for p in players):
        return None, 'invalid_game'
    by_slot = {(p['teamId'], p['teamPosition']): (i, p) for i, p in enumerate(players)}
    slots = [(team, role) for team in (100, 200) for role in ROLES]
    if len(by_slot) != 10 or any(slot not in by_slot for slot in slots):
        return None, 'roles'
    indexes, ordered = zip(*(by_slot[slot] for slot in slots))
    champs = [int(p['championId']) for p in ordered]
    if len(set(champs)) != 10:
        return None, 'champions'
    teams = {t['teamId']: t for t in info['teams']}
    bans = [[(int(b['championId']), int(b['pickTurn'])) for b in teams[team]['bans']] for team in (100, 200)]
    return (match_id, platform, patch, created, split, champs, indexes, bans, int(teams[100]['win'])), None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, required=True)
    parser.add_argument('--history', type=Path, required=True)
    parser.add_argument('--frozen', type=Path, default=FROZEN)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--workers', type=int, default=3, choices=(1, 2, 3))
    parser.add_argument('--after-check-only', action='store_true', help='Build only the later non-EUW training supplement')
    args = parser.parse_args()
    frozen = load_frozen(args.frozen)
    paths = sorted(p for p in args.archives.glob('*.json.gz') if not args.after_check_only or not p.name.startswith(frozen.platform + '_'))
    if not paths:
        raise ValueError('No archives found')
    rows, skipped = [], Counter()
    with Pool(args.workers, initializer=init_worker, initargs=(frozen, args.after_check_only)) as pool:
        for i, (row, reason) in enumerate(pool.imap(read_one, paths, chunksize=64), 1):
            if row is None:
                skipped[reason] += 1
            else:
                rows.append(row)
            if i % 10000 == 0:
                print(f'Read {i}/{len(paths)}, kept {len(rows)}', flush=True)
    lookup = {}
    if not args.after_check_only:
        with np.load(args.history, allow_pickle=False) as history:
            ids, champions, features = history['match_id'], history['champion'], history['features'][:, :, :6]
        lookup = {str(mid): i for i, mid in enumerate(ids)}
    kept, histories = [], []
    for row in rows:
        if row[3] > frozen.last_game_creation[2]:
            kept.append(row)
            histories.append(np.full((10, 6), np.nan, dtype=np.float32))
            continue
        idx = lookup.get(row[0])
        if idx is None:
            skipped['missing_history'] += 1
            continue
        order = np.asarray(row[6])
        if not np.array_equal(champions[idx, order], row[5]):
            raise ValueError(f'History champion mismatch: {row[0]}')
        kept.append(row)
        histories.append(features[idx, order])
    args.out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(args.out, match_id=np.array([r[0] for r in kept]), region=np.array([r[1] for r in kept]),
        patch=np.array([r[2] for r in kept]), created=np.array([r[3] for r in kept]), split=np.array([r[4] for r in kept]),
        champion=np.array([r[5] for r in kept], dtype=np.int16), bans=np.array([r[7] for r in kept], dtype=np.int16),
        y=np.array([r[8] for r in kept], dtype=np.int8), history=np.array(histories, dtype=np.float32))
    print(json.dumps({'kept': len(kept), 'skipped': skipped, 'splits': dict(Counter(str(r[4]) for r in kept))}, indent=2))

if __name__ == '__main__':
    main()
