"""Audit recommendations on later boards with simulated order and a replicated fit."""

import argparse
import json
from pathlib import Path

import numpy as np

from tools.soloq.choices.kit_features import load_kit_catalog
from tools.soloq.draft.board_value import BoardValue

from .draft_candidate import PickPolicy
from .draft_train import corpus, fit_lanes, split_times
from .shared_entities import fit_entities


def action_probe(model, policy, board, bans, role):
    from recommend import evaluate_blind_pick_risk, evaluate_pick_order_swap, score_bans

    # Simulate three allied champions as the visible team. The user
    # and a second teammate have yet to pick, and the enemy lineup is hidden.
    other = (role + 1) % 5
    visible = board.copy()
    visible[5:] = visible[role] = visible[other] = 0
    bans = bans.ravel()
    picks, weights = policy.distribution(visible, role, bans)
    pool = picks[np.argsort(-weights)[:6]]
    pick = board[role]
    risk = evaluate_blind_pick_risk(model, policy, visible, role, pick, bans)
    ban = score_bans(model, policy, visible, "blue", role, bans)
    order = [s for s in range(5) if s not in (role, other)] + [
        role,
        role + 5,
        other + 5,
        other,
    ]
    order += [s for s in range(5, 10) if s not in order]
    swap = evaluate_pick_order_swap(model, policy, visible, order, 3, 6, pool, bans)
    return {
        "lane": ban["best_lane_bans"][0],
        "overall": ban["best_overall_bans"][0],
        "risk": risk["downside_risk"],
        "swap": swap["swap_ev"],
    }


def action_stability(values):
    """Resample the same probe indices in both fits, conditional on those fits."""
    result = {
        "meanPp": float(values.mean() * 100),
        "splitCorrelation": None,
        "probeCorrelationCI95": None,
    }
    if not np.all(values.std(1) > 0):
        return result
    result["splitCorrelation"] = float(np.corrcoef(values)[0, 1])
    n = values.shape[1]
    samples = np.random.default_rng(42).integers(n, size=(2000, n))
    a, b = values[:, samples]
    a -= a.mean(1, keepdims=True)
    b -= b.mean(1, keepdims=True)
    norm = np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1)
    valid = norm > 0
    if valid.mean() >= 0.975:
        correlations = (a * b).sum(1)[valid] / norm[valid]
        result["probeCorrelationCI95"] = np.quantile(
            correlations, [0.025, 0.975]
        ).tolist()
    return result


def evaluate(root, ddragon, out, probes=256):
    creation, end, patches, wins, bans, ranks, loadouts, _ = corpus(root)
    out.mkdir(exist_ok=True, parents=True)
    x = loadouts[:, :, 0]
    fit, tune, test = split_times(
        creation, end, int(0.96 * len(x)), int(0.98 * len(x)), end.max() + 1
    )
    rng = np.random.default_rng(42)
    test = rng.choice(test, min(probes, len(test)), replace=False)
    results = []
    for indices, val in zip(
        np.array_split(rng.permutation(fit), 2),
        np.array_split(rng.permutation(tune), 2),
        strict=True,
    ):
        indices.sort()
        tables = fit_entities(loadouts[indices], patches[indices], ddragon)
        patch = patches[indices[-1]]
        model = BoardValue(
            x[indices],
            wins[indices],
            tables[patch]["champion"],
            {},
            load_kit_catalog(ddragon, patch),
        )
        model.calibrate(x[val], wins[val])
        fit_lanes(model, root, x, indices)
        policy = PickPolicy(x[indices], patches[indices], ranks[indices])
        rows = []
        for j, k in enumerate(test):
            policy.contextualize(patches[k], None)
            rows.append(action_probe(model, policy, x[k], bans[k], j % 5))
        results.append(rows)
    report = {
        "games": len(test),
        "order": "Simulated roles and order. The split uses separate games and may share players. Exposure means an eventual enemy pick. These measurements do not identify the causal value of banning or swapping.",
    }
    for key in ("lane", "overall"):
        picks = np.array([[r[key]["champion"] for r in rows] for rows in results])
        predicted = np.array(
            [[r[key]["enemy_pick_prob"] for r in rows] for rows in results]
        )
        hidden = x[test, 5:]
        observed = (
            picks == hidden[np.arange(len(test)), np.arange(len(test)) % 5]
            if key == "lane"
            else (picks[:, :, None] == hidden).any(2)
        )
        report[key] = {
            "predictedExposure": float(predicted.mean()),
            "observedExposure": float(observed.mean()),
            "agreement": float((picks[0] == picks[1]).mean()),
        }
    for key in ("risk", "swap"):
        values = np.array([[r[key] for r in rows] for rows in results])
        report[key] = action_stability(values)
    (out / "draft-actions.json").write_text(
        json.dumps(report, indent=2, allow_nan=False)
    )
    print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "ddragon", "out"):
        parser.add_argument("--" + name, required=True, type=Path)
    evaluate(**vars(parser.parse_args()))
