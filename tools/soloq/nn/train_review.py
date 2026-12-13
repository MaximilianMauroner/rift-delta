"""Fit the raw-review Transformer and tree ensemble and export a private CPU checkpoint."""

import argparse
import json
import sys
import time
from collections import Counter
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path

import lightgbm as lgb
import numpy as np
import orjson
import torch
from model import Block
from scipy import sparse
from scipy.optimize import minimize
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression
from torch import nn
from torch.nn import functional as F

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from tools.serve.raw_hybrid import (
    calibrate,
    draft_features,
    history_contrast,
    item_features,
    mirror,
    pregame,
    state_features,
)
from tools.serve.shared_entities import fit_entities


class Timeline(nn.Module):
    def __init__(self, scale):
        super().__init__()
        self.register_buffer("scale", torch.as_tensor(scale, dtype=torch.float32))
        self.proj = nn.Linear(len(scale), 32)
        self.blocks = nn.ModuleList([Block(32, 4, 0.08) for _ in range(2)])
        self.output = nn.Linear(32, 5)

    def forward(self, v5):
        h = self.proj((v5 / self.scale).clamp(-8, 8))
        t = torch.arange(h.shape[1], device=h.device)
        mask = t[:, None] >= t
        for layer in self.blocks:
            h = layer(h, mask)
        return self.output(h)


class Export(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, v5):
        return self.model(v5)[:, :, 0]


def fit_pregame(games, fit):
    champs = games["loadouts"][:, :, 0]
    n = len(champs)
    x = sparse.csr_matrix(
        (
            np.tile([1.0] * 5 + [-1.0] * 5, n),
            (np.repeat(np.arange(n), 10), champs.ravel()),
        ),
        shape=(n, int(champs.max()) + 1),
    )
    y = games["wins"]
    model = LogisticRegression(
        C=0.025, fit_intercept=False, max_iter=150, tol=1e-7
    ).fit(x[fit], y[fit])
    champion = model.coef_[0]
    base = x[fit] @ champion
    hist = history_contrast(games["history"])[fit].astype(float)
    scale = np.maximum(hist.std(0), 0.001)
    hist /= scale

    def loss(w):
        z = base + hist @ w
        residual = 1 / (1 + np.exp(-z)) - y[fit]
        return (
            np.logaddexp(0, z) - y[fit] * z
        ).sum() + 20 * w @ w, hist.T @ residual + 40 * w

    coef = (
        minimize(loss, np.zeros(hist.shape[1]), jac=True, method="L-BFGS-B").x / scale
    )
    return {"champion": champion, "history": coef}


def inputs(root, games, tables, patches):
    raw = np.load(root / "frames.npy", mmap_mode="r")
    counts = games["counts"]
    offsets = np.r_[0, counts.cumsum()]
    draft = np.zeros((len(patches), 48), np.float32)
    for patch, table in tables.items():
        ids = np.flatnonzero(patches == patch)
        for start in range(0, len(ids), 2048):
            idx = ids[start : start + 2048]
            draft[idx] = draft_features(
                table, games["loadouts"][idx], games["bans"][idx]
            )
    context = np.column_stack([draft, history_contrast(games["history"])])
    items = np.zeros((len(raw), 12), np.float32)
    with (root / "changes.jsonl").open("rb") as f:
        for line in f:
            i, events = orjson.loads(line)
            items[offsets[i] : offsets[i + 1]] = item_features(
                tables[patches[i]]["item"], events, counts[i]
            )
    state = state_features(raw, items)
    return state, context, offsets


def batch(state, context, offsets, idx):
    lengths = offsets[idx + 1] - offsets[idx]
    t = np.arange(lengths.max())[None, :]
    valid = t < lengths[:, None]
    frames = state[np.where(valid, offsets[idx, None] + t, 0)]
    context = np.broadcast_to(context[idx, None], (*valid.shape, context.shape[1]))
    x = np.concatenate([frames, context], axis=2)
    return x, valid


