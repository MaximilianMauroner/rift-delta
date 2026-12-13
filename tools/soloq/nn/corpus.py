"""The packed match corpus in memory: raw values in blue perspective, vocabulary indexes and scales."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from pack_shards import PACK_SCHEMA, content_sha256, sf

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
    history: np.ndarray | None = None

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
    position = np.searchsorted(table, ids)
    return np.where(np.append(table, -1)[position] == ids, position + 1, 0).astype(np.int64)


def _check_event_ranges(events: np.ndarray) -> None:
    """Stop on an event value that the model has no embedding row for."""
    kind = events[:, E_TYPE]
    coded = (kind != EVENT_TYPES["CHAMPION_KILL"]) & (kind < FIRST_ITEM_EVENT)
    on_lane = (kind == EVENT_TYPES["BUILDING_KILL"]) | (kind == EVENT_TYPES["TURRET_PLATE_DESTROYED"])
    ranges = ((kind, 1, max(EVENT_TYPES.values()) + 1), (events[coded, E_ARG], 0, EVENT_CODES), (events[on_lane, E_ARG2], 0, LANES),
              (events[:, E_TEAM], -1, 2), (events[:, [E_ACTOR, E_TARGET]], -1, SLOTS), (events[:, E_ASSIST], 0, 1 << SLOTS))
    if any(((values < low) | (values >= high)).any() for values, low, high in ranges):
        raise SystemExit("An event holds a type, code, lane, team, slot or assist mask outside the range the model embeds")


def load_corpus(packed_dir: Path, verify: bool = True, inactive: bool = False) -> Corpus:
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

    # Each shard array is dropped once it is joined, and vocabulary lookups run one shard at a time,
    # so the peak memory stays near the size of the finished corpus.
    def joined(name: str, convert=lambda value: value) -> np.ndarray:
        return np.concatenate([convert(arrays.pop(name)) for arrays in shards])

    def starts(name: str) -> np.ndarray:
        counts = np.concatenate([np.diff(arrays.pop(name)) for arrays in shards])
        return np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)

    vocabulary = manifest["vocabulary"]
    platform_name, patch_name = joined("platform"), joined("patch")
    items = joined("items", lambda ids: _index(vocabulary["items"], ids))
    width = len(fields["player"])
    players = np.empty((sum(len(arrays["players"]) for arrays in shards), SLOTS, width + 1), dtype=np.float32)
    row = 0
    for arrays in shards:
        block = arrays.pop("players")
        players[row:row + len(block), :, :width] = block
        row += len(block)
    players[:, :, width] = (players[:, :, P_X] != 0) | (players[:, :, P_Y] != 0)
    raw_events = joined("events")
    _check_event_ranges(raw_events)
    events = np.empty((len(raw_events), E_ITEM + 1), dtype=np.int64)
    events[:, :E_HAS_POSITION] = raw_events
    del raw_events
    events[:, E_HAS_POSITION] = (events[:, E_X] != 0) | (events[:, E_Y] != 0)
    events[:, E_ITEM] = np.where(events[:, E_TYPE] >= FIRST_ITEM_EVENT, _index(vocabulary["items"], events[:, E_ARG]), 0)
    frame_start, event_start, frame_ms = starts("frame_start"), starts("event_start"), joined("frame_ms")
    if inactive:
        players = inactive_columns(players, frame_start, fields["player"].index("xp"))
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
        manifest=manifest, match_id=joined("match_id"), platform_name=platform_name, patch_name=patch_name,
        platform=_index(vocabulary["platforms"], platform_name), patch=_index(vocabulary["patches"], patch_name),
        game_creation=joined("game_creation"), blue_win=joined("blue_win"),
        champion=_index(vocabulary["champions"], joined("champion")), keystone=_index(vocabulary["keystones"], joined("keystone")),
        spells=_index(vocabulary["spells"], joined("spells")), has_role=joined("has_role").astype(np.float32),
        frame_start=frame_start, event_start=event_start, event_count=event_count,
        minute=joined("minute").astype(np.int64), frame_ms=frame_ms.astype(np.int64),
        players=players, items=items, team=joined("team"), soul=joined("soul").astype(np.float32), v5=joined("v5"),
        events=events, champion_stats=champion_stats,
    )


def inactive_columns(players: np.ndarray, frame_start: np.ndarray, xp: int) -> np.ndarray:
    """Append causal inactivity columns before the last, has-position column."""
    columns = [P_X, P_Y, xp]
    inactive = np.zeros(players.shape[:2], dtype=bool)
    inactive[1:] = np.all(players[1:, :, columns] == players[:-1, :, columns], axis=-1)
    inactive[frame_start[:-1]] = False
    row = np.arange(len(players))[:, None]
    last_active = np.maximum.accumulate(np.where(inactive, 0, row), axis=0)
    out = np.empty((*players.shape[:2], players.shape[2] + 2), dtype=np.float32)
    out[..., :-3], out[..., -1] = players[..., :-1], players[..., -1]
    out[..., -3], out[..., -2] = inactive, (row - last_active) / 10
    return out


def load_history(path: Path, corpus: Corpus) -> np.ndarray:
    """Join pre-game inputs by match ID and raw champion ID into corpus slot order."""
    from player_history import FEATURE_NAMES, PERFORMANCE_DETAIL_NAMES, PERFORMANCE_NAMES

    with np.load(path, allow_pickle=False) as stored:
        ids, champion, features, names = (stored[name] for name in ("match_id", "champion", "features", "names"))
    if names.tolist() not in (list(FEATURE_NAMES), list(FEATURE_NAMES + PERFORMANCE_NAMES),
                            list(FEATURE_NAMES + PERFORMANCE_NAMES + PERFORMANCE_DETAIL_NAMES)) \
            or ids.ndim != 1 or champion.shape != (len(ids), SLOTS) or features.shape != (len(ids), SLOTS, len(names)) \
            or not np.isfinite(features).all():
        raise SystemExit(f"{path} has invalid history arrays or feature names")
    by_id = {str(match_id): index for index, match_id in enumerate(ids)}
    if len(by_id) != len(ids):
        raise SystemExit(f"{path} has duplicate match IDs")
    missing = [str(match_id) for match_id in corpus.match_id if str(match_id) not in by_id]
    if missing:
        raise SystemExit(f"History is missing {len(missing)} corpus matches, for example {missing[:3]}")
    rows = np.asarray([by_id[str(match_id)] for match_id in corpus.match_id])
    raw = np.asarray(corpus.manifest["vocabulary"]["champions"])[corpus.champion - 1]
    champions = champion[rows]
    order = np.argsort(champions, axis=1)
    sorted_champions = np.take_along_axis(champions, order, axis=1)
    different = (np.sort(raw, axis=1) != sorted_champions).any(axis=1) | (np.diff(sorted_champions, axis=1) == 0).any(axis=1)
    if different.any():
        raise SystemExit(f"History champion sets differ for {corpus.match_id[np.flatnonzero(different)[0]]}")
    slots = np.take_along_axis(order, np.argsort(np.argsort(raw, axis=1), axis=1), axis=1)
    corpus.history = np.take_along_axis(features[rows], slots[..., None], axis=1).astype(np.float32)
    return corpus.history


def fit_scales(corpus: Corpus, matches: np.ndarray, pooled_v5: bool = False) -> dict[str, np.ndarray]:
    """Mean and spread per player and team column over the frames of `matches`. One scale serves all
    ten slots and both teams, and positions use the map size, so the side swap commutes with scaling."""
    rows = corpus.frame_rows(matches)
    scales = {}
    for name, values in (("player", corpus.players), ("team", corpus.team), ("v5", corpus.v5)):
        mean, std = _moments(values, rows, pooled_v5=pooled_v5 and name == "v5")
        scales[f"{name}_mean"], scales[f"{name}_std"] = mean, np.maximum(std, 1e-6)
    if corpus.history is not None:
        mean, std = _moments(corpus.history, matches)
        scales["history_mean"], scales["history_std"] = mean, np.maximum(std, 1e-6)
    for column, (mean, std) in ((P_X, (0, MAP_MAX)), (P_Y, (0, MAP_MAX)), (corpus.players.shape[2] - 1, (0, 1))):
        scales["player_mean"][column], scales["player_std"][column] = mean, std
    return {name: value.astype(np.float32) for name, value in scales.items()}


def _moments(values: np.ndarray, rows: np.ndarray, chunk: int = 1 << 16,
             pooled_v5: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Mean and population standard deviation per last-axis column over `values[rows]`, in float64.
    Blocks of rows are combined with Chan's update, so no float64 copy of all rows is held."""
    count, mean, square_sum = 0, np.zeros(values.shape[-1]), np.zeros(values.shape[-1])
    for start in range(0, len(rows), chunk):
        block = values[rows[start:start + chunk]].reshape(-1, values.shape[-1])
        if pooled_v5:
            block = np.concatenate((block, sf.swap_features(block)))
        block = block.astype(np.float64)
        size, block_mean = len(block), block.mean(axis=0)
        delta, total = block_mean - mean, count + size
        mean = mean + delta * size / total
        square_sum = square_sum + ((block - block_mean) ** 2).sum(axis=0) + delta ** 2 * count * size / total
        count = total
    return mean, np.sqrt(square_sum / count)


def epoch_batches(lengths: np.ndarray, matches: np.ndarray, batch_size: int, rng: np.random.Generator,
                  group: int = 1, *, bucketing: bool = False) -> list[np.ndarray]:
    """Strictly random-match shuffled batches by default so gradients are not biased by game length.

    Optional padding-aware bucketing is disabled by default (`bucketing=False`). When explicitly
    enabled with `bucketing=True` and `group > 1`, chunks of `batch_size * group` matches are
    length-grouped before shuffling batch order.
    """
    if batch_size < 1:
        raise ValueError("batch_size must be positive")
    order = rng.permutation(matches)
    if len(order) == 0:
        return []
    if not bucketing or group <= 1:
        return [order[first:first + batch_size] for first in range(0, len(order), batch_size)]
    batches: list[np.ndarray] = []
    for start in range(0, len(order), batch_size * group):
        chunk = order[start:start + batch_size * group]
        chunk = chunk[np.argsort(lengths[chunk], kind="stable")]
        batches.extend(chunk[first:first + batch_size] for first in range(0, len(chunk), batch_size))
    return [batches[position] for position in rng.permutation(len(batches))]
