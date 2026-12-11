#!/usr/bin/env python3
"""Prototype per-game ratings from saved tuning and check set predictions.

Use --build to create a local reference file, then --match ID to print a rating.
The input prediction files must be the three matching, test-free score.py outputs.
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from bisect import bisect_left
from collections import defaultdict
from pathlib import Path

import numpy as np

from views import load_frozen

CATEGORIES = ('laning', 'fights', 'objectives', 'deaths', 'vision', 'farming')
ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')


def load_predictions(runs):
    joined = []
    for run in runs:
        with np.load(Path(run) / 'predictions.npz', allow_pickle=False) as data:
            rows = {k: data[k] for k in ('match_id', 'minute', 'split', 'raw')}
        if not np.isin(rows['split'], ['earlyStop', 'calibrate']).all():
            raise ValueError('Predictions must contain only earlyStop and calibrate rows')
        if joined and any(not np.array_equal(rows[k], joined[0][k]) for k in ('match_id', 'minute', 'split')):
            raise ValueError('Seed predictions do not match')
        joined.append(rows)
    if len(joined) != 3:
        raise ValueError('Exactly three seed runs are required')
    ids = joined[0]['match_id']
    boundaries = np.r_[0, np.flatnonzero(ids[1:] != ids[:-1]) + 1, len(ids)]
    probabilities = np.mean([r['raw'] for r in joined], axis=0)
    if not np.isfinite(probabilities).all() or np.any((probabilities < 0) | (probabilities > 1)):
        raise ValueError('Invalid probabilities')
    if len(set(ids)) != len(boundaries) - 1:
        raise ValueError('Prediction match rows are not contiguous')
    for a, b in zip(boundaries[:-1], boundaries[1:]):
        if b - a < 2 or np.any(np.diff(joined[0]['minute'][a:b]) <= 0):
            raise ValueError(f'Invalid prediction minutes for {ids[a]}')
    return {str(ids[a]): (joined[0]['minute'][a:b], probabilities[a:b], str(joined[0]['split'][a]))
            for a, b in zip(boundaries[:-1], boundaries[1:])}


def event_people(event):
    kind = event.get('type')
    if kind == 'CHAMPION_KILL':
        return [(event.get('killerId'), 'fights'), *[(i, 'fights') for i in event.get('assistingParticipantIds', [])],
                (event.get('victimId'), 'deaths')]
    if kind in ('ELITE_MONSTER_KILL', 'BUILDING_KILL', 'TURRET_PLATE_DESTROYED'):
        return [(event.get('killerId'), 'objectives'), *[(i, 'objectives') for i in event.get('assistingParticipantIds', [])]]
    if kind in ('WARD_PLACED', 'WARD_KILL'):
        return [(event.get('creatorId') or event.get('killerId'), 'vision')]
    return []


def events_by_interval(frames, timestamps):
    """Group events in archive order. Each interval includes only its right endpoint."""
    intervals = [[] for _ in timestamps]
    for frame in frames:
        for event in frame['events']:
            index = bisect_left(timestamps, event['timestamp'])
            if index == 0 or index == len(timestamps):
                continue
            people = [(pid, cat) for pid, cat in event_people(event) if isinstance(pid, int) and 1 <= pid <= 10]
            if people:
                intervals[index].append((event, people))
    return intervals


def lane_opponent(player, players):
    role = player['teamPosition']
    opponents = [i for i, other in enumerate(players)
                 if role and other['teamPosition'] == role and other['teamId'] != player['teamId']]
    return opponents[0] if len(opponents) == 1 else None


def rate_match(archive, minutes, probabilities):
    info = archive['match']['info']
    players = sorted(info['participants'], key=lambda p: p['participantId'])
    if len(players) != 10 or [p['participantId'] for p in players] != list(range(1, 11)):
        raise ValueError('Expected ten players with participant IDs 1 through 10')
    frames = sorted(archive['timeline']['info']['frames'], key=lambda frame: frame['timestamp'])
    by_minute = {}
    for frame in frames[:-1]:
        minute = (frame['timestamp'] + 30000) // 60000
        if minute >= 2 and abs(frame['timestamp'] - minute * 60000) <= 5000:
            by_minute.setdefault(minute, frame)
    if any(int(minute) not in by_minute for minute in minutes):
        raise ValueError('Prediction minutes do not match archive frames')
    selected = [by_minute[int(minute)] for minute in minutes]
    intervals = events_by_interval(frames, [frame['timestamp'] for frame in selected])
    opponents = [lane_opponent(player, players) for player in players]
    teams = {side: [i for i, p in enumerate(players) if p['teamId'] == side] for side in (100, 200)}
    contributions = np.zeros((10, len(CATEGORIES)))
    moments = []
    for index, (earlier, later) in enumerate(zip(selected, selected[1:]), start=1):
        delta = float(probabilities[index] - probabilities[index - 1])
        relevant = intervals[index]
        event_share = 0.5 if relevant else 0.0
        for event, people in relevant:
            for pid, category in people:
                side = 1 if players[pid - 1]['teamId'] == 100 else -1
                contributions[pid - 1, CATEGORIES.index(category)] += side * delta * event_share / len(relevant) / len(people)
        # Weight the residual by the absolute change in each role's economy lead.
        previous, current = earlier['participantFrames'], later['participantFrames']
        gains = np.array([[max(0, current[str(i)][k] - previous[str(i)][k]) for k in
                           ('totalGold', 'xp', 'minionsKilled', 'jungleMinionsKilled')] for i in range(1, 11)], dtype=float)
        economy = gains[:, 0] / 500 + gains[:, 1] / 600 + (gains[:, 2] + gains[:, 3]) / 10
        weights = economy.copy()
        for i, opponent in enumerate(opponents):
            if opponent is not None:
                weights[i] = abs(economy[i] - economy[opponent])
        for side_id, indices in teams.items():
            side_weights = weights[indices]
            if side_weights.sum() == 0:
                side_weights = np.ones(len(indices))
            side_weights = side_weights / side_weights.sum()
            category = 'laning' if minutes[index] <= 14 else 'farming'
            contributions[indices, CATEGORIES.index(category)] += (1 if side_id == 100 else -1) * delta * (1 - event_share) * side_weights
        moments.append({'minute': int(minutes[index]), 'blue_probability_change': delta,
                        'events': [{'type': e['type'], 'timestamp': e['timestamp'],
                                    'players': [pid for pid, _ in people]} for e, people in relevant]})
    return players, contributions, sorted(moments, key=lambda m: abs(m['blue_probability_change']), reverse=True)[:3]


def read_archive(archives, match_id, frozen, split):
    if not match_id.replace('_', '').isalnum():
        raise ValueError('Invalid match ID')
    with gzip.open(archives / f'{match_id}.json.gz', 'rt') as handle:
        archive = json.load(handle)
    if archive['match']['metadata']['matchId'] != match_id:
        raise ValueError('Archive match ID mismatch')
    info = archive['match']['info']
    platform = match_id.split('_')[0]
    patch = '.'.join(info['gameVersion'].split('.')[:2])
    created = info['gameCreation']
    expected = 1 if split == 'earlyStop' else 2
    if (platform != frozen.platform or patch != frozen.patch or match_id not in frozen.match_ids
            or not frozen.last_game_creation[expected - 1] < created <= frozen.last_game_creation[expected]
            or info['queueId'] != 420):
        raise ValueError(f'{match_id} is outside the permitted {split} split')
    return archive


def percentile(values, value):
    return 100 * (np.searchsorted(values, value, side='left') + np.searchsorted(values, value, side='right')) / (2 * len(values))


def make_references(rows):
    references = defaultdict(list)
    for row in rows:
        if row['split'] == 'earlyStop':
            references[(row['role'], None)].append(row['total'])
            references[(row['role'], row['champion'])].append(row['total'])
    return {key: np.sort(value) for key, value in references.items()}


def player_reference(references, role, champion):
    champion_values = references.get((role, champion), ())
    if len(champion_values) >= 100:
        return champion_values
    return references[(role, None)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', nargs=3, required=True)
    parser.add_argument('--archives', type=Path, required=True)
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--frozen', type=Path, required=True)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--build', action='store_true')
    group.add_argument('--match')
    args = parser.parse_args()
    frozen = load_frozen(args.frozen)
    predictions = load_predictions(args.runs)
    if args.build:
        rows = []
        for n, (mid, (minutes, probs, split)) in enumerate(predictions.items(), 1):
            archive = read_archive(args.archives, mid, frozen, split)
            players, contributions, _ = rate_match(archive, minutes, probs)
            info = archive['match']['info']
            for p, values in zip(players, contributions):
                rows.append({'match': mid, 'split': split, 'time': info['gameCreation'], 'end': info.get('gameEndTimestamp', info['gameCreation'] + info['gameDuration'] * 1000),
                             'player': p['puuid'], 'role': p['teamPosition'], 'champion': p['championName'],
                             'win': p['win'], 'total': float(values.sum())})
            if n % 1000 == 0:
                print(f'{n}/{len(predictions)} matches', flush=True)
        args.reference.write_text(json.dumps(rows))
        return
    if args.match not in predictions:
        raise SystemExit('Match has no eligible saved predictions. Only earlyStop and calibrate matches can be rated.')
    rows = json.loads(args.reference.read_text())
    reference = make_references(rows)
    minutes, probs, split = predictions[args.match]
    players, contributions, moments = rate_match(read_archive(args.archives, args.match, frozen, split), minutes, probs)
    result = []
    for p, values in zip(players, contributions):
        if (p['teamPosition'], None) not in reference:
            raise ValueError(f"No role reference for {p['teamPosition']!r}")
        total = float(values.sum())
        distribution = player_reference(reference, p['teamPosition'], p['championName'])
        score = percentile(distribution, total)
        baseline = percentile(distribution, 0)
        breakdown = {cat: (baseline / len(CATEGORIES) + float(value * (score - baseline) / total)
                           if abs(total) > 1e-12 else score / len(CATEGORIES))
                     for cat, value in zip(CATEGORIES, values)}
        result.append({'participant_id': p['participantId'], 'champion': p['championName'], 'role': p['teamPosition'],
                       'score': score, 'breakdown': breakdown, 'raw_total': total})
    print(json.dumps({'match': args.match, 'players': result, 'decisive_moments': moments}, indent=2))
    print('\nPlayer  Champion         Role       Score', file=sys.stderr)
    for p in result:
        print(f"{p['participant_id']:>6}  {p['champion']:<16} {p['role']:<10} {p['score']:5.1f}", file=sys.stderr)


if __name__ == '__main__':
    main()
