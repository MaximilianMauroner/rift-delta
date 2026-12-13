"""Fit masked draft tables and audit chronological forecasts, using only private local data."""

import argparse
import itertools
import json
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from scipy.special import expit

from tools.soloq.choices.kit_features import load_kit_catalog
from tools.soloq.draft.board_value import LEFT, RIGHT, BoardValue, masked, reveal_order

from .draft_candidate import DraftCandidate, PickPolicy
from .shared_entities import fit_entities
from .train import write_checkpoint


def split_times(creation, end, tune, test, through):
    fit = np.flatnonzero(end < creation[tune])
    validation = np.flatnonzero((creation >= creation[tune]) & (end < creation[test]))
    evaluate = np.flatnonzero((creation >= creation[test]) & (end < through))
    if min(map(len, (fit, validation, evaluate))) == 0:
        raise ValueError(
            "Insufficient completed games for a purged chronological split"
        )
    return fit, validation, evaluate


def forward_splits(times, end):
    """Five expanding development folds plus a distinct later evaluation period."""
    boundaries = np.linspace(0, int(len(times) * 0.96), 7, dtype=int)
    for start, stop in itertools.pairwise(boundaries[1:]):
        yield split_times(times, end, int(start * 0.9), start, times[stop])
    yield split_times(times, end, boundaries[-1], int(len(times) * 0.98), end.max() + 1)


def evaluate_value(model, x, y):
    # All stages of one game share one simulated order.
    order = reveal_order(x, 4481)
    report = []

    def loss(z):
        return float(np.mean(np.logaddexp(0, z) - y * z))

    for stage in range(1, 11):
        board = masked(order, stage)
        logits, additive, pairs = model.score(board)

        p = expit(logits)
        report.append(
            {
                "visible": stage,
                "coin": float(np.log(2)),
                "additive": loss(additive),
                "candidate": loss(logits),
                "ece": float(
                    sum(
                        abs((p - y)[idx].sum())
                        for idx in np.array_split(np.argsort(p), 10)
                    )
                    / len(y)
                ),
            }
        )
    ablated = logits - pairs.sum(1)
    pair_tests = {
        f"{i}-{j}": loss(logits - pairs[:, k]) - loss(logits)
        for k, (i, j) in enumerate(zip(LEFT, RIGHT, strict=True))
    }
    return {
        "stages": report,
        "partial": {
            name: float(np.mean([r[name] for r in report[:-1]]))
            for name in ("coin", "additive", "candidate")
        },
        "complete": report[-1],
        "noInteractions": loss(ablated),
        "removalLossChanges": pair_tests,
    }


def evaluate_policy(policy, x, bans, patches, ranks):
    rng = np.random.default_rng(42)
    probes = rng.choice(len(x), min(len(x), 1024), replace=False)
    losses = []
    for j in probes:
        slot = int(rng.integers(10))
        actual = x[j, slot]
        if actual not in policy.index:
            continue
        partial = np.where(rng.random(10) < rng.random(), x[j], 0)
        partial[slot] = 0
        policy.contextualize(patches[j], ranks[j, slot])
        ids, p = policy.distribution(partial, slot, bans[j].ravel())
        if actual not in ids:
            raise ValueError("Held-out champion absent from legal picks")
        idx = policy.index[actual]
        prior = np.exp(policy.base[slot % 5])
        eligible = np.array([policy.index[i] for i in ids])
        losses.append(
            (-np.log(prior[idx] / prior[eligible].sum()), -np.log(p[ids == actual][0]))
        )
    policy.contextualize(None, None)
    if not losses:
        return {
            "probes": len(probes),
            "scored": 0,
            "rolePrior": None,
            "conditional": None,
        }
    return {
        "probes": len(probes),
        "scored": len(losses),
        "rolePrior": float(np.mean(losses, axis=0)[0]),
        "conditional": float(np.mean(losses, axis=0)[1]),
    }


def corpus(root):
    with np.load(root / "games.npz") as games:
        times, end, patches, y, bans = (
            games[k] for k in ("creation", "end", "patch", "wins", "bans")
        )
        history = games["history"]
        ranks = np.where(
            history[:, :, -1] > 0, np.floor((2000 + history[:, :, -2] * 1000) / 800), -1
        ).astype(int)
        experience = history[:, :, :4].copy()
        loadouts = np.concatenate((games["loadouts"], games["final_items"]), axis=2)
    if np.any(np.diff(times) < 0) or np.any(end < times):
        raise ValueError("Invalid chronological corpus")
    return times, end, patches, y, bans, ranks, loadouts, experience


