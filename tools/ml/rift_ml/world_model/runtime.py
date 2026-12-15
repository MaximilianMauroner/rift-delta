import json
import os
from pathlib import Path

import lightgbm as lgb
import numpy as np
import onnxruntime as ort
import torch
from scipy.optimize import minimize
from scipy.special import expit
from torch.nn.utils.rnn import pad_sequence

from rift_ml.contracts.manifest import verify_manifest, write_manifest

from .features import FIELDS, INDEX, derive, mask_history, swap, tree_features
from .model import OUTPUTS

VERSION = "c2-v0.2"


def basis(minute, bounds):
    side, slope = [(np.clip(minute, 0, limit) - 15) / 10 for limit in bounds]
    return np.stack([np.ones_like(side), side], -1), np.stack([slope**i for i in range(4)], -1)


def calibrate(z, minute, y):
    """Side intercept and minute-varying slope on the neutral logit z.

    The loss is the mean log loss and the ridge is divided by n, so the optimum matches the
    summed objective while L-BFGS line searches stay well scaled at millions of frames.
    """
    values, counts = np.unique(np.floor(minute), return_counts=True)
    bounds = [float(values[counts >= min(n, counts.max() / 2)].max()) for n in (400, 50)]
    side, slope = basis(minute, bounds)
    design = np.column_stack([side, slope * z[:, None]])
    n = max(len(y), 1)

    def objective(w):
        logits = design @ w
        penalty = w.copy()
        penalty[0] = 0
        loss = (np.logaddexp(0, logits) - y * logits).sum() + penalty @ penalty / 2
        return loss / n, (design.T @ (expit(logits) - y) + penalty) / n

    fit = minimize(objective, np.zeros(6), jac=True, method="L-BFGS-B")
    if not fit.success:
        raise ValueError(fit.message)
    return {"bounds": bounds, "intercept": fit.x[:2].tolist(), "slope": fit.x[2:].tolist()}


def fit_blend(parts, y, ridge=1e-3):
    """Non-negative weights of the neutral Transformer and LightGBM logits, fit on held-out games.

    parts: (n, 2) columns (neural, tree), each (blue - red) / 2. A free intercept absorbs the
    side advantage during the fit and is dropped: the calibrator owns the side intercept.
    """
    parts = np.asarray(parts, np.float64)
    y = np.asarray(y, np.float64)
    if len(parts) != len(y) or not len(y):
        raise ValueError("Blend needs held-out rows")
    design = np.column_stack([np.ones(len(y)), parts])
    n = len(y)

    def objective(w):
        logits = design @ w
        penalty = w.copy()
        penalty[0] = 0
        loss = (np.logaddexp(0, logits) - y * logits).mean() + ridge * penalty @ penalty / 2
        return loss, design.T @ (expit(logits) - y) / n + ridge * penalty

    fit = minimize(
        objective, np.array([0.0, 1.0, 1.0]), jac=True, method="L-BFGS-B",
        bounds=[(None, None), (0, None), (0, None)],
    )
    if not fit.success:
        raise ValueError(fit.message)
    return {"neural": float(fit.x[1]), "tree": float(fit.x[2])}


