#!/usr/bin/env python3
"""Read ranked solo history and build a champion pool."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import re
import sys
import urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "collect"))
import collector
import sampling

DEFAULT_CACHE = pathlib.Path(__file__).resolve().parents[2] / 'data/derived/coach/accounts'


def fetch(client, url):
    result = client.get(url)
    if result is None:
        raise ValueError('Riot API resource was not found')
    return result[0]


def read_account(client, riot_id, platform, max_games, cache_dir):
    name, separator, tag = riot_id.rpartition('#')
    if not separator or not name.strip() or not tag.strip():
        raise ValueError('Riot ID must have the form Name#TAG')
    routing = sampling.routing_for(platform).lower()
    host = f'https://{routing}.api.riotgames.com'
    quote = lambda value: urllib.parse.quote(value, safe='')
    account = fetch(client, f'{host}/riot/account/v1/accounts/by-riot-id/{quote(name)}/{quote(tag)}')
    puuid = account['puuid']
    matches = []
    for start in range(0, max_games, 100):
        count = min(100, max_games - start)
        ids = fetch(client, f'{host}/lol/match/v5/matches/by-puuid/{quote(puuid)}/ids?queue=420&start={start}&count={count}')
        for match_id in ids:
            if not isinstance(match_id, str) or not re.fullmatch(r'[A-Za-z0-9]+_[0-9]+', match_id):
                raise ValueError('Invalid match ID returned by Riot')
            path = cache_dir / 'matches' / f'{match_id}.json'
            if path.exists():
                match = json.loads(path.read_text(encoding='utf-8'))
            else:
                match = fetch(client, f'{host}/lol/match/v5/matches/{quote(match_id)}')
                collector.atomic_write_bytes(path, json.dumps(match, separators=(',', ':')).encode())
            matches.append((match_id, puuid, match))
        if len(ids) < count:
            break
    return matches


def build_pool(matches, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    cutoff = now - dt.timedelta(days=30)
    rows = {}
    seen = set()
    for match_id, puuid, match in matches:
        if (match_id, puuid) in seen:
            continue
        seen.add((match_id, puuid))
        info = match['info']
        if info['queueId'] != 420:
            raise ValueError('Match is not ranked solo queue')
        participant = next(p for p in info['participants'] if p['puuid'] == puuid)
        timestamp = dt.datetime.fromtimestamp(info['gameCreation'] / 1000, dt.timezone.utc)
        date = timestamp.isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        patch = '.'.join(info['gameVersion'].split('.')[:2])
        key = (participant['championName'], participant.get('teamPosition') or 'UNKNOWN')
        if key not in rows:
            rows[key] = {'champion': key[0], 'role': key[1], 'games': 0, 'wins': 0,
                         'lastPlayed': date, 'lastPatch': patch, 'gamesLast30Days': 0, 'patchesSeen': set()}
        row = rows[key]
        row['games'] += 1
        row['wins'] += int(participant['win'])
        row['gamesLast30Days'] += int(cutoff <= timestamp <= now)
        row['patchesSeen'].add(patch)
        if date > row['lastPlayed']:
            row['lastPlayed'], row['lastPatch'] = date, patch
    result = []
    for row in rows.values():
        row['patchesSeen'] = sorted(row['patchesSeen'], key=lambda p: tuple(int(x) for x in p.split('.')))
        result.append(row)
    return {'generatedAt': now.isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
            'games': sum(row['games'] for row in result),
            'pool': sorted(result, key=lambda row: (-row['games'], row['champion'], row['role']))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--riot-id')
    source.add_argument('--accounts-file', type=pathlib.Path, help='JSON with region and accounts, or accounts with riotId and platform')
    parser.add_argument('--platform', help='Platform for --riot-id')
    parser.add_argument('--max-games', type=int, default=200, help='Maximum ranked games per account')
    parser.add_argument('--cache-dir', type=pathlib.Path, default=DEFAULT_CACHE)
    parser.add_argument('--output', type=pathlib.Path, help='Write pool JSON to this file instead of stdout')
    args = parser.parse_args()
    if args.max_games < 1:
        parser.error('--max-games must be positive')
    if args.riot_id:
        if not args.platform:
            parser.error('--platform is required with --riot-id')
        accounts = [(args.riot_id, args.platform)]
    else:
        data = json.loads(args.accounts_file.read_text(encoding='utf-8'))
        accounts = [(entry, data['region']) if isinstance(entry, str) else (entry['riotId'], entry['platform']) for entry in data['accounts']]
    if not accounts:
        parser.error('The accounts file must contain at least one account')
    for _, platform in accounts:
        sampling.routing_for(platform)
    shared_dir = os.environ.get('COLLECT_SHARED_DIR')
    if not shared_dir:
        parser.error('Set COLLECT_SHARED_DIR to the collectors shared pace directory')
    config_args = argparse.Namespace(platform=accounts[0][1], routing=None, out_root=str(args.cache_dir),
                                     max_matches=0, max_requests=0, no_offload=True, no_static=True)
    config = collector.load_config(config_args)
    shared = {}
    for _, platform in accounts:
        routing_config = collector.dataclasses.replace(config, routing=sampling.routing_for(platform))
        shared.update(collector.shared_pace_files(routing_config))
    client = collector.RiotClient(collector.load_api_key(config), shared=shared)
    matches = []
    for riot_id, platform in accounts:
        matches.extend(read_account(client, riot_id, platform, args.max_games, args.cache_dir))
    output = json.dumps(build_pool(matches), indent=2) + '\n'
    if args.output:
        collector.atomic_write_bytes(args.output, output.encode())
    else:
        print(output, end='')
    print('Requests by host: ' + json.dumps(dict(client.requests), sort_keys=True), file=sys.stderr)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except collector.RiotHTTPError as error:
        raise SystemExit(f'Riot API request failed with HTTP {error.status}') from None
