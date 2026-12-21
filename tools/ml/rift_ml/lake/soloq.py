"""Build ranked SoloQ tables from local Riot archives."""

import argparse
from concurrent.futures import ProcessPoolExecutor
import gzip
import os
import subprocess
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
from rift_ml.native import binary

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


DEFAULT_MAX_CREATION_MS = 1797070329045


def _max_creation_ms(max_creation_ms=None):
    if max_creation_ms is not None:
        return max_creation_ms
    raw = os.getenv("RIFT_ML_MAX_CREATION_MS", "").strip()
    return int(raw) if raw else DEFAULT_MAX_CREATION_MS


def eligible(mid, info, max_creation_ms=None):
    start = info["gameCreation"]
    cutoff = _max_creation_ms(max_creation_ms)
    # Preserve the frozen Coach evaluation cohort by default; 0 lifts the upper date cutoff
    # while keeping the EUW1 16.24 pre-registration embargo strictly enforced.
    if cutoff > 0 and start > cutoff:
        return False
    if mid.startswith("EUW1_"):
        if info["gameVersion"].startswith("16.24."):
            return False
    elif cutoff > 0 and any(
        1797033600000 <= t < 1797120000000 for t in (start, info.get("gameStartTimestamp") or 0)
    ):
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


def _scan_one(path):
    mid, info, frames, _ = read(path)
    if not eligible(mid, info):
        return None
    return mid, info["gameCreation"], path, len(frames)


def index(root, limit, workers=None):
    paths = defaultdict(list)
    for pattern in SOURCES:
        for folder in sorted(root.glob(pattern)):
            for path in sorted(folder.glob("*.json*")):
                if path.name.endswith((".json", ".json.gz")):
                    paths[path.name.split(".")[0]].append(path)
    chosen = {}
    if limit:
        for copies in paths.values():
            for path in copies:
                hit = _scan_one(path)
                if hit is None:
                    continue
                mid, creation, p, nframes = hit
                if mid not in chosen or nframes > chosen[mid][2]:
                    chosen[mid] = (creation, p, nframes)
            if len(chosen) >= limit:
                break
    else:
        all_files = [p for copies in paths.values() for p in copies]
        n_workers = workers or min(6, os.cpu_count() or 1)
        if n_workers > 1 and len(all_files) >= 64:
            with ProcessPoolExecutor(max_workers=n_workers) as pool:
                for hit in pool.map(_scan_one, all_files, chunksize=64):
                    if hit is None:
                        continue
                    mid, creation, p, nframes = hit
                    if mid not in chosen or nframes > chosen[mid][2]:
                        chosen[mid] = (creation, p, nframes)
        else:
            for path in all_files:
                hit = _scan_one(path)
                if hit is None:
                    continue
                mid, creation, p, nframes = hit
                if mid not in chosen or nframes > chosen[mid][2]:
                    chosen[mid] = (creation, p, nframes)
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


_WORKER_DDRAGON = None
_WORKER_CATALOGS = {}


def _init_worker(ddragon_dir):
    global _WORKER_DDRAGON, _WORKER_CATALOGS
    _WORKER_DDRAGON = Path(ddragon_dir)
    _WORKER_CATALOGS = {}


def _parse_one(path):
    mid, info, frames, local = read(path)
    players = sorted(info["participants"], key=lambda p: p["participantId"])
    match = match_row(mid, info, players, len(frames) > 1)
    snapshots, events = [], []
    if match["has_timeline"]:
        patch = match["patch"]
        if patch not in _WORKER_CATALOGS:
            try:
                folder = resolve_ddragon_patch_dir(_WORKER_DDRAGON, patch)
            except FileNotFoundError:
                _WORKER_CATALOGS[patch] = {}
            else:
                _WORKER_CATALOGS[patch] = orjson.loads((folder / "item.json").read_bytes())["data"]
        snapshots, events = replay(mid, frames, _WORKER_CATALOGS[patch])
    return match, players, local, snapshots, events


def _build_native(path, data_dir, out_dir, limit, workers):
    """Run worker/ml-lake, which writes the same four tables."""
    args = [str(path), "--data-dir", str(data_dir), "--out-dir", str(out_dir)]
    if limit:
        args += ["--limit", str(limit)]
    if workers:
        args += ["--workers", str(workers)]
    stdout = subprocess.run(args, check=True, stdout=subprocess.PIPE).stdout
    counts = orjson.loads(stdout.strip().splitlines()[-1])
    return {k: counts[k] for k in SCHEMAS}


def build(data_dir, out_dir, limit=None, workers=None):
    native = binary("ml-lake")
    if native is not None:
        return _build_native(native, data_dir, out_dir, limit, workers)
    out_dir.mkdir(parents=True, exist_ok=True)
    paths = index(data_dir, limit, workers=workers)
    ranks = defaultdict(list)
    for path in sorted(data_dir.glob("raw/*/lobby-ranks/*.jsonl")):
        with path.open("rb") as f:
            for line in f:
                rec = orjson.loads(line)
                ranks[rec["puuid"]].append(rec)
    history = HistoryStream()
    counts = dict.fromkeys(SCHEMAS, 0)
    batch = defaultdict(list)
    n_workers = workers or min(6, os.cpu_count() or 1)
    ddragon = data_dir / "raw/ddragon"
    with ExitStack() as stack:
        writers = {
            k: stack.enter_context(pq.ParquetWriter(out_dir / (k + ".parquet"), s, compression="zstd"))
            for k, s in SCHEMAS.items()
        }
        if n_workers > 1 and len(paths) >= 64:
            pool = stack.enter_context(
                ProcessPoolExecutor(max_workers=n_workers, initializer=_init_worker, initargs=(ddragon,))
            )
            stream = pool.map(_parse_one, paths, chunksize=16)
        else:
            _init_worker(ddragon)
            stream = map(_parse_one, paths)
        for n, (match, players, local, snapshots, events) in enumerate(stream, 1):
            batch["matches"].append(match)
            ids = match["puuids"]
            observations = causal_ranks(
                local + [r for pid in ids for r in ranks.get(pid, [])], ids, match["creation_ms"]
            )
            batch["history"].extend(history.observe(match, players, observations))
            if snapshots:
                batch["frames"].extend(snapshots)
                batch["events"].extend(events)
            if n % 128 == 0 or n == len(paths):
                for key, rows in batch.items():
                    writers[key].write_table(pa.Table.from_pylist(rows, schema=SCHEMAS[key]))
                    counts[key] += len(rows)
                batch.clear()
                if n % 5120 == 0 or n == len(paths):
                    print(f"[soloq] {n}/{len(paths)} matches -> {counts}", flush=True)
    return counts


if __name__ == "__main__":
    from ..compute import require_colab

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    require_colab()
    print(build(**vars(args)))
