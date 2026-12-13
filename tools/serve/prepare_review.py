"""Pack incremental private features without copying the raw archive or storing player names."""

import argparse
import os
import sqlite3
from collections import Counter
from functools import lru_cache, partial
from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path

import numpy as np
import orjson
import pyarrow as pa
import pyarrow.parquet as pq

from .archive_index import read
from .map_state import pressure
from .review_features import loadout, roster, timeline_features


@lru_cache(maxsize=8)
def catalog(root, patch):
    from tools.soloq.choices.kit_features import load_kit_catalog

    table = load_kit_catalog(root, patch)
    if table.patch.split(".")[:2] != patch.split("."):
        raise ValueError(f"No matching shop catalog for {patch}")
    return table


def pack(task, ddragon=None):
    from .ratings_corpus import player_metrics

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
        shop = {}
        if ddragon:
            from .choice_extract import packed_shop

            patch = ".".join(info["gameVersion"].split(".")[:2])
            shop = packed_shop(rec, catalog(ddragon, patch))
        results.append(
            {
                **shop,
                "mid": mid,
                "win": bool(players[0]["win"]),
                "frames": x.tobytes(),
                "pressure": pressure(players, frames[:-1]).tobytes(),
                "duration": info["gameDuration"],
                "ratingMetrics": player_metrics(rec, players).tobytes()
                if frames
                else b"",
                "gold": np.asarray(
                    [
                        [
                            f.get("participantFrames", {})
                            .get(str(p["participantId"]), {})
                            .get("totalGold", 0)
                            for p in players
                        ]
                        for f in frames[:-1]
                    ],
                    dtype=np.float32,
                ).tobytes(),
                "terminal": frames[-1]["timestamp"] if frames else None,
                "coverage": orjson.dumps(
                    dict(
                        Counter(e["type"] for f in frames for e in f.get("events", []))
                    )
                ),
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


def prepare(root, workers, ddragon=None):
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
        + Path(__file__).with_name("map_state.py").read_bytes()
        + Path(__file__).with_name("ratings_corpus.py").read_bytes()
        + (Path(__file__).parents[1] / "soloq/rating/engine.py").read_bytes()
    ).digest()
    if ddragon:
        digest = sha256(version)
        digest.update(Path(__file__).with_name("choice_extract.py").read_bytes())
        digest.update(
            (Path(__file__).parents[1] / "soloq/choices/kit_features.py").read_bytes()
        )
        for path in sorted(ddragon.glob("*/**/item.json")):
            digest.update(path.relative_to(ddragon).as_posix().encode())
            digest.update(path.read_bytes())
        version = digest.digest()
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
        for i, _ in enumerate(
            pool.imap_unordered(partial(pack, ddragon=ddragon), tasks)
        ):
            if (i + 1) % 25 == 0:
                print(i + 1, flush=True)
    (root / "chunks.json").write_bytes(orjson.dumps(manifest))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--ddragon", type=Path, default=os.environ.get("DDRAGON"))
    args = parser.parse_args()
    prepare(args.out, args.workers, args.ddragon)
