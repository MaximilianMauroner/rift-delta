"""Retain the patch's Data Dragon setup catalog and icons for the local preview."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
from shutil import copyfile
from urllib.request import Request, urlopen


def sync(version: str, manifest: Path | None):
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('Expected a Data Dragon version like 16.23.1')
    root = Path('data/raw/ddragon') / version
    root.mkdir(exist_ok=True, parents=True)
    ids = json.loads(manifest.read_text())['ids'] if manifest else None

    def retain(path: str):
        local = root / path
        if not local.resolve().is_relative_to(root.resolve()):
            raise ValueError(path)
        if not local.exists():
            if path.startswith('img/perk-images/'):
                cached = next(root.parent.glob('*/' + path), None)
                if cached:
                    local.parent.mkdir(exist_ok=True, parents=True)
                    copyfile(cached, local)
                    return local
            remote = ('img/' + path[4:] if path.startswith('img/perk-images/') else
                      version + '/' + (path if path.startswith('img/') else 'data/en_US/' + path))
            req = Request('https://ddragon.leagueoflegends.com/cdn/' + remote,
                          headers={'User-Agent': 'StaticAssetClient/1.0'})
            with urlopen(req, timeout=20) as res:
                body = res.read()
            if path.endswith('.png'):
                if not body.startswith(b'\x89PNG'):
                    raise ValueError('Invalid image')
            else:
                json.loads(body)
            local.parent.mkdir(exist_ok=True, parents=True)
            local.write_bytes(body)
        return local

    trees = json.loads(retain('runesReforged.json').read_text())
    spells = json.loads(retain('summoner.json').read_text())['data']
    items = json.loads(retain('item.json').read_text())['data']
    champions = json.loads((root / 'championFull.json').read_text())['data']
    shard_icons = {5001: 'HealthScaling', 5005: 'AttackSpeed', 5007: 'CDRScaling',
                   5008: 'AdaptiveForce', 5011: 'HealthPlus', 5013: 'Tenacity'}
    paths = {'img/' + tree['icon'] for tree in trees}
    paths.update('img/champion/' + c['image']['full'] for c in champions.values())
    paths.update(f'img/perk-images/StatMods/StatMods{icon}Icon.png' for icon in shard_icons.values())
    paths.update('img/' + rune['icon'] for tree in trees for slot in tree['slots'] for rune in slot['runes'])
    for key, item in items.items():
        if int(key) in ids['items'] if ids else item['maps'].get('11'):
            paths.add('img/item/' + item['image']['full'])
    for spell in spells.values():
        if int(spell['key']) in ids['summonerSpells'] if ids else 'CLASSIC' in spell['modes']:
            paths.add('img/spell/' + spell['image']['full'])

    def image(path):
        try:
            retain(path)
        except (OSError, ValueError) as error:
            print(path, error)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(image, sorted(paths)))
    catalog = {'items': {}, 'summonerSpells': {}, 'trees': {}, 'perks': {}, 'statShards': {}}
    for key, item in items.items():
        catalog['items'][int(key)] = {
            'name': item['name'], 'icon': 'item/' + item['image']['full'],
            'gold': item['gold']['total'], 'from': list(map(int, item.get('from', []))),
            'stats': re.sub('<[^>]+>', ' ', item['description'].split('</stats>')[0]).strip()
                     if '</stats>' in item['description'] else item.get('plaintext', ''),
        }
    for spell in spells.values():
        catalog['summonerSpells'][int(spell['key'])] = {
            'name': spell['name'], 'icon': 'spell/' + spell['image']['full']}
    for tree in trees:
        catalog['trees'][tree['id']] = {
            'name': tree['name'], 'icon': tree['icon'],
            'slots': [[r['id'] for r in slot['runes']] for slot in tree['slots']]}
        for slot in tree['slots']:
            for rune in slot['runes']:
                catalog['perks'][rune['id']] = {'name': rune['name'], 'icon': rune['icon']}
    shards = {5001: 'Scaling health', 5005: 'Attack speed', 5007: 'Ability haste',
              5008: 'Adaptive force', 5010: 'Move speed', 5011: 'Health', 5013: 'Tenacity'}
    catalog['statShards'] = {key: {'name': name} for key, name in shards.items()}
    for key, icon in shard_icons.items():
        path = f'perk-images/StatMods/StatMods{icon}Icon.png'
        if (root / 'img' / path).exists():
            catalog['statShards'][key]['icon'] = path
    for kind, keys in (ids or {}).items():
        missing = set(keys) - catalog[kind].keys()
        if missing:
            raise ValueError(f'Unknown {kind} IDs: {sorted(missing)}')
    (root / 'setup.json').write_text(json.dumps(catalog, separators=(',', ':')))
    files = [p for p in root.rglob('*') if p.is_file() and p.name != 'setup.json']
    print(len(files), 'files,', sum(p.stat().st_size for p in files), 'bytes')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('version', help='Patch with retained championFull.json and item.json')
    parser.add_argument('--manifest', type=Path)
    args = parser.parse_args()
    sync(args.version, args.manifest)
