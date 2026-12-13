#!/usr/bin/env python3
"""Extract eligible pregame full rune pages (including stat shards) from local archives."""
from __future__ import annotations

import argparse
import glob
import gzip
import heapq
import json
import math
import pickle
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'nn'))
try:
    from player_history import match_part
    from views import load_frozen
except ImportError:  # pragma: no cover - standalone fallback
    match_part = None
    load_frozen = None

ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')

STAT_SHARD_NAMES = {
    5001: 'Health Scaling',
    5005: 'Attack Speed',
    5007: 'Ability Haste',
    5008: 'Adaptive Force',
    5010: 'Move Speed',
    5011: 'Health',
    5013: 'Tenacity & Slow Resist',
    # Legacy armor / MR shards retained for historical patch compatibility.
    5002: 'Armor',
    5003: 'Magic Resist',
}


def eligible_ids(packed: Path, frozen_dir: Path) -> set[str]:
    if load_frozen is not None:
        frozen = load_frozen(frozen_dir)
        cutoff = (frozen.last_game_creation[0] // 86_400_000) * 86_400_000
        platform = frozen.platform
    else:
        card = json.loads((frozen_dir / 'model-card.json').read_text(encoding='utf8'))
        cutoff = (int(card['splits']['train']['lastGameCreation']) // 86_400_000) * 86_400_000
        platform = str(card.get('platform', 'EUW1'))
    allowed: set[str] = set()
    for path in sorted(packed.glob('shard-*.npz')):
        with np.load(path, allow_pickle=False) as shard:
            ids, platforms, patches, times = (
                shard[k] for k in ('match_id', 'platform', 'patch', 'game_creation')
            )
            keep = (platforms != platform) | ((times < cutoff) & (patches != '16.24'))
            allowed.update(ids[keep].tolist())
    return allowed


def tiers(pattern: str) -> dict[tuple[str, str], str]:
    result: dict[tuple[str, str], str] = {}
    for name in sorted(glob.glob(pattern)):
        with open(name, encoding='utf8') as f:
            for line in f:
                row = json.loads(line)
                tier = (row.get('entry') or {}).get('tier')
                if tier:
                    result[(row['matchId'], row['puuid'])] = tier.upper()
    return result


def _valid_positive_int(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def parse_page(p: dict) -> dict | None:
    """Parse a Riot Match-V5 participant perks block into a validated full rune page + stat shards."""
    perks = p.get('perks')
    if not isinstance(perks, dict):
        return None
    styles = {
        s.get('description'): s
        for s in perks.get('styles', [])
        if isinstance(s, dict) and s.get('description')
    }
    if set(styles) != {'primaryStyle', 'subStyle'}:
        return None
    a, b = styles['primaryStyle'], styles['subStyle']
    primary_style = _valid_positive_int(a.get('style'))
    sub_style = _valid_positive_int(b.get('style'))
    if primary_style is None or sub_style is None or primary_style == sub_style:
        return None
    raw_primary = a.get('selections', [])
    raw_secondary = b.get('selections', [])
    if len(raw_primary) != 4 or len(raw_secondary) != 2:
        return None
    primary = [_valid_positive_int(x.get('perk')) for x in raw_primary if isinstance(x, dict)]
    secondary_raw = [_valid_positive_int(x.get('perk')) for x in raw_secondary if isinstance(x, dict)]
    if len(primary) != 4 or any(x is None for x in primary) or len(set(primary)) != 4:
        return None
    if len(secondary_raw) != 2 or any(x is None for x in secondary_raw) or len(set(secondary_raw)) != 2:
        return None
    secondary = sorted(int(x) for x in secondary_raw if x is not None)
    primary_ints = [int(x) for x in primary if x is not None]

    stat_perks = perks.get('statPerks')
    if not isinstance(stat_perks, dict):
        return None
    offense = _valid_positive_int(stat_perks.get('offense'))
    flex = _valid_positive_int(stat_perks.get('flex'))
    defense = _valid_positive_int(stat_perks.get('defense'))
    if offense is None or flex is None or defense is None:
        return None

    runes_key = '-'.join([
        str(primary_style),
        *(str(x) for x in primary_ints),
        str(sub_style),
        *(str(x) for x in secondary),
    ])
    shards_key = f'{offense}-{flex}-{defense}'
    full_page = f'{runes_key}|{shards_key}'
    return {
        'keystone': str(primary_ints[0]),
        'primary_style': primary_style,
        'primary_perks': tuple(primary_ints),
        'sub_style': sub_style,
        'sub_perks': tuple(secondary),
        'stat_shards': {'offense': offense, 'flex': flex, 'defense': defense},
        'shards_key': shards_key,
        'runes_key': runes_key,
        'full_page': full_page,
    }


def page(p: dict) -> tuple[str, str] | None:
    """Return (keystone_id, full_legal_page_with_stat_shards) or None if incomplete/illegal."""
    parsed = parse_page(p)
    if parsed is None:
        return None
    return parsed['keystone'], parsed['full_page']


def decode_page(full_page: str) -> dict | None:
    """Decode a canonical full page string back into named rune and stat-shard slots."""
    if not isinstance(full_page, str) or '|' not in full_page:
        return None
    runes_part, shards_part = full_page.split('|', 1)
    rune_tokens = runes_part.split('-')
    shard_tokens = shards_part.split('-')
    if len(rune_tokens) != 8 or len(shard_tokens) != 3:
        return None
    try:
        nums = [int(tok) for tok in rune_tokens]
        shards = [int(tok) for tok in shard_tokens]
    except ValueError:
        return None
    if any(n <= 0 for n in nums + shards):
        return None
    if nums[0] == nums[5]:
        return None
    if len(set(nums[1:5])) != 4 or len(set(nums[6:8])) != 2:
        return None
    return {
        'primary_style': nums[0],
        'keystone': nums[1],
        'primary_slot_1': nums[2],
        'primary_slot_2': nums[3],
        'primary_slot_3': nums[4],
        'sub_style': nums[5],
        'secondary_perks': tuple(sorted(nums[6:8])),
        'shard_offense': shards[0],
        'shard_flex': shards[1],
        'shard_defense': shards[2],
    }


def is_legal_page(full_page: str) -> bool:
    return decode_page(full_page) is not None


def _load_match_info(path: Path) -> dict:
    if match_part is not None:
        return match_part(path)['info']
    opener = gzip.open if path.suffix == '.gz' else open
    with opener(path, 'rt', encoding='utf8') as f:
        obj = json.load(f)
    match = obj.get('match', obj)
    return match['info']


def extract_rows_from_match(match_obj: dict, rank_map: dict[tuple[str, str], str] | None = None) -> list[dict]:
    """Extract per-participant pregame rune decision rows directly from a Match-V5 JSON object."""
    match = match_obj.get('match', match_obj)
    info = match.get('info', {})
    match_id = str(match.get('metadata', {}).get('matchId', info.get('gameId', '')))
    players = info.get('participants', [])
    if len(players) != 10:
        return []
    teams = {
        team: {p.get('teamPosition'): p for p in players if p.get('teamId') == team}
        for team in (100, 200)
    }
    if any(set(team) != set(ROLES) for team in teams.values()):
        return []
    patch = '.'.join(str(info.get('gameVersion', '')).split('.')[:2])
    region = match_id.split('_')[0] if '_' in match_id else ''
    minutes = max(float(info.get('gameDuration', 60)), 60.0) / 60.0
    ranks = rank_map or {}
    rows: list[dict] = []
    for p in players:
        parsed = parse_page(p)
        if parsed is None:
            continue
        team_id = int(p['teamId'])
        role = str(p['teamPosition'])
        own, enemy = teams[team_id], teams[300 - team_id]
        row = dict(
            match_id=match_id,
            player=str(p['puuid']),
            champion=int(p['championId']),
            name=str(p.get('championName', '')),
            role=role,
            opponent=int(enemy[role]['championId']),
            patch=patch,
            region=region,
            tier=ranks.get((match_id, str(p['puuid'])), ''),
            win=int(bool(p['win'])),
            keystone=parsed['keystone'],
            page=parsed['full_page'],
            runes_only=parsed['runes_key'],
            stat_shards=parsed['shards_key'],
            shard_offense=parsed['stat_shards']['offense'],
            shard_flex=parsed['stat_shards']['flex'],
            shard_defense=parsed['stat_shards']['defense'],
            side=int(team_id == 100),
            game_start=int(info.get('gameStartTimestamp', 0)),
            game_end=int(info.get('gameEndTimestamp', 0)),
        )
        for r in ROLES:
            row['ally_' + r] = int(own[r]['championId'])
            row['enemy_' + r] = int(enemy[r]['championId'])
        row['_kda'] = (p.get('kills', 0) + p.get('assists', 0)) / (p.get('deaths', 0) + 1)
        row['_cs'] = (p.get('totalMinionsKilled', 0) + p.get('neutralMinionsKilled', 0)) / minutes
        row['_gold'] = p.get('goldEarned', 0) / minutes
        rows.append(row)
    return rows


def attach_past_histories(matches: list[tuple[int, int, str, list[dict]]]) -> list[dict]:
    """Attach strictly past-only player histories without any future leakage."""
    histories = defaultdict(lambda: {
        'games': 0, 'wins': 0, 'champions': Counter(), 'champion_wins': Counter(),
        'kda': 0.0, 'cs': 0.0, 'gold': 0.0,
    })
    pending: list[tuple[int, str, list[dict]]] = []
    all_rows: list[dict] = []
    for start, end, match_id, rows in sorted(matches, key=lambda item: (item[0], item[2])):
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
            row.update(
                h_games=math.log1p(n),
                h_champion_games=math.log1p(c),
                h_win_rate=(h['wins'] + 2) / (n + 4),
                h_champion_win_rate=(h['champion_wins'][row['champion']] + 2) / (c + 4),
            )
            for key in ('kda', 'cs', 'gold'):
                row['h_' + key] = h[key] / (n + 5)
        heapq.heappush(pending, (end, match_id, rows))
        all_rows.extend(rows)
    for row in all_rows:
        for key in ('_kda', '_cs', '_gold'):
            row.pop(key, None)
    return all_rows


def _save_rows(rows: list[dict], output: Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.suffix == '.jsonl':
        with open(output, 'w', encoding='utf8') as f:
            for row in rows:
                f.write(json.dumps(row) + '\n')
        return
    if output.suffix == '.json':
        output.write_text(json.dumps(rows, indent=2) + '\n', encoding='utf8')
        return
    try:
        import pandas as pd  # type: ignore[import-not-found]
        pd.DataFrame(rows).to_pickle(output)
    except ImportError:
        with open(output, 'wb') as f:
            pickle.dump(rows, f, protocol=pickle.HIGHEST_PROTOCOL)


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
    matches: list[tuple[int, int, str, list[dict]]] = []
    for index, match_id in enumerate(ids):
        if match_id not in allowed:
            continue
        info = _load_match_info(args.archives / f'{match_id}.json.gz')
        players = info['participants']
        if len(players) != 10 or any(int(p['championId']) != int(champions[index, i]) for i, p in enumerate(players)):
            raise ValueError(f'History and archive participant order disagree: {match_id}')
        rows = extract_rows_from_match({'metadata': {'matchId': str(match_id)}, 'info': info}, rank)
        if not rows:
            continue
        matches.append((int(info['gameStartTimestamp']), int(info['gameEndTimestamp']), str(match_id), rows))
    all_rows = attach_past_histories(matches)
    _save_rows(all_rows, args.output)
    print(f'{len(all_rows)} decisions, {len(matches)} matches')


if __name__ == '__main__':
    main()
