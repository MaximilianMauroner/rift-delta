"""Pack incremental private features without copying the raw archive or storing player names."""

import argparse
import sqlite3
from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path

import orjson
import pyarrow as pa
import pyarrow.parquet as pq

from .archive_index import read
from .review_features import loadout, roster, timeline_features


def pack(task):
    path, rows = task
    if path.exists():
        return
    results = []
    for mid, source in rows:
        rec = read(Path(source))
        match = rec.get("match", rec)
        info = match["info"]
        players = roster(info)
        frames = (rec.get("timeline") or {}).get("info", {}).get("frames", [])
        # The final frame reports the end of the game. Keep it for review only.
        x, changes = timeline_features(players, frames[:-1])
        results.append(
            {
                "mid": mid,
                "win": bool(players[0]["win"]),
                "frames": x.tobytes(),
                "minutes": [f["timestamp"] / 60000 for f in frames[:-1]],
                "changes": orjson.dumps(changes),
                "players": orjson.dumps(
                    [
                        [
                            p["puuid"],
                            *loadout(p),
                            *[p.get("item" + str(i), 0) for i in range(6)],
                            p.get("goldEarned", 0),
                            p.get("totalDamageDealtToChampions", 0),
                            p.get("visionScore", 0),
                            p.get("deaths", 0),
                        ]
                        for p in players
                    ]
                ),
                "bans": orjson.dumps(
                    [
                        [b["championId"] for b in team.get("bans", [])]
                        for team in sorted(
                            info.get("teams", []), key=lambda t: t["teamId"]
                        )
                    ]
                ),
            }
        )
    target = path.with_suffix(".tmp")
    pq.write_table(pa.Table.from_pylist(results), target, compression="zstd")
    target.replace(path)


def prepare(root, workers):
    cache = root / "chunks"
    cache.mkdir(exist_ok=True)
    with sqlite3.connect(root / "index.db") as db:
        records = db.execute(
            "SELECT mid,path,size,stamp FROM archive WHERE reason IS NULL ORDER BY rowid"
        ).fetchall()
    selected = {r["path"] for r in orjson.loads((root / "index.json").read_bytes())}
    records = [r for r in records if r[1] in selected]
    tasks = []
    manifest = {}
    version = sha256(
        Path(__file__).read_bytes()
        + Path(__file__).with_name("review_features.py").read_bytes()
    ).digest()
    for i in range(0, len(records), 128):
        part = records[i : i + 128]
        key = sha256(version + orjson.dumps(part)).hexdigest()
        path = cache / (key + ".parquet")
        if not path.exists():
            tasks.append((path, [(mid, source) for mid, source, _, _ in part]))
        for j, (_, source, _, _) in enumerate(part):
            manifest[source] = (path.name, j)
    print(len(tasks), "chunks", flush=True)
    with get_context("spawn").Pool(workers) as pool:
        for i, _ in enumerate(pool.imap_unordered(pack, tasks)):
            if (i + 1) % 25 == 0:
                print(i + 1, flush=True)
    (root / "chunks.json").write_bytes(orjson.dumps(manifest))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()
    prepare(args.out, args.workers)
