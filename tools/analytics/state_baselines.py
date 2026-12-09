"""Published win-probability methods, reimplemented from their public descriptions for the benchmark.

  thesis-mlp   Feed-forward network on single states (Jalovaara, "Win probability estimation for
               strategic decision-making in esports", Aalto MSc thesis 2024, section 5.1). Per player:
               level, gold, kills, deaths, assists, damage dealt, damage taken and map position. Per
               team: voidgrubs, dragons, barons, turrets and inhibitors. Plus time. Rank is left out:
               the population is Master+ only. The thesis does not give the architecture, so the
               hidden layers and L2 penalty are picked on the early-stop split. The network gets the
               same rows and help as V: every fit frame plus its team-swapped copy, and the average of
               the blue view and the swapped red view at scoring. (The thesis samples one state per
               match and 5-minute interval from 350,000 matches; on 30,738 matches that rule leaves a
               tenth of V's rows and doubles the gap to V.)
  gold-table   Win rate binned by minute on team gold and XP difference, with additive objective-count
               terms fitted where gold is even, the method that public objective-value articles describe.
               Bin widths and smoothing are picked on the early-stop split.

Both predict P(blue wins) for table rows. Neither is a candidate for the published V.
"""

from __future__ import annotations

import copy
import hashlib
import json
import pickle
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

import state_frames as sf

THESIS_GRID = (
    {"hidden": (128, 64), "alpha": 1e-4},
    {"hidden": (256, 128), "alpha": 1e-4},
    {"hidden": (256, 128), "alpha": 1e-3},
)
# Each epoch covers every fit frame and its mirror (8.6 times the sampled rows), and the
# early-stop loss turns up after one to three epochs, so three stale epochs end a setting.
THESIS_MAX_EPOCHS = 30
THESIS_PATIENCE = 3
THESIS_BATCH = 512

GOLD_TABLE_GRID = (
    {"gold": 500, "xp": 1000, "smoothing": 20},
    {"gold": 1000, "xp": 1000, "smoothing": 20},
    {"gold": 1000, "xp": 2000, "smoothing": 50},
    {"gold": 1000, "xp": None, "smoothing": 20},
)
GOLD_TABLE_CLIP = 12_000
GOLD_TABLE_EVEN_GOLD = 1_000
GOLD_TABLE_LAST_MINUTE = 40
GOLD_TABLE_LATE_BINS = (45,)
GOLD_TABLE_PHASES = (15, 25, 35)
# Additive objective terms: name -> V features summed into it (all blue minus red).
GOLD_TABLE_OBJECTIVES = {
    "dragons": ("dragonKillsDiff",),
    "soul": ("soulOwner",),
    "elder": ("elderDiff",),
    "baron": ("baronDiff",),
    "herald": ("heraldDiff",),
    "voidgrubs": ("voidgrubsDiff",),
    "turrets": ("outerTurretsDiff", "innerTurretsDiff", "inhibTurretsDiff", "nexusTurretsDiff"),
    "inhibitorsDown": ("inhibsDownDiff",),
}


@dataclass
class BaselineFit:
    family: str
    config: dict
    stop_log_loss: float
    predict: object = field(repr=False)
    search: list[dict] = field(default_factory=list)


def thesis_features(table: sf.FrameTable, rows: np.ndarray) -> np.ndarray:
    out = np.empty((len(rows), sf.PLAYER_BLOCK_WIDTH + 1), dtype=np.float32)
    for start in range(0, len(rows), 200_000):
        chunk = rows[start:start + 200_000]
        out[start:start + len(chunk), :-1] = table.players[chunk]
        out[start:start + len(chunk), -1] = table.minute[chunk]
    return out


_PLAYER_WIDTH = len(sf.PER_PLAYER_FIELDS)
_TEAM_HALF = _PLAYER_WIDTH * len(sf.ROLE_ORDER)
_X, _Y = sf.PER_PLAYER_FIELDS.index("x"), sf.PER_PLAYER_FIELDS.index("y")


