"""Decision-time replay. Cash between snapshots includes only recorded deltas."""

from bisect import bisect_left
from collections import defaultdict, deque
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, fields, replace
from itertools import groupby, pairwise, repeat
from math import log
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid

import numpy as np
import orjson
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from rift_ml import native
from rift_ml.lake import catalog_export
from rift_ml.lake.ddragon import load_kit_catalog, resolve_ddragon_patch_dir, rune_rows
from rift_ml.lake.timeline import RAW_EVENT_TYPES, Inventory

from .runes import page


@dataclass(frozen=True, slots=True)
class Decision:
    match: str
    player: str
    champion: int
    role: str
    opponent: int
    patch: str
    win: int
    kind: str
    action: tuple
    slot: int = 0
    ts: int = 0
    available_gold: int = 500
    inventory_gold: int = 0
    component_gold: int = 0
    gold_exact: bool = True
    inventory: tuple = ()
    kills: int = 0
    plates: int = 0
    monsters: int = 0
    lead: int = 0
    ahead: int = 0
    damage: str = "unknown"
    enemy: tuple = ()
    ally: tuple = ()
    z0: float = 0.0
    skill: float = 0.0
    history: tuple["Decision", ...] = ()
    # Gold lead of the most-fed enemy over its own lane opponent at decision time.
    ahead_gold: int = 0
    ahead_role: str = ""
    # Exponential patch-decay weight for observations pooled from earlier patches.
    weight: float = 1.0

    def controls(self):
        return (
            self.ts / 60000,
            self.available_gold,
            self.inventory_gold,
            self.component_gold,
            self.lead,
            self.kills,
            self.plates,
            self.monsters,
            self.skill,
            self.z0,
            *self.enemy,
            *self.ally,
            self.damage == "magic",
            self.damage == "physical",
            len(self.inventory),
        )


def composition(catalog, ids):
    features = [catalog.champions[c].features for c in ids if c in catalog.champions]
    return tuple(
        sum(f[k] for f in features)
        for k in ("magic_damage_share", "physical_damage_share", "tag_tank")
    )


class Replay:
    def __init__(self, catalog):
        self.bags = [Inventory(catalog) for _ in range(10)]
        self.frame = None

    def snapshot(self, frame):
        self.frame = frame["timestamp_ms"]
        self.cash = frame["current_gold"].copy()
        self.total = frame["total_gold"].copy()
        self.deltas = [[0, 0, 0] for _ in range(2)]
        for bag, items in zip(self.bags, frame["items"]):
            if bag.slots() != items:
                bag.items = [i for i in items if i]

    def apply(self, event):
        kind = event["event_type"]
        pid = (
            event.get("participant_id")
            if kind.startswith("ITEM_")
            else (event.get("killer_id") or event.get("participant_id"))
        )
        if (
            kind in ("CHAMPION_KILL", "TURRET_PLATE_DESTROYED", "ELITE_MONSTER_KILL")
            and self.frame is not None
        ):
            team = (pid - 1) // 5 if pid else None
            if team is None and event.get("team_id"):
                team = event["team_id"] // 100 - 1
                if kind == "TURRET_PLATE_DESTROYED":
                    team = 1 - team
            if team in (0, 1):
                self.deltas[team][
                    (
                        "CHAMPION_KILL",
                        "TURRET_PLATE_DESTROYED",
                        "ELITE_MONSTER_KILL",
                    ).index(kind)
                ] += 1
        if not pid:
            return
        i = pid - 1
        delta = event.get("gold_delta")
        if kind.startswith("ITEM_"):
            amount = self.bags[i].apply(
                {
                    "timestamp": event["timestamp_ms"],
                    "type": kind,
                    "itemId": event.get("item_id"),
                    "beforeId": event.get("before_id"),
                    "afterId": event.get("after_id"),
                    "goldGain": delta,
                }
            )
            if delta is None:
                delta = amount
        elif self.frame is not None:
            if kind == "CHAMPION_KILL" and event.get("raw_json"):
                delta = (delta or 0) + orjson.loads(event["raw_json"]).get(
                    "shutdownBounty", 0
                )
            self.total[i] += delta or 0
        if self.frame is not None:
            self.cash[i] += delta or 0

    def state(self, i, ts):
        if self.frame is None or ts <= self.frame:
            raise ValueError("Missing strictly earlier frame")
        team = i // 5
        a, b = self.deltas[team], self.deltas[1 - team]
        return {
            "ts": ts,
            "inventory": tuple(filter(None, self.bags[i].slots())),
            "available_gold": self.cash[i],
            "gold_exact": ts == self.frame + 1,
            "kills": a[0] - b[0],
            "plates": a[1] - b[1],
            "monsters": a[2] - b[2],
            "lead": (1 - 2 * team) * (sum(self.total[:5]) - sum(self.total[5:])),
        }


