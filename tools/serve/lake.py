"""Private, lossless Parquet snapshots for offline model fitting."""

import argparse
import csv
import json
from collections import defaultdict
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

from .schemas import ROLES, read_json


def exclusion(match):
    info = match["info"]
    if info.get("queueId") != 420 or info.get("mapId") != 11:
        return "queue"
    region = match["metadata"]["matchId"].split("_")[0]
    patch = ".".join(info["gameVersion"].split(".")[:2])
    if (region, patch) == ("EUW1", "16.24") or info["gameCreation"] > 1797070329045:
        return "holdout"
    if region != "EUW1" and any(
        1797033600000 <= (info.get(k) or 0) < 1797120000000 for k in ("gameCreation", "gameStartTimestamp")
    ):
        return "holdout"
    players = info["participants"]
    if len(players) != 10 or any(p.get("gameEndedInEarlySurrender") for p in players):
        return "roster"
    if any({p.get("teamPosition") for p in players if p["teamId"] == t} != set(ROLES) for t in (100, 200)):
        return "roles"
    if (info.get("gameEndTimestamp") or 0) <= info["gameCreation"]:
        return "duration"
    return None


def retained(archives, limit=None, rank_paths=()):
    ranks = defaultdict(list)
    for path in rank_paths:
        with path.open() as source:
            for line in source:
                rank = json.loads(line)
                ranks[rank["puuid"]].append(rank)
    selected = []
    seen = set()
    for archive in archives:
        for path in sorted((archive / "matches").glob("*.json*")):
            if not path.name.endswith((".json", ".json.gz")):
                continue
            record = read_json(path)
            match = record.get("match", record)
            info = match["info"]
            mid = match["metadata"]["matchId"]
            if mid in seen or exclusion(match):
                continue
            region = mid.split("_")[0]
            patch = ".".join(info["gameVersion"].split(".")[:2])
            seen.add(mid)
            selected.append((info["gameCreation"], mid, path, region, patch))
            if limit and len(selected) >= limit:
                break
        if limit and len(selected) >= limit:
            break
    from tools.soloq.world_model import extract_causal_lobby_ranks

    for creation, mid, path, region, patch in sorted(selected):
        record = read_json(path)
        match = record.get("match", record)
        info = match["info"]
        players = info["participants"]
        puuids = [p["puuid"] for p in players]
        candidates = [r for pid in puuids for r in ranks.get(pid, ())]
        mmr, observed = extract_causal_lobby_ranks(candidates, puuids, creation)
        causal = {pid: score for pid, score, seen in zip(puuids, mmr, observed) if seen}
        timeline = record.get("timeline")
        yield {
            "match_id": mid,
            "lobby": json.dumps(causal),
            "region": region,
            "patch": patch,
            "creation": info["gameCreation"],
            "end": info["gameEndTimestamp"],
            "match": json.dumps(match, separators=(",", ":")),
            "timeline": json.dumps(timeline, separators=(",", ":")) if timeline else None,
        }


def write_rows(path, schema, rows, batch_size):
    count = 0
    batch = []
    with pq.ParquetWriter(path, schema, compression="zstd") as writer:
        for row in rows:
            batch.append(row)
            count += 1
            if len(batch) == batch_size:
                writer.write_table(pa.Table.from_pylist(batch, schema=schema))
                batch.clear()
        if batch:
            writer.write_table(pa.Table.from_pylist(batch, schema=schema))
    return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--archive", type=Path, action="append")
    parser.add_argument("--pro", type=Path)
    parser.add_argument("--ranks", type=Path, nargs="+", default=[])
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    args.out.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.archive:
        schema = pa.schema(
            [
                (k, pa.int64() if k in ("creation", "end") else pa.string())
                for k in ("match_id", "region", "patch", "creation", "end", "match", "timeline", "lobby")
            ]
        )
        print(
            "SoloQ games",
            write_rows(args.out / "soloq.parquet", schema, retained(args.archive, args.limit, args.ranks), 32),
        )
    if args.pro:
        for path in sorted(args.pro.glob("*.csv")):
            with path.open(encoding="utf-8-sig", newline="") as file:
                reader = csv.DictReader(file)
                schema = pa.schema([(k, pa.string()) for k in reader.fieldnames])
                print(
                    path.name, len(schema), write_rows(args.out / (path.stem + ".parquet"), schema, reader, 4096)
                )


if __name__ == "__main__":
    main()
