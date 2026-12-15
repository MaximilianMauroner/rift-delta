"""Decision-time replay. Cash between snapshots includes only recorded deltas."""

from bisect import bisect_left
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, replace
from itertools import groupby, pairwise
from math import log
import os
from pathlib import Path

import orjson
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from rift_ml.lake.ddragon import load_kit_catalog, resolve_ddragon_patch_dir
from rift_ml.lake.timeline import Inventory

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


def _iter_groups(path, columns, *, wanted_pa=None, filter_events=False):
    """Yield (match_id, rows) for contiguous match blocks using C++ PyArrow prefiltering."""
    source = pq.ParquetFile(path)
    current = None
    group = []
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
        for row in batch.to_pylist():
            mid = row["match_id"]
            if current is not None and mid != current:
                yield current, group
                group = []
            current = mid
            group.append(row)
    if current is not None and group:
        yield current, group


_EXTRACT_CTX = None


def _extract_chunk_worker(chunk):
    ddragon, kits, stores = _EXTRACT_CTX
    out = []
    for m, mf, me, match_skills, oof_m in chunk:
        patch = m["patch"]
        series = []
        if oof_m:
            times = {f["frame_idx"]: f["timestamp_ms"] for f in mf}
            series.append((-1, oof_m[0]["with_history"]))
            for r in oof_m:
                if r["frame_idx"] in times:
                    series.append((times[r["frame_idx"]], r["probability"]))
            series.sort()
        out.extend(
            extract_match(
                m, mf, me, kits[patch], ddragon, stores[patch], match_skills, series
            )
        )
    return out


def extract(lake, ddragon, oof_c2=None):
    """C2 covers chronological held-out games only. Exclude its training period."""
    global _EXTRACT_CTX
    lake = Path(lake)
    frame_cols = [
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
    event_cols = [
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
    matches = pq.read_table(lake / "matches.parquet").to_pylist()
    match_by_id = {m["match_id"]: m for m in matches}
    oof_rows = defaultdict(list)
    if oof_c2:
        for r in pq.read_table(oof_c2).to_pylist():
            oof_rows[r["match_id"]].append(r)
        wanted = set(oof_rows)
    else:
        wanted = set(match_by_id)

    skills_by_match = defaultdict(dict)
    for r in pq.read_table(
        lake / "history.parquet", columns=["match_id", "player_slot", "skill"]
    ).to_pylist():
        mid = r["match_id"]
        if mid in wanted:
            skills_by_match[mid][(mid, r["player_slot"])] = r["skill"]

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
        f_iter = _iter_groups(lake / "frames.parquet", frame_cols, wanted_pa=wanted_pa)
        e_iter = _iter_groups(
            lake / "events.parquet", event_cols, wanted_pa=wanted_pa, filter_events=True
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
        n_workers = min(8, os.cpu_count() or 1)
        if n_workers > 1:
            with ProcessPoolExecutor(max_workers=n_workers) as pool:
                for idx, batch_out in enumerate(
                    pool.map(_extract_chunk_worker, iter_chunks(256)), 1
                ):
                    decisions.extend(batch_out)
                    if idx % 40 == 0:
                        print(f"[c3] extracted {idx * 256} matches -> {len(decisions)} decisions", flush=True)
        else:
            for chunk in iter_chunks(256):
                decisions.extend(_extract_chunk_worker(chunk))
        _EXTRACT_CTX = None
        return decisions, kits

    frames = defaultdict(list)
    for mid, grp in _iter_groups(lake / "frames.parquet", frame_cols):
        if mid in wanted:
            frames[mid].extend(grp)
    events = defaultdict(list)
    for mid, grp in _iter_groups(lake / "events.parquet", event_cols, filter_events=True):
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
