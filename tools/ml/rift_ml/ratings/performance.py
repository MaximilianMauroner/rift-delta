"""Conditional medians with held-out residual percentiles, independent of outcome."""

import json
import os
from pathlib import Path

import lightgbm as lgb
import numpy as np

from ..contracts.manifest import verify_manifest, write_manifest

COVARIATES = ("champion", "role", "patch", "rank", "matchup", "pregame_prob")
PILLARS = {
    "Laning": "lane_gold_diff",
    "Economy": "gold_per_minute",
    "Combat": "kill_participation",
    "Vision": "wards_per_minute",
    "Objectives": "objective_participation",
}


def _threads():
    raw = os.getenv("RIFT_ML_THREADS", "").strip()
    if raw:
        return max(1, int(raw))
    return min(4, os.cpu_count() or 1)


def features(rows):
    return np.array([[r[k] for k in COVARIATES] for r in rows], dtype=float)


def percentile(grid, value):
    lo, hi = np.searchsorted(grid, value, "left"), np.searchsorted(grid, value, "right")
    return float(np.clip((lo + hi - 1) / 2, 0, 100))


class Ratings:
    def __init__(self, models, grids, impact_grid):
        self.models, self.grids, self.impact_grid = models, grids, impact_grid

    @classmethod
    def fit_arrays(cls, x_train, y_train, x_cal, y_cal, impact_samples):
        from concurrent.futures import ThreadPoolExecutor

        models, grids = {}, {}
        threads = _threads()
        x = np.asarray(x_train, dtype=float)
        xc = np.asarray(x_cal, dtype=float)
        metrics = list(PILLARS.values())
        base_data = lgb.Dataset(
            x,
            feature_name=list(COVARIATES),
            label=np.asarray(y_train[metrics[0]], dtype=float),
            categorical_feature=[0, 1, 2, 4],
            free_raw_data=False,
        ).construct()
        n_par = min(len(metrics), threads) if len(x) >= 10_000 and threads >= 2 else 1
        per_threads = max(1, threads // n_par)

        def _fit_one(metric):
            data = (
                base_data
                if metric == metrics[0]
                else lgb.Dataset(
                    x,
                    feature_name=list(COVARIATES),
                    label=np.asarray(y_train[metric], dtype=float),
                    categorical_feature=[0, 1, 2, 4],
                    reference=base_data,
                    free_raw_data=False,
                )
            )
            model = lgb.train(
                dict(
                    objective="quantile",
                    alpha=0.5,
                    num_leaves=12,
                    verbosity=-1,
                    num_threads=per_threads,
                    force_col_wise=True,
                ),
                data,
                num_boost_round=32,
            )
            residual = np.asarray(y_cal[metric], dtype=float) - model.predict(xc, num_threads=per_threads)
            local_grids = {}
            for role in range(5):
                peer = residual[xc[:, 1] == role]
                if not len(peer):
                    raise ValueError("Missing role calibration")
                local_grids[f"{role}/{metric}"] = [len(peer), np.percentile(peer, range(101)).tolist()]
            return metric, model, local_grids

        if n_par > 1:
            with ThreadPoolExecutor(max_workers=n_par) as pool:
                results = list(pool.map(_fit_one, metrics))
        else:
            results = [_fit_one(m) for m in metrics]
        for metric, model, local_grids in results:
            models[metric] = model
            grids.update(local_grids)
        return cls(models, grids, np.percentile(impact_samples, range(101)).tolist())

    @classmethod
    def fit(cls, training, calibration, impact_samples):
        return cls.fit_arrays(
            features(training),
            {m: [r[m] for r in training] for m in PILLARS.values()},
            features(calibration),
            {m: [r[m] for r in calibration] for m in PILLARS.values()},
            impact_samples,
        )

    def performance(self, row):
        pillars = {}
        for pillar, metric in PILLARS.items():
            n, grid = self.grids[f"{row['role']}/{metric}"]
            median = self.models[metric].predict(features([row]), num_threads=1)[0]
            pillars[pillar] = dict(
                score=percentile(grid, row[metric] - median),
                evidence=f"{metric.replace('_', ' ')} {row[metric]:.2f} vs conditional median {median:.2f}",
            )
        return dict(
            score=sum(p["score"] for p in pillars.values()) / len(pillars),
            peerGames=n,
            fallbackRate=0,
            pillars=pillars,
        )

    def performance_batch(self, rows):
        """Vectorized equivalent of `[self.performance(r) for r in rows]`."""
        if not rows:
            return []
        threads = _threads()
        x = features(rows)
        roles = np.asarray([r["role"] for r in rows], dtype=np.int64)
        medians = {
            metric: self.models[metric].predict(x, num_threads=threads)
            for metric in PILLARS.values()
        }
        grid_arrays = {
            (role, metric): (
                self.grids[f"{role}/{metric}"][0],
                np.asarray(self.grids[f"{role}/{metric}"][1], dtype=np.float64),
            )
            for role in range(5)
            for metric in PILLARS.values()
        }
        if np.any((roles < 0) | (roles >= 5)):
            bad = int(roles[(roles < 0) | (roles >= 5)][0])
            raise KeyError(f"{bad}/{next(iter(PILLARS.values()))}")
        scores = {}
        peer_games = np.empty(len(rows), dtype=np.int64)
        for pillar, metric in PILLARS.items():
            actual = np.asarray([r[metric] for r in rows], dtype=np.float64)
            diff = actual - medians[metric]
            p_scores = np.empty(len(rows), dtype=np.float64)
            for role in range(5):
                mask = roles == role
                if not mask.any():
                    continue
                n, grid = grid_arrays[(role, metric)]
                lo = np.searchsorted(grid, diff[mask], "left")
                hi = np.searchsorted(grid, diff[mask], "right")
                p_scores[mask] = np.clip((lo + hi - 1) / 2.0, 0.0, 100.0)
                peer_games[mask] = n
            scores[pillar] = (p_scores, actual, medians[metric])
        pillar_items = list(PILLARS.items())
        n_pillars = len(pillar_items)
        out = []
        for i in range(len(rows)):
            pillars = {}
            total = 0.0
            for pillar, metric in pillar_items:
                sc_arr, act_arr, med_arr = scores[pillar]
                sc = float(sc_arr[i])
                total += sc
                pillars[pillar] = dict(
                    score=sc,
                    evidence=f"{metric.replace('_', ' ')} {act_arr[i]:.2f} vs conditional median {med_arr[i]:.2f}",
                )
            out.append(
                dict(
                    score=total / n_pillars,
                    peerGames=int(peer_games[i]),
                    fallbackRate=0,
                    pillars=pillars,
                )
            )
        return out

    def export(self, directory, replays=None):
        root = Path(directory)
        root.mkdir(parents=True, exist_ok=True)
        for metric, model in self.models.items():
            model.save_model(root / f"{metric}.lgb")
        (root / "grids.json").write_text(
            json.dumps(dict(grids=self.grids, impact_grid=self.impact_grid), allow_nan=False)
        )
        if replays is not None:
            (root / "replays.json").write_text(json.dumps(replays, allow_nan=False))
        write_manifest(root, "c5_ratings")

    @classmethod
    def load(cls, root):
        verify_manifest(root, "c5_ratings")
        models = {
            metric: lgb.Booster(model_file=str(Path(root) / f"{metric}.lgb"))
            for metric in PILLARS.values()
        }
        return cls(models, **json.loads((Path(root) / "grids.json").read_text()))
