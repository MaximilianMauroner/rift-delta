"""Chronological joins of private cache chunks, pregame ranks and completed player histories."""

import argparse
import gzip
import hashlib
import heapq
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import orjson
import pyarrow.parquet as pq

from tools.soloq.rating.engine import METRIC_NAMES
from tools.soloq.world_model import (
    PlayerKalmanTracker,
    _parse_timestamp_ms,
    rank_to_mmr,
)

from .map_state import FIELDS
from .pregame_history import prior_evidence
from .review_features import WIDTH

HISTORY = (
    "games",
    "winResidual",
    "championGames",
    "championWins",
    "roleShare",
    "autofill",
    "recency",
    "sessionGames",
    "streak",
    "skill",
    "gold",
    "damage",
    "vision",
    "deaths",
    "repeatAlly",
    "rematch",
    "rank",
    "rankKnown",
)


def read_ranks(root):
    ranks = defaultdict(list)
    for path in root.glob("raw/riot-archive*/lobby-ranks/*.jsonl"):
        with path.open("rb") as f:
            for line in f:
                if not line.endswith(b"\n"):
                    break
                rec = orjson.loads(line)
                time = _parse_timestamp_ms(rec.get("asOf", rec.get("asOfMs")))
                value = rank_to_mmr(rec.get("entry", rec))
                if time is not None and value is not None:
                    ranks[rec["puuid"]].append((time, value))
    for pattern in (
        "raw/riot-archive*/rank-polls/*.json.gz",
        "derived/soloq/mirror/*/rank-polls/*.json.gz",
    ):
        for path in root.glob(pattern):
            with gzip.open(path) as file:
                poll = orjson.loads(file.read())
            if poll.get("queueType") != "RANKED_SOLO_5x5":
                continue
            for page in poll["pages"]:
                time = _parse_timestamp_ms(page.get("receivedAt"))
                if time is None:
                    continue
                entries = page["response"]
                if isinstance(entries, dict):
                    entries = entries.get("entries", [])
                for entry in entries:
                    if not entry.get("puuid"):
                        continue
                    value = rank_to_mmr(
                        {
                            "tier": page.get("tier"),
                            "rank": page.get("division"),
                            **entry,
                        }
                    )
                    if value is not None:
                        ranks[entry["puuid"]].append((time, value))
    for observations in ranks.values():
        observations.sort()
    return ranks


def history_arrays(rows, ids, loadouts, perf, y, ranks):
    from bisect import bisect_left

    tracker = PlayerKalmanTracker()
    history = np.zeros((len(rows), 10, len(HISTORY)), np.float32)
    pending = []
    stats = defaultdict(Counter)
    recent = {}
    champion_roles = defaultdict(Counter)
    for i, row in enumerate(rows):
        start = row["creation"]
        while pending and pending[0][0] < start:
            end, j = heapq.heappop(pending)
            team = ids[j]
            tracker.update(team[:5], team[5:], float(2 * int(y[j]) - 1))
            for k, p in enumerate(team):
                h = stats[p]
                champ = int(loadouts[j, k, 0])
                win = int(y[j]) if k < 5 else 1 - int(y[j])
                fresh = rows[j]["creation"] - h["end"] > 3600000
                h["session"] = 1 if fresh else h["session"] + 1
                sign = 2 * win - 1
                h["streak"] = (
                    sign if fresh or sign * h["streak"] < 0 else h["streak"] + sign
                )
                h["end"] = end
                h["n"] += 1
                h["wins"] += win
                h["games", champ] += 1
                h["won", champ] += win
                h[k % 5] += 1
                for field, v in enumerate(perf[j, k] - perf[j, (k + 5) % 10]):
                    h["perf", field] += float(v)
                champion_roles[champ][k % 5] += 1
                recent[p] = [(team, k < 5), *recent.get(p, ())[:4]]
        for k, p in enumerate(ids[i]):
            h = stats.get(p)
            champ = int(loadouts[i, k, 0])
            if h:
                n = h["n"]
                count = h["games", champ]
                gap = start - h["end"]
                ally = ids[i][:5] if k < 5 else ids[i][5:]
                enemy = ids[i][5:] if k < 5 else ids[i][:5]
                # Current game lane assignments are postgame data. Infer compatibility from completed games.
                roles = champion_roles[champ]
                share = (
                    sum(h[r] * roles[r] for r in range(5)) / (n * roles.total())
                    if roles
                    else 0.2
                )
                past = recent[p]
                history[i, k, :16] = [
                    np.log1p(n),
                    (h["wins"] - 0.5 * n) / (n + 20),
                    np.log1p(count),
                    (h["won", champ] - 0.5 * count) / (count + 5),
                    share,
                    float(n >= 10 and share < 0.15),
                    np.log1p(gap / 60000),
                    h["session"] if gap <= 3600000 else 0,
                    h["streak"] if gap <= 3600000 else 0,
                    tracker.rating(p)[0],
                    *(h["perf", f] / (n + 5) for f in range(4)),
                    sum(
                        q != p and q in (team[:5] if blue else team[5:])
                        for team, blue in past
                        for q in ally
                    ),
                    sum(
                        q in (team[5:] if blue else team[:5])
                        for team, blue in past
                        for q in enemy
                    ),
                ]
            obs = ranks.get(p, ())
            at = bisect_left(obs, (start,)) - 1
            if at >= 0:
                history[i, k, -2:] = [(obs[at][1] - 2000) / 1000, 1]
        heapq.heappush(pending, (row["end"], i))
    return history


