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


def _ml_threads():
    raw = os.getenv("RIFT_ML_THREADS", "").strip()
    if raw:
        return max(1, int(raw))
    return os.cpu_count() or 2


def calibrate_pregame(z, y, *, prior_intercept=0.0, ridge_intercept=0.25, ridge_slope=5e-2):
    """Side intercept and non-negative logit slope fit strictly on pregame (in_game == 0) rows.

    Pregame has ~30x fewer rows than in-game frames, so the side intercept shrinks strongly toward
    `prior_intercept` (the in-game base side intercept) to avoid finite-sample calibration drift.
    """
    z = np.asarray(z, np.float64)
    y = np.asarray(y, np.float64)
    if len(y) == 0:
        return {"intercept": float(prior_intercept), "slope": 1.0}
    design = np.column_stack([np.ones(len(y)), z])
    n = len(y)
    center = np.array([float(prior_intercept), 1.0], dtype=np.float64)
    ridges = np.array([float(ridge_intercept), float(ridge_slope)], dtype=np.float64)

    def objective(w):
        logits = design @ w
        diff = w - center
        loss = (np.logaddexp(0, logits) - y * logits).mean() + 0.5 * (ridges * diff) @ diff
        grad = design.T @ (expit(logits) - y) / n + ridges * diff
        return loss, grad

    fit = minimize(
        objective,
        center.copy(),
        jac=True,
        method="L-BFGS-B",
        bounds=[(None, None), (0.05, 2.0)],
    )
    if not fit.success:
        raise ValueError(fit.message)
    return {"intercept": float(fit.x[0]), "slope": float(fit.x[1])}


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


def fit_blend(parts, y, ridge=1e-3, prior=None):
    """Non-negative weights of the neutral Transformer and LightGBM logits, fit on held-out games.

    parts: (n, 2) columns (neural, tree), each (blue - red) / 2. A free intercept absorbs the
    side advantage during the fit and is dropped: the calibrator owns the side intercept.
    When `prior` is given as (w_neural, w_tree), weights shrink toward it instead of zero.
    """
    parts = np.asarray(parts, np.float64)
    y = np.asarray(y, np.float64)
    if len(parts) != len(y) or not len(y):
        raise ValueError("Blend needs held-out rows")
    design = np.column_stack([np.ones(len(y)), parts])
    n = len(y)
    center = np.array([0.0, *(prior if prior is not None else (0.0, 0.0))], dtype=np.float64)
    start = np.array([0.0, *(prior if prior is not None else (1.0, 1.0))], dtype=np.float64)

    def objective(w):
        logits = design @ w
        diff = w - center
        diff[0] = 0.0
        loss = (np.logaddexp(0, logits) - y * logits).mean() + ridge * (diff @ diff) / 2
        return loss, design.T @ (expit(logits) - y) / n + ridge * diff

    fit = minimize(
        objective, start, jac=True, method="L-BFGS-B",
        bounds=[(None, None), (0, None), (0, None)],
    )
    if not fit.success:
        raise ValueError(fit.message)
    return {"neural": float(fit.x[1]), "tree": float(fit.x[2])}


def tree_width(heads=False):
    """LightGBM input width: 10 player rows, blue-minus-red team sums and optionally the heads."""
    return 10 * len(FIELDS) + len(FIELDS) - INDEX["total_gold"] + (len(OUTPUTS) if heads else 0)


