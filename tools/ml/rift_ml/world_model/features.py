"""One row layout for streamed snapshots, Parquet replay and interventions."""

import logging
import multiprocessing
import os
from bisect import bisect_left
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from itertools import permutations
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.dataset as ds
import pyarrow.parquet as pq

from rift_ml import native
from rift_ml.contracts.soloq_schema import (
    CHAMPION_STATS,
    FRAME_STATS,
    OBJECTIVES,
    ROLES,
)
from rift_ml.lake.ddragon import ITEM_STAT_FEATURE_NAMES, UnsupportedPatch
from rift_ml.lake.history import FORM, RESIDUALS, form_rows
from rift_ml.lake.timeline import (
    DRAGON_TYPES,
    NEXUS,
    NEXUS_RESPAWN_MS,
    STRUCTURE_COLUMNS,
    STRUCTURE_EVENTS,
    STRUCTURE_SIZE,
    structure_codes,
)

PLAYER = [*FRAME_STATS, "living", "respawn_s", "has_baron", "has_elder", *CHAMPION_STATS]
TEAM = [
    *(f"turret{i}" for i in range(3)),
    *(f"inhibitor{i}" for i in range(3)),
    *OBJECTIVES,
    "baron_buff_s",
    "elder_buff_s",
]
# Frame-level map state the v0.1 layout lacked. Recency decays to zero three minutes after a take.
RECENT = ("atakhan", "dragon", "herald")
STRUCTURE = [
    "has_structure",
    *(f"plates_lost{i}" for i in range(3)),
    "nexus_lost",
    *("dragon_" + k.removesuffix("_DRAGON").lower() for k in DRAGON_TYPES),
]
EXTRA = [*(k + "_recent" for k in RECENT), *STRUCTURE, "legendaries"]
# Pure functions of one row's raw columns, rebuilt by derive() so edits to raw state propagate.
DERIVED_PLAYER = ["completed_items", "item_bp1", "item_bp2", "item_bp3", "unspent_share", "gold_share"]
DERIVED_TEAM = [
    *(f"{k}_{side}" for k in ("alive", "death_timer", "long_dead") for side in ("own", "enemy")),
    *(f"{k}_lost_{side}" for side in ("own", "enemy") for k in ("outer", "inner", "base", "nexus")),
    *(f"{k}_{side}" for k in ("inhib_down", "soul_point", "soul", "baron_active", "elder_active")
      for side in ("own", "enemy")),
    *(f"{k}_{side}" for k in ("legendaries", "unspent", "top2_share") for side in ("own", "enemy")),
    "legendary_diff",
    "gold_diff",
    "gold_ratio",
    "xp_diff",
    "cs_diff",
    "kill_diff",
    "level_diff",
    "carry_gold_diff",
    "carry_lead",
]
DERIVED = [*DERIVED_PLAYER, *DERIVED_TEAM]
FIELDS = [
    "minute",
    "in_game",
    "champion",
    *(f"item{i}" for i in range(6)),
    *ROLES,
    *PLAYER,
    *TEAM,
    *EXTRA,
    *DERIVED,
]
HISTORY = len(FIELDS)
FORM_FIELDS = [
    "has_form",
    "form_log_games_30d",
    "form_win_rate_30d",
    "form_log_champ_games_30d",
    "form_champ_win_rate_30d",
    "form_champ_played",
    "form_champ_days",
    "form_hours_since_last",
    "form_win_streak",
    "form_loss_streak",
    "form_session_losses",
    "form_residual",
    "form_rating",
    "form_log_rated",
    "mastery_form_gap",
]
FIELDS.extend(
    [
        "has_history",
        "log_games",
        "win_rate",
        "log_champion_games",
        "champion_win_rate",
        *("share_" + role for role in ROLES),
        "recent_games",
        "recent_win_rate",
        "session_games",
        "skill",
        "skill_var",
        *(k + "_residual" for k in RESIDUALS),
        "pregame_rank_observed",
        "pregame_rank_mmr",
        *FORM_FIELDS,
        "off_role",
    ]
)
INDEX = {k: i for i, k in enumerate(FIELDS)}
SCALE = np.array(
    [
        10000,
        2000,
        10000,
        18,
        200,
        10,
        10,
        15,
        15000,
        15000,
        20000,
        20000,
        5000,
        30000,
        1,
        60,
        1,
        1,
        *(
            3000 if k in ("health", "healthMax", "power", "powerMax") else 100
            for k in CHAMPION_STATS
        ),
    ],
    np.float32,
)