def batches(root, rows):
    mapping = orjson.loads((root / "chunks.json").read_bytes())
    grouped = defaultdict(list)
    for i, r in enumerate(rows):
        path, j = mapping[r["path"]]
        grouped[path].append((i, j))
    for path, slots in grouped.items():
        records = pq.ParquetFile(root / "chunks" / path).read().to_pylist()
        for i, j in slots:
            if records[j]["mid"] != rows[i]["match_id"]:
                raise ValueError("Mismatched cache record")
            yield i, records[j]


def assemble(root, data):
    ready = root / "ready.json"
    ready.write_bytes(b"null")
    rows = orjson.loads((root / "index.json").read_bytes())
    n = len(rows)
    ids = [None] * n
    loadouts = np.zeros((n, 10, 18), np.int32)
    perf = np.zeros((n, 10, 4), np.float32)
    ratings = np.zeros((n, 10, 2 + len(METRIC_NAMES)), np.float32)
    wins = np.zeros(n, np.float32)
    counts = np.zeros(n, np.int64)
    bans = np.zeros((n, 2, 5), np.int32)
    events = Counter()
    partial = 0
    for i, r in batches(root, rows):
        events.update(orjson.loads(r["coverage"]))
        partial += int(r["terminal"] is not None and r["terminal"] % 60000 != 0)
        p = orjson.loads(r["players"])
        ids[i] = [x[0] for x in p]
        loadouts[i] = [x[1:19] for x in p]
        perf[i] = [x[19:] for x in p]
        perf[i] /= max(1, r["duration"] / 60)
        wins[i] = r["win"]
        counts[i] = len(r["minutes"])
        if counts[i]:
            ratings[i] = np.frombuffer(r["ratingMetrics"], np.float32).reshape(
                ratings.shape[1:]
            )
        for side, team in enumerate(orjson.loads(r["bans"])):
            bans[i, side, : len(team)] = np.maximum(team, 0)
    print("history", n, counts.sum(), flush=True)
    hist = history_arrays(rows, ids, loadouts, perf, wins, read_ranks(data))
    print(
        "known histories",
        int((hist[:, :, 0] > 0).sum()),
        "ranks",
        int(hist[:, :, -1].sum()),
        flush=True,
    )
    from .raw_hybrid import player_key

    keys = np.array(
        [
            [player_key(row["match_id"], row["creation"], pid) for pid in team]
            for row, team in zip(rows, ids, strict=True)
        ],
        dtype="S16",
    )
    metadata = {
        key: np.asarray([row[key] for row in rows])
        for key in ("creation", "end", "region", "patch", "match_id")
    }
    player_index = {}
    players = np.array(
        [
            [player_index.setdefault(pid, len(player_index)) for pid in team]
            for team in ids
        ]
    )
    pregame_extra = prior_evidence(
        players,
        loadouts[:, :, 0],
        metadata["creation"],
        metadata["end"],
        perf,
        wins,
        ratings,
    )
    np.savez(
        root / "games.npz",
        pregame_extra=pregame_extra,
        keys=keys,
        inferred_roles=True,
        loadouts=loadouts[:, :, :12],
        final_items=loadouts[:, :, 12:],
        history=hist,
        wins=wins,
        counts=counts,
        bans=bans,
        **metadata,
    )
    offsets = np.r_[0, counts.cumsum()]
    x = np.lib.format.open_memmap(
        root / "frames.npy",
        mode="w+",
        dtype=np.float32,
        shape=(int(offsets[-1]), WIDTH + 1),
    )
    gold = np.lib.format.open_memmap(
        root / "player-gold.npy",
        mode="w+",
        dtype=np.float32,
        shape=(int(offsets[-1]), 10),
    )
    pressure = np.lib.format.open_memmap(
        root / "pressure.npy",
        mode="w+",
        dtype=np.float32,
        shape=(int(offsets[-1]), len(FIELDS)),
    )
    with (root / "changes.jsonl").open("wb") as file:
        for i, r in batches(root, rows):
            if counts[i]:
                gold[offsets[i] : offsets[i + 1]] = np.frombuffer(
                    r["gold"], np.float32
                ).reshape(-1, 10)
                pressure[offsets[i] : offsets[i + 1]] = np.frombuffer(
                    r["pressure"], np.float32
                ).reshape(-1, len(FIELDS))
                block = x[offsets[i] : offsets[i + 1]]
                block[:, 0] = r["minutes"]
                block[:, 1:] = np.frombuffer(r["frames"], np.float32).reshape(-1, WIDTH)
                file.write(b"[" + str(i).encode() + b"," + r["changes"] + b"]\n")
    x.flush()
    gold.flush()
    pressure.flush()
    (root / "pressure.sha256").write_text(
        hashlib.sha256((root / "index.json").read_bytes()).hexdigest()
    )
    (root / "coverage.json").write_bytes(
        orjson.dumps(
            {
                "events": events,
                "partialTerminalFrames": partial,
                "rankedPlayers": int(hist[:, :, -1].sum()),
                "fullHistories": int((hist[:, :, 0] > 0).all(axis=1).sum()),
            },
            option=orjson.OPT_INDENT_2,
        )
    )
    ready.write_bytes(orjson.dumps({"games": n, "frames": int(counts.sum())}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--data", type=Path, required=True)
    args = parser.parse_args()
    assemble(args.out, args.data)
