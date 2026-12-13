"""Private, player-indexed shop records aligned to the chronological review corpus."""

import argparse
from bisect import bisect_left
from collections import Counter
from hashlib import blake2b, sha256
from pathlib import Path

import numpy as np
import orjson

from tools.soloq.choices.kit_features import load_kit_catalog

from .archive_index import read
from .review_features import roster

SLOTS = 6
DECISIONS = np.dtype(
    [
        ("player", "<u8"),
        ("start", "<u2"),
        ("items", "<u2", SLOTS),
        ("frame", "<i4", SLOTS),
        ("lead", "<i4", SLOTS),
        ("cash", "<i4", SLOTS),
        ("ahead", "<u2", SLOTS),
        ("minute", "<f4", SLOTS),
    ]
)
VISITS = np.dtype(
    [
        ("row", "<i4"),
        ("frame", "<i4"),
        ("minute", "<u2"),
        ("cash", "<i4"),
        ("lead", "<i4"),
        ("item", "<u2"),
        ("bag", "<u2", 7),
    ]
)


def extract(record, catalog, offset, row_base, decisions):
    players = roster(record.get("match", record)["info"])
    frames = (record.get("timeline") or {}).get("info", {}).get("frames", [])
    slots = {p["participantId"]: i for i, p in enumerate(players)}
    for i, p in enumerate(players):
        digest = blake2b(p["puuid"].encode(), digest_size=8).digest()
        decisions[i]["player"] = int.from_bytes(digest, "little")
    if len(frames) < 2:
        return
    times = [f["timestamp"] for f in frames]
    ids = [str(p["participantId"]) for p in players]
    bags = [Counter() for _ in players]
    buys = [[] for _ in players]
    for j, frame in enumerate(frames):
        for e in frame.get("events", []):
            if not e["type"].startswith("ITEM_") or e.get("participantId") not in slots:
                continue
            i = slots[e["participantId"]]
            bag, seq = bags[i], buys[i]
            kind = e["type"]
            if kind == "ITEM_PURCHASED":
                bag[e["itemId"]] += 1
                seq.append((e["itemId"], e["timestamp"]))
            elif kind in ("ITEM_SOLD", "ITEM_DESTROYED"):
                bag[e["itemId"]] = max(0, bag[e["itemId"]] - 1)
            elif kind == "ITEM_UNDO":
                before, after = e["beforeId"], e["afterId"]
                if before:
                    bag[before] = max(0, bag[before] - 1)
                    for k in reversed(range(len(seq))):
                        if seq[k][0] == before:
                            seq.pop(k)
                            break
                if after:
                    bag[after] += 1
        if not 120000 <= times[j] <= times[-1] - 10000:
            continue
        snap = frame["participantFrames"]
        for i, pid in enumerate(ids):
            p = snap[pid]
            pos = p.get("position", {})
            base = 400 if i < 5 else 14400
            if (
                p["currentGold"] < 300
                or p.get("championStats", {}).get("health", 0) <= 0
                or (pos.get("x", 7500) - base) ** 2 + (pos.get("y", 7500) - base) ** 2 > 800**2
            ):
                continue
            until = times[j] + 10000
            acts = [
                e
                for later in frames[j + 1 : bisect_left(times, until) + 1]
                for e in later.get("events", [])
                if e.get("participantId") == int(pid)
                and e["type"].startswith("ITEM_")
                and times[j] < e["timestamp"] <= until
            ]
            if any(e["type"] in ("ITEM_UNDO", "ITEM_SOLD") for e in acts):
                continue
            option = next((e["itemId"] for e in acts if e["type"] == "ITEM_PURCHASED"), 0)
            bag = sorted(bags[i].elements())
            if len(bag) <= 7:
                yield (
                    row_base + i,
                    offset + j,
                    times[j] // 60000,
                    p["currentGold"],
                    p["totalGold"] - snap[ids[(i + 5) % 10]]["totalGold"],
                    option,
                    bag + [0] * (7 - len(bag)),
                )
    for i, seq in enumerate(buys):
        row = decisions[i]
        slot = 0
        for item, ts in seq:
            profile = catalog.items.get(item)
            if not profile or not profile.purchasable or profile.tier == "consumable":
                continue
            if ts < 60000 and not row["start"]:
                row["start"] = item
            if item == 1001 or profile.tier not in ("boot", "legendary"):
                continue
            prev = bisect_left(times, ts) - 1
            if not 0 <= prev < len(times) - 1:
                continue
            snap = frames[prev]["participantFrames"]
            own = snap[ids[i]]
            enemies = range(5, 10) if i < 5 else range(5)
            lead, ahead = max(
                (
                    snap[ids[k]]["totalGold"] - snap[ids[(k + 5) % 10]]["totalGold"],
                    players[k]["championId"],
                )
                for k in enemies
            )
            row["items"][slot] = item
            row["frame"][slot] = offset + prev
            row["lead"][slot] = own["totalGold"] - snap[ids[(i + 5) % 10]]["totalGold"]
            row["cash"][slot] = own["currentGold"]
            row["ahead"][slot] = ahead if lead > 0 else 0
            row["minute"][slot] = ts / 60000
            slot += 1
            if slot == SLOTS:
                break


