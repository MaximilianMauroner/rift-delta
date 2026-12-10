"""The packed match corpus in memory: raw values in blue perspective, vocabulary indexes and scales."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from pack_shards import PACK_SCHEMA, content_sha256

MAP_MAX = 14870
SLOTS = 10
TEAM_SLOTS = 5
EVENT_FIELDS = ("timestampMs", "type", "team", "actor", "target", "assistMask", "x", "y", "arg", "arg2")
E_TIME, E_TYPE, E_TEAM, E_ACTOR, E_TARGET, E_ASSIST, E_X, E_Y, E_ARG, E_ARG2 = range(10)
# Columns the loader adds: 1 when the event has a position, and the vocabulary index of an item event's item.
E_HAS_POSITION, E_ITEM = 10, 11
EVENT_TYPES = {"CHAMPION_KILL": 1, "ELITE_MONSTER_KILL": 2, "BUILDING_KILL": 3, "TURRET_PLATE_DESTROYED": 4,
               "DRAGON_SOUL_GIVEN": 5, "ITEM_PURCHASED": 6, "ITEM_SOLD": 7, "ITEM_PURCHASE_UNDONE": 8}
FIRST_ITEM_EVENT = 6
# The model embeds `arg` of monster, building, plate and soul events (below EVENT_CODES) and
# `arg2`, the lane, of building and plate events (below LANES).
EVENT_CODES = 16
LANES = 4
# Player columns 0 and 1 are x and y. The loader appends a last column: 1 when the player has a position.
P_X, P_Y = 0, 1


@dataclass
class Corpus:
    """Every packed match. Frame and event rows of match m lie between `*_start[m]` and `*_start[m + 1]`."""

    manifest: dict
    match_id: np.ndarray
    # Platform and patch as text, and as 1-based vocabulary indexes for the model.
    platform_name: np.ndarray
    patch_name: np.ndarray
    platform: np.ndarray
    patch: np.ndarray
    game_creation: np.ndarray
    blue_win: np.ndarray
    champion: np.ndarray
    keystone: np.ndarray
    spells: np.ndarray
    has_role: np.ndarray
    frame_start: np.ndarray
    event_start: np.ndarray
    # Events up to the last minute frame. Later ones cannot reach a scored frame.
    event_count: np.ndarray
    minute: np.ndarray
    frame_ms: np.ndarray
    players: np.ndarray
    items: np.ndarray
    team: np.ndarray
    soul: np.ndarray
    # The v5 model's input row per frame (state_frames.FEATURE_NAMES), blue perspective.
    v5: np.ndarray
    events: np.ndarray
    # Row 0 is "no champion"; columns are standardised over the champions of the patch.
    champion_stats: np.ndarray

    @property
    def frame_count(self) -> np.ndarray:
        return np.diff(self.frame_start)

    def frame_rows(self, matches: np.ndarray) -> np.ndarray:
        """Frame rows of `matches`, in corpus order."""
        chosen = np.zeros(len(self.match_id), dtype=bool)
        chosen[matches] = True
        return np.flatnonzero(np.repeat(chosen, self.frame_count))

    def sizes(self) -> dict[str, int]:
        """Embedding table sizes: index 0 is "none", then the packed vocabulary."""
        return {name: len(values) + 1 for name, values in self.manifest["vocabulary"].items()}


def _index(vocabulary: list, ids: np.ndarray) -> np.ndarray:
    """1-based position of each ID in the sorted vocabulary, 0 for an ID outside it."""
    table = np.asarray(vocabulary)
    if len(table) == 0:
        return np.zeros(np.shape(ids), dtype=np.int64)
    position = np.searchsorted(table, ids)
    found = table[np.minimum(position, len(table) - 1)] == ids
    return np.where(found, position + 1, 0).astype(np.int64)


def _check_event_ranges(events: np.ndarray) -> None:
    """Stop on an event value that the model has no embedding row for."""
    kind = events[:, E_TYPE]
    coded = (kind != EVENT_TYPES["CHAMPION_KILL"]) & (kind < FIRST_ITEM_EVENT)
    on_lane = (kind == EVENT_TYPES["BUILDING_KILL"]) | (kind == EVENT_TYPES["TURRET_PLATE_DESTROYED"])
    ranges = ((kind, 1, max(EVENT_TYPES.values()) + 1), (events[coded, E_ARG], 0, EVENT_CODES), (events[on_lane, E_ARG2], 0, LANES),
              (events[:, E_TEAM], -1, 2), (events[:, [E_ACTOR, E_TARGET]], -1, SLOTS), (events[:, E_ASSIST], 0, 1 << SLOTS))
    if any(((values < low) | (values >= high)).any() for values, low, high in ranges):
        raise SystemExit("An event holds a type, code, lane, team, slot or assist mask outside the range the model embeds")


def load_corpus(packed_dir: Path, verify: bool = True) -> Corpus:
    manifest = json.loads((packed_dir / "pack-manifest.json").read_text(encoding="utf8"))
    fields = manifest["fields"]
    if manifest.get("schema") != PACK_SCHEMA or tuple(fields["event"]) != EVENT_FIELDS or fields["eventTypes"] != EVENT_TYPES \
            or fields["player"][:2] != ["x", "y"]:
        raise SystemExit(f"{packed_dir} was packed with another schema; run pack_shards.py again")
    shards = []
    for shard in manifest["shards"]:
        with np.load(packed_dir / shard["file"], allow_pickle=False) as stored:
            arrays = {name: stored[name] for name in stored.files}
        if verify and content_sha256(arrays) != shard["contentSha256"]:
            raise SystemExit(f"{shard['file']} does not match its hash in pack-manifest.json")
        shards.append(arrays)

    def joined(name: str) -> np.ndarray:
        return np.concatenate([arrays[name] for arrays in shards])

    def starts(name: str) -> np.ndarray:
        counts = np.concatenate([np.diff(arrays[name]) for arrays in shards])
        return np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)

    vocabulary = manifest["vocabulary"]
    players = joined("players")
    has_position = (players[:, :, P_X] != 0) | (players[:, :, P_Y] != 0)
    raw_events = joined("events").astype(np.int64)
    _check_event_ranges(raw_events)
    item_event = raw_events[:, E_TYPE] >= FIRST_ITEM_EVENT
    events = np.concatenate([
        raw_events,
        ((raw_events[:, E_X] != 0) | (raw_events[:, E_Y] != 0))[:, None],
        np.where(item_event, _index(vocabulary["items"], raw_events[:, E_ARG]), 0)[:, None],
    ], axis=1)
    frame_start, event_start, frame_ms = starts("frame_start"), starts("event_start"), joined("frame_ms")
    event_count = np.array([
        np.searchsorted(events[first:last, E_TIME], frame_ms[frame_end - 1], side="right")
        for first, last, frame_end in zip(event_start[:-1], event_start[1:], frame_start[1:])
    ], dtype=np.int64)

    with np.load(packed_dir / manifest["champions"]["file"], allow_pickle=False) as stored:
        champion_ids, stats = stored["ids"], stored["stats"].astype(np.float64)
    stats = (stats - stats.mean(axis=0)) / np.maximum(stats.std(axis=0), 1e-6)
    rows = np.searchsorted(champion_ids, np.asarray(vocabulary["champions"]))
    champion_stats = np.concatenate([np.zeros((1, stats.shape[1])), stats[rows]]).astype(np.float32)

    return Corpus(
        manifest=manifest, match_id=joined("match_id"), platform_name=joined("platform"), patch_name=joined("patch"),
        platform=_index(vocabulary["platforms"], joined("platform")), patch=_index(vocabulary["patches"], joined("patch")),
        game_creation=joined("game_creation"), blue_win=joined("blue_win"),
        champion=_index(vocabulary["champions"], joined("champion")), keystone=_index(vocabulary["keystones"], joined("keystone")),
        spells=_index(vocabulary["spells"], joined("spells")), has_role=joined("has_role").astype(np.float32),
        frame_start=frame_start, event_start=event_start, event_count=event_count,
        minute=joined("minute").astype(np.int64), frame_ms=frame_ms.astype(np.int64),
        players=np.concatenate([players, has_position[:, :, None].astype(np.float32)], axis=2),
        items=_index(vocabulary["items"], joined("items")), team=joined("team"), soul=joined("soul").astype(np.float32), v5=joined("v5"),
        events=events, champion_stats=champion_stats,
    )


def fit_scales(corpus: Corpus, matches: np.ndarray) -> dict[str, np.ndarray]:
    """Mean and spread per player and team column over the frames of `matches`. One scale serves all
    ten slots and both teams, and positions use the map size, so the side swap commutes with scaling."""
    rows = corpus.frame_rows(matches)
    players = corpus.players[rows].reshape(-1, corpus.players.shape[2]).astype(np.float64)
    team = corpus.team[rows].reshape(-1, corpus.team.shape[2]).astype(np.float64)
    v5 = corpus.v5[rows].astype(np.float64)
    scales = {"player_mean": players.mean(axis=0), "player_std": np.maximum(players.std(axis=0), 1e-6),
              "team_mean": team.mean(axis=0), "team_std": np.maximum(team.std(axis=0), 1e-6),
              "v5_mean": v5.mean(axis=0), "v5_std": np.maximum(v5.std(axis=0), 1e-6)}
    for column, (mean, std) in ((P_X, (0, MAP_MAX)), (P_Y, (0, MAP_MAX)), (players.shape[1] - 1, (0, 1))):
        scales["player_mean"][column], scales["player_std"][column] = mean, std
    return {name: value.astype(np.float32) for name, value in scales.items()}


def epoch_batches(lengths: np.ndarray, matches: np.ndarray, batch_size: int, rng: np.random.Generator,
                  group: int = 64) -> list[np.ndarray]:
    """Shuffled batches of matches of similar length, so little of a batch is padding."""
    order = rng.permutation(matches)
    batches: list[np.ndarray] = []
    for start in range(0, len(order), batch_size * group):
        chunk = order[start:start + batch_size * group]
        chunk = chunk[np.argsort(lengths[chunk], kind="stable")]
        batches.extend(chunk[first:first + batch_size] for first in range(0, len(chunk), batch_size))
    return [batches[position] for position in rng.permutation(len(batches))]
