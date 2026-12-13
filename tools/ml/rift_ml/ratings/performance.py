"""Conditional medians with held-out residual percentiles, independent of outcome."""

import json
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


def features(rows):
    return np.array([[r[k] for k in COVARIATES] for r in rows], dtype=float)


def percentile(grid, value):
    lo, hi = np.searchsorted(grid, value, "left"), np.searchsorted(grid, value, "right")
    return float(np.clip((lo + hi - 1) / 2, 0, 100))


class Ratings:
    def __init__(self, models, grids, impact_grid):
        self.models, self.grids, self.impact_grid = models, grids, impact_grid

    @classmethod
    def fit(cls, training, calibration, impact_samples):
        models, grids = {}, {}
        x, xc = features(training), features(calibration)
        for metric in PILLARS.values():
            data = lgb.Dataset(
                x,
                feature_name=list(COVARIATES),
                label=[r[metric] for r in training],
                categorical_feature=[0, 1, 2, 4],
            )
            model = lgb.train(
                dict(objective="quantile", alpha=0.5, num_leaves=12, verbosity=-1, num_threads=1),
                data,
                num_boost_round=32,
            )
            models[metric] = model
            residual = np.array([r[metric] for r in calibration]) - model.predict(xc, num_threads=1)
            for role in range(5):
                peer = residual[xc[:, 1] == role]
                if not len(peer):
                    raise ValueError("Missing role calibration")
                grids[f"{role}/{metric}"] = [len(peer), np.percentile(peer, range(101)).tolist()]
        return cls(models, grids, np.percentile(impact_samples, range(101)).tolist())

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