def packed_shop(record, catalog):
    """Use local coordinates so immutable archive chunks survive earlier arrivals."""
    rows = np.zeros(10, DECISIONS)
    visits = np.array(list(extract(record, catalog, 0, 0, rows)), dtype=VISITS)
    return {"shopRows": rows.tobytes(), "shopVisits": visits.tobytes()}


def unpack_shop(packed, offset, row_base):
    rows = np.frombuffer(packed["shopRows"], dtype=DECISIONS).copy()
    visits = np.frombuffer(packed["shopVisits"], dtype=VISITS).copy()
    if rows.shape != (10,) or np.any((visits["row"] < 0) | (visits["row"] >= 10)):
        raise ValueError("Invalid cached shop records")
    rows["frame"][rows["items"] > 0] += offset
    visits["frame"] += offset
    visits["row"] += row_base
    return rows, visits


def records(root, rows):
    if (root / "chunks.json").is_file() and (root / "chunks").is_dir():
        from .review_corpus import batches

        yield from batches(root, rows)
    else:
        for i in range(len(rows)):
            yield i, {}


def prepare(root, ddragon, out):
    out.mkdir(parents=True, exist_ok=True)
    source = (root / "index.json").read_bytes()
    rows = orjson.loads(source)
    with np.load(root / "games.npz") as games:
        counts = games["counts"]
        if not np.array_equal(games["match_id"], [r["match_id"] for r in rows]):
            raise ValueError("Mismatched corpus")
    catalogs = {p: load_kit_catalog(ddragon, p) for p in {r["patch"] for r in rows}}
    if any(not c.patch.startswith(p + ".") and c.patch != p for p, c in catalogs.items()):
        raise ValueError("Missing patch-exact catalog")
    offsets = np.r_[0, counts.cumsum()]
    (out / "corpus.sha256").write_text("pending")
    decisions = np.lib.format.open_memmap(
        out / "decisions.npy", mode="w+", dtype=DECISIONS, shape=(len(rows), 10)
    )
    with (out / "visits.bin").open("wb") as file:
        for n, (i, packed) in enumerate(records(root, rows), 1):
            if packed.get("shopRows") is None:
                record = read(Path(rows[i]["path"]))
                frames = (record.get("timeline") or {}).get("info", {}).get("frames", [])
                if max(0, len(frames) - 1) != counts[i]:
                    raise ValueError("Rebuild review corpus after timeline changes")
                packed = packed_shop(record, catalogs[rows[i]["patch"]])
            elif len(packed["minutes"]) != counts[i]:
                raise ValueError("Inconsistent cached shop timeline")
            decisions[i], visits = unpack_shop(packed, int(offsets[i]), i * 10)
            file.write(visits.tobytes())
            if n % 1000 == 0:
                print(n, file.tell() // VISITS.itemsize, flush=True)
    decisions.flush()
    (out / "corpus.sha256").write_text(sha256(source).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "ddragon", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    prepare(**vars(args))
