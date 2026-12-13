"""Train a chronological Transformer and LightGBM blend on matching private lake and packed rows."""

import argparse
import json
from pathlib import Path

import auxiliary
import lightgbm as lgb
import numpy as np
import pyarrow.parquet as pq
import torch
from batches import collate, swap_sides
from checks import run_checks
from corpus import epoch_batches, fit_scales, load_corpus, load_history
from model import ModelConfig, TimelineModel, save_model
from pack_shards import sf
from player_history import Match, history_arrays, raw_performance
from torch.nn import functional as F


def join_history(corpus, path, out):
    wanted = set(corpus.match_id)
    matches, ends = [], {}
    for batch in pq.ParquetFile(path).iter_batches(
        256, columns=["match_id", "region", "patch", "creation", "end", "match"]
    ):
        for row in batch.to_pylist():
            mid = row["match_id"]
            if mid not in wanted:
                continue
            info = json.loads(row["match"])["info"]
            players = info["participants"]
            slots = [(p["puuid"], p["championId"], p["teamPosition"], p["win"]) for p in players]
            perf = np.array([raw_performance(p, max(1, info["gameDuration"] / 60)) for p in players])
            matches.append(Match(mid, row["region"], row["patch"], row["creation"], row["end"], slots, perf))
            ends[mid] = row["end"]
    arrays = history_arrays(matches, performance_detail=True, causal_scales=True)
    np.savez(out / "history.npz", **arrays)
    load_history(out / "history.npz", corpus)
    return np.array([ends[mid] for mid in corpus.match_id])


def both_sides(batch):
    other = swap_sides(batch)
    return {key: torch.cat([v, other[key]]) for key, v in batch.items()}


def contrast(logits):
    blue, red = logits.chunk(2)
    return (blue - red) / 2


def loss(model, batch, columns):
    mask = batch["frame_mask"]
    coverage = torch.randint(0, 3, (len(mask), 1)) / 2
    batch["history_mask"] = torch.rand(len(mask), 10) < coverage
    both = both_sides(batch)
    raw, states = model(both, states=True)
    logits = contrast(raw)
    target = batch["win"][:, None].expand_as(logits).clone()
    # Bootstrap only where a later observation actually exists.
    future = torch.searchsorted(batch["frame_ms"].masked_fill(~mask, 2**62), batch["frame_ms"] + 180000)
    known = future < mask.sum(1, keepdim=True)
    later = logits.detach().sigmoid().gather(1, future.clamp(max=mask.shape[1] - 1))
    target = torch.where(known, 0.8 * target + 0.2 * later, target)
    bce = F.binary_cross_entropy_with_logits(logits, target, reduction="none")
    win = ((bce * mask).sum(1) / mask.sum(1)).mean()
    return win + 0.05 * sum(auxiliary.losses(model, states, both, *columns).values())


def frame_data(corpus, ids):
    rows = corpus.frame_rows(ids)
    counts = corpus.frame_count[ids]
    return corpus.v5[rows], np.repeat(corpus.blue_win[ids], counts), np.repeat(1 / counts, counts)


@torch.no_grad()
def predictions(model, trees, corpus, ids):
    model.eval()
    neural = []
    for i in range(0, len(ids), 16):
        batch = collate(corpus, ids[i : i + 16])
        neural.append(contrast(model(both_sides(batch)))[batch["frame_mask"]].numpy())
    x, y, weights = frame_data(corpus, ids)
    tree = (trees.predict(x, raw_score=True) - trees.predict(sf.swap_features(x), raw_score=True)) / 2
    return np.column_stack([np.concatenate(neural), tree]), y, weights


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("packed", "lake", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=3)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(42)
    rng = np.random.default_rng(42)
    c = load_corpus(args.packed)
    end = join_history(c, args.lake, args.out)
    start = c.game_creation
    cal, test = np.quantile(start, [0.65, 0.8], method="higher")
    fit = np.flatnonzero(end < cal)
    tune = np.flatnonzero((start >= cal) & (end < test))
    check = np.flatnonzero(start >= test)
    if min(map(len, (fit, tune, check))) < 2:
        raise ValueError("Insufficient chronological coverage")
    config = ModelConfig(
        **c.sizes(),
        champion_stats=c.champion_stats.shape[1],
        player_width=c.players.shape[2],
        team_width=c.team.shape[2],
        soul_width=c.soul.shape[1],
        width=48,
        player_layers=2,
        temporal_layers=6,
        auxiliary=True,
        history_features=c.history.shape[2],
        history_dropout=0.5,
        v5_features=c.v5.shape[1],
    )
    model = TimelineModel(config, fit_scales(c, fit), c.champion_stats)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.002)
    columns = [c.manifest["fields"]["player"].index(name) for name in ("totalGold", "xp")]
    for epoch in range(args.epochs):
        for ids in epoch_batches(c.frame_count + c.event_count, fit, 12, rng):
            optimizer.zero_grad(set_to_none=True)
            objective = loss(model, collate(c, ids), columns)
            objective.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
        print("epoch", epoch + 1, float(objective.detach()), flush=True)
    model.eval()
    checks = run_checks(model, collate(c, tune[:4]))
    save_model(args.out, model)
    x, y, w = frame_data(c, fit)
    dataset = lgb.Dataset(
        np.vstack([x, sf.swap_features(x)]), label=np.r_[y, 1 - y], weight=np.tile(w / w.mean(), 2)
    )
    trees = lgb.train(
        {"objective": "binary", "num_leaves": 12, "learning_rate": 0.055, "verbosity": -1, "num_threads": 2},
        dataset,
        num_boost_round=65,
    )
    trees.save_model(str(args.out / "trees.txt"))
    scores, y, w = predictions(model, trees, c, tune)
    from scipy.optimize import minimize

    def objective_fn(beta):
        z = scores @ beta
        return np.average(np.logaddexp(0, z) - y * z, weights=w) + 0.001 * (beta @ beta)

    beta = minimize(objective_fn, [0.5, 0.5], bounds=[(0, 3)] * 2).x
    scores, y, w = predictions(model, trees, c, check)
    report = {
        "train": len(fit),
        "calibration": len(tune),
        "test": len(check),
        "checks": checks,
        "coefficients": beta.tolist(),
    }
    for name, z in zip(("transformer", "trees", "blend"), (*scores.T, scores @ beta)):
        p = sf.sigmoid(z)
        report[name] = {
            "logLoss": float(np.average(np.logaddexp(0, z) - y * z, weights=w)),
            "brier": float(np.average((p - y) ** 2, weights=w)),
        }
    (args.out / "evaluation.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    print(report)


if __name__ == "__main__":
    main()
