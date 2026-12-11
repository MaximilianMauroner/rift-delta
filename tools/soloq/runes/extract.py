#!/usr/bin/env python3
"""Extract eligible pregame rune decisions from local archives and past-only histories."""
from __future__ import annotations

import argparse
import glob
import heapq
import math
from collections import Counter, defaultdict
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'nn'))
from player_history import match_part
from views import load_frozen

ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')


def eligible_ids(packed: Path, frozen_dir: Path) -> set[str]:
    frozen = load_frozen(frozen_dir)
    # Exclude the whole UTC day on which the tuning split begins.
    cutoff = (frozen.last_game_creation[0] // 86_400_000) * 86_400_000
    allowed = set()
    for path in sorted(packed.glob('shard-*.npz')):
        with np.load(path, allow_pickle=False) as shard:
            ids, platforms, patches, times = (shard[k] for k in ('match_id', 'platform', 'patch', 'game_creation'))
            keep = (platforms != frozen.platform) | ((times < cutoff) & (patches != '16.24'))
            allowed.update(ids[keep].tolist())
    return allowed


def tiers(pattern: str) -> dict[tuple[str, str], str]:
    result = {}
    for name in sorted(glob.glob(pattern)):
        with open(name, encoding='utf8') as f:
            for line in f:
                row = json.loads(line)
                tier = (row.get('entry') or {}).get('tier')
                if tier:
                    result[(row['matchId'], row['puuid'])] = tier.upper()
    return result


def page(p: dict) -> tuple[str, str] | None:
    styles = {s['description']: s for s in p.get('perks', {}).get('styles', [])}
    if set(styles) != {'primaryStyle', 'subStyle'}:
        return None
    a, b = styles['primaryStyle'], styles['subStyle']
    primary = [str(x['perk']) for x in a['selections']]
    secondary = sorted(str(x['perk']) for x in b['selections'])
    if len(primary) != 4 or len(secondary) != 2:
        return None
    return primary[0], '-'.join([str(a['style']), *primary, str(b['style']), *secondary])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--archives', type=Path, required=True)
    ap.add_argument('--packed', type=Path, required=True)
    ap.add_argument('--history', type=Path, required=True)
    ap.add_argument('--frozen', type=Path, required=True)
    ap.add_argument('--ranks', required=True, help='Glob for local lobby rank JSONL files')
    ap.add_argument('--output', type=Path, required=True)
    args = ap.parse_args()
    allowed = eligible_ids(args.packed, args.frozen)
    rank = tiers(args.ranks)
    with np.load(args.history, allow_pickle=False) as history:
        ids, champions = (history[k] for k in ('match_id', 'champion'))
    matches = []
    for index, match_id in enumerate(ids):
        if match_id not in allowed:
            continue
        info = match_part(args.archives / f'{match_id}.json.gz')['info']
        players = info['participants']
        if len(players) != 10 or any(int(p['championId']) != int(champions[index, i]) for i, p in enumerate(players)):
            raise ValueError(f'History and archive participant order disagree: {match_id}')
        teams = {team: {p['teamPosition']: p for p in players if p['teamId'] == team} for team in (100, 200)}
        if any(set(team) != set(ROLES) for team in teams.values()):
            continue
        patch = '.'.join(info['gameVersion'].split('.')[:2])
        rows = []
        for i, p in enumerate(players):
            treatment = page(p)
            if treatment is None:
                continue
            own, enemy = teams[p['teamId']], teams[300 - p['teamId']]
            row = dict(match_id=str(match_id), player=p['puuid'], champion=int(p['championId']),
                       name=p['championName'], role=p['teamPosition'], opponent=int(enemy[p['teamPosition']]['championId']),
                       patch=patch, region=str(match_id).split('_')[0], tier=rank.get((str(match_id), p['puuid']), ''),
                       win=int(p['win']), keystone=treatment[0], page=treatment[1],
                       side=int(p['teamId'] == 100))
            for role in ROLES:
                row['ally_' + role] = int(own[role]['championId'])
                row['enemy_' + role] = int(enemy[role]['championId'])
            minutes = max(info['gameDuration'], 60) / 60
            row['_kda'] = (p.get('kills', 0) + p.get('assists', 0)) / (p.get('deaths', 0) + 1)
            row['_cs'] = (p.get('totalMinionsKilled', 0) + p.get('neutralMinionsKilled', 0)) / minutes
            row['_gold'] = p.get('goldEarned', 0) / minutes
            rows.append(row)
        matches.append((int(info['gameStartTimestamp']), int(info['gameEndTimestamp']), str(match_id), rows))
    histories = defaultdict(lambda: {'games': 0, 'wins': 0, 'champions': Counter(), 'champion_wins': Counter(), 'kda': 0., 'cs': 0., 'gold': 0.})
    pending = []
    all_rows = []
    for start, end, match_id, rows in sorted(matches):
        while pending and pending[0][0] <= start:
            _, _, past = heapq.heappop(pending)
            for row in past:
                h = histories[row['player']]
                h['games'] += 1
                h['wins'] += row['win']
                h['champions'][row['champion']] += 1
                h['champion_wins'][row['champion']] += row['win']
                for key in ('kda', 'cs', 'gold'):
                    h[key] += row['_' + key]
        for row in rows:
            h = histories[row['player']]
            n, c = h['games'], h['champions'][row['champion']]
            row.update(h_games=math.log1p(n), h_champion_games=math.log1p(c),
                       h_win_rate=(h['wins'] + 2) / (n + 4),
                       h_champion_win_rate=(h['champion_wins'][row['champion']] + 2) / (c + 4))
            for key in ('kda', 'cs', 'gold'):
                row['h_' + key] = h[key] / (n + 5)
        heapq.heappush(pending, (end, match_id, rows))
        all_rows.extend(rows)
    for row in all_rows:
        for key in ('_kda', '_cs', '_gold'):
            del row[key]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(all_rows).to_pickle(args.output)
    print(f'{len(all_rows)} decisions, {len(matches)} matches')


if __name__ == '__main__':
    main()