def session(path, threads=1):
    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, int(threads))
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Runtime:
    def __init__(self, neural, trees, calibrator=None, role_prior=None, branches=None):
        self.neural = neural
        self.branches = branches
        self.trees = trees
        self.role_prior = role_prior or {}
        self.calibrator = calibrator
        self.held_out_neural = None

    @classmethod
    def load(cls, directory, *, threads=1):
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
        pregame_blend = calibrator.get("pregame_blend")
        if pregame_blend is not None and not (
            set(pregame_blend) == {"neural", "tree"}
            and all(np.isfinite(v) for v in pregame_blend.values())
        ):
            raise ValueError("Invalid C2 pregame_blend")
        pregame = calibrator.get("pregame")
        if pregame is not None and not (
            set(pregame) == {"intercept", "slope"}
            and all(np.isfinite(v) for v in pregame.values())
        ):
            raise ValueError("Invalid C2 pregame calibrator")
        width = tree_width(heads=blend is None)
        if trees.num_feature() != width:
            raise ValueError(f"C2 trees expect {trees.num_feature()} features, layout has {width}")
        return cls(
            session(root / "c2_world.onnx", threads=threads),
            trees,
            calibrator,
            metadata.get("role_prior"),
            session(root / "branches.onnx", threads=threads) if (root / "branches.onnx").exists() else None,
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

    @property
    def pregame_blend(self):
        return (self.calibrator or {}).get("pregame_blend")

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

    def combine(self, neural, trees, in_game=None):
        blend = self.blend or {"neural": 1.0, "tree": 1.0}
        pb = self.pregame_blend
        if pb is not None and in_game is not None:
            live = np.asarray(in_game) > 0.5
            w_n = np.where(live, blend["neural"], pb["neural"])
            w_t = np.where(live, blend["tree"], pb["tree"])
            return w_n * neural + w_t * trees
        return blend["neural"] * neural + blend["tree"] * trees

    def residual(self, pair, heads):
        """Combined raw logit of both learners for the same rows."""
        in_game = pair[..., 0, 1]
        return self.combine(*self.parts(pair, heads), in_game=in_game)

    def neutral(self, x):
        x = derive(x)
        pair = np.stack([x, swap(x)])
        z = self.residual(pair, self.outputs(pair))
        return (z[0] - z[1]) / 2

    def neutral_many(self, xs, device=None, batch=None, *, derived=False):
        """Batched equivalent of [self.neutral(x) for x in xs], optionally on GPU."""
        return [
            self.combine(n, t, in_game=x[:, 0, 1])
            for x, (n, t) in zip(
                xs, self.neutral_parts_many(xs, device, batch, derived=derived), strict=True
            )
        ]

    @torch.no_grad()
    def neutral_parts_many(self, xs, device=None, batch=None, *, derived=False):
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
        dev = target if target is not None else (
            next(self.neural.parameters()).device if use_torch else None
        )
        use_cuda = bool(use_torch and dev is not None and dev.type == "cuda")
        amp_dtype = (
            torch.bfloat16
            if (use_cuda and torch.cuda.get_device_capability()[0] >= 8 and torch.cuda.is_bf16_supported())
            else torch.float16
        )
        if batch is None:
            batch = 256 if use_cuda else 64
        threads = _ml_threads()
        order = np.argsort([len(x) for x in xs], kind="stable")
        out = [None] * len(xs)
        try:
            for i in range(0, len(order), batch):
                idxs = order[i : i + batch]
                group = [
                    np.asarray(xs[int(k)], np.float32) if derived else derive(xs[int(k)])
                    for k in idxs
                ]
                lengths = [len(a) for a in group]
                seqs = []
                for a in group:
                    seqs.append(a)
                    seqs.append(swap(a))
                if use_torch:
                    padded = pad_sequence(
                        [torch.from_numpy(np.ascontiguousarray(s, np.float32)) for s in seqs],
                        batch_first=True,
                    ).to(dev)
                    with torch.autocast("cuda", dtype=amp_dtype, enabled=use_cuda):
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
                for k, n in zip(idxs, lengths, strict=True):
                    out[int(k)] = tuple(
                        (v[cursor : cursor + n] - v[cursor + n : cursor + 2 * n]) / 2
                        for v in (neural, trees)
                    )
                    cursor += 2 * n
        finally:
            if use_torch and orig_device is not None and orig_device != target:
                self.neural.to(orig_device)
        return out

    def _apply_calibrator(self, minute, in_game, z, blue=True):
        cal = self.calibrator
        sign = 1 if blue else -1
        side, slope = basis(minute, cal["bounds"])
        logits = sign * (side @ cal["intercept"]) + (slope @ cal["slope"]) * z
        pg = cal.get("pregame")
        if pg is not None:
            pg_logits = sign * pg["intercept"] + pg["slope"] * z
            logits = np.where(np.asarray(in_game) > 0.5, logits, pg_logits)
        return expit(logits)

    def probability_many(self, xs, blue=True, device=None, batch=None, *, derived=False):
        neutrals = self.neutral_many(xs, device=device, batch=batch, derived=derived)
        return [
            self._apply_calibrator(x[:, 0, 0], x[:, 0, 1], z, blue=blue)
            for x, z in zip(xs, neutrals, strict=True)
        ]

    def probability(self, x, blue=True):
        return self._apply_calibrator(x[:, 0, 0], x[:, 0, 1], self.neutral(x), blue=blue)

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
        return self._apply_calibrator(x[..., 0, 0], x[..., 0, 1], (z[0] - z[1]) / 2, blue=True)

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