def form_vector(row, start, champion_win_rate):
    """FormStream features; zeros with has_form=0 without a FormStream row or a prior game.

    A player with no completed earlier match (form_last_end_ms is None, form_hours_since_last
    is -1) gets the same all-zero vector as a lake without FormStream rows, so "no previous
    game" never reads as a game that ended zero hours ago.
    """
    if any(k not in row for k in FORM):
        return [0.0] * len(FORM_FIELDS)
    last = row["form_last_end_ms"]
    if last is None:
        return [0.0] * len(FORM_FIELDS)
    if not last < start:
        raise ValueError("Future form")
    games, champ = row["form_games_30d"], row["form_champ_games_30d"]
    days, hours, streak = row["form_days_since_champ"], row["form_hours_since_last"], row["form_streak"]
    if hours < 0:
        raise ValueError("Form row has a previous game but no elapsed hours")
    rate = (row["form_wins_30d"] + 5) / (games + 10)
    return [
        1.0,
        np.log1p(games),
        rate,
        np.log1p(champ),
        (row["form_champ_wins_30d"] + 5) / (champ + 10),
        float(days >= 0),
        np.log1p(max(days, 0)) / 6,
        np.log1p(hours) / 5,
        min(max(streak, 0), 10) / 5,
        min(max(-streak, 0), 10) / 5,
        min(row["form_session_losses"], 10) / 5,
        row["form_residual"],
        row["form_rating"],
        np.log1p(row["form_rated_games"]) / 5,
        champion_win_rate - rate,
    ]


def history_vector(row, start):
    games = row["games"]
    ranked = row["pregame_rank_observed"]
    if (games and not row["last_end_ms"] < start) or (ranked and not row["rank_as_of_ms"] < start):
        raise ValueError("Future history")
    champion_win_rate = (row["champ_wins"] + 5) / (10 + row["champ_games"])
    return [
        bool(games),
        np.log1p(games),
        (row["wins"] + 5) / (games + 10),
        np.log1p(row["champ_games"]),
        (row["champ_wins"] + 5) / (10 + row["champ_games"]),
        *(v / max(1, games) for v in row["role_counts"]),
        row["recent_games"] / 20,
        (row["recent_wins"] + 5) / (10 + row["recent_games"]),
        row["session_games"] / 10,
        row["skill"],
        row["skill_var"] if games else 0,
        *(row[k + "_residual"] for k in RESIDUALS),
        ranked,
        row["pregame_rank_mmr"] / 3000 if ranked else 0,
        *form_vector(row, start, champion_win_rate),
        0.0,  # off_role, set by derive()
    ]


@dataclass
class Game:
    match: dict
    frame_idx: list
    x: np.ndarray

    @property
    def y(self):
        return float(self.match["blue_win"])


ASSIGNMENTS = np.array(list(permutations(range(5))))
ROLE_COLUMNS = slice(9, 14)
SHARES = slice(INDEX["share_" + ROLES[0]], INDEX["share_" + ROLES[-1]] + 1)


ROLE_PRIOR_FORMAT = "role-prior-utc-day-v1"
ROLE_PRIOR_BUCKET_MS = 86_400_000
ROLE_PRIOR_DECIMALS = 4


