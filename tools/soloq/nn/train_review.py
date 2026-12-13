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
from tools.serve.pregame_history import contrast, history_slice, role_fit
from tools.serve.raw_hybrid import (
    calibrated_timeline,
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
        self.output = nn.Linear(32, 13)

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
        out = self.model(v5)
        return out[:, :, 0], out[:, :, 5:]


def champion_variance(design, outcomes):
    """Estimate the prior variance from training-game score fluctuations.

    At even odds the score covariance is the Fisher information plus
    the contribution of the latent champion effects, v times its square.
    """
    score = design.T @ (outcomes - 0.5)
    information = (design.T @ design).toarray() / 4
    noise = information.trace()
    signal = score @ score - noise
    return max(1e-6, signal / max(1e-6, (information**2).sum()))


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
    extended = "pregame_extra" in games
    extra = {}
    variance = champion_variance(x[fit], y[fit]) if extended else 0.025
    if extended:
        from tools.soloq.draft.board_value import role_probabilities

        roles = role_probabilities(champs[fit], x.shape[1])
        x = sparse.hstack([x, role_fit(champs, roles)[:, None]], format="csr")
    model = LogisticRegression(
        C=variance, fit_intercept=False, max_iter=150, tol=1e-7
    ).fit(x[fit], y[fit])
    champion = model.coef_[0]
    base = x[fit] @ champion
    if extended:
        extra = {"roles": roles, "role_coef": champion[-1:].copy()}
        champion = champion[:-1]
    history = history_slice(games, fit)
    penalty = 500 if extended else 40
    inferred = games.get("inferred_roles", False)

    def fit_adjustment(features, offset, target):
        features = features.astype(float)
        scale = np.maximum(features.std(0), 0.001)
        features /= scale

        def loss(w):
            z = offset + features @ w
            residual = 1 / (1 + np.exp(-z)) - target
            return (
                np.logaddexp(0, z) - target * z
            ).sum() + 0.5 * penalty * w @ w, features.T @ residual + penalty * w

        fit_result = minimize(
            loss, np.zeros(features.shape[1]), jac=True, method="L-BFGS-B"
        )
        return fit_result.x / scale

    def design(hist):
        return contrast(hist) if extended else history_contrast(hist, inferred)

    coef = fit_adjustment(design(history), base, y[fit])
    # Forecast both masks against the same champion offset. No coefficient can
    # profit from systematically treating an omitted team as low experience.
    one_side = []
    for side in (slice(0, 5), slice(5, 10)):
        masked = history.copy()
        masked[:, side] = 0
        one_side.append(design(masked))
    partial_coef = fit_adjustment(
        np.vstack(one_side), np.tile(base, 2), np.tile(y[fit], 2)
    )
    return {
        **extra,
        "champion": champion,
        "history": coef,
        "one_side": partial_coef,
        "inferred_roles": games.get("inferred_roles", False),
    }


def scale_priors(params, games, early):
    from scipy.special import logit

    champs = games["loadouts"][early, :, 0]
    history = history_slice(games, early)
    target = games["wins"][early]
    p = pregame(params, champs, history)
    z = logit(p.clip(1e-8, 1 - 1e-8))
    z[:, 1] -= z[:, 0]
    if "role_coef" not in params:
        scale = blend(z, target, np.ones(early.sum()))
        params["champion"] *= scale[0]
        params["history"] *= scale[1]
        return scale.tolist()

    # Calibrate the added evidence at a fixed empirical Bayes champion offset.
    from scipy.optimize import minimize_scalar

    def temperature(offset, delta, outcomes):
        def objective(value):
            score = offset + value * delta
            return (np.logaddexp(0, score) - outcomes * score).sum() + 8 * (
                value - 1
            ) ** 2

        return minimize_scalar(objective, bounds=(0, 4), method="bounded").x

    masked = []
    for side in (slice(0, 5), slice(5, 10)):
        partial = history.copy()
        partial[:, side] = 0
        pred = pregame(params, champs, partial)
        masked.append(logit(pred[:, 1].clip(1e-8, 1 - 1e-8)) - z[:, 0])
    single = temperature(
        np.tile(z[:, 0], 2), np.concatenate(masked), np.tile(target, 2)
    )
    params["one_side"] *= single
    known = (history[:, :, 0] > 0) | (history[:, :, 17] > 0)
    both = known[:, :5].any(1) & known[:, 5:].any(1)
    scale = temperature(z[both, 0], z[both, 1], target[both])
    params["history"] *= scale
    return [1.0, float(scale), float(single)]


def predict_group(model, tree, state, context, offsets, y, group):
    counts = np.diff(offsets)
    ids = np.flatnonzero(group & (counts > 0))
    if not len(ids):
        raise ValueError("No timeline games in temporal split")
    return (
        score(model, tree, state, context, offsets, ids),
        np.repeat(y[ids], counts[ids]),
        np.repeat(1 / counts[ids], counts[ids]),
    )


@torch.no_grad()
def risk_metrics(model, state, context, offsets, ids):
    losses = []
    targets = []
    for i in range(0, len(ids), 256):
        x, valid = batch(state, context, offsets, ids[i : i + 256])
        both = torch.from_numpy(np.concatenate([x, mirror(x)]))
        a, b = model(both)[:, :-1, 5:].chunk(2)
        logits = (a + b[:, :, [0, 2, 1, 4, 3, 6, 5, 7]]) / 2
        mask = torch.from_numpy(valid[:, 1:])
        target = competing_risks(both[: len(x)])[mask]
        targets.append(target.numpy())
        losses.append(F.cross_entropy(logits[mask], target, reduction="none").numpy())
    return {
        "counts": np.bincount(np.concatenate(targets), minlength=8).tolist(),
        "loss": float(np.concatenate(losses).mean()),
    }


def inputs(root, games, tables, patches, pressure_dir=None):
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
    context = np.column_stack(
        [draft, history_contrast(games["history"], games.get("inferred_roles", False))]
    )
    items = np.zeros((len(raw), 12), np.float32)
    with (root / "changes.jsonl").open("rb") as f:
        for line in f:
            i, events = orjson.loads(line)
            items[offsets[i] : offsets[i + 1]] = item_features(
                tables[patches[i]]["item"], events, counts[i]
            )
    state = state_features(raw, items)
    if pressure_dir:
        from tools.serve.trajectory import load_pressure

        state = np.column_stack([state, load_pressure(root, pressure_dir)])
    return state, context, offsets


def batch(state, context, offsets, idx):
    lengths = offsets[idx + 1] - offsets[idx]
    t = np.arange(lengths.max())[None, :]
    valid = t < lengths[:, None]
    frames = state[np.where(valid, offsets[idx, None] + t, 0)]
    context = np.broadcast_to(context[idx, None], (*valid.shape, context.shape[1]))
    x = np.concatenate([frames, context], axis=2)
    return x, valid


def competing_risks(x):
    """Classify next-frame net changes. Multiple categories share one joint class."""
    delta = x[:, 1:, 31:39] - x[:, :-1, 31:39]
    groups = torch.stack(
        [delta[:, :, 0], delta[:, :, 1:6].sum(-1), delta[:, :, 6:].sum(-1)], -1
    )
    # Elder is tracked as a timed buff, separately from elemental dragons.
    # Only the onset is a monster kill. Expiry never credits the other team.
    if x.shape[-1] > 60:
        elder = x[:, :, 60]
        gained = (elder[:, 1:] != 0) & (elder[:, 1:] != elder[:, :-1])
        groups[:, :, 1] += elder[:, 1:] * gained
    count = (groups != 0).sum(-1)
    label = 1 + groups.abs().argmax(-1) * 2 + (groups.sum(-1) < 0).long()
    return torch.where(count == 1, label, torch.where(count > 1, 7, 0))


def train(state, context, offsets, fit, y, epochs):
    ids = np.flatnonzero(fit & (np.diff(offsets) > 0))
    n = offsets[ids[-1] + 1]
    sel = np.repeat(fit, np.diff(offsets))[:n]
    scales = np.r_[
        np.sqrt(np.mean(state[:n:10][sel[::10]] ** 2, axis=0)),
        np.sqrt(np.mean(context[fit] ** 2, axis=0)),
    ]
    model = Timeline(np.maximum(scales, 0.001))
    opt = torch.optim.AdamW(model.parameters(), lr=0.002)
    rng = np.random.default_rng(42)
    for epoch in range(epochs):
        rng.shuffle(ids)
        ids = ids[np.argsort(np.diff(offsets)[ids] // 6, kind="stable")]
        groups = [ids[i : i + 192] for i in range(0, len(ids), 192)]
        rng.shuffle(groups)
        for group in groups:
            x, mask = batch(state, context, offsets, group)
            # Drop whole history blocks for users without any prior games.
            x[rng.random(len(group)) < 0.2, :, -(context.shape[1] - 48) :] = 0
            both = torch.from_numpy(np.concatenate([x, mirror(x)]))
            a, b = model(both).chunk(2)
            result = (a - b) / 2
            logits = result[:, :, 0]
            m = torch.from_numpy(mask)
            target = torch.from_numpy(y[group])[:, None].expand_as(logits).clone()
            if epoch > 0 and logits.shape[1] > 3:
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
            aux = F.smooth_l1_loss(result[:, :-1, 1:5], delta, reduction="none").mean(
                -1
            )
            loss = ((main * m).sum(1) / m.sum(1)).mean() + 0.04 * (
                aux * m[:, 1:]
            ).sum() / m[:, 1:].sum().clamp(min=1)
            risks = torch.cat([a, b])[:, :-1, 5:]
            observed = torch.cat([m, m])[:, 1:]
            if observed.any():
                loss = loss + 0.035 * F.cross_entropy(
                    risks[observed], competing_risks(both)[observed]
                )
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
            tree.predict(
                both[np.concatenate([valid, valid])],
                raw_score=True,
                num_threads=torch.get_num_threads(),
            ),
            2,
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


def reliability(oof, games, fit, minutes, base):
    with np.load(oof.with_name("alignment.npz")) as aligned:
        if not all(
            np.array_equal(aligned[key], games[key]) for key in ("counts", "match_id")
        ):
            raise ValueError("Mismatched forward predictions")
    p = np.load(oof, mmap_mode="r")
    counts = games["counts"]
    if p.shape != minutes.shape:
        raise ValueError("Mismatched forward frames")
    idx = np.repeat(np.arange(len(fit)), counts)
    eligible = fit[idx] & np.isfinite(p) & (minutes > 0)
    knots = {"base": base}
    for name, mask in (("regular", minutes < 35), ("late", minutes >= 35)):
        selected = eligible & mask
        if not selected.any():
            raise ValueError(f"No {name} out-of-fold frames")
        game = idx[selected]
        prob = p[selected].astype(float).clip(1e-8, 1 - 1e-8)
        knots[name] = spline(
            np.log(prob) - np.log1p(-prob), games["wins"][game], 1 / counts[game]
        )
    return knots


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
            output_names=["logits", "risks"],
            dynamic_axes={
                "v5": {0: "sides", 1: "minutes"},
                "logits": {0: "sides", 1: "minutes"},
                "risks": {0: "sides", 1: "minutes"},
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
        history_width = 18
        if "pregame_extra" in games:
            history_width += games["pregame_extra"].shape[2]
        prior = np.empty(
            keep.sum(),
            dtype=[
                ("key", "S16"),
                ("history", "f4", history_width),
                ("champion", "i4"),
            ],
        )
        prior["key"] = games["keys"][keep]
        prior["history"][:, :18] = games["history"][keep]
        if history_width > 18:
            prior["history"][:, 18:] = games["pregame_extra"][keep]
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
        actual, risks = runtime.forecasts({"v5": x})
        if risks is None or risks.shape != (len(actual), 8):
            raise ValueError("Missing next-frame risk forecasts")
        np.testing.assert_allclose(risks.sum(axis=1), 1, atol=1e-6)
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
    parser.add_argument("--oof", type=Path)
    parser.add_argument("--pressure", type=Path)
    parser.add_argument("--split", nargs=2, type=float, default=(0.96, 0.98))
    args = parser.parse_args()
    root = args.root
    if args.oof:
        from tools.serve.review_alignment import file_hash, validate_forecasts

        corpus = validate_forecasts(root, args.oof, stage="oof.npy")
        study = json.loads(args.oof.with_name("adjusted.json").read_bytes())
        pressure_hash = (
            file_hash(args.pressure / "pressure.npy") if args.pressure else None
        )
        if study.get("pressureHash") != pressure_hash:
            raise ValueError("Pressure features do not match the forward study")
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
    if args.oof:
        report.update(
            corpus=corpus, forward=study["predictions"], pressureHash=pressure_hash
        )
    print(report, flush=True)
    params = fit_pregame(games, fit)
    pivot = np.median(starts[tune])
    early_games = tune & (ends < pivot)
    report["priorScale"] = scale_priors(params, games, early_games)
    p = pregame(params, games["loadouts"][held, :, 0], history_slice(games, held))
    complete = (games["history"][held, :, 0] > 0).all(axis=1)
    if complete.any():
        report["fullHistory"] = metrics(
            p[complete, 1], y[held][complete], np.ones(complete.sum())
        )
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
    params["pressure_in_state"] = args.pressure is not None
    state, context, offsets = inputs(root, games, tables, patches, args.pressure)
    print("training", time.ctime(), flush=True)
    model = train(state, context, offsets, fit, y, args.epochs)
    torch.save(model.state_dict(), root / "review-net.pt")
    print("trees", time.ctime(), flush=True)
    tree = fit_trees(state, context, offsets, fit, y, args.threads)
    tree.save_model(str(root / "review-trees.txt"))
    print("scoring", time.ctime(), flush=True)

    from functools import partial

    predict = partial(predict_group, model, tree, state, context, offsets, y)
    report["nextFrameRisks"] = risk_metrics(
        model, state, context, offsets, np.flatnonzero(held & (counts > 1))
    )
    z, actual, w = predict(tune)
    # Fit the blend and its reliability curve on successive, disjoint game windows.
    early = np.repeat(ends[tune] < pivot, counts[tune])
    late = np.repeat(starts[tune] >= pivot, counts[tune])
    if not early.any() or not late.any():
        raise ValueError("Insufficient independent calibration games")
    beta = blend(z[early], actual[early], w[early])
    knots = spline(z[late] @ beta, actual[late], w[late])
    report["coefficients"] = beta.tolist()
    z, actual, w = predict(held)
    minutes = state[np.repeat(held, counts), 0]
    if args.oof:
        knots = reliability(args.oof, games, fit, state[:, 0], knots)
        report["outOfFoldCalibration"] = True
    prob = calibrated_timeline(z @ beta, minutes, knots)
    for k, name in enumerate(("transformer", "trees")):
        report[name] = metrics(1 / (1 + np.exp(-z[:, k])), actual, w)
    report["blend"] = metrics(1 / (1 + np.exp(-(z @ beta))), actual, w)
    report["calibrated"] = metrics(prob, actual, w)
    prob[minutes == 0] = np.repeat(p[:, 1], counts[held])[minutes == 0]
    if args.oof:
        from tools.serve import trajectory

        raw, extra, original, x = trajectory.training_inputs(
            root, args.oof.parent, args.pressure
        )
        coef = trajectory.fit(x, raw[:, 0], original, counts, y, fit)
        params["trajectory"] = coef
        params["use_pressure"] = extra is not None
        mask = np.repeat(held, counts)
        features = trajectory.design(
            raw[mask], extra[mask] if extra is not None else None, prob, counts[held]
        )
        prob = trajectory.adjust(prob, minutes, features, coef)
        report["trajectory"] = "pressure" if args.pressure else "trend"
        del x, features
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