def train(state, context, offsets, fit, y, epochs):
    ids = np.flatnonzero(fit & (np.diff(offsets) > 0))
    n = offsets[ids[-1] + 1]
    sel = np.repeat(fit, np.diff(offsets))[:n]
    scales = np.r_[
        np.sqrt(np.mean(state[:n][sel][::10] ** 2, axis=0)),
        np.sqrt(np.mean(context[fit] ** 2, axis=0)),
    ]
    model = Timeline(np.maximum(scales, 0.001))
    opt = torch.optim.AdamW(model.parameters(), lr=0.002)
    rng = np.random.default_rng(42)
    for epoch in range(epochs):
        rng.shuffle(ids)
        for i in range(0, len(ids), 192):
            group = ids[i : i + 192]
            x, mask = batch(state, context, offsets, group)
            # Drop whole history blocks for users without any prior games.
            x[rng.random(len(group)) < 0.2, :, -17:] = 0
            both = torch.from_numpy(np.concatenate([x, mirror(x)]))
            a, b = model(both).chunk(2)
            result = (a - b) / 2
            logits = result[:, :, 0]
            m = torch.from_numpy(mask)
            target = torch.from_numpy(y[group])[:, None].expand_as(logits).clone()
            if logits.shape[1] > 3:
                target[:, :-3] = torch.where(
                    m[:, 3:],
                    0.8 * target[:, :-3] + 0.2 * logits[:, 3:].detach().sigmoid(),
                    target[:, :-3],
                )
            main = F.binary_cross_entropy_with_logits(logits, target, reduction="none")
            # Next-minute net gold, kills, dragons and towers use the next observed frame only.
            values = both[: len(group), :, [1, 31, 32, 37]]
            delta = (values[:, 1:] - values[:, :-1]) / torch.tensor(
                [1000.0, 1.0, 1.0, 1.0]
            )
            aux = F.smooth_l1_loss(result[:, :-1, 1:], delta, reduction="none").mean(-1)
            loss = ((main * m).sum(1) / m.sum(1)).mean() + 0.04 * (
                aux * m[:, 1:]
            ).sum() / m[:, 1:].sum().clamp(min=1)
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
        print("epoch", epoch + 1, flush=True)
    return model.eval()


def fit_trees(state, context, offsets, fit, y, threads):
    counts = np.diff(offsets)
    # LightGBM receives the full set of eligible frames with equal total weight per game.
    mask = np.repeat(fit, counts)
    rows = np.repeat(np.arange(len(y)), counts)[mask]
    x = np.empty((len(rows), state.shape[1] + context.shape[1]), np.float32)
    x[:, : state.shape[1]] = state[mask]
    x[:, state.shape[1] :] = context[rows]
    data = lgb.Dataset(x, label=y[rows], weight=25 / counts[rows])
    return lgb.train(
        {
            "objective": "binary",
            "num_threads": threads,
            "learning_rate": 0.095,
            "num_leaves": 31,
            "max_bin": 63,
            "min_data_in_leaf": 150,
            "feature_fraction": 0.75,
            "force_col_wise": True,
            "verbosity": -1,
            "seed": 42,
        },
        data,
        num_boost_round=80,
    )


@torch.no_grad()
def score(model, tree, state, context, offsets, idx):
    predictions = []
    for i in range(0, len(idx), 256):
        x, valid = batch(state, context, offsets, idx[i : i + 256])
        both = np.concatenate([x, mirror(x)])
        a, b = model(torch.from_numpy(both))[:, :, 0].chunk(2)
        neural = ((a - b) / 2).numpy()[valid]
        p, q = np.split(
            tree.predict(both[np.concatenate([valid, valid])], raw_score=True), 2
        )
        predictions.append(np.column_stack([neural, (p - q) / 2]))
    return np.concatenate(predictions)


def blend(x, y, weight):
    def objective(b):
        z = x @ b
        return float(weight @ (np.logaddexp(0, z) - y * z))

    return minimize(objective, [0.5, 0.5], method="L-BFGS-B", bounds=[(0, 4), (0, 4)]).x


def spline(z, y, w):
    # Fit symmetric, piecewise-linear reliability on held-out games. Shrink sparse tails toward identity.
    bins = np.minimum((np.abs(z) * 4).astype(int), 31)
    knots = [0.0]
    prob = [0.5]
    mass = [1e6]
    for b in np.unique(bins):
        hit = bins == b
        value = np.average(abs(z[hit]), weights=w[hit])
        if value == 0:
            continue
        knots.append(float(value))
        pos = np.where(z[hit] > 0, y[hit], 1 - y[hit])
        prob.append((w[hit] @ pos + 40 / (1 + np.exp(-value))) / (w[hit].sum() + 40))
        mass.append(w[hit].sum() + 40)
    return [
        knots,
        IsotonicRegression(y_min=0.5, y_max=0.9999)
        .fit_transform(knots, prob, sample_weight=mass)
        .tolist(),
    ]