def swap_thesis_features(features: np.ndarray) -> np.ndarray:
    """Red-perspective copy of thesis_features rows (state-features.ts swapPerPlayer and perTeam):
    the team halves trade places, each position is mirrored, (blue, red) team pairs swap, and
    minute stays."""
    out = features.copy()
    out[:, :_TEAM_HALF], out[:, _TEAM_HALF:2 * _TEAM_HALF] = features[:, _TEAM_HALF:2 * _TEAM_HALF], features[:, :_TEAM_HALF]
    for start in range(0, 2 * _TEAM_HALF, _PLAYER_WIDTH):
        out[:, start + _X], out[:, start + _Y] = sf._mirror(out[:, start + _X], out[:, start + _Y])
    teams = slice(2 * _TEAM_HALF, sf.PLAYER_BLOCK_WIDTH)
    out[:, teams] = features[:, teams].reshape(len(features), -1, 2)[:, :, ::-1].reshape(len(features), -1)
    return out


def fit_thesis_mlp(table: sf.FrameTable, fit_rows: np.ndarray, stop_rows: np.ndarray, threads: int = 3,
                   log=print, cache_dir: Path | None = None) -> BaselineFit:
    """The thesis network, with the grid chosen on `stop_rows`. Each trained setting is saved in
    `cache_dir`, so a stopped run resumes at the next setting."""
    from sklearn.neural_network import MLPClassifier
    from threadpoolctl import threadpool_limits

    blue = thesis_features(table, fit_rows)
    x = np.concatenate([blue, swap_thesis_features(blue)])
    del blue
    y = np.concatenate([table.y[fit_rows], 1 - table.y[fit_rows]]).astype(np.int64)
    means = x.mean(axis=0, dtype=np.float64).astype(np.float32)
    stds = x.std(axis=0, dtype=np.float64).astype(np.float32)
    stds[stds < 1e-6] = 1.0
    x -= means
    x /= stds
    stop = thesis_features(table, stop_rows)
    x_stop, x_stop_swapped = (stop - means) / stds, (swap_thesis_features(stop) - means) / stds
    del stop
    y_stop = table.y[stop_rows]

    def neutral(net, blue_view: np.ndarray, red_view: np.ndarray) -> np.ndarray:
        return 0.5 * (net.predict_proba(blue_view)[:, 1] + 1.0 - net.predict_proba(red_view)[:, 1])

    def train(index: int, setting: dict) -> tuple[float, object, dict]:
        rng = np.random.default_rng((31, index))
        started = time.time()
        net = MLPClassifier(hidden_layer_sizes=setting["hidden"], alpha=setting["alpha"], batch_size=THESIS_BATCH,
                            learning_rate_init=1e-3, random_state=7)
        best_loss, best_net, stale, epochs = np.inf, None, 0, 0
        for epoch in range(THESIS_MAX_EPOCHS):
            order = rng.permutation(len(y))
            net.partial_fit(x[order], y[order], classes=np.array([0, 1]))
            del order
            loss = sf.summarize(y_stop, neutral(net, x_stop, x_stop_swapped))["logLoss"]
            epochs = epoch + 1
            log(f"thesis-mlp {setting} epoch {epochs}: early-stop log loss {loss:.5f}")
            if loss < best_loss - 1e-5:
                best_loss, best_net, stale = loss, copy.deepcopy(net), 0
            else:
                stale += 1
                if stale >= THESIS_PATIENCE:
                    break
        return float(best_loss), best_net, {**setting, "hidden": list(setting["hidden"]), "epochs": epochs,
                                            "stopLogLoss": float(best_loss), "seconds": round(time.time() - started, 1)}

    search, best = [], None
    with threadpool_limits(threads):
        for index, setting in enumerate(THESIS_GRID):
            key = hashlib.sha256(json.dumps([table.manifest["files"]["minuteFramesSha256"], setting, THESIS_MAX_EPOCHS,
                                             THESIS_PATIENCE, THESIS_BATCH], default=str).encode("utf8")
                                 + fit_rows.tobytes() + stop_rows.tobytes()).hexdigest()[:16]
            path = None if cache_dir is None else cache_dir / f"thesis-mlp-{key}.pkl"
            if path is not None and path.exists():
                with path.open("rb") as handle:
                    fitted = pickle.load(handle)
                log(f"thesis-mlp reused {fitted[2]}")
            else:
                fitted = train(index, setting)
                if path is not None:
                    with path.open("wb") as handle:
                        pickle.dump(fitted, handle)
                log(f"thesis-mlp {fitted[2]}")
            search.append(fitted[2])
            if best is None or fitted[0] < best[0]:
                best = fitted
    del x

    loss, net, row = best

    def predict(rows: np.ndarray) -> np.ndarray:
        out = np.empty(len(rows))
        with threadpool_limits(threads):
            for start in range(0, len(rows), 200_000):
                chunk = thesis_features(table, rows[start:start + 200_000])
                out[start:start + len(chunk)] = neutral(net, (chunk - means) / stds, (swap_thesis_features(chunk) - means) / stds)
        return out

    config = {"hidden": row["hidden"], "alpha": row["alpha"], "epochs": row["epochs"], "trainStates": int(len(y)),
              "trainMatches": int(len(np.unique(table.match[fit_rows]))), "inputs": sf.PLAYER_BLOCK_WIDTH + 1,
              "sampling": "every minute frame of the fit matches plus its team-swapped copy (the rows V trains on); "
                          "scored as the average of the blue view and the swapped red view"}
    return BaselineFit("thesis-mlp", config, float(loss), predict, search)