def tree_width(heads=False):
    """LightGBM input width: 10 player rows, blue-minus-red team sums and optionally the heads."""
    return 10 * len(FIELDS) + len(FIELDS) - INDEX["total_gold"] + (len(OUTPUTS) if heads else 0)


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
        metadata = json.loads((root / "metadata.json").read_text())
        if metadata.get("fields") != FIELDS or metadata.get("outputs") != list(OUTPUTS):
            raise ValueError(f"C2 artifact layout differs from {VERSION}; retrain c2_world")
        calibrator = json.loads((root / "calibrator.json").read_text())
        trees = lgb.Booster(model_file=str(root / "c2_trees.lgb"))
        blend = calibrator.get("blend")
        if blend is not None and not (
            set(blend) == {"neural", "tree"} and all(np.isfinite(v) for v in blend.values())
        ):
            raise ValueError("Invalid C2 blend")
        width = tree_width(heads=blend is None)
        if trees.num_feature() != width:
            raise ValueError(f"C2 trees expect {trees.num_feature()} features, layout has {width}")
        return cls(
            session(root / "c2_world.onnx"),
            trees,
            calibrator,
            metadata.get("role_prior"),
            session(root / "branches.onnx") if (root / "branches.onnx").exists() else None,
        )

    @torch.no_grad()
    def outputs(self, x, mask=None):
        """Every head, channel 0 being the win logit, for (..., time, 10, fields) inputs."""
        x = np.ascontiguousarray(x, np.float32)
        if isinstance(self.neural, torch.nn.Module):
            m = None if mask is None else torch.from_numpy(mask)
            return self.neural(torch.from_numpy(x), m).numpy()
        if mask is None:
            return self.neural.run(None, {"players": x})[0]
        if self.branches is None:
            raise ValueError("Review requires a C2 branch graph")
        return self.branches.run(None, {"players": x, "mask": mask})[0]

    def logits(self, x):
        return self.outputs(x)[..., 0]

    @property
    def blend(self):
        """{"neural": w_n, "tree": w_t} for an independent tree model, or None (legacy residual)."""
        return (self.calibrator or {}).get("blend")

    def parts(self, rows, heads, threads=1):
        """(Transformer win logit, LightGBM logit) for rows (..., 10, F) and heads (..., H).

        Blended checkpoints' trees read rows only; legacy residual trees also read the heads.
        The booster's input width tells them apart (`Runtime.load` checks it against the blend).
        """
        lead = heads.shape[:-1]
        flat = heads.reshape(-1, heads.shape[-1])
        independent = self.trees.num_feature() == tree_width(heads=False)
        features = tree_features(rows) if independent else tree_features(rows, flat)
        trees = self.trees.predict(features, raw_score=True, num_threads=threads)
        return heads[..., 0], trees.reshape(lead)

    def combine(self, neural, trees):
        blend = self.blend or {"neural": 1.0, "tree": 1.0}
        return blend["neural"] * neural + blend["tree"] * trees

    def residual(self, pair, heads):
        """Combined raw logit of both learners for the same rows."""
        return self.combine(*self.parts(pair, heads))

    def neutral(self, x):
        x = derive(x)
        pair = np.stack([x, swap(x)])
        z = self.residual(pair, self.outputs(pair))
        return (z[0] - z[1]) / 2

    def neutral_many(self, xs, device=None, batch=64):
        """Batched equivalent of [self.neutral(x) for x in xs], optionally on GPU."""
        return [self.combine(n, t) for n, t in self.neutral_parts_many(xs, device, batch)]

    @torch.no_grad()
    def neutral_parts_many(self, xs, device=None, batch=64):
        """Per match (neural, tree) side-neutral logits, each (blue view - red view) / 2."""
        if not xs:
            return []
        use_torch = isinstance(self.neural, torch.nn.Module)
        target = None
        orig_device = None
        if use_torch and device is not None:
            target = torch.device(device)
            orig_device = next(self.neural.parameters()).device
            if orig_device != target:
                self.neural.to(target)
            self.neural.eval()
        threads = os.cpu_count() or 2
        out = []
        try:
            for i in range(0, len(xs), batch):
                group = [derive(x) for x in xs[i : i + batch]]
                lengths = [len(a) for a in group]
                seqs = []
                for a in group:
                    seqs.append(a)
                    seqs.append(swap(a))
                if use_torch:
                    dev = target if target is not None else next(self.neural.parameters()).device
                    padded = pad_sequence(
                        [torch.from_numpy(np.ascontiguousarray(s, np.float32)) for s in seqs],
                        batch_first=True,
                    ).to(dev)
                    heads_pad = self.neural(padded).float().cpu().numpy()
                else:
                    max_t = max(lengths)
                    padded = np.zeros((len(seqs), max_t, *seqs[0].shape[1:]), np.float32)
                    for idx, s in enumerate(seqs):
                        padded[idx, : len(s)] = s
                    heads_pad = self.outputs(padded)
                cat_x = np.concatenate(seqs, axis=0)
                cat_heads = np.concatenate(
                    [heads_pad[idx, : len(s)] for idx, s in enumerate(seqs)], axis=0
                )
                neural, trees = self.parts(cat_x, cat_heads, threads)
                cursor = 0
                for n in lengths:
                    out.append(
                        tuple(
                            (v[cursor : cursor + n] - v[cursor + n : cursor + 2 * n]) / 2
                            for v in (neural, trees)
                        )
                    )
                    cursor += 2 * n
        finally:
            if use_torch and orig_device is not None and orig_device != target:
                self.neural.to(orig_device)
        return out

    def probability_many(self, xs, blue=True, device=None, batch=64):
        cal = self.calibrator
        sign = 1 if blue else -1
        neutrals = self.neutral_many(xs, device=device, batch=batch)
        out = []
        for x, z in zip(xs, neutrals, strict=True):
            side, slope = basis(x[:, 0, 0], cal["bounds"])
            out.append(expit(sign * (side @ cal["intercept"]) + (slope @ cal["slope"]) * z))
        return out

    def probability(self, x, blue=True):
        cal = self.calibrator
        side, slope = basis(x[:, 0, 0], cal["bounds"])
        return expit(
            (1 if blue else -1) * (side @ cal["intercept"])
            + (slope @ cal["slope"]) * self.neutral(x)
        )

    def branch_probabilities(self, base, states, prefixes):
        """Each extra state attends only to its own prefix of the observed game and itself."""
        x = derive(np.concatenate((base, states)))
        mask = np.eye(len(x), dtype=bool)
        mask[: len(base), : len(base)] = np.tri(len(base), dtype=bool)
        mask[len(base) :, : len(base)] = np.arange(len(base)) < np.asarray(prefixes)[:, None]
        pair = np.stack((x, swap(x)))
        return self.calibrated(x, pair, self.outputs(pair, mask))

    def calibrated(self, x, pair, heads):
        z = self.residual(pair, heads)
        cal = self.calibrator
        side, slope = basis(x[..., 0, 0], cal["bounds"])
        return expit(side @ cal["intercept"] + (slope @ cal["slope"]) * (z[0] - z[1]) / 2)

    def trajectories(self, paths):
        """Right padding is invisible to causal attention."""
        x = np.zeros((len(paths), max(map(len, paths)), *paths[0].shape[1:]), np.float32)
        for row, path in zip(x, paths):
            row[: len(path)] = path
        x = derive(x)
        pair = np.stack((x, swap(x)))
        heads = self.outputs(pair.reshape(-1, *x.shape[1:])).reshape(2, *x.shape[:2], -1)
        probs = self.calibrated(x, pair, heads)
        return [p[: len(path)] for p, path in zip(probs, paths)]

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
                dict(
                    metadata,
                    version=VERSION,
                    fields=FIELDS,
                    outputs=list(OUTPUTS),
                    role_prior=self.role_prior,
                )
            )
        )
        write_manifest(root, "c2_world")
        restored = Runtime.load(root)
        pair = np.stack([example, swap(example)])
        np.testing.assert_allclose(self.outputs(pair), restored.outputs(pair), atol=1e-4, rtol=0)
        np.testing.assert_allclose(
            self.probability(example), restored.probability(example), atol=1e-4, rtol=0
        )
        return restored
