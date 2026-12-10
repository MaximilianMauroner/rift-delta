#!/usr/bin/env python3
"""Pack exported match records into NumPy shards for the timeline Transformer.

Reads the parts that export-matches.ts wrote, checks each against the export manifest and writes
one shard per UTC game day, champions.npz (Data Dragon base stats) and pack-manifest.json. Values
stay raw and in blue perspective; batches.py builds vocabulary indexes, scales and the side swap.

python3 tools/soloq/nn/pack_shards.py --export <export dir>/EUW1/16.23 \
    --champions <ddragon>/16.23.1/championFull.json --out <packed dir>
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
from collections import defaultdict
from pathlib import Path

import numpy as np

PACK_SCHEMA = "rift-delta-nn-pack-v1"
MATCH_RECORD_SCHEMA = "rift-delta-nn-match-v1"
PART_PATTERN = re.compile(r"^matches-(\d{8})(?:\.\d+of\d+)?\.ndjson\.gz$")
CHAMPION_TAGS = ("Assassin", "Fighter", "Mage", "Marksman", "Support", "Tank")
# float32 holds every whole number below this exactly.
EXACT_FLOAT32 = 2 ** 24


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def content_sha256(arrays: dict[str, np.ndarray]) -> str:
    """Hash of names, dtypes, shapes and values. Unlike the .npz bytes, it is the same on every run."""
    digest = hashlib.sha256()
    for name in sorted(arrays):
        value = np.ascontiguousarray(arrays[name])
        digest.update(f"{name}|{value.dtype.str}|{value.shape}|".encode())
        digest.update(value.tobytes())
    return digest.hexdigest()


def read_records(path: Path) -> list[dict]:
    with gzip.open(path, "rt", encoding="utf8") as handle:
        records = [json.loads(line) for line in handle if line.strip()]
    for record in records:
        if record.get("schema") != MATCH_RECORD_SCHEMA:
            raise SystemExit(f"{path.name} holds a record with schema {record.get('schema')!r}, not {MATCH_RECORD_SCHEMA!r}")
    return records


def pack_records(records: list[dict], player_width: int) -> dict[str, np.ndarray]:
    """Arrays for one shard. Matches are sorted by ID, so the result does not depend on export workers."""
    records = sorted(records, key=lambda record: record["matchId"])
    rows = [np.asarray(record["frames"]["players"], dtype=np.float64) for record in records]
    events = [np.asarray(record["events"], dtype=np.int64).reshape(-1, 10) for record in records]
    players = np.concatenate(rows)
    if np.abs(players).max(initial=0) >= EXACT_FLOAT32 or max((np.abs(row).max(initial=0) for row in events), default=0) >= 2 ** 31:
        raise SystemExit("A player or event value is too large to pack without rounding")
    slots = lambda key: [[slot[key] for slot in record["slots"]] for record in records]
    frames = lambda key, dtype: np.concatenate([np.asarray(record["frames"][key], dtype=dtype) for record in records])
    starts = lambda counts: np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
    return {
        "match_id": np.array([record["matchId"] for record in records]),
        "game_creation": np.array([record["gameCreation"] for record in records], dtype=np.int64),
        "duration_s": np.array([record["gameDurationS"] for record in records], dtype=np.int32),
        "blue_win": np.array([record["blueWin"] for record in records], dtype=np.int8),
        "champion": np.array(slots("championId"), dtype=np.int32),
        "keystone": np.array(slots("keystone"), dtype=np.int32),
        "spells": np.array(slots("spells"), dtype=np.int32),
        "has_role": np.array(slots("hasRole"), dtype=np.int8),
        "inventory_ambiguous": np.array([record["inventoryAmbiguous"] for record in records], dtype=np.int8),
        "frame_start": starts([len(row) for row in rows]),
        "event_start": starts([len(row) for row in events]),
        "minute": frames("minute", np.int16),
        "frame_ms": frames("timestampMs", np.int32),
        "players": players[:, :, :player_width].astype(np.float32),
        "items": players[:, :, player_width:].astype(np.int32),
        "team": frames("team", np.float32),
        "soul": frames("soul", np.int8),
        "events": np.concatenate(events).astype(np.int32),
    }


def champion_table(path: Path) -> dict[str, np.ndarray]:
    """Base stats and class tags per champion from Data Dragon championFull.json, sorted by champion ID."""
    champions = json.loads(path.read_text(encoding="utf8"))["data"].values()
    stat_names = sorted(next(iter(champions))["stats"])
    rows = sorted((int(champion["key"]), [float(champion["stats"][name]) for name in stat_names]
                   + [float(tag in champion["tags"]) for tag in CHAMPION_TAGS]) for champion in champions)
    return {
        "ids": np.array([row[0] for row in rows], dtype=np.int32),
        "stats": np.array([row[1] for row in rows], dtype=np.float32),
        "columns": np.array([*stat_names, *(f"tag{tag}" for tag in CHAMPION_TAGS)]),
    }


def pack(export_dir: Path, champions_path: Path, out_dir: Path) -> dict:
    export = json.loads((export_dir / "export-manifest.json").read_text(encoding="utf8"))
    if export.get("schema") != MATCH_RECORD_SCHEMA:
        raise SystemExit(f"Export schema {export.get('schema')!r} is not {MATCH_RECORD_SCHEMA!r}")
    days: dict[str, list[Path]] = defaultdict(list)
    for part in export["parts"]:
        path = export_dir / part["file"]
        named = PART_PATTERN.match(part["file"])
        if not named or sha256_file(path) != part["sha256"]:
            raise SystemExit(f"{path} does not match the export manifest")
        days[named.group(1)].append(path)

    out_dir.mkdir(parents=True, exist_ok=True)
    item_types = [code for name, code in export["eventTypes"].items() if name.startswith("ITEM_")]
    type_column, item_column = export["eventFields"].index("type"), export["eventFields"].index("arg")
    seen: dict[str, set[int]] = {"champions": set(), "keystones": set(), "spells": set(), "items": set()}
    shards = []
    for day in sorted(days):
        arrays = pack_records([record for path in sorted(days[day]) for record in read_records(path)], len(export["playerFields"]))
        np.savez(out_dir / f"shard-{day}.npz", **arrays)
        item_events = arrays["events"][np.isin(arrays["events"][:, type_column], item_types), item_column]
        for name, values in (("champions", arrays["champion"]), ("keystones", arrays["keystone"]), ("spells", arrays["spells"]),
                             ("items", arrays["items"]), ("items", item_events)):
            seen[name].update(int(value) for value in np.unique(values))
        shards.append({"file": f"shard-{day}.npz", "matches": len(arrays["match_id"]), "frames": len(arrays["minute"]),
                       "events": len(arrays["events"]), "contentSha256": content_sha256(arrays)})
    seen["items"].discard(0)

    champions = champion_table(champions_path)
    unknown = sorted(seen["champions"] - set(champions["ids"].tolist()))
    if unknown:
        raise SystemExit(f"{champions_path} has no stats for champions {unknown}")
    np.savez(out_dir / "champions.npz", **champions)
    totals = {key: sum(shard[key] for shard in shards) for key in ("matches", "frames", "events")}
    if totals != {key: export["counts"][key] for key in totals}:
        raise SystemExit(f"Packed {totals}, but the export manifest counts {export['counts']}")
    manifest = {
        "schema": PACK_SCHEMA,
        "platform": export["platform"],
        "patch": export["patch"],
        "export": {"manifestSha256": sha256_file(export_dir / "export-manifest.json"), "exporterVersion": export["exporterVersion"],
                   "allowList": export["allowList"], "itemsSha256": export["itemsSha256"]},
        "fields": {"player": export["playerFields"], "team": export["teamFields"], "soul": export["soulFields"],
                   "event": export["eventFields"], "eventTypes": export["eventTypes"], "itemSlots": export["itemSlots"]},
        "counts": totals,
        "vocabulary": {name: sorted(values) for name, values in seen.items()},
        "champions": {"file": "champions.npz", "sourceSha256": sha256_file(champions_path), "contentSha256": content_sha256(champions)},
        "shards": shards,
    }
    (out_dir / "pack-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--export", required=True, help="<out>/<platform>/<patch> directory written by export-matches.ts")
    parser.add_argument("--champions", required=True, help="Data Dragon championFull.json of the same patch")
    parser.add_argument("--out", required=True, help="Directory for the shards and pack-manifest.json")
    args = parser.parse_args(argv)
    manifest = pack(Path(args.export), Path(args.champions), Path(args.out))
    print(json.dumps({**manifest["counts"], "shards": len(manifest["shards"]),
                      **{name: len(values) for name, values in manifest["vocabulary"].items()}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