def fit_role_prior(games, *, votes=None):
    """Accumulate soft votes per training pick with known pregame role history.

    Votes are summed per champion and UTC day of lobby creation, then stored cumulatively.
    A lobby created on day D reads only days strictly before D, so same-day picks never count.
    """
    n = len(games)
    if not n:
        return {
            "format": ROLE_PRIOR_FORMAT,
            "bucket_ms": ROLE_PRIOR_BUCKET_MS,
            "roles": list(ROLES),
            "champions": {},
        }
    if votes is None:
        share_arr = np.asarray([g.x[0, :, SHARES] for g in games], dtype=np.float64)
    else:
        share_arr = np.asarray(votes, dtype=np.float64)
    n_slots = share_arr.shape[1]
    champs = np.asarray([g.match["champions"] for g in games], dtype=np.int64)
    days = (
        np.fromiter((int(g.match["creation_ms"]) for g in games), dtype=np.int64, count=n)
        // ROLE_PRIOR_BUCKET_MS
    )

    flat_shares = share_arr.reshape(-1, share_arr.shape[-1])
    flat_champs = champs.reshape(-1)
    flat_days = np.repeat(days, n_slots)

    nonzero = np.any(flat_shares != 0, axis=1)
    if not nonzero.any():
        return {
            "format": ROLE_PRIOR_FORMAT,
            "bucket_ms": ROLE_PRIOR_BUCKET_MS,
            "roles": list(ROLES),
            "champions": {},
        }
    flat_shares = flat_shares[nonzero]
    flat_champs = flat_champs[nonzero]
    flat_days = flat_days[nonzero]

    order = np.lexsort((flat_days, flat_champs))
    sc = flat_champs[order]
    sd = flat_days[order]
    ss = flat_shares[order]

    cd_change = np.empty(len(sc), dtype=bool)
    cd_change[0] = True
    cd_change[1:] = (sc[1:] != sc[:-1]) | (sd[1:] != sd[:-1])
    cd_starts = np.flatnonzero(cd_change)
    u_champs = sc[cd_starts]
    u_days = sd[cd_starts]
    daily_sums = np.add.reduceat(ss, cd_starts, axis=0)

    c_change = np.empty(len(u_champs), dtype=bool)
    c_change[0] = True
    c_change[1:] = u_champs[1:] != u_champs[:-1]
    c_starts = np.flatnonzero(c_change)
    c_stops = np.r_[c_starts[1:], len(u_champs)]

    champions = {}
    for lo, hi in zip(c_starts, c_stops):
        cid = str(int(u_champs[lo]))
        totals = np.cumsum(daily_sums[lo:hi], axis=0)
        champions[cid] = {
            "days": u_days[lo:hi].tolist(),
            "counts": np.round(totals, ROLE_PRIOR_DECIMALS).tolist(),
        }
    return {
        "format": ROLE_PRIOR_FORMAT,
        "bucket_ms": ROLE_PRIOR_BUCKET_MS,
        "roles": list(ROLES),
        "champions": champions,
    }


