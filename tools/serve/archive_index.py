"""Incremental local archive index. Reuse unchanged files and prefer timeline copies."""

import argparse
import gzip
import sqlite3
from collections import Counter
from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path

import orjson

from .lake import exclusion


def files(root):
    for pattern in (
        "derived/soloq/mirror/*/matches",
        "derived/soloq/tower-copy/*",
        "raw/riot-archive*/matches",
        "raw/champion-regions/*/matches",
    ):
        for folder in sorted(root.glob(pattern)):
            for path in sorted(folder.glob("*.json*")):
                if path.name.endswith((".json.gz", ".json")):
                    yield path


def read(path):
    body = path.read_bytes()
    return orjson.loads(gzip.decompress(body) if path.suffix == ".gz" else body)


def inspect(args):
    path, size, stamp = args
    try:
        record = read(path)
    except FileNotFoundError:
        return None
    match = record.get("match", record)
    info = match["info"]
    mid = match["metadata"]["matchId"]
    reason = exclusion(match)
    return (
        str(path),
        size,
        stamp,
        mid,
        mid.split("_")[0],
        ".".join(info["gameVersion"].split(".")[:2]),
        info["gameCreation"],
        info.get("gameEndTimestamp"),
        len((record.get("timeline") or {}).get("info", {}).get("frames", [])) > 1,
        reason,
    )


def index(root, out, workers):
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(out / "index.db")
    db.execute(
        "CREATE TABLE IF NOT EXISTS archive(path TEXT PRIMARY KEY, size, stamp, mid, region, patch, start, end, timeline, reason)"
    )
    db.execute("CREATE TABLE IF NOT EXISTS policy(digest TEXT PRIMARY KEY)")
    digest = sha256(
        Path(__file__).read_bytes() + Path(__file__).with_name("lake.py").read_bytes()
    ).hexdigest()
    if not db.execute("SELECT 1 FROM policy WHERE digest=?", (digest,)).fetchone():
        db.execute("DELETE FROM archive")
        db.execute("DELETE FROM policy")
        db.execute("INSERT INTO policy VALUES(?)", (digest,))
        db.commit()
    cache = {
        p: (size, stamp)
        for p, size, stamp in db.execute("SELECT path,size,stamp FROM archive")
    }
    tasks = []
    vanished = []
    for path in files(root):
        st = path.stat()
        if cache.pop(str(path), None) != (st.st_size, st.st_mtime_ns):
            tasks.append((path, st.st_size, st.st_mtime_ns))
    print(len(tasks), "new or changed files", flush=True)
    with get_context("spawn").Pool(workers) as pool:
        for i, row in enumerate(pool.imap(inspect, tasks, 32)):
            if row is None:
                vanished.append(str(tasks[i][0]))
                continue
            db.execute(
                "INSERT OR REPLACE INTO archive VALUES(?,?,?,?,?,?,?,?,?,?)", row
            )
            if (i + 1) % 5000 == 0:
                db.commit()
                print(i + 1, flush=True)
    db.executemany(
        "DELETE FROM archive WHERE path=?", [(p,) for p in [*cache, *vanished]]
    )
    db.commit()
    selected = {}
    reasons = Counter()
    for path, mid, region, patch, start, end, timeline, reason in db.execute(
        "SELECT path,mid,region,patch,start,end,timeline,reason FROM archive ORDER BY timeline DESC,path"
    ):
        if reason or mid in selected:
            reasons[reason or "duplicate"] += 1
        else:
            selected[mid] = {
                "path": path,
                "match_id": mid,
                "region": region,
                "patch": patch,
                "creation": start,
                "end": end,
                "timeline": bool(timeline),
            }
    db.close()
    rows = sorted(selected.values(), key=lambda r: (r["creation"], r["match_id"]))
    print(
        reasons,
        Counter((r["region"], r["patch"], r["timeline"]) for r in rows),
        flush=True,
    )
    (out / "index.json").write_bytes(orjson.dumps(rows))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()
    index(args.data, args.out, args.workers)
