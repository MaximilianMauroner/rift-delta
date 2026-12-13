import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import onnxruntime as ort
import torch
from scipy.optimize import minimize
from scipy.special import expit

from rift_ml.contracts.manifest import verify_manifest, write_manifest

from .features import FIELDS, mask_history, swap, tree_features


def basis(minute, bounds):
    side, slope = [(np.clip(minute, 0, limit) - 15) / 10 for limit in bounds]
    return np.stack([np.ones_like(side), side], -1), np.stack([slope**i for i in range(4)], -1)


def calibrate(z, minute, y):
    values, counts = np.unique(np.floor(minute), return_counts=True)
    bounds = [float(values[counts >= min(n, counts.max() / 2)].max()) for n in (400, 50)]
    side, slope = basis(minute, bounds)
    design = np.column_stack([side, slope * z[:, None]])

    def objective(w):
        logits = design @ w
        penalty = w.copy()
        penalty[0] = 0
        return (np.logaddexp(0, logits) - y * logits).sum() + penalty @ penalty / 2, design.T @ (
            expit(logits) - y
        ) + penalty

    fit = minimize(objective, np.zeros(6), jac=True, method="L-BFGS-B")
    if not fit.success:
        raise ValueError(fit.message)
    return {"bounds": bounds, "intercept": fit.x[:2].tolist(), "slope": fit.x[2:].tolist()}


def session(path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Runtime:
    def __init__(self, neural, trees, calibrator=None):
        self.neural = neural
        self.trees = trees
        self.calibrator = calibrator

    @classmethod
    def load(cls, directory):
        root = Path(directory)
        verify_manifest(root, "c2_world")
        return cls(
            session(root / "c2_world.onnx"),
            lgb.Booster(model_file=str(root / "c2_trees.lgb")),
            json.loads((root / "calibrator.json").read_text()),
        )

    @torch.no_grad()
    def logits(self, x):
        if isinstance(self.neural, torch.nn.Module):
            return self.neural(torch.from_numpy(x)).numpy()
        return self.neural.run(None, {"players": x})[0]

    def neutral(self, x):
        pair = np.stack([x, swap(x)])
        trees = self.trees.predict(tree_features(pair), raw_score=True, num_threads=1).reshape(2, -1)
        z = self.logits(pair) + trees
        return (z[0] - z[1]) / 4

    def probability(self, x, blue=True):
        cal = self.calibrator
        side, slope = basis(x[:, 0, 0], cal["bounds"])
        return expit(
            (1 if blue else -1) * (side @ cal["intercept"]) + (slope @ cal["slope"]) * self.neutral(x)
        )

    def predict(self, features):
        x = features["players"]
        p = self.probability(x)
        return {
            "champion_only": self.probability(mask_history(x[:1], np.zeros(10))),
            "with_history": p[:1],
            "timeline": p[1:],
        }

    def export(self, directory, example, metadata):
        root = Path(directory)
        root.mkdir(exist_ok=True, parents=True)
        path = root / "c2_world.onnx"
        torch.onnx.export(
            self.neural,
            torch.from_numpy(example[None]),
            path,
            input_names=["players"],
            output_names=["logits"],
            dynamic_axes={k: {0: "matches", 1: "time"} for k in ("players", "logits")},
            opset_version=18,
            dynamo=False,
        )
        self.trees.save_model(str(root / "c2_trees.lgb"))
        (root / "calibrator.json").write_text(json.dumps(self.calibrator))
        (root / "metadata.json").write_text(json.dumps(dict(metadata, fields=FIELDS)))
        write_manifest(root, "c2_world")
        restored = Runtime.load(root)
        pair = np.stack([example, swap(example)])
        np.testing.assert_allclose(self.logits(pair), restored.logits(pair), atol=1e-4, rtol=0)
        np.testing.assert_allclose(
            self.probability(example), restored.probability(example), atol=1e-4, rtol=0
        )
        return restored
