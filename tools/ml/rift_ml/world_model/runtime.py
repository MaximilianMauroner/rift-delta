from contextlib import contextmanager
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


def length_batches(lengths, max_frames, max_padding=0.25):
    """Group indices longest first so each padded batch holds at most max_frames rows.

    A batch also closes once padding would exceed max_padding of its real rows.
    """
    batch, longest, real = [], 0, 0
    for i in sorted(range(len(lengths)), key=lambda i: -lengths[i]):
        longest = longest or lengths[i]
        padded = longest * (len(batch) + 1)
        if batch and (padded > max_frames or padded > (1 + max_padding) * (real + lengths[i])):
            yield batch
            batch, longest, real = [], lengths[i], 0
        batch.append(i)
        real += lengths[i]
    if batch:
        yield batch


def session(path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Runtime:
    def __init__(self, neural, trees, calibrator=None, role_prior=None, branches=None):
        self.neural = neural
        self.branches = branches
        self.trees = trees
        self.role_prior = role_prior or {}
        self.calibrator = calibrator

    @classmethod
    def load(cls, directory):
        root = Path(directory)
        verify_manifest(root, "c2_world")
        return cls(
            session(root / "c2_world.onnx"),
            lgb.Booster(model_file=str(root / "c2_trees.lgb")),
            json.loads((root / "calibrator.json").read_text()),
            json.loads((root / "metadata.json").read_text()).get("role_prior"),
            session(root / "branches.onnx") if (root / "branches.onnx").exists() else None,
        )

    @torch.no_grad()
    def logits(self, x):
        if isinstance(self.neural, torch.nn.Module):
            return self.neural(torch.from_numpy(x)).numpy()
        return self.neural.run(None, {"players": x})[0]

    def neutral(self, x):
        pair = np.stack([x, swap(x)])
        trees = self.trees.predict(tree_features(pair), raw_score=True, num_threads=1).reshape(
            2, -1
        )
        z = self.logits(pair) + trees
        return (z[0] - z[1]) / 4

    def probability(self, x, blue=True):
        cal = self.calibrator
        side, slope = basis(x[:, 0, 0], cal["bounds"])
        return expit(
            (1 if blue else -1) * (side @ cal["intercept"])
            + (slope @ cal["slope"]) * self.neutral(x)
        )

    def branch_probabilities(self, base, states, prefixes):
        """Each extra state attends only to its own prefix of the observed game and itself."""
        x = np.concatenate((base, states))
        mask = np.eye(len(x), dtype=bool)
        mask[: len(base), : len(base)] = np.tri(len(base), dtype=bool)
        mask[len(base) :, : len(base)] = np.arange(len(base)) < np.asarray(prefixes)[:, None]
        pair = np.stack((x, swap(x)))
        if self.branches is not None:
            logits = self.branches.run(None, {"players": pair, "mask": mask})[0]
        elif isinstance(self.neural, torch.nn.Module):
            with torch.no_grad():
                logits = self.neural(torch.from_numpy(pair), torch.from_numpy(mask)).numpy()
        else:
            raise ValueError("Review requires a C2 branch graph")
        return self.calibrated(x, pair, logits)

    def calibrated(self, x, pair, logits):
        trees = self.trees.predict(tree_features(pair), raw_score=True, num_threads=1)
        z = logits + trees.reshape(logits.shape)
        cal = self.calibrator
        side, slope = basis(x[..., 0, 0], cal["bounds"])
        return expit(side @ cal["intercept"] + (slope @ cal["slope"]) * (z[0] - z[1]) / 4)

    def trajectories(self, paths):
        """Right padding is invisible to causal attention."""
        x = np.zeros((len(paths), max(map(len, paths)), *paths[0].shape[1:]), np.float32)
        for row, path in zip(x, paths):
            row[: len(path)] = path
        pair = np.stack((x, swap(x)))
        logits = self.logits(pair.reshape(-1, *x.shape[1:])).reshape(2, *x.shape[:2])
        probs = self.calibrated(x, pair, logits)
        return [p[: len(path)] for p, path in zip(probs, paths)]

    def predict(self, features):
        x = features["players"]
        p = self.probability(x)
        return {
            "champion_only": self.probability(mask_history(x[:1], np.zeros(10))),
            "with_history": p[:1],
            "timeline": p[1:],
        }

    @contextmanager
    def _device(self, device):
        """Run a PyTorch network on device for the duration, then restore it to the CPU."""
        if not isinstance(self.neural, torch.nn.Module):
            yield "cpu"
            return
        device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        if device == "cpu":
            yield device
            return
        self.neural.to(device)
        try:
            yield device
        finally:
            self.neural.to("cpu")

    @torch.no_grad()
    def _padded_logits(self, xs, device):
        """Logits for each sequence and its side swap. Right padding is invisible to causal attention."""
        x = np.zeros((len(xs), max(map(len, xs)), *xs[0].shape[1:]), np.float32)
        for row, a in zip(x, xs):
            row[: len(a)] = a
        pair = np.concatenate((x, swap(x)))
        if isinstance(self.neural, torch.nn.Module):
            z = self.neural(torch.from_numpy(pair).to(device)).float().cpu().numpy()
        else:
            z = self.neural.run(None, {"players": pair})[0]
        n = len(xs)
        return [np.stack((z[i, : len(a)], z[n + i, : len(a)])) for i, a in enumerate(xs)]

    def neutral_many(self, xs, max_frames=None, device=None):
        """Batched `neutral` over ragged sequences; the result order matches `xs`.

        By default CUDA batches hold 16384 padded frames and CPU batches, which are cache bound,
        1024. Without CUDA a PyTorch network runs batched on the CPU.
        """
        out = [None] * len(xs)
        with self._device(device) as target:
            max_frames = max_frames or (1024 if target == "cpu" else 16384)
            for batch in length_batches([len(a) for a in xs], max_frames):
                group = [xs[i] for i in batch]
                logits = self._padded_logits(group, target)
                pairs = [np.stack([a, swap(a)]) for a in group]
                trees = self.trees.predict(
                    np.concatenate([tree_features(p) for p in pairs]), raw_score=True, num_threads=1
                )
                start = 0
                for i, a, z in zip(batch, group, logits):
                    t = trees[start : start + 2 * len(a)].reshape(2, -1)
                    start += 2 * len(a)
                    z = z + t
                    out[i] = (z[0] - z[1]) / 4
        return out

    def probability_many(self, xs, blue=True, **batching):
        """Batched `probability`; equal to calling it once per sequence."""
        cal = self.calibrator
        result = []
        for x, neutral in zip(xs, self.neutral_many(xs, **batching), strict=True):
            side, slope = basis(x[:, 0, 0], cal["bounds"])
            result.append(
                expit(
                    (1 if blue else -1) * (side @ cal["intercept"])
                    + (slope @ cal["slope"]) * neutral
                )
            )
        return result

    def predict_many(self, xs, **batching):
        """Batched `predict` over matches given as player tensors."""
        drafts = [mask_history(x[:1], np.zeros(10)) for x in xs]
        p = self.probability_many(list(xs) + drafts, **batching)
        n = len(xs)
        return [
            {"champion_only": p[n + i], "with_history": p[i][:1], "timeline": p[i][1:]}
            for i in range(n)
        ]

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
        torch.onnx.export(
            self.neural,
            (
                torch.from_numpy(example[None]),
                torch.ones(len(example), len(example), dtype=torch.bool).tril(),
            ),
            root / "branches.onnx",
            input_names=["players", "mask"],
            output_names=["logits"],
            dynamic_axes={
                "players": {0: "matches", 1: "time"},
                "mask": {0: "time", 1: "time"},
                "logits": {0: "matches", 1: "time"},
            },
            opset_version=18,
            dynamo=False,
        )
        self.trees.save_model(str(root / "c2_trees.lgb"))
        (root / "calibrator.json").write_text(json.dumps(self.calibrator))
        (root / "metadata.json").write_text(
            json.dumps(
                dict(metadata, fields=FIELDS, role_prior=self.role_prior), separators=(",", ":")
            )
        )
        write_manifest(root, "c2_world")
        restored = Runtime.load(root)
        pair = np.stack([example, swap(example)])
        np.testing.assert_allclose(self.logits(pair), restored.logits(pair), atol=1e-4, rtol=0)
        np.testing.assert_allclose(
            self.probability(example), restored.probability(example), atol=1e-4, rtol=0
        )
        return restored
