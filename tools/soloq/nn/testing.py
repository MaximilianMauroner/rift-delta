"""Synthetic exports for the unit tests: small random matches in the layout export-matches.ts writes."""

from __future__ import annotations

import gzip
import hashlib
import json
from pathlib import Path

import numpy as np

from corpus import EVENT_FIELDS, EVENT_TYPES, FIRST_ITEM_EVENT, MAP_MAX, Corpus, load_corpus
from pack_shards import CHAMPION_TAGS, MATCH_RECORD_SCHEMA, pack, sf

PLAYER_FIELDS = ["x", "y", "level", "xp", "totalGold", "dead"]
TEAM_FIELDS = ["dragonKills", "outerTurrets", "baron"]
SOUL_FIELDS = ["soulInfernal", "soulOcean"]
ITEM_SLOTS = 3
ITEM_IDS = [1001, 3006, 3031, 6672]
CHAMPION_IDS = [1, 22, 103, 266, 517]
FIRST_GAME_CREATION = 1_796_000_000_000
DAY_MS = 86_400_000


def synthetic_record(rng: np.random.Generator, match_id: str, game_creation: int, frames: int, patch: str = "16.23") -> dict:
    """One match with `frames` minute frames from minute 2 and events up to 30 s after the last one.
    Event 0 sits on the timestamp of the third frame, event 1 one millisecond after it. The v5 row
    of the second frame puts the blue centroid at (0, 0), the value of a team without positions."""
    stamps = (np.arange(2, 2 + frames) * 60_000 + rng.integers(0, 50, frames)).tolist()
    players = np.concatenate([rng.integers(1, MAP_MAX, (frames, 10, 2)), rng.integers(0, 3000, (frames, 10, len(PLAYER_FIELDS) - 2)),
                              rng.choice([0, *ITEM_IDS], (frames, 10, ITEM_SLOTS))], axis=2)
    players[1, 3, :2] = 0  # a player without a position
    count = 5 * frames
    kind = rng.integers(1, max(EVENT_TYPES.values()) + 1, count)
    item = kind >= FIRST_ITEM_EVENT
    events = np.stack([
        np.sort(rng.integers(0, stamps[-1] + 30_000, count)), kind, rng.integers(0, 2, count), rng.integers(-1, 10, count),
        rng.integers(-1, 10, count), rng.integers(0, 1024, count), np.where(item, 0, rng.integers(1, MAP_MAX, count)),
        np.where(item, 0, rng.integers(1, MAP_MAX, count)), np.where(item, rng.choice(ITEM_IDS, count), rng.integers(0, 12, count)),
        rng.integers(0, 4, count),
    ], axis=1)
    events[0, 0], events[1, 0] = stamps[2], stamps[2] + 1
    events = events[np.argsort(events[:, 0], kind="stable")]
    v5 = rng.integers(-500, 500, (frames, len(sf.FEATURE_NAMES)))
    v5[1, [sf.FEATURE_INDEX["blueMeanX"], sf.FEATURE_INDEX["blueMeanY"]]] = 0
    return {
        "schema": MATCH_RECORD_SCHEMA, "matchId": match_id, "platform": match_id.split("_")[0], "patch": patch,
        "gameCreation": game_creation,
        "gameDurationS": stamps[-1] // 1000 + 40, "blueWin": int(rng.integers(0, 2)),
        "slots": [{"participantId": slot + 1, "championId": int(rng.choice(CHAMPION_IDS)), "keystone": int(rng.choice([8005, 8112])),
                   "spells": sorted(int(value) for value in rng.choice([4, 11, 12, 14], 2, replace=False)), "hasRole": int(slot != 7)}
                  for slot in range(10)],
        "inventoryAmbiguous": [0] * 10,
        "frames": {"minute": list(range(2, 2 + frames)), "timestampMs": stamps, "players": players.tolist(),
                   "team": rng.integers(0, 4, (frames, 2, len(TEAM_FIELDS))).tolist(),
                   "soul": rng.integers(-1, 2, (frames, len(SOUL_FIELDS))).tolist(), "v5": v5.tolist()},
        "events": events.tolist(),
    }