def _minute_bin(minute: np.ndarray) -> np.ndarray:
    m = np.clip(np.asarray(minute, dtype=np.int64), 0, None)
    late = GOLD_TABLE_LAST_MINUTE + np.digitize(m, GOLD_TABLE_LATE_BINS)
    return np.where(m < GOLD_TABLE_LAST_MINUTE, m, late)


def _signed_bin(value: np.ndarray, width: int | None) -> np.ndarray:
    if width is None:
        return np.zeros(len(value), dtype=np.int64)
    edge = GOLD_TABLE_CLIP // width
    return np.clip(np.rint(np.asarray(value, dtype=np.float64) / width), -edge, edge).astype(np.int64) + edge


class GoldTable:
    """Smoothed win rate per (minute, gold bin, XP bin): the cell rate shrinks toward its
    (minute, gold bin) rate, which shrinks toward 50%. Mirrored training rows make it antisymmetric."""

    def __init__(self, gold: int, xp: int | None, smoothing: float):
        self.gold, self.xp, self.smoothing = gold, xp, smoothing
        self.gold_bins = 2 * (GOLD_TABLE_CLIP // gold) + 1
        self.xp_bins = 1 if xp is None else 2 * (GOLD_TABLE_CLIP // xp) + 1
        self.minute_bins = GOLD_TABLE_LAST_MINUTE + len(GOLD_TABLE_LATE_BINS) + 1

    def keys(self, x: dict[str, np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
        minute = _minute_bin(x["minute"])
        gold = _signed_bin(x["teamGoldDiff"], self.gold)
        xp = _signed_bin(x["teamXpDiff"], self.xp)
        coarse = minute * self.gold_bins + gold
        return coarse, coarse * self.xp_bins + xp

    def fit(self, x: dict[str, np.ndarray], y: np.ndarray) -> "GoldTable":
        coarse, fine = self.keys(x)
        size = self.minute_bins * self.gold_bins
        n1 = np.bincount(coarse, minlength=size)
        w1 = np.bincount(coarse, weights=y, minlength=size)
        self.coarse_rate = (w1 + self.smoothing * 0.5) / (n1 + self.smoothing)
        n2 = np.bincount(fine, minlength=size * self.xp_bins)
        w2 = np.bincount(fine, weights=y, minlength=size * self.xp_bins)
        parent = np.repeat(self.coarse_rate, self.xp_bins)
        self.fine_rate = (w2 + self.smoothing * parent) / (n2 + self.smoothing)
        return self

    def logit(self, x: dict[str, np.ndarray]) -> np.ndarray:
        return sf.logit(self.fine_rate[self.keys(x)[1]])


GOLD_TABLE_COLUMNS = ("minute", "teamGoldDiff", "teamXpDiff", *sorted({name for names in GOLD_TABLE_OBJECTIVES.values() for name in names}))
assert all(name in sf._NEGATED_SCALARS for name in GOLD_TABLE_COLUMNS if name != "minute")


def gold_table_columns(table: sf.FrameTable, rows: np.ndarray, mirror: bool = False) -> dict[str, np.ndarray]:
    """The columns the gold table reads; with `mirror`, the rows plus their team-swapped copies
    (every column but minute is a blue-minus-red difference, so the swap negates it)."""
    out = {}
    for name in GOLD_TABLE_COLUMNS:
        values = table.x[rows, sf.FEATURE_INDEX[name]].astype(np.float64)
        out[name] = np.concatenate([values, values if name == "minute" else -values]) if mirror else values
    return out


def objective_design(x: dict[str, np.ndarray]) -> np.ndarray:
    """Objective differences, one block per game phase, so each term is additive within a phase."""
    phase = np.digitize(x["minute"], GOLD_TABLE_PHASES)
    counts = np.stack([sum(x[name] for name in names) for names in GOLD_TABLE_OBJECTIVES.values()], axis=1)
    blocks = len(GOLD_TABLE_PHASES) + 1
    design = np.zeros((len(phase), blocks * counts.shape[1]))
    for b in range(blocks):
        mask = phase == b
        design[mask, b * counts.shape[1]:(b + 1) * counts.shape[1]] = counts[mask]
    return design


def fit_gold_table(table: sf.FrameTable, fit_rows: np.ndarray, stop_rows: np.ndarray, log=print) -> BaselineFit:
    x_both = gold_table_columns(table, fit_rows, mirror=True)
    y_both = np.concatenate([table.y[fit_rows], 1 - table.y[fit_rows]]).astype(np.float64)
    even = np.abs(x_both["teamGoldDiff"]) <= GOLD_TABLE_EVEN_GOLD
    x_even = {name: values[even] for name, values in x_both.items()}
    x_stop, y_stop = gold_table_columns(table, stop_rows), table.y[stop_rows]
    search, best = [], None
    for setting in GOLD_TABLE_GRID:
        cells = GoldTable(**setting).fit(x_both, y_both)
        design = objective_design(x_even)
        beta = sf.fit_logistic(design, y_both[even], np.ones(int(even.sum())), np.full(design.shape[1], 1.0),
                               offset=cells.logit(x_even))
        loss = sf.summarize(y_stop, sf.sigmoid(cells.logit(x_stop) + objective_design(x_stop) @ beta))["logLoss"]
        row = {**setting, "stopLogLoss": float(loss)}
        search.append(row)
        log(f"gold-table {row}")
        if best is None or loss < best[0]:
            best = (loss, cells, beta, row)
    loss, cells, beta, row = best

    def predict(rows: np.ndarray) -> np.ndarray:
        x_rows = gold_table_columns(table, rows)
        return sf.sigmoid(cells.logit(x_rows) + objective_design(x_rows) @ beta)

    names = [f"{name}@{phase}" for phase in ("0-15", "15-25", "25-35", "35+") for name in GOLD_TABLE_OBJECTIVES]
    config = {**{key: row[key] for key in ("gold", "xp", "smoothing")}, "minuteBins": "each minute to 39, 40-44, 45+",
              "clip": GOLD_TABLE_CLIP, "evenGold": GOLD_TABLE_EVEN_GOLD,
              "objectiveTerms": dict(zip(names, np.round(beta, 4).tolist()))}
    return BaselineFit("gold-table", config, float(loss), predict, search)