def role_prior_counts(prior, champion, creation_ms):
    """Cumulative votes visible to a lobby, or None. Reads the daily and legacy per-pick formats."""
    if "format" not in prior:
        series = prior.get(str(champion), [])
        j = bisect_left(series, [creation_ms])
        return series[j - 1][1] if j else None
    if prior["format"] != ROLE_PRIOR_FORMAT or list(prior["roles"]) != list(ROLES):
        raise ValueError("Unsupported role prior format")
    entry = prior["champions"].get(str(int(champion)))
    if entry is None:
        return None
    j = bisect_left(entry["days"], int(creation_ms) // prior["bucket_ms"])
    return entry["counts"][j - 1] if j else None


def role_prior_champions(prior):
    return len(prior["champions"]) if "format" in prior else len(prior)


def assign_roles(game, prior):
    # At historical replay time even training picks must precede this lobby.
    scores = game.x[0, :, SHARES].copy() * 5 + 0.5
    for i, c in enumerate(game.match["champions"]):
        counts = role_prior_counts(prior, c, game.match["creation_ms"])
        if counts is not None:
            scores[i] *= np.asarray(counts) + 0.5
    for start in (0, 5):
        logp = np.log(scores[start : start + 5])
        best = ASSIGNMENTS[logp[np.arange(5), ASSIGNMENTS].sum(1).argmax()]
        game.x[:, start : start + 5, ROLE_COLUMNS] = np.eye(5)[best]
    set_off_role(game.x)


NON_STAT_PLAYER = tuple(k for k in PLAYER if k not in CHAMPION_STATS)
OBJECTIVE_COUNT_KEYS = tuple(k + "_count" for k in OBJECTIVES)
IDX_TOTAL_GOLD = INDEX["total_gold"]
IDX_TURRET0 = INDEX["turret0"]
IDX_EXTRA = INDEX[EXTRA[0]]
IDX_STRUCTURE = INDEX["has_structure"]
IDX_LEGENDARIES = INDEX["legendaries"]
IDX_DERIVED = INDEX[DERIVED[0]]
INV_SCALE = (1.0 / SCALE).astype(np.float32)
LEGENDARY = ITEM_STAT_FEATURE_NAMES.index("tier_legendary")
RECENT_MS = 180000


def legendary_lookup(data):
    """Flat C2 item index -> completed legendary flag."""
    flags = data["items_raw"][..., LEGENDARY] > 0
    flags[:, 0] = False
    return flags.reshape(-1).astype(np.float32)


def structure_values(counts, side):
    """has_structure, own plates lost per lane, own nexus turrets down and own dragons by element."""
    if counts is None:
        return [0.0] * len(STRUCTURE)
    n = len(DRAGON_TYPES)
    return [
        1.0,
        *(counts[3 * side + lane] / 10 for lane in range(3)),
        counts[6 + side] / 2,
        *(counts[8 + n * side + k] for k in range(n)),
    ]


def patch_index(patch_map, patch):
    """C1 patch index; a patch outside the C1 catalog is UnsupportedPatch, not a bare KeyError."""
    p = patch_map.get(patch)
    if p is None:
        raise UnsupportedPatch(
            f"{patch} is not a C1 patch ({', '.join(sorted(patch_map)) or 'none'}); retrain C1/C2"
        )
    return p


class Games(list):
    """`read_games` result. skipped_patches counts timeline matches whose patch C1 lacks."""

    skipped_patches: dict = {}


def finish_games(games, skipped):
    out = Games(sorted(games, key=lambda g: g.match["creation_ms"]))
    out.skipped_patches = dict(sorted(skipped.items()))
    if skipped:
        logging.getLogger(__name__).warning(
            "read_games skipped %d matches on patches outside C1: %s",
            sum(skipped.values()),
            out.skipped_patches,
        )
    return out


def unknown_patches(lake, data):
    """{patch: timeline match count} for patches outside C1, without encoding anything."""
    known = set(data["patches"].tolist())
    ids = pq.read_table(lake / "frames.parquet", columns=["match_id"])["match_id"].unique()
    matches = pq.read_table(lake / "matches.parquet", columns=["match_id", "patch"])
    patches = matches.filter(pc.is_in(matches["match_id"], value_set=ids))["patch"].to_pylist()
    counts = defaultdict(int)
    for patch in patches:
        if patch not in known:
            counts[patch] += 1
    return dict(counts)


def _encode_fast(
    match, frames, history, data, patch_map, champ_map, items, champ_avail, prior=None, legendary=None
):
    p = patch_index(patch_map, match["patch"])
    x = np.zeros((1 + len(frames), 10, len(FIELDS)), np.float32)
    n_champs = len(data["champions_ids"])
    n_items = len(items)
    max_item = n_items - 1
    p_champ_base = p * n_champs
    p_item_base = p * n_items
    if legendary is None:
        legendary = legendary_lookup(data)
    for s, c in enumerate(match["champions"]):
        i = champ_map.get(c)
        if i is None or not champ_avail[p, i]:
            raise ValueError("Champion absent on patch")
        x[:, s, 2] = p_champ_base + i
    for row in history:
        x[:, row["player_slot"], HISTORY:] = history_vector(row, match["creation_ms"])
    for t, f in enumerate(frames, 1):
        a = x[t]
        stamp = f["timestamp_ms"]
        a[:, 0] = stamp / 60000
        a[:, 1] = 1
        raw = np.asarray(f["items"], dtype=np.int64)
        i = np.searchsorted(items, raw).clip(max=max_item)
        a[:, 3:9] = np.where((items[i] == raw) & (raw != 0), p_item_base + i, 0)
        values = [f[k] for k in NON_STAT_PLAYER]
        cstats = f["champion_stats"]
        for k in CHAMPION_STATS:
            values.append([(stats.get(k) or 0) if stats else 0 for stats in cstats])
        a[:, IDX_TOTAL_GOLD:IDX_TURRET0] = np.nan_to_num(np.asarray(values, np.float32)).T * INV_SCALE
        turrets = f["turrets_remaining"]
        inhibs = f["inhibitor_respawn_s"]
        baron_s = f["baron_buff_s"]
        elder_s = f["elder_buff_s"]
        objs = [f[k] for k in OBJECTIVE_COUNT_KEYS]
        recent = [f.get(k + "_last_ms") or [None, None] for k in RECENT]
        counts = f.get("structure")
        for side in range(2):
            a[5 * side : 5 * side + 5, IDX_TURRET0:IDX_LEGENDARIES] = [
                *turrets[side],
                *(v / 300 for v in inhibs[side]),
                *(obj[side] for obj in objs),
                baron_s[side] / 180,
                elder_s[side] / 150,
                *(
                    0.0 if last[side] is None or last[side] > stamp
                    else max(0.0, 1 - (stamp - last[side]) / RECENT_MS)
                    for last in recent
                ),
                *structure_values(counts, side),
            ]
        a[:, IDX_LEGENDARIES] = legendary[a[:, 3:9].astype(np.int64)].sum(1)
    derive(x, out=x)
    game = Game(match, [f["frame_idx"] for f in frames], x)
    assign_roles(game, prior or {})
    return game


def encode(match, frames, history, data, prior=None, events=None, form=None):
    """events adds structure counters to frames that lack them; form maps slot -> FormStream row."""
    from rift_ml.lake.timeline import attach_structure

    patch_map = {p: i for i, p in enumerate(data["patches"].tolist())}
    champ_map = {int(c): i for i, c in enumerate(data["champions_ids"].tolist())}
    champ_avail = data["champions_raw"].any(-1)
    if events is not None and frames and "structure" not in frames[0]:
        frames = attach_structure(frames, events)
    if form is not None:
        history = [dict(row, **form[row["player_slot"]]) for row in history]
    return _encode_fast(
        match, frames, history, data, patch_map, champ_map, data["items_ids"], champ_avail, prior
    )


def _side_rows(team):
    """(..., 2, k) per-side values -> own and enemy views broadcast to (..., 10, k)."""
    return np.repeat(team, 5, axis=-2), np.repeat(team[..., ::-1, :], 5, axis=-2)


def derive(x, out=None):
    """Rebuild DERIVED columns and off_role from raw columns of each row alone.

    Row-local, so it cannot move information across minutes, and it commutes with swap().
    """
    x = np.asarray(x, np.float32)
    out = x.copy() if out is None else out
    col = {k: x[..., INDEX[k]] for k in ("in_game", "total_gold", "current_gold", "living",
                                          "respawn_s", "legendaries", "has_structure", "nexus_lost",
                                          "xp", "cs", "kills", "level", "dragon", "baron_buff_s",
                                          "elder_buff_s")}
    shape = x.shape[:-1]
    sides = (*shape[:-1], 2, 5)

    def team(v, reduce=np.sum):
        return reduce(v.reshape(sides), axis=-1)

    gold = col["total_gold"] * SCALE[PLAYER.index("total_gold")]
    cash = col["current_gold"] * SCALE[PLAYER.index("current_gold")]
    team_gold = team(gold)
    top2 = np.sort(gold.reshape(sides), axis=-1)[..., -2:].sum(-1)
    legend = col["legendaries"]
    turrets = x[..., IDX_TURRET0 : IDX_TURRET0 + 3].reshape(*sides, 3)[..., 0, :]
    inhibs = x[..., IDX_TURRET0 + 3 : IDX_TURRET0 + 6].reshape(*sides, 3)[..., 0, :]
    def first(v):
        # Side-level columns repeat on every player row.
        return v.reshape(sides)[..., 0]

    dragons = first(col["dragon"])
    soul = dragons >= 4
    per_side = np.stack(
        [
            team(col["living"]) / 5,
            team(col["respawn_s"]) / 5,
            team((col["respawn_s"] * 60 > 20).astype(np.float32)) / 5,
            (turrets <= 2).sum(-1) / 3,
            (turrets <= 1).sum(-1) / 3,
            (turrets <= 0).sum(-1) / 3,
            first(col["nexus_lost"]) * first(col["has_structure"]),
            (inhibs > 0).sum(-1) / 3,
            ((dragons == 3) & ~soul[..., ::-1]).astype(np.float32),
            soul.astype(np.float32),
            (first(col["baron_buff_s"]) > 0).astype(np.float32),
            (first(col["elder_buff_s"]) > 0).astype(np.float32),
            team(legend) / 5,
            team(cash) / 5000,
            top2 / np.maximum(team_gold, 1),
        ],
        -1,
    )
    own, enemy = _side_rows(per_side)
    names = ["alive", "death_timer", "long_dead", "outer", "inner", "base", "nexus", "inhib_down",
             "soul_point", "soul", "baron_active", "elder_active", "legendaries", "unspent",
             "top2_share"]
    values = {}
    for i, k in enumerate(names):
        values[k] = (own[..., i], enemy[..., i])
    totals = np.stack(
        [team_gold / 10000, team(col["xp"]), team(col["cs"]), team(col["kills"]), team(col["level"]),
         top2 / 10000],
        -1,
    )
    t_own, t_enemy = _side_rows(totals)
    diff = t_own - t_enemy
    gold_own, gold_enemy = (v[..., 0] for v in _side_rows(team_gold[..., None]))
    gold_ratio = gold_own / np.maximum(gold_own + gold_enemy, 1)
    derived = {
        "completed_items": legend / 3,
        "item_bp1": (legend >= 1).astype(np.float32),
        "item_bp2": (legend >= 2).astype(np.float32),
        "item_bp3": (legend >= 3).astype(np.float32),
        "unspent_share": cash / np.maximum(gold, 1),
        "gold_share": gold / np.maximum(gold_own, 1),
        "legendary_diff": values["legendaries"][0] - values["legendaries"][1],
        "gold_diff": diff[..., 0],
        "gold_ratio": gold_ratio - 0.5,
        "xp_diff": diff[..., 1],
        "cs_diff": diff[..., 2],
        "kill_diff": diff[..., 3] / 5,
        "level_diff": diff[..., 4],
        "carry_gold_diff": diff[..., 5],
        "carry_lead": values["top2_share"][0] * diff[..., 0],
    }
    for k, (o, e) in values.items():
        stem = k + "_lost" if k in ("outer", "inner", "base", "nexus") else k
        derived[stem + "_own"] = o
        derived[stem + "_enemy"] = e
    live = col["in_game"]
    for k in DERIVED:
        out[..., INDEX[k]] = derived[k] * live
    set_off_role(out)
    return out


def set_off_role(x):
    """Share of earlier games outside the assigned role; zero without history or a full lineup."""
    shares = x[..., SHARES]
    assigned = x[..., ROLE_COLUMNS]
    x[..., INDEX["off_role"]] = x[..., INDEX["has_history"]] * assigned.sum(-1) * (
        1 - (shares * assigned).sum(-1)
    )


_ENCODE_STATE = None


def _init_encode_worker(data):
    global _ENCODE_STATE
    _ENCODE_STATE = (
        data,
        {p: i for i, p in enumerate(data["patches"].tolist())},
        {int(c): i for i, c in enumerate(data["champions_ids"].tolist())},
        data["items_ids"],
        data["champions_raw"].any(-1),
        legendary_lookup(data),
    )


def _encode_chunk(chunk):
    data, patch_map, champ_map, items, champ_avail, legendary = _ENCODE_STATE
    return [
        _encode_fast(
            match, frames, hist, data, patch_map, champ_map, items, champ_avail, legendary=legendary
        )
        for match, frames, hist in chunk
    ]


def write_structure(lake, path=None):
    """Compact structure.parquet sidecar (match_id, timestamp_ms, code) so bundles can skip events."""
    path = path or lake / "structure.parquet"
    timelines = read_structure(lake, sidecar=False) or {}
    ids, stamps, codes = [], [], []
    for mid, (t, c) in timelines.items():
        ids.extend([mid] * len(t))
        stamps.append(t)
        codes.append(c)
    table = pa.table(
        {
            "match_id": pa.array(ids, pa.string()),
            "timestamp_ms": pa.array(np.concatenate(stamps) if stamps else [], pa.int64()),
            "code": pa.array(np.concatenate(codes) if codes else [], pa.int8()),
        }
    )
    pq.write_table(table, path, compression="zstd")
    return path


def read_structure(lake, wanted=None, sidecar=True):
    """{match_id: (timestamps, codes)} from structure.parquet or events.parquet, else None."""
    side = lake / "structure.parquet"
    if sidecar and side.exists():
        table = pq.read_table(side)
        if wanted is not None:
            table = table.filter(pc.field("match_id").isin(sorted(wanted)))
        ids = np.asarray(table["match_id"].to_numpy(zero_copy_only=False))
        stamps = np.asarray(table["timestamp_ms"])
        codes = np.asarray(table["code"])
        out = {}
        if len(ids):
            cuts = np.flatnonzero(ids[1:] != ids[:-1]) + 1
            for lo, hi in zip(np.r_[0, cuts], np.r_[cuts, len(ids)]):
                out[ids[lo]] = (stamps[lo:hi], codes[lo:hi])
        return out
    path = lake / "events.parquet"
    if not path.exists():
        return None
    names = set(pq.read_schema(path).names)
    columns = [c for c in STRUCTURE_COLUMNS if c in names]
    expr = pc.field("event_type").isin(list(STRUCTURE_EVENTS))
    if wanted is not None:
        expr = expr & pc.field("match_id").isin(sorted(wanted))
    table = ds.dataset(path).to_table(columns=columns, filter=expr)
    for c in STRUCTURE_COLUMNS:
        if c not in names:
            table = table.append_column(c, pa.nulls(len(table)))
    return structure_codes(table)


def structure_counts(timeline, stamps):
    """Vectorized lake.timeline.structure_at for many frame timestamps."""
    times, codes = timeline
    cumulative = np.zeros((len(codes) + 1, STRUCTURE_SIZE), np.int32)
    np.add.at(cumulative[1:], (np.arange(len(codes)), codes.astype(np.int64)), 1)
    cumulative = cumulative.cumsum(0)
    stamps = np.asarray(stamps, np.int64)
    counts = cumulative[np.searchsorted(times, stamps, side="right")]
    expired = cumulative[np.searchsorted(times, stamps - NEXUS_RESPAWN_MS, side="right")]
    counts[:, NEXUS] = np.minimum(counts[:, NEXUS] - expired[:, NEXUS], 2)
    return counts


def read_form(lake, wanted=None):
    """FormStream rows replayed over every retained match, not only those with timelines."""
    table = pq.read_table(
        lake / "matches.parquet",
        columns=["match_id", "creation_ms", "end_ms", "puuids", "champions", "blue_win"],
    )
    order = np.argsort(np.asarray(table["creation_ms"]), kind="stable")
    ordered = table.take(pa.array(order))
    rows = (row for batch in ordered.to_batches(max_chunksize=4096) for row in batch.to_pylist())
    return form_rows(rows, wanted)


def has_form(history):
    """True when retained history rows already carry FormStream columns."""
    return bool(history) and all(k in row for row in history for k in FORM)


def match_form(lake, match_id):
    """FormStream rows (one per slot) for one match, replayed exactly as `read_games` does.

    Serving and replay pass these to `encode(form=...)` so a C2 trained on FormStream features
    never scores the same match with has_form=0. Raises KeyError if the match is not retained.
    """
    return read_form(Path(lake), {match_id})[match_id]


def read_games(lake, data, *, structure=True, form=True):
    """Encode every lake match with frames, sorted by creation_ms.

    Uses `rift-ml-encode` when built (unless RIFT_ML_NATIVE=0), else the columnar NumPy
    reader. RIFT_ML_READ_GAMES=legacy|columnar|native forces one back end. Lakes without
    events (structure=False) or FormStream rows (form=False) always use the legacy reader.
    """
    from . import games_io

    mode = os.getenv("RIFT_ML_READ_GAMES", "auto")
    if mode == "legacy" or not (structure and form):
        return _read_games_legacy(lake, data, structure=structure, form=form)
    if mode == "columnar":
        return games_io.read_games_columnar(lake, data)
    binary = native.binary("ml-encode")
    if binary is not None:
        skipped = unknown_patches(lake, data)
        if not skipped:
            return finish_games(games_io.read_games_native(lake, data, binary=binary), {})
        if mode == "native":
            raise UnsupportedPatch(f"rift-ml-encode cannot skip patches outside C1: {skipped}")
        # The native encoder fails on the first unknown patch; the columnar reader skips them.
        return games_io.read_games_columnar(lake, data)
    if mode == "native":
        raise FileNotFoundError("rift-ml-encode is not built")
    return games_io.read_games_columnar(lake, data)


def load_games(directory, mmap=True):
    """Games from a `rift-ml-encode` output directory (games_x.f32 + games_index.parquet)."""
    from . import games_io

    return games_io.load_games(directory, mmap=mmap)


def _read_games_legacy(lake, data, *, structure=True, form=True):
    matches = pq.read_table(
        lake / "matches.parquet",
        columns=["match_id", "creation_ms", "end_ms", "patch", "blue_win", "champions"],
    ).to_pylist()
    history = defaultdict(list)
    for row in pq.read_table(lake / "history.parquet").to_pylist():
        history[row["match_id"]].append(row)
    by_id = {m["match_id"]: m for m in matches}
    timeline_ids = set(
        pq.read_table(lake / "frames.parquet", columns=["match_id"])["match_id"].unique().to_pylist()
    )
    forms = read_form(lake, timeline_ids) if form else {}
    for mid, rows in history.items():
        if mid in forms:
            for row in rows:
                row.update(forms[mid][row["player_slot"]])
    structures = read_structure(lake, timeline_ids) if structure else None
    empty = (np.zeros(0, np.int64), np.zeros(0, np.int8))
    pf = pq.ParquetFile(lake / "frames.parquet")
    n_workers = min(8, os.cpu_count() or 1) if pf.metadata.num_rows > 50_000 else 1
    known = set(data["patches"].tolist())
    skipped = defaultdict(int)

    def item(mid, frames):
        patch = by_id[mid]["patch"]
        if patch not in known:
            skipped[patch] += 1
            history.pop(mid, None)
            return None
        if structures is not None:
            counts = structure_counts(
                structures.get(mid, empty), [f["timestamp_ms"] for f in frames]
            )
            for f, c in zip(frames, counts):
                f["structure"] = c
        return by_id[mid], frames, history.pop(mid, [])

    def iter_chunks(chunk_matches=512):
        chunk = []
        frames = []
        for batch in pf.iter_batches(batch_size=4096):
            for f in batch.to_pylist():
                if f["is_terminal_partial"]:
                    continue
                if frames and frames[0]["match_id"] != f["match_id"]:
                    if (encoded := item(frames[0]["match_id"], frames)) is not None:
                        chunk.append(encoded)
                    frames = []
                    if len(chunk) >= chunk_matches:
                        yield chunk
                        chunk = []
                if frames and f["frame_idx"] <= frames[-1]["frame_idx"]:
                    raise ValueError("Unordered frames")
                frames.append(f)
        if frames and (encoded := item(frames[0]["match_id"], frames)) is not None:
            chunk.append(encoded)
        if chunk:
            yield chunk

    games = []
    if n_workers > 1:
        with ProcessPoolExecutor(
            max_workers=n_workers,
            mp_context=multiprocessing.get_context("spawn"),
            initializer=_init_encode_worker,
            initargs=(data,),
        ) as pool:
            for encoded in pool.map(_encode_chunk, iter_chunks(256)):
                games.extend(encoded)
    else:
        _init_encode_worker(data)
        for chunk in iter_chunks(512):
            games.extend(_encode_chunk(chunk))

    if len({g.match["match_id"] for g in games}) != len(games):
        raise ValueError("Expected contiguous matches")
    return finish_games(games, skipped)


def mask_history(x, known):
    a = x.copy()
    a[..., HISTORY:] *= np.asarray(known, bool).reshape(10, 1)
    # A missing teammate can change all five assignments.
    for start in (0, 5):
        if not np.all(known[start : start + 5]):
            a[..., start : start + 5, ROLE_COLUMNS] = 0
    set_off_role(a)
    return a


STRUCTURE_COLUMNS_X = slice(IDX_STRUCTURE, IDX_STRUCTURE + len(STRUCTURE))
FORM_COLUMNS_X = slice(INDEX[FORM_FIELDS[0]], INDEX[FORM_FIELDS[-1]] + 1)
NEXUS_LOST_COLUMNS_X = (INDEX["nexus_lost_own"], INDEX["nexus_lost_enemy"])


def drop_sources(x, structure, form):
    """Train for lakes or callers without events (no structure) or without FormStream rows."""
    if not (structure or form):
        return x
    a = x.copy()
    if structure:
        a[..., STRUCTURE_COLUMNS_X] = 0
        a[..., NEXUS_LOST_COLUMNS_X[0]] = 0
        a[..., NEXUS_LOST_COLUMNS_X[1]] = 0
    if form:
        a[..., FORM_COLUMNS_X] = 0
    return a


def sample_mask(rng):
    masks = [np.zeros(10), np.arange(10) // 5 == rng.integers(2), rng.random(10) < 0.5, np.ones(10)]
    return masks[rng.integers(4)]


def swap(x):
    return np.roll(x, 5, axis=-2)


def tree_features(x, neural=None):
    """Flattened rows, blue-minus-red team sums and, for legacy residual trees, Transformer heads."""
    a = x.reshape(-1, 10, x.shape[-1])
    teams = a[:, :, INDEX["total_gold"] :].reshape(len(a), 2, 5, -1).sum(2)
    parts = [a.reshape(len(a), -1), teams[:, 0] - teams[:, 1]]
    if neural is not None:
        parts.append(np.asarray(neural, np.float32).reshape(len(a), -1))
    return np.column_stack(parts)
