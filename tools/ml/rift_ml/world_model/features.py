"""One row layout for streamed snapshots, Parquet replay and interventions."""

from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass
from itertools import permutations

import numpy as np
import pyarrow.parquet as pq

from rift_ml.contracts.soloq_schema import (
    CHAMPION_STATS,
    FRAME_STATS,
    OBJECTIVES,
    ROLES,
)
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


def fit_role_prior(games):
    """Accumulate one soft vote per training pick with known pregame role history."""
    prior = defaultdict(list)
    for game in sorted(games, key=lambda g: g.match["creation_ms"]):
        for c, shares in zip(game.match["champions"], game.x[0, :, SHARES]):
            if shares.any():
                series = prior[str(c)]
                counts = shares + (series[-1][1] if series else 0)
                series.append([game.match["creation_ms"], counts.tolist()])
    return dict(prior)


def assign_roles(game, prior):
    # At historical replay time even training picks must precede this lobby.
    scores = game.x[0, :, SHARES].copy() * 5 + 0.5
    for i, c in enumerate(game.match["champions"]):
        series = prior.get(str(c), [])
        j = bisect_left(series, [game.match["creation_ms"]])
        if j:
            scores[i] *= np.asarray(series[j - 1][1]) + 0.5
    for start in (0, 5):
        logp = np.log(scores[start : start + 5])
        best = ASSIGNMENTS[logp[np.arange(5), ASSIGNMENTS].sum(1).argmax()]
        game.x[:, start : start + 5, ROLE_COLUMNS] = np.eye(5)[best]


def encode(match, frames, history, data, prior=None):
    p = data["patches"].tolist().index(match["patch"])
    x = np.zeros((1 + len(frames), 10, len(FIELDS)), np.float32)
    ids = data["champions_ids"]
    for s, c in enumerate(match["champions"]):
        i = ids.tolist().index(c)
        if not data["champions_raw"][p, i].any():
            raise ValueError("Champion absent on patch")
        x[:, s, 2] = p * len(ids) + i
    for row in history:
        x[:, row["player_slot"], HISTORY:] = history_vector(row, match["creation_ms"])
    items = data["items_ids"]
    for t, f in enumerate(frames, 1):
        a = x[t]
        a[:, 0] = f["timestamp_ms"] / 60000
        a[:, 1] = 1
        raw = np.array(f["items"])
        i = np.searchsorted(items, raw).clip(max=len(items) - 1)
        a[:, 3:9] = np.where((items[i] == raw) & (raw != 0), p * len(items) + i, 0)
        values = [f[k] for k in PLAYER if k not in CHAMPION_STATS]
        values.extend(
            [[(stats or {}).get(k) or 0 for stats in f["champion_stats"]] for k in CHAMPION_STATS]
        )
        a[:, INDEX["total_gold"] : INDEX["turret0"]] = (
            np.nan_to_num(np.asarray(values, np.float32)).T / SCALE
        )
        for side in range(2):
            a[5 * side : 5 * side + 5, INDEX["turret0"] : HISTORY] = [
                *f["turrets_remaining"][side],
                *(v / 300 for v in f["inhibitor_respawn_s"][side]),
                *(f[k + "_count"][side] for k in OBJECTIVES),
                f["baron_buff_s"][side] / 180,
                f["elder_buff_s"][side] / 150,
            ]
    game = Game(match, [f["frame_idx"] for f in frames], x)
    assign_roles(game, prior or {})
    return game


def read_games(lake, data):
    matches = pq.read_table(
        lake / "matches.parquet",
        columns=["match_id", "creation_ms", "end_ms", "patch", "blue_win", "champions"],
    ).to_pylist()
    history = defaultdict(list)
    for row in pq.read_table(lake / "history.parquet").to_pylist():
        history[row["match_id"]].append(row)
    by_id = {m["match_id"]: m for m in matches}
    games = []
    frames = []

    def finish():
        mid = frames[0]["match_id"]
        games.append(encode(by_id[mid], frames, history[mid], data))
        frames.clear()

    for batch in pq.ParquetFile(lake / "frames.parquet").iter_batches(batch_size=512):
        for f in batch.to_pylist():
            if f["is_terminal_partial"]:
                continue
            if frames and frames[0]["match_id"] != f["match_id"]:
                finish()
            if frames and f["frame_idx"] <= frames[-1]["frame_idx"]:
                raise ValueError("Unordered frames")
            frames.append(f)
    if frames:
        finish()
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
