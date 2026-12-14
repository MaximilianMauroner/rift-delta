"""One row layout for streamed snapshots, Parquet replay and interventions."""

from bisect import bisect_left
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from itertools import permutations
import multiprocessing
import os

import numpy as np
import pyarrow.parquet as pq

from rift_ml.contracts.soloq_schema import (
    CHAMPION_STATS,
    FRAME_STATS,
    OBJECTIVES,
    ROLES,
)
from rift_ml import native
from rift_ml.lake.history import RESIDUALS

PLAYER = [*FRAME_STATS, "living", "respawn_s", "has_baron", "has_elder", *CHAMPION_STATS]
TEAM = [
    *(f"turret{i}" for i in range(3)),
    *(f"inhibitor{i}" for i in range(3)),
    *OBJECTIVES,
    "baron_buff_s",
    "elder_buff_s",
]
FIELDS = ["minute", "in_game", "champion", *(f"item{i}" for i in range(6)), *ROLES, *PLAYER, *TEAM]
HISTORY = len(FIELDS)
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


def history_vector(row, start):
    games = row["games"]
    ranked = row["pregame_rank_observed"]
    if (games and not row["last_end_ms"] < start) or (ranked and not row["rank_as_of_ms"] < start):
        raise ValueError("Future history")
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


def fit_role_prior(games):
    """Accumulate soft votes per training pick with known pregame role history.

    Votes are summed per champion and UTC day of lobby creation, then stored cumulatively.
    A lobby created on day D reads only days strictly before D, so same-day picks never count.
    """
    daily = defaultdict(dict)
    for game in sorted(games, key=lambda g: g.match["creation_ms"]):
        day = int(game.match["creation_ms"]) // ROLE_PRIOR_BUCKET_MS
        for c, shares in zip(game.match["champions"], game.x[0, :, SHARES]):
            if shares.any():
                days = daily[str(int(c))]
                days[day] = days.get(day, 0) + shares.astype(np.float64)
    champions = {}
    for c in sorted(daily, key=int):
        days = sorted(daily[c])
        totals = np.cumsum([daily[c][d] for d in days], axis=0)
        champions[c] = {
            "days": days,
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
        # Legacy checkpoints: one cumulative vector per training pick, strictly earlier picks only.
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


NON_STAT_PLAYER = tuple(k for k in PLAYER if k not in CHAMPION_STATS)
OBJECTIVE_COUNT_KEYS = tuple(k + "_count" for k in OBJECTIVES)
IDX_TOTAL_GOLD = INDEX["total_gold"]
IDX_TURRET0 = INDEX["turret0"]
INV_SCALE = (1.0 / SCALE).astype(np.float32)


def _encode_fast(match, frames, history, data, patch_map, champ_map, items, champ_avail, prior=None):
    p = patch_map[match["patch"]]
    x = np.zeros((1 + len(frames), 10, len(FIELDS)), np.float32)
    n_champs = len(data["champions_ids"])
    n_items = len(items)
    max_item = n_items - 1
    p_champ_base = p * n_champs
    p_item_base = p * n_items
    for s, c in enumerate(match["champions"]):
        i = champ_map.get(c)
        if i is None or not champ_avail[p, i]:
            raise ValueError("Champion absent on patch")
        x[:, s, 2] = p_champ_base + i
    for row in history:
        x[:, row["player_slot"], HISTORY:] = history_vector(row, match["creation_ms"])
    for t, f in enumerate(frames, 1):
        a = x[t]
        a[:, 0] = f["timestamp_ms"] / 60000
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
        for side in range(2):
            a[5 * side : 5 * side + 5, IDX_TURRET0:HISTORY] = [
                *turrets[side],
                *(v / 300 for v in inhibs[side]),
                *(obj[side] for obj in objs),
                baron_s[side] / 180,
                elder_s[side] / 150,
            ]
    game = Game(match, [f["frame_idx"] for f in frames], x)
    assign_roles(game, prior or {})
    return game


def encode(match, frames, history, data, prior=None):
    patch_map = {p: i for i, p in enumerate(data["patches"].tolist())}
    champ_map = {int(c): i for i, c in enumerate(data["champions_ids"].tolist())}
    champ_avail = data["champions_raw"].any(-1)
    return _encode_fast(
        match, frames, history, data, patch_map, champ_map, data["items_ids"], champ_avail, prior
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
    )


def _encode_chunk(chunk):
    data, patch_map, champ_map, items, champ_avail = _ENCODE_STATE
    return [
        _encode_fast(match, frames, hist, data, patch_map, champ_map, items, champ_avail)
        for match, frames, hist in chunk
    ]


def read_games(lake, data):
    """Encode every lake match with frames, sorted by creation_ms.

    Uses `rift-ml-encode` when built (unless RIFT_ML_NATIVE=0), else the columnar NumPy
    reader. RIFT_ML_READ_GAMES=legacy|columnar|native forces one back end.
    """
    from . import games_io

    mode = os.getenv("RIFT_ML_READ_GAMES", "auto")
    if mode == "legacy":
        return _read_games_legacy(lake, data)
    if mode == "columnar":
        return games_io.read_games_columnar(lake, data)
    binary = native.binary("ml-encode")
    if binary is not None:
        return games_io.read_games_native(lake, data, binary=binary)
    if mode == "native":
        raise FileNotFoundError("rift-ml-encode is not built")
    return games_io.read_games_columnar(lake, data)


def load_games(directory, mmap=True):
    """Games from a `rift-ml-encode` output directory (games_x.f32 + games_index.parquet)."""
    from . import games_io

    return games_io.load_games(directory, mmap=mmap)


def _read_games_legacy(lake, data):
    matches = pq.read_table(
        lake / "matches.parquet",
        columns=["match_id", "creation_ms", "end_ms", "patch", "blue_win", "champions"],
    ).to_pylist()
    history = defaultdict(list)
    for row in pq.read_table(lake / "history.parquet").to_pylist():
        history[row["match_id"]].append(row)
    by_id = {m["match_id"]: m for m in matches}
    pf = pq.ParquetFile(lake / "frames.parquet")
    n_workers = min(8, os.cpu_count() or 1) if pf.metadata.num_rows > 50_000 else 1

    def iter_chunks(chunk_matches=512):
        chunk = []
        frames = []
        for batch in pf.iter_batches(batch_size=4096):
            for f in batch.to_pylist():
                if f["is_terminal_partial"]:
                    continue
                if frames and frames[0]["match_id"] != f["match_id"]:
                    mid = frames[0]["match_id"]
                    chunk.append((by_id[mid], frames, history.pop(mid, [])))
                    frames = []
                    if len(chunk) >= chunk_matches:
                        yield chunk
                        chunk = []
                if frames and f["frame_idx"] <= frames[-1]["frame_idx"]:
                    raise ValueError("Unordered frames")
                frames.append(f)
        if frames:
            mid = frames[0]["match_id"]
            chunk.append((by_id[mid], frames, history.pop(mid, [])))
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
    return sorted(games, key=lambda g: g.match["creation_ms"])


def mask_history(x, known):
    a = x.copy()
    a[..., HISTORY:] *= np.asarray(known, bool).reshape(10, 1)
    # A missing teammate can change all five assignments.
    for start in (0, 5):
        if not np.all(known[start : start + 5]):
            a[..., start : start + 5, ROLE_COLUMNS] = 0
    return a


def sample_mask(rng):
    masks = [np.zeros(10), np.arange(10) // 5 == rng.integers(2), rng.random(10) < 0.5, np.ones(10)]
    return masks[rng.integers(4)]


def swap(x):
    return np.roll(x, 5, axis=-2)


def tree_features(x):
    a = x.reshape(-1, 10, x.shape[-1])
    teams = a[:, :, INDEX["total_gold"] :].reshape(len(a), 2, 5, -1).sum(2)
    return np.column_stack((a.reshape(len(a), -1), teams[:, 0] - teams[:, 1]))