def personal_diagnostic(model, boards, experience, wins, prior):
    """Report a separate full-board sensitivity. Never reveal hidden champions' histories."""
    logits = model.score(boards)[0]
    history = model.side_difference(
        np.clip(experience[:, :, 2:4] @ model.mastery_weights, -0.35, 0.35)
    )
    side = np.log(prior / (1 - prior))

    def loss(offset):
        z = logits + offset
        return float(np.mean(np.logaddexp(0, z) - wins * z))

    return {
        "champions": loss(0),
        "championsWithHistory": loss(history),
        "championsWithSidePrior": loss(side),
        "coefficients": model.mastery_weights.tolist(),
    }


def fit_lanes(model, root, boards, train):
    """Match earlier snapshots to the same roster slots as the training boards."""
    with np.load(root / "games.npz") as games:
        counts = games["counts"]
    offsets = counts.cumsum() - counts
    gold = np.load(root / "player-gold.npy", mmap_mode="r")
    if gold.shape != (counts.sum(), 10):
        raise ValueError("Mismatched gold and draft rows")

    def snapshot(frame):
        eligible = train[counts[train] > frame]
        return boards[eligible], gold[offsets[eligible] + frame]

    model.fit_lanes(*snapshot(12), *snapshot(16))


def fit(root, ddragon, out):
    out.mkdir(exist_ok=True, parents=True)
    times, end, patches, y, bans, ranks, loadouts, experience = corpus(root)
    x = loadouts[:, :, 0]
    records = []
    for i, (train, tune, test) in enumerate(forward_splits(times, end)):
        tables = fit_entities(loadouts[train], patches[train], ddragon)
        patch = patches[train[-1]]
        catalog = load_kit_catalog(ddragon, patch=patch)
        names = {str(c): v.name for c, v in catalog.champions.items()}
        model = BoardValue(
            x[train], y[train], tables[patch]["champion"], names, catalog
        )
        del tables
        model.calibrate(x[tune], y[tune])
        fit_lanes(model, root, x, train)
        model.fit_mastery(experience[train], y[train])
        policy = PickPolicy(x[train], patches[train], ranks[train])
        result = {
            "fit": len(train),
            "tune": len(tune),
            "test": len(test),
            "fitEnd": int(end[train].max()),
            "tuneStart": int(times[tune].min()),
            "tuneEnd": int(end[tune].max()),
            "testStart": int(times[test].min()),
            "value": evaluate_value(model, x[test], y[test]),
            "sensitivity": personal_diagnostic(
                model,
                x[test],
                experience[test],
                y[test],
                (float(y[train].sum()) + 500) / (len(train) + 1000),
            ),
            "trainingRankSnapshots": int((ranks[train] >= 0).sum()),
            "policy": evaluate_policy(
                policy, x[test], bans[test], patches[test], ranks[test]
            ),
        }
        records.append(result)
        print(
            i,
            result["value"]["partial"],
            result["value"]["complete"],
            result["policy"],
            flush=True,
        )
    report = {
        "order": "Simulated random within-team reveals. Role policy uses recorded role as a target condition. No role input to board value.",
        "development": records[:-1],
        "later": records[-1],
    }
    for key in ("partial", "complete"):
        report[key + "Wins"] = sum(
            row["value"][key]["candidate"]
            < min(row["value"][key]["coin"], row["value"][key]["additive"])
            for row in records[:-1]
        )
    candidate = DraftCandidate(model, policy, x[train], y[train])
    through = datetime.fromtimestamp(end[tune].max() / 1000, UTC).isoformat()
    meta = write_checkpoint(out, "draft", candidate, len(train), through)
    meta["patch"] = ", ".join(np.unique(patches[train]))
    (out / "draft-evaluation.json").write_text(
        json.dumps(report, indent=2, allow_nan=False)
    )
    (out / "inference.json").write_text(json.dumps({"draft": meta}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "ddragon", "out"):
        parser.add_argument("--" + name, required=True, type=Path)
    fit(**vars(parser.parse_args()))
