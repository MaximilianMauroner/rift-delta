"""Build ranked SoloQ tables from local Riot archives."""

import argparse
import gzip
from collections import defaultdict
from contextlib import ExitStack
from pathlib import Path

import orjson
import pyarrow as pa
import pyarrow.parquet as pq

from rift_ml.contracts.soloq_schema import ROLES, SCHEMAS
from rift_ml.lake.ddragon import resolve_ddragon_patch_dir, rune_page
from rift_ml.lake.history import HistoryStream, causal_ranks
from rift_ml.lake.timeline import replay

SOURCES = (
    "derived/soloq/mirror/*/matches",
    "derived/soloq/tower-copy/*",
    "raw/riot-archive*/matches",
    "raw/champion-regions/*/matches",
)


def read(path):
    body = path.read_bytes()
    record = orjson.loads(gzip.decompress(body) if path.suffix == ".gz" else body)
    match = record.get("match", record)
    return (
        match["metadata"]["matchId"],
        match["info"],
        (record.get("timeline") or {}).get("info", {}).get("frames", []),
        record.get("lobbyRanks") or [],
    )


def eligible(mid, info):
    start = info["gameCreation"]
    # Preserve the frozen Coach evaluation cohort from tools/serve/lake.py.
    if start > 1797070329045:
        return False
    if mid.startswith("EUW1_"):
        if info["gameVersion"].startswith("16.24."):
            return False
    elif any(1797033600000 <= t < 1797120000000 for t in (start, info.get("gameStartTimestamp") or 0)):
        return False
    ps = info["participants"]
    return (
        info["queueId"] == 420
        and info["mapId"] == 11
        and (info.get("gameEndTimestamp") or 0) > start
        and info["gameDuration"] > 0
        and len(ps) == 10
        and not any(p.get("gameEndedInEarlySurrender") for p in ps)
        and all({p["teamPosition"] for p in ps if p["teamId"] == t} == set(ROLES) for t in (100, 200))
    )


def index(root, limit):
    paths = defaultdict(list)
    for pattern in SOURCES:
        for folder in sorted(root.glob(pattern)):
            for path in sorted(folder.glob("*.json*")):
                if path.name.endswith((".json", ".json.gz")):
                    paths[path.name.split(".")[0]].append(path)
    chosen = {}
    for copies in paths.values():
        for path in copies:
            mid, info, frames, _ = read(path)
            if not eligible(mid, info):
                continue
            if mid not in chosen or len(frames) > chosen[mid][2]:
                chosen[mid] = (info["gameCreation"], path, len(frames))
        if limit and len(chosen) >= limit:
            break
    return [p for _, _, p in sorted((t, mid, p) for mid, (t, p, _) in chosen.items())]


def match_row(mid, info, players, timeline):
    pages = [rune_page(p["perks"]) for p in players]
    bans = [
        b["championId"]
        for team in sorted(info["teams"], key=lambda t: t["teamId"])
        for b in team.get("bans", [])
    ]
    return dict(
        match_id=mid,
        region=mid.split("_")[0],
        patch=".".join(info["gameVersion"].split(".")[:2]),
        queue_id=info["queueId"],
        creation_ms=info["gameCreation"],
        end_ms=info["gameEndTimestamp"],
        duration_s=info["gameDuration"],
        blue_win=players[0]["win"],
        has_timeline=timeline,
        player_ids=[p["participantId"] for p in players],
        puuids=[p["puuid"] for p in players],
        champions=[p["championId"] for p in players],
        roles=[p["teamPosition"] for p in players],
        runes=[r for r, _ in pages],
        shards=[s for _, s in pages],
        spells=[[p["summoner1Id"], p["summoner2Id"]] for p in players],
        bans=(bans + [-1] * 10)[:10],
    )


def build(data_dir, out_dir, limit=None):
    out_dir.mkdir(parents=True, exist_ok=True)
    paths = index(data_dir, limit)
    ranks = defaultdict(list)
    for path in sorted(data_dir.glob("raw/*/lobby-ranks/*.jsonl")):
        with path.open("rb") as f:
            for line in f:
                rec = orjson.loads(line)
                ranks[rec["puuid"]].append(rec)
    history = HistoryStream()
    catalogs = {}
    counts = dict.fromkeys(SCHEMAS, 0)
    batch = defaultdict(list)
    with ExitStack() as stack:
        writers = {
            k: stack.enter_context(pq.ParquetWriter(out_dir / (k + ".parquet"), s, compression="zstd"))
            for k, s in SCHEMAS.items()
        }
        for n, path in enumerate(paths, 1):
            mid, info, frames, local = read(path)
            players = sorted(info["participants"], key=lambda p: p["participantId"])
            match = match_row(mid, info, players, len(frames) > 1)
            batch["matches"].append(match)
            ids = match["puuids"]
            observations = causal_ranks(
                local + [r for pid in ids for r in ranks.get(pid, [])], ids, match["creation_ms"]
            )
            batch["history"].extend(history.observe(match, players, observations))
            if match["has_timeline"]:
                patch = match["patch"]
                if patch not in catalogs:
                    try:
                        folder = resolve_ddragon_patch_dir(data_dir / "raw/ddragon", patch)
                    except FileNotFoundError:
                        catalogs[patch] = {}
                    else:
                        catalogs[patch] = orjson.loads((folder / "item.json").read_bytes())["data"]
                snapshots, events = replay(mid, frames, catalogs[patch])
                batch["frames"].extend(snapshots)
                batch["events"].extend(events)
            if n % 32 == 0 or n == len(paths):
                for key, rows in batch.items():
                    writers[key].write_table(pa.Table.from_pylist(rows, schema=SCHEMAS[key]))
                    counts[key] += len(rows)
                batch.clear()
    return counts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--limit", type=int)
    print(build(**vars(parser.parse_args())))