def metrics(p, y, w):
    p = np.clip(p, 1e-9, 1 - 1e-9)
    loss = -y * np.log(p) - (1 - y) * np.log1p(-p)
    error = np.bincount((10 * p).astype(int), weights=w * (p - y))
    return {
        "n": len(y),
        "loss": float(np.average(loss, weights=w)),
        "frameLoss": float(loss.mean()),
        "brier": float(np.average((p - y) ** 2, weights=w)),
        "ece": float(np.abs(error).sum() / w.sum()),
    }


def export(
    out,
    games,
    fit,
    model,
    tree,
    params,
    tables,
    beta,
    knots,
    x,
    reference,
    report,
    names,
):
    import onnxmltools
    from export_hybrid import rms_norm

    torch.onnx.register_custom_op_symbolic("aten::rms_norm", rms_norm, 18)
    from onnxmltools.convert.common.data_types import FloatTensorType

    from tools.serve.hybrid_runtime import HybridRuntime

    out.mkdir(parents=True, exist_ok=True)
    import tempfile

    with tempfile.TemporaryDirectory(dir=out) as temp:
        stage = Path(temp) / "bundle"
        stage.mkdir()
        torch.onnx.export(
            Export(model).eval(),
            torch.from_numpy(x[:, :7]),
            stage / "timeline.onnx",
            input_names=["v5"],
            output_names=["logits"],
            dynamic_axes={
                "v5": {0: "sides", 1: "minutes"},
                "logits": {0: "sides", 1: "minutes"},
            },
            opset_version=18,
            dynamo=False,
        )
        graph = onnxmltools.convert_lightgbm(
            tree,
            initial_types=[("features", FloatTensorType([None, x.shape[2]]))],
            target_opset=15,
            zipmap=False,
        )
        graph.graph.output[0].type.tensor_type.shape.dim[0].dim_param = "rows"
        (stage / "trees.onnx").write_bytes(graph.SerializeToString())
        np.savez(
            stage / "features.npz",
            **params,
            **{
                patch + "/" + name: v
                for patch, t in tables.items()
                for name, v in t.items()
            },
        )
        keep = (games["history"][:, :, 0] > 0) | (games["history"][:, :, -1] > 0)
        prior = np.empty(
            keep.sum(),
            dtype=[("key", "S16"), ("history", "f4", 18), ("champion", "i4")],
        )
        prior["key"] = games["keys"][keep]
        prior["history"] = games["history"][keep]
        prior["champion"] = games["loadouts"][:, :, 0][keep]
        np.save(stage / "prior.npy", prior[prior["key"].argsort()])
        manifest = {
            "coefficients": beta.tolist(),
            "knots": knots,
            "patches": list(tables),
            "names": names,
            "files": {
                f.name: sha256(f.read_bytes()).hexdigest() for f in stage.iterdir()
            },
        }
        body = json.dumps(manifest, sort_keys=True, allow_nan=False).encode()
        digest = sha256(body).hexdigest()
        (stage / "onnx.json").write_bytes(body)
        runtime = HybridRuntime(stage)
        actual = runtime.logits({"v5": x})
        report["maxOnnxError"] = float(abs(actual - reference).max())
        np.testing.assert_allclose(actual, reference, atol=2e-4)
        for size in (1, 5, len(actual)):
            np.testing.assert_allclose(
                runtime.logits({"v5": x[:, :size]}), actual[:size], atol=1e-5
            )
        if not (out / digest).exists():
            stage.rename(out / digest)
    path = out / "inference.json"
    registry = json.loads(path.read_text()) if path.exists() else {}
    registry["world_model"] = {
        "format": "raw-hybrid-v1",
        "sha256": digest,
        "version": "raw-hybrid-v1",
        "patch": ", ".join(sorted(tables)),
        "regions": dict(Counter(games["region"][fit].tolist())),
        "games": int(fit.sum()),
        "through": int(games["end"][fit].max()),
        "generatedAt": datetime.now(UTC).isoformat(),
    }
    tmp = out / "inference.tmp"
    tmp.write_text(json.dumps(registry, indent=2))
    tmp.replace(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "ddragon", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--split", nargs=2, type=float, default=(0.96, 0.98))
    args = parser.parse_args()
    root = args.root
    torch.set_num_threads(args.threads)
    torch.manual_seed(42)
    ready = orjson.loads((root / "ready.json").read_bytes())
    if not ready:
        raise ValueError("Incomplete feature cache")
    with np.load(root / "games.npz") as archive:
        games = dict(archive)
    starts, ends, patches, counts, y = (
        games[k] for k in ("creation", "end", "patch", "counts", "wins")
    )
    if ready != {"games": len(y), "frames": int(counts.sum())} or np.any(
        starts[1:] < starts[:-1]
    ):
        raise ValueError("Feature alignment error")
    cutoff, test = np.quantile(starts, args.split, method="higher")
    fit = ends < cutoff
    tune = (starts >= cutoff) & (ends < test)
    held = starts >= test
    if not all((group & (counts > 0)).sum() >= 2 for group in (fit, tune, held)):
        raise ValueError("Insufficient timelines after purging")
    report = {
        "games": len(y),
        "frames": int(counts.sum()),
        "train": int(fit.sum()),
        "tune": int(tune.sum()),
        "test": int(held.sum()),
        "cutoff": int(cutoff),
        "testStart": int(test),
        "regions": dict(Counter(games["region"].tolist())),
        "timelines": dict(Counter(games["region"][counts > 0].tolist())),
        "patches": dict(Counter(patches.tolist())),
    }
    print(report, flush=True)
    params = fit_pregame(games, fit)
    p = pregame(params, games["loadouts"][held, :, 0], games["history"][held])
    for k, name in enumerate(("champions", "history")):
        report[name] = metrics(p[:, k], y[held], np.ones(held.sum()))
    tables = fit_entities(
        np.concatenate([games["loadouts"][fit], games["final_items"][fit]], axis=2),
        patches[fit],
        args.ddragon,
    )
    if set(patches) != set(tables):
        raise ValueError("A later patch needs a matching static table")
    from tools.soloq.choices.kit_features import load_kit_catalog

    names = {
        patch: load_kit_catalog(args.ddragon, patch).champion_id_by_name
        for patch in tables
    }
    print("entities", time.ctime(), flush=True)
    state, context, offsets = inputs(root, games, tables, patches)
    print("training", time.ctime(), flush=True)
    model = train(state, context, offsets, fit, y, args.epochs)
    torch.save(model.state_dict(), root / "review-net.pt")
    print("trees", time.ctime(), flush=True)
    tree = fit_trees(state, context, offsets, fit, y, args.threads)
    tree.save_model(str(root / "review-trees.txt"))
    print("scoring", time.ctime(), flush=True)

    def predict(group):
        idx = np.flatnonzero(group & (counts > 0))
        logits = score(model, tree, state, context, offsets, idx)
        return (
            logits,
            np.repeat(y[idx], counts[idx]),
            np.repeat(1 / counts[idx], counts[idx]),
        )

    z, actual, w = predict(tune)
    # Fit the blend and its reliability curve on successive, disjoint game windows.
    pivot = np.median(starts[tune])
    early = np.repeat(ends[tune] < pivot, counts[tune])
    late = np.repeat(starts[tune] >= pivot, counts[tune])
    if not early.any() or not late.any():
        raise ValueError("Insufficient independent calibration games")
    beta = blend(z[early], actual[early], w[early])
    knots = spline(z[late] @ beta, actual[late], w[late])
    report["coefficients"] = beta.tolist()
    z, actual, w = predict(held)
    prob = calibrate(z @ beta, knots)
    for k, name in enumerate(("transformer", "trees")):
        report[name] = metrics(1 / (1 + np.exp(-z[:, k])), actual, w)
    report["blend"] = metrics(1 / (1 + np.exp(-(z @ beta))), actual, w)
    report["calibrated"] = metrics(prob, actual, w)
    minutes = state[np.repeat(held, counts), 0]
    prob[minutes == 0] = np.repeat(p[:, 1], counts[held])[minutes == 0]
    report["served"] = metrics(prob, actual, w)
    report["byMinute"] = {}
    for lo, hi in ((0, 10), (10, 20), (20, 30), (30, 40), (40, 999)):
        mask = (minutes >= lo) & (minutes < hi)
        if mask.any():
            report["byMinute"][str(lo)] = metrics(prob[mask], actual[mask], w[mask])
    first = np.flatnonzero(held & (counts > 0))[:1]
    x, _ = batch(state, context, offsets, first)
    x = np.concatenate([x, mirror(x)])
    print(report, flush=True)
    export(
        args.out,
        games,
        fit,
        model,
        tree,
        params,
        tables,
        beta,
        knots,
        x,
        z[: x.shape[1]] @ beta,
        report,
        names,
    )
    (args.out / "review-evaluation.json").write_text(
        json.dumps(report, indent=2, allow_nan=False)
    )


if __name__ == "__main__":
    main()