def synthetic_records(matches: int, seed: int = 0, platform: str = "EUW1", patch: str = "16.23",
                      first_game_creation: int = FIRST_GAME_CREATION, first_id: int = 7_000_000) -> list[dict]:
    """Matches of 4 to 9 frames, two per UTC day, in time order."""
    rng = np.random.default_rng(seed)
    return [synthetic_record(rng, f"{platform}_{first_id + index}", first_game_creation + index * DAY_MS // 2, 4 + index % 6, patch)
            for index in range(matches)]


def write_export(export_dir: Path, records: list[dict], workers: int = 1) -> None:
    """Parts per UTC game day (and per worker when `workers` > 1) with an export manifest."""
    export_dir.mkdir(parents=True, exist_ok=True)
    parts: dict[str, list[dict]] = {}
    for index, record in enumerate(records):
        day = np.datetime64(record["gameCreation"], "ms").astype("datetime64[D]").astype(str).replace("-", "")
        suffix = f".{index % workers}of{workers}" if workers > 1 else ""
        parts.setdefault(f"matches-{day}{suffix}.ndjson.gz", []).append(record)
    written = []
    for name in sorted(parts):
        with gzip.open(export_dir / name, "wt", encoding="utf8") as handle:
            handle.writelines(json.dumps(record) + "\n" for record in parts[name])
        written.append({"file": name, "matches": len(parts[name]), "sha256": hashlib.sha256((export_dir / name).read_bytes()).hexdigest()})
    manifest = {
        "schema": MATCH_RECORD_SCHEMA, "exporterVersion": "test", "platform": records[0]["platform"], "patch": records[0]["patch"],
        "allowList": {"sha256": "test", "ids": len(records)}, "itemsSha256": "test", "playerFields": PLAYER_FIELDS,
        "itemSlots": ITEM_SLOTS, "teamFields": TEAM_FIELDS, "soulFields": SOUL_FIELDS, "eventFields": list(EVENT_FIELDS),
        "eventTypes": EVENT_TYPES, "v5Features": sf.FEATURE_NAMES,
        "counts": {"matches": len(records), "frames": sum(len(record["frames"]["minute"]) for record in records),
                   "events": sum(len(record["events"]) for record in records)},
        "parts": written,
    }
    (export_dir / "export-manifest.json").write_text(json.dumps(manifest), encoding="utf8")


def write_champions(path: Path) -> None:
    data = {f"Champion{key}": {"key": str(key), "tags": [CHAMPION_TAGS[key % len(CHAMPION_TAGS)]],
                               "stats": {"hp": 500 + key, "armor": 20 + key % 7, "attackrange": 125 + 25 * (key % 5)}}
            for key in CHAMPION_IDS}
    path.write_text(json.dumps({"data": data}), encoding="utf8")


def write_frozen(frozen_dir: Path, records: list[dict], matches: tuple[int, int, int, int]) -> None:
    """A frozen model directory whose four splits take `matches` records each, oldest first."""
    frozen_dir.mkdir(parents=True, exist_ok=True)
    (frozen_dir / "dataset-match-ids.txt").write_text("".join(record["matchId"] + "\n" for record in records), encoding="utf8")
    splits, start = {}, 0
    for name, count in zip(("train", "earlyStop", "calibrate", "test"), matches):
        rows = records[start:start + count]
        splits[name] = {"matches": count, "frames": sum(len(record["frames"]["minute"]) for record in rows),
                        "firstGameCreation": rows[0]["gameCreation"], "lastGameCreation": rows[-1]["gameCreation"]}
        start += count
    (frozen_dir / "model-card.json").write_text(json.dumps({"patch": "16.23", "splits": splits}), encoding="utf8")


def synthetic_corpus(directory: Path, matches: int = 12, seed: int = 0) -> Corpus:
    write_export(directory / "export", synthetic_records(matches, seed))
    write_champions(directory / "championFull.json")
    pack([directory / "export"], directory / "championFull.json", directory / "packed")
    return load_corpus(directory / "packed")


def write_match_archive(root: Path, match_id: str, start: int, end: int, patch: str = "16.23", queue: int = 420,
                        remake: bool = False, champion: int = 1, role: str = "TOP", duration: int = 1200,
                        stats: list[dict] | None = None) -> Path:
    """Ten recurring players, distinct champions, and a timeline the history builder cannot decode."""
    root.mkdir(parents=True, exist_ok=True)
    participants = [{"puuid": f"player-{slot}", "championId": champion if slot == 0 else slot + 1,
                     "teamPosition": role if slot == 0 else "JUNGLE", "win": slot < 5,
                     "gameEndedInEarlySurrender": remake} for slot in range(10)]
    if stats is not None:
        for participant, values in zip(participants, stats):
            participant.update(values)
    match = {"info": {"gameVersion": patch + ".1", "queueId": queue, "gameStartTimestamp": start,
                      "gameEndTimestamp": end, "gameDuration": duration, "participants": participants}}
    path = root / f"{match_id}.json.gz"
    with gzip.open(path, "wt", encoding="utf8") as handle:
        handle.write(json.dumps({"schemaVersion": 1, "match": match})[:-1] + ', "timeline": invalid}')
    return path