def replay_before(frame, events, ts, player_slot, catalog):
    replay = Replay(catalog)
    replay.snapshot(frame)
    for event in sorted(
        events, key=lambda e: (e["timestamp_ms"], e.get("event_idx", 0))
    ):
        if frame["timestamp_ms"] < event["timestamp_ms"] < ts:
            replay.apply(event)
    return replay.state(player_slot, ts)


def committed(events):
    """Undo affects the chosen label only. Replay still processes every event."""
    stacks = defaultdict(list)
    for e in events:
        s = stacks[e["participant_id"]]
        if e["event_type"] in ("ITEM_PURCHASED", "ITEM_SOLD"):
            s.append(e)
        elif (
            e["event_type"] == "ITEM_UNDO"
            and s
            and s[-1]["item_id"] in (e["before_id"], e["after_id"])
        ):
            s.pop()
    return {e["event_idx"] for s in stacks.values() for e in s}


def extract_match(m, frames, events, catalog, root, store, skills, series=()):
    def offset(i, ts):
        if not series:
            return 0.0
        _, p = series[bisect_left(series, (ts,)) - 1]
        if not 0 < p < 1:
            raise ValueError("Invalid C2 probability")
        return (1 if i < 5 else -1) * log(p / (1 - p))

    champs, roles = m["champions"], m["roles"]
    events.sort(key=lambda e: (e["timestamp_ms"], e["event_idx"]))
    kept = committed(events)
    purchases = defaultdict(list)
    for e in events:
        if (
            e["event_idx"] in kept
            and e["event_type"] == "ITEM_PURCHASED"
            and e["participant_id"]
            and e["item_id"] in catalog.items
        ):
            purchases[e["participant_id"] - 1].append((e["timestamp_ms"], e["item_id"]))
    base, lanes = [], []
    for i, c in enumerate(champs):
        side = 5 * (i // 5)
        allies = [j for j in range(side, side + 5) if j != i]
        enemies = range(5 - side, 10 - side)
        lane = next((j for j in enemies if roles[j] == roles[i]), (i + 5) % 10)
        lanes.append(lane)
        row = Decision(
            m["match_id"],
            m["puuids"][i],
            c,
            roles[i],
            champs[lane],
            m["patch"],
            int(m["blue_win"] == (i < 5)),
            "spells",
            tuple(sorted(m["spells"][i])),
            enemy=composition(catalog, [champs[j] for j in enemies]),
            ally=composition(catalog, [champs[j] for j in allies]),
            z0=offset(i, 0),
            skill=skills.get((m["match_id"], i), 0.0),
        )
        base.append(row)
        if all(row.action) and len(set(row.action)) == 2:
            yield row
        try:
            runes = page(
                m["runes"][i], m["shards"][i], patch=m["patch"], ddragon_root=root
            )
        except ValueError:
            pass
        else:
            yield replace(row, kind="runes", action=runes)
        start = tuple(
            sorted(
                item
                for t, item in purchases[i]
                if t < 60000 and catalog.items[item].gold_total
            )
        )
        if start:
            yield replace(row, kind="start", action=start)

    replay = Replay(store)

    def opportunity(i, ts, kind, action):
        state = replay.state(i, ts)
        inventory = [catalog.items[k] for k in state["inventory"] if k in catalog.items]
        state["inventory_gold"] = sum(i.gold_total for i in inventory)
        state["component_gold"] = sum(
            i.gold_total for i in inventory if i.tier == "component"
        )
        slot = 1 + sum(
            item in catalog.items and catalog.items[item].tier == "legendary"
            for item in state["inventory"]
        )
        opponents = range(5, 10) if i < 5 else range(5)

        def advantage(j):
            return replay.total[j] - replay.total[lanes[j]]

        j = max(opponents, key=advantage)
        ahead = champs[j] if advantage(j) > 0 else 0
        fed = int(advantage(j)) if ahead else 0
        magic, physical, _ = composition(catalog, [ahead])
        damage = ("magic" if magic > physical else "physical") if ahead else "unknown"
        return replace(
            base[i],
            kind=kind,
            action=action,
            slot=slot,
            ahead=ahead,
            ahead_gold=fed,
            ahead_role=roles[j] if ahead else "",
            damage=damage,
            z0=offset(i, ts),
            **state,
        )

    # Follow the copies actually consumed in each transaction. This preserves
    # subcomponent ancestry across upgrades and purchases for overlapping slots.
    histories = defaultdict(list)
    timeline = sorted([*events, *frames], key=lambda e: e["timestamp_ms"])
    for t, group in groupby(timeline, key=lambda e: e["timestamp_ms"]):
        batch = list(group)
        consumed = defaultdict(list)
        for e in batch:
            if not e.get("participant_id"):
                continue
            i = e["participant_id"] - 1
            if e["event_type"] == "ITEM_DESTROYED":
                consumed[i].append(e["item_id"])
                continue
            if e["event_type"] not in ("ITEM_PURCHASED", "ITEM_SOLD"):
                continue
            parts = consumed.pop(i, [])
            if e["event_idx"] not in kept:
                continue
            copies = histories[i, e["item_id"]]
            if e["event_type"] == "ITEM_SOLD":
                if copies:
                    copies.pop(0)
                continue
            history = []
            for part in parts:
                if prior := histories[i, part]:
                    history.extend(prior.pop(0))
            item = catalog.items.get(e["item_id"])
            if not item or not item.purchasable or replay.frame is None:
                continue
            if item.tier not in ("legendary", "boot", "component"):
                continue
            row = opportunity(i, t, item.tier, (item.item_id,))
            if item.tier == "component":
                copies.append([*history, row])
            elif item.tier == "legendary":
                row = replace(row, history=tuple(sorted(history, key=lambda r: r.ts)))
            if t >= 60000:
                yield row
        for e in batch:
            if "event_type" in e:
                replay.apply(e)
                continue
            replay.snapshot(e)
            if t < 60000 or t + 5000 > 1000 * m["duration_s"]:
                continue
            for i, (x, y) in enumerate(zip(e["pos_x"], e["pos_y"])):
                fountain = 500 if i < 5 else 14370
                if (
                    (x - fountain) ** 2 + (y - fountain) ** 2 > 1000**2
                    or replay.cash[i] < 250
                    or not e["living"][i]
                ):
                    continue
                choices = [
                    item
                    for at, item in purchases[i]
                    if t < at <= t + 5000 and catalog.items[item].gold_total
                ]
                yield opportunity(i, t + 1, "shop", tuple(choices[:1]))


def patch_key(patch):
    return tuple(int(p) if p.isdigit() else 0 for p in str(patch).split("."))


def _champion_signature(c):
    spells = [
        orjson.loads(
            orjson.dumps(
                {
                f: s.get(f)
                for f in (
                    "cooldown",
                    "cost",
                    "range",
                    "effect",
                    "datavalues",
                    "maxrank",
                    "maxammo",
                    "costType",
                    "tooltip",
                )
            },
                option=orjson.OPT_SORT_KEYS,
            )
        )
        for s in c.get("spells", ())
    ]
    return orjson.dumps(
        [c.get("stats"), c.get("partype"), spells, c.get("passive", {}).get("description")],
        option=orjson.OPT_SORT_KEYS,
    )


def _item_signature(i):
    return orjson.dumps(
        [
            i.get("stats"),
            i.get("gold", {}).get("total"),
            i.get("gold", {}).get("base"),
            i.get("gold", {}).get("purchasable"),
            sorted(i.get("from") or ()),
            i.get("description"),
            (i.get("maps") or {}).get("11"),
        ],
        option=orjson.OPT_SORT_KEYS,
    )


def patch_signatures(ddragon, patch):
    """Material Data Dragon fields: champion stats and spell values, item stats,
    costs, recipes and passive text. Lore, images and tips are ignored."""
    root = resolve_ddragon_patch_dir(ddragon, patch)
    champs = orjson.loads((root / "championFull.json").read_bytes())["data"]
    items = orjson.loads((root / "item.json").read_bytes())["data"]
    return (
        {int(c["key"]): _champion_signature(c) for c in champs.values()},
        {
            int(k): (_item_signature(v), tuple(int(x) for x in v.get("from") or ()))
            for k, v in items.items()
            if k.isdigit()
        },
    )


@dataclass(frozen=True, slots=True)
class PatchChange:
    champions: frozenset
    items: frozenset


def diff_patches(old, new):
    """Champions and items whose material fields differ. An item also changes
    when any part of its recipe tree changes, because its cost and stats do."""
    (c0, i0), (c1, i1) = old, new
    champions = frozenset(c for c in c0.keys() | c1.keys() if c0.get(c) != c1.get(c))
    direct = {
        i for i in i0.keys() | i1.keys() if (i0.get(i) or (None,))[0] != (i1.get(i) or (None,))[0]
    }
    changed = set(direct)
    tree = {i: v[1] for i, v in i1.items()}
    grew = True
    while grew:
        grew = False
        for item, parts in tree.items():
            if item not in changed and any(p in changed for p in parts):
                changed.add(item)
                grew = True
    return PatchChange(champions, frozenset(changed))


def patch_changes(ddragon, patches):
    """Adjacent-patch material changes for the sorted patch sequence."""
    order = sorted(patches, key=patch_key)
    signatures = {p: patch_signatures(ddragon, p) for p in order}
    return {(a, b): diff_patches(signatures[a], signatures[b]) for a, b in pairwise(order)}


class Kits(dict):
    """Per-patch kit catalogs that also carry adjacent-patch Data Dragon diffs."""

    def __init__(self, *args, changes=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.changes = changes

    def __reduce__(self):
        return (type(self), (dict(self),), {"changes": self.changes})


NEEDED_EVENT_TYPES = pa.array(
    [
        "ITEM_PURCHASED",
        "ITEM_SOLD",
        "ITEM_DESTROYED",
        "ITEM_UNDO",
        "CHAMPION_KILL",
        "ELITE_MONSTER_KILL",
        "TURRET_PLATE_DESTROYED",
    ],
    type=pa.string(),
)
RAW_TYPES = pa.array(RAW_EVENT_TYPES, type=pa.string())
FRAME_COLUMNS = [
    "match_id",
    "frame_idx",
    "timestamp_ms",
    "items",
    "current_gold",
    "total_gold",
    "pos_x",
    "pos_y",
    "living",
]
EVENT_COLUMNS = [
    "match_id",
    "timestamp_ms",
    "event_idx",
    "event_type",
    "participant_id",
    "killer_id",
    "team_id",
    "gold_delta",
    "item_id",
    "before_id",
    "after_id",
    "raw_json",
]
MATCH_COLUMNS = [
    "match_id",
    "patch",
    "duration_s",
    "blue_win",
    "puuids",
    "champions",
    "roles",
    "runes",
    "shards",
    "spells",
]


def _iter_groups(path, columns, *, wanted_pa=None, filter_events=False):
    """Yield (match_id, segments) for contiguous match blocks.

    Each segment maps column name to a Python list for consecutive rows. PyArrow
    prefilters in C++ and converts column by column, so no per-row dict exists
    until a worker expands one match with ``_rows``. Only RAW_EVENT_TYPES rows keep
    ``raw_json``: CHAMPION_KILL shutdown bounties, and the objective payloads
    ``lake.timeline.event_json`` would otherwise rebuild from typed columns.
    """
    source = pq.ParquetFile(path)
    names = [c for c in columns if c != "match_id"]
    current, group = None, []
    for batch in source.iter_batches(columns=columns, batch_size=32768):
        mask = None
        if wanted_pa is not None:
            mask = pc.is_in(batch.column("match_id"), value_set=wanted_pa)
        if filter_events:
            ev_t = batch.column("event_type")
            needed = pc.or_kleene(
                pc.is_in(ev_t, value_set=NEEDED_EVENT_TYPES),
                pc.and_kleene(
                    pc.is_valid(batch.column("gold_delta")),
                    pc.not_equal(batch.column("gold_delta"), 0),
                ),
            )
            mask = needed if mask is None else pc.and_kleene(mask, needed)
        if mask is not None:
            batch = batch.filter(mask)
        if batch.num_rows == 0:
            continue
        if filter_events:
            raw = batch.column("raw_json")
            keep = pc.fill_null(pc.is_in(batch.column("event_type"), value_set=RAW_TYPES), False)
            raw = pc.if_else(keep, raw, pa.nulls(len(raw), raw.type))
            batch = batch.set_column(batch.schema.get_field_index("raw_json"), "raw_json", raw)
        ids = batch.column("match_id").to_numpy(zero_copy_only=False)
        values = {c: batch.column(c).to_pylist() for c in names}
        bounds = [0, *(np.flatnonzero(ids[1:] != ids[:-1]) + 1).tolist(), len(ids)]
        for a, b in zip(bounds[:-1], bounds[1:]):
            mid = ids[a]
            if current is not None and mid != current:
                yield current, group
                group = []
            current = mid
            group.append({c: v[a:b] for c, v in values.items()})
    if current is not None and group:
        yield current, group


def _rows(segments):
    """Expand columnar segments into the row dicts extract_match reads."""
    out = []
    for seg in segments:
        names = list(seg)
        out.extend(dict(zip(names, vals)) for vals in zip(*seg.values()))
    return out


_EXTRACT_CTX = None


def _extract_chunk_worker(chunk):
    ddragon, kits, stores = _EXTRACT_CTX
    out = []
    for m, frame_segments, event_segments, match_skills, oof_m in chunk:
        mf, me = _rows(frame_segments), _rows(event_segments)
        patch = m["patch"]
        series = []
        if oof_m:
            times = {f["frame_idx"]: f["timestamp_ms"] for f in mf}
            series.append((-1, oof_m[0][1]))
            for frame_idx, _, probability in oof_m:
                if frame_idx in times:
                    series.append((times[frame_idx], probability))
            series.sort()
        out.extend(
            extract_match(
                m, mf, me, kits[patch], ddragon, stores[patch], match_skills, series
            )
        )
    return out


def _bounded_map(pool, fn, items, depth):
    """Ordered pool.map that keeps at most ``depth`` chunks in flight."""
    pending = deque()
    for item in items:
        pending.append(pool.submit(fn, item))
        if len(pending) >= depth:
            yield pending.popleft().result()
    while pending:
        yield pending.popleft().result()


def _read_matches(lake):
    table = pq.read_table(lake / "matches.parquet", columns=MATCH_COLUMNS)
    columns = {c: table.column(c).to_pylist() for c in MATCH_COLUMNS}
    return [dict(zip(MATCH_COLUMNS, vals)) for vals in zip(*columns.values())]


def _read_oof(oof_c2):
    """match_id -> [(frame_idx, with_history, probability)] in file order."""
    rows = defaultdict(list)
    table = pq.read_table(
        oof_c2, columns=["match_id", "frame_idx", "with_history", "probability"]
    )
    for mid, *rest in zip(*(c.to_pylist() for c in table.columns)):
        rows[mid].append(tuple(rest))
    return rows


def _wanted_patches(lake, oof_c2):
    table = pq.read_table(lake / "matches.parquet", columns=["match_id", "patch"])
    mids, patches = (c.to_pylist() for c in table.columns)
    if oof_c2:
        wanted = set(pq.read_table(oof_c2, columns=["match_id"]).column(0).to_pylist())
    else:
        wanted = set(mids)
    return sorted({p for mid, p in zip(mids, patches) if mid in wanted})


def _kits(lake, ddragon, oof_c2):
    kits = {p: load_kit_catalog(ddragon, p) for p in _wanted_patches(lake, oof_c2)}
    return Kits(kits, changes=patch_changes(ddragon, kits))


_FIELD_ORDER = [f.name for f in fields(Decision)]
_HISTORY_INDEX = _FIELD_ORDER.index("history")
DECISION_FIELDS = [name for name in _FIELD_ORDER if name != "history"]
_TUPLE_FIELDS = {"action", "inventory", "enemy", "ally"}


def _pylist(column):
    """Fast Arrow -> Python values: numpy for numbers, interned dictionary values for strings."""
    column = column.combine_chunks() if isinstance(column, pa.ChunkedArray) else column
    kind = column.type
    if pa.types.is_string(kind) or pa.types.is_large_string(kind):
        encoded = pc.dictionary_encode(column)
        values = encoded.dictionary.to_pylist()
        return [values[i] for i in encoded.indices.to_numpy().tolist()]
    if pa.types.is_list(kind) or pa.types.is_large_list(kind):
        offsets = pc.subtract(column.offsets, column.offsets[0]).to_numpy().tolist()
        flat = column.flatten().to_numpy(zero_copy_only=False).tolist()
        return [tuple(flat[a:b]) for a, b in zip(offsets[:-1], offsets[1:])]
    return column.to_numpy(zero_copy_only=False).tolist()


def _decisions(table, histories=None):
    columns = [_pylist(table.column(name)) for name in DECISION_FIELDS]
    # history precedes ahead_gold, ahead_role and weight in the dataclass.
    columns.insert(_HISTORY_INDEX, repeat(()) if histories is None else histories)
    return map(Decision, *columns)


def load_decisions(path, filters=None, *, include_history=True):
    """Rebuild the Decision list from c3_decisions.parquet (rift-ml-choices output).

    When `filters` is a sequence of `(column, "==", value)` or `(column, "=", value)` predicates,
    each batch is filtered incrementally to avoid decompressing the entire file into Arrow RAM.
    Set `include_history=False` to skip reading and decoding the nested 29-field `history` column
    when callers only need top-level decision rows.
    """
    rows = []
    pf = pq.ParquetFile(path)
    cols = [*DECISION_FIELDS, "history"] if include_history else list(DECISION_FIELDS)
    for batch in pf.iter_batches(batch_size=32768, columns=cols):
        if filters:
            mask = None
            for col, op, val in filters:
                if op not in ("=", "=="):
                    raise ValueError(f"Unsupported filter operator {op!r}")
                cond = pc.equal(batch.column(col), val)
                mask = cond if mask is None else pc.and_(mask, cond)
            batch = batch.filter(mask)
            if not batch.num_rows:
                continue
        histories = None
        if include_history:
            history = batch.column("history")
            flat = pa.Table.from_struct_array(history.flatten())
            parts = list(_decisions(flat)) if flat.num_rows else []
            lengths = pc.list_value_length(history).to_numpy(zero_copy_only=False)
            ends = np.cumsum(lengths).tolist()
            starts = [0, *ends[:-1]]
            histories = [tuple(parts[a:b]) for a, b in zip(starts, ends)]
        rows.extend(_decisions(batch, histories))
    return rows


# Of `manifest.json` in a shards folder. The extractor binary writes a plain list there first.
SHARDS_VERSION = 2
# Parquet metadata of every shard: run, role, kind and slot, joined by "|". See shards.rs.
SHARD_LABEL = b"rift.shard"


def shards_dir(path):
    """Where the per (role, kind, slot) files for a decisions path live."""
    path = Path(path)
    return path.with_name(path.name + ".shards")


class DecisionFilesError(FileNotFoundError):
    """The decision shards are incomplete, damaged or from different runs."""


def _seal_shards(root, run):
    """Turn the extractor's own two lists into the one manifest that readers accept.

    ``run`` is the ID the extractor got. It stored it in every file together with the group."""
    doc = {
        "version": SHARDS_VERSION,
        "run": run,
        "sourceRows": orjson.loads((root / "meta.json").read_bytes())["sourceRows"],
        "files": [
            dict(entry, bytes=(root / entry["file"]).stat().st_size)
            for entry in orjson.loads((root / "manifest.json").read_bytes())
        ],
    }
    manifest = root / "manifest.json.partial"
    manifest.write_bytes(orjson.dumps(doc, option=orjson.OPT_INDENT_2))
    manifest.replace(root / "manifest.json")
    (root / "meta.json").unlink()
    _check_shards(root)


def _check_shards(root):
    try:
        doc = orjson.loads((root / "manifest.json").read_bytes())
        if not isinstance(doc, dict) or doc["version"] != SHARDS_VERSION:
            raise ValueError("the manifest has an older format")
        shards, names = {}, set()
        for entry in doc["files"]:
            key = entry["role"], entry["kind"], int(entry["slot"])
            name, rows = entry["file"], int(entry["rows"])
            if key in shards or name in names or Path(name).name != name:
                raise ValueError(f"{name} or its group is listed twice")
            file = root / name
            try:
                footer = pq.read_metadata(file)
            except pa.ArrowInvalid as exc:
                raise ValueError(f"{name} is damaged ({exc})") from exc
            label = "|".join(map(str, (doc["run"], *key))).encode()
            if (
                (footer.metadata or {}).get(SHARD_LABEL) != label
                or footer.num_rows != rows
                or file.stat().st_size != entry["bytes"]
            ):
                raise ValueError(f"{name} is not the file this extraction wrote")
            names.add(name)
            shards[key] = file, rows
        if sum(rows for _, rows in shards.values()) != doc["sourceRows"]:
            raise ValueError("rows are missing")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise DecisionFilesError(f"Cannot use {root}: {exc}. Extract the decisions again.") from exc
    return shards


def read_shards(path):
    """`{(role, kind, slot): (file, rows)}` for a shards-only extraction.

    Raises `DecisionFilesError` unless every file is the one its manifest describes. A new
    extraction replaces the folder, so do not extract to a path that is still being read.
    """
    root = shards_dir(path)
    if not root.exists():
        return None
    if Path(path).is_file():
        raise DecisionFilesError(
            f"Cannot tell which decisions are current. Remove {path} to use the shards, "
            f"or remove {root} to use the combined file."
        )
    return _check_shards(root)


def decision_count(path):
    """Rows in a decisions file, or in its shards when only those were written."""
    shards = read_shards(path)
    if shards is not None:
        return sum(rows for _, rows in shards.values())
    if Path(path).is_file():
        return pq.ParquetFile(path).metadata.num_rows
    raise FileNotFoundError(f"{path} and its shards are missing. Extract the decisions first.")


def export_catalog(ddragon, kits, out):
    """Write the rift_ml.lake.catalog_export layout for the patch dirs ``kits`` uses."""
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    for kit in {k.patch: k for k in kits.values()}.values():
        folder = resolve_ddragon_patch_dir(ddragon, kit.patch)
        doc = dict(
            version=catalog_export.VERSION,
            patch=kit.patch,
            champions={str(k): catalog_export._profile(v) for k, v in kit.champions.items()},
            items={str(k): catalog_export._profile(v) for k, v in kit.items.items()},
            rune_rows={
                str(k): catalog_export._plain(v)
                for k, v in rune_rows(folder.name, ddragon).items()
            },
            store=orjson.loads((folder / "item.json").read_bytes())["data"],
        )
        (out / f"{kit.patch}.json").write_bytes(orjson.dumps(doc))
    names = [p.name for p in catalog_export.patch_dirs(ddragon)]
    (out / "index.json").write_bytes(
        orjson.dumps(dict(version=catalog_export.VERSION, patches=names))
    )
    return out


def extract_native(
    lake, ddragon, oof_c2=None, *, out, catalog=None, threads=None, kits=None, sharded=False
):
    """Run rift-ml-choices and write every decision to ``out``.

    With ``sharded``, write one file per (role, kind, slot) to ``shards_dir(out)`` instead.
    The item fits read those, so encoding the same rows again into ``out`` is wasted work.
    Either form replaces both, and a failed run leaves neither behind.
    """
    exe = native.binary("ml-choices")
    if exe is None:
        raise FileNotFoundError("rift-ml-choices is not built")
    out = Path(out)
    partial = out.with_name(out.name + ".partial")
    shards = shards_dir(out)
    staging = shards.with_name(shards.name + ".partial")
    run = uuid.uuid4().hex
    # Readers reject ambiguous output, so remove both formats before extracting either one.
    out.unlink(missing_ok=True)
    (shards / "manifest.json").unlink(missing_ok=True)
    for folder in (shards, staging):
        if folder.exists():
            shutil.rmtree(folder)
    with tempfile.TemporaryDirectory(prefix="c3-catalog-") as tmp:
        if catalog is None:
            catalog = export_catalog(ddragon, kits or _kits(Path(lake), ddragon, oof_c2), tmp)
        args = [exe, "--lake", lake, "--catalog", catalog]
        if sharded:
            args += ["--shards-dir", staging, "--run-id", run]
        else:
            args += ["--out", partial]
        if oof_c2:
            args += ["--oof", oof_c2]
        if threads:
            args += ["--threads", threads]
        try:
            subprocess.run([str(a) for a in args], check=True)
            if sharded:
                _seal_shards(staging, run)
                staging.rename(shards)
            else:
                partial.replace(out)
        finally:
            partial.unlink(missing_ok=True)
            shutil.rmtree(staging, ignore_errors=True)
    return out


def extract(lake, ddragon, oof_c2=None, *, decisions=None, catalog=None, workers=None):
    """C2 covers chronological held-out games only. Exclude its training period.

    ``decisions`` loads a pre-materialized c3_decisions.parquet. Otherwise the
    rift-ml-choices binary runs when built (RIFT_ML_NATIVE=0 forces Python).
    """
    lake = Path(lake)
    if decisions is not None:
        return load_decisions(decisions), _kits(lake, ddragon, oof_c2)
    if native.binary("ml-choices") is not None:
        kits = _kits(lake, ddragon, oof_c2)
        with tempfile.TemporaryDirectory(prefix="c3-decisions-") as tmp:
            out = Path(tmp) / "c3_decisions.parquet"
            extract_native(
                lake, ddragon, oof_c2, out=out, catalog=catalog, threads=workers, kits=kits
            )
            return load_decisions(out), kits
    return extract_python(lake, ddragon, oof_c2, workers=workers)


def extract_python(lake, ddragon, oof_c2=None, *, workers=None):
    global _EXTRACT_CTX
    lake = Path(lake)
    matches = _read_matches(lake)
    position = {m["match_id"]: i for i, m in enumerate(matches)}
    oof_rows = _read_oof(oof_c2) if oof_c2 else defaultdict(list)
    wanted = position.keys() & oof_rows.keys() if oof_c2 else set(position)

    skills_by_match = defaultdict(dict)
    history = pq.read_table(
        lake / "history.parquet", columns=["match_id", "player_slot", "skill"]
    )
    for mid, slot, skill in zip(*(c.to_pylist() for c in history.columns)):
        if mid in wanted:
            skills_by_match[mid][(mid, slot)] = skill
    del history

    kits, stores = {}, {}
    for patch in sorted({m["patch"] for m in matches if m["match_id"] in wanted}):
        kits[patch] = load_kit_catalog(ddragon, patch)
        stores[patch] = orjson.loads(
            (resolve_ddragon_patch_dir(ddragon, patch) / "item.json").read_bytes()
        )["data"]
    kits = Kits(kits, changes=patch_changes(ddragon, kits))

    decisions = []

    # Stream contiguous matches when the lake is large; keep in-memory grouping for small unordered fixtures.
    if pq.ParquetFile(lake / "events.parquet").metadata.num_rows > 500_000:
        wanted_pa = pa.array(sorted(wanted), type=pa.string())
        f_iter = _iter_groups(lake / "frames.parquet", FRAME_COLUMNS, wanted_pa=wanted_pa)
        e_iter = _iter_groups(
            lake / "events.parquet", EVENT_COLUMNS, wanted_pa=wanted_pa, filter_events=True
        )
        f_next = next(f_iter, None)
        e_next = next(e_iter, None)

        def iter_chunks(chunk_size=256):
            nonlocal f_next, e_next
            chunk = []
            for m in matches:
                mid = m["match_id"]
                if mid not in wanted:
                    continue
                mf = []
                if f_next is not None and f_next[0] == mid:
                    mf = f_next[1]
                    f_next = next(f_iter, None)
                me = []
                if e_next is not None and e_next[0] == mid:
                    me = e_next[1]
                    e_next = next(e_iter, None)
                # Only wanted groups reach us. A group left behind can never be consumed.
                for name, group in (("frames", f_next), ("events", e_next)):
                    if group is not None and position[group[0]] <= position[mid]:
                        raise ValueError(f"{name} out of match order at {group[0]}")
                chunk.append(
                    (
                        m,
                        mf,
                        me,
                        skills_by_match.pop(mid, {}),
                        oof_rows.pop(mid, []) if oof_c2 else [],
                    )
                )
                if len(chunk) >= chunk_size:
                    yield chunk
                    chunk = []
            if chunk:
                yield chunk

        _EXTRACT_CTX = (ddragon, kits, stores)
        try:
            n_workers = workers or min(8, os.cpu_count() or 1)
            if n_workers > 1:
                with ProcessPoolExecutor(max_workers=n_workers) as pool:
                    results = _bounded_map(pool, _extract_chunk_worker, iter_chunks(256), 2 * n_workers)
                    for idx, batch_out in enumerate(results, 1):
                        decisions.extend(batch_out)
                        if idx % 40 == 0:
                            print(f"[c3] extracted {idx * 256} matches -> {len(decisions)} decisions", flush=True)
            else:
                for chunk in iter_chunks(256):
                    decisions.extend(_extract_chunk_worker(chunk))
        finally:
            _EXTRACT_CTX = None
        return decisions, kits

    frames = defaultdict(list)
    for mid, grp in _iter_groups(lake / "frames.parquet", FRAME_COLUMNS):
        if mid in wanted:
            frames[mid].extend(grp)
    events = defaultdict(list)
    for mid, grp in _iter_groups(lake / "events.parquet", EVENT_COLUMNS, filter_events=True):
        if mid in wanted:
            events[mid].extend(grp)
    _EXTRACT_CTX = (ddragon, kits, stores)
    for m in matches:
        mid = m["match_id"]
        if mid not in wanted:
            continue
        decisions.extend(
            _extract_chunk_worker(
                [(m, frames[mid], events[mid], skills_by_match.get(mid, {}), oof_rows.get(mid, []) if oof_c2 else [])]
            )
        )
    _EXTRACT_CTX = None
    return decisions, kits
