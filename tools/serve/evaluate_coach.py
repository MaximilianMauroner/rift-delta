"""Offline rolling draft comparisons and champion holdouts on the development partition."""

import argparse
import json
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
from sklearn.feature_extraction import DictVectorizer
from sklearn.linear_model import LogisticRegression

from tools.soloq.choices.choice_engine import (
    evaluate_hidden_champion_transfer,
    run_random_item_placebo,
)

from . import live_adapters as live
from .fit_coach import purchases


def draft_folds(rows):
    from draft_model import features

    x, y, starts, ends = map(np.array, zip(*rows))
    folds = []
    rng = np.random.default_rng(42)
    for indices in np.array_split(np.arange(len(y)), 6)[1:]:
        train = ends < starts[indices[0]]
        if len(np.unique(y[train])) < 2:
            raise ValueError("Insufficient completed games before fold")
        model = live.FactorizedDraftModel(sorted(set(x[train].flat)), rank=8, seed=42)
        model.fit(x[train], y[train])
        baselines = {}
        for label in ("main", "sparsePairs"):
            vectorizer = DictVectorizer()
            records = [features(row) for row in x[train]]
            if label == "main":
                records = [{k: v for k, v in r.items() if k.startswith("c:")} for r in records]
            logistic = LogisticRegression(C=0.1, max_iter=500).fit(vectorizer.fit_transform(records), y[train])
            baselines[label] = (vectorizer, logistic)
        fold = {"training": int(train.sum()), "testing": len(indices), "cutoff": int(starts[indices[0]])}
        partial = x[indices].copy()
        for row in partial:
            row[rng.choice(10, size=5, replace=False)] = 0
        for label, inputs in (("fivePicks", partial), ("complete", x[indices])):
            probs = {"factorized": model.predict_proba(inputs)[:, 1]}
            for name, (vec, clf) in baselines.items():
                probs[name] = clf.predict_proba(vec.transform([features(row) for row in inputs]))[:, 1]
            fold[label] = {
                k: float(-np.log(np.clip(np.where(y[indices], p, 1 - p), 1e-12, 1)).mean())
                for k, p in probs.items()
            }
        folds.append(fold)
    return folds


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--soloq", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--hidden", nargs="+", type=int, default=[81, 145, 804])
    args = parser.parse_args()
    evaluation = json.loads((args.out / "coach-evaluation.json").read_text())
    catalog = live.load_kit_catalog(args.ddragon, evaluation["patch"])
    decisions, future, rows = [], [], []
    for batch in pq.ParquetFile(args.soloq).iter_batches(32):
        for row in batch.to_pylist():
            if row["patch"] != evaluation["patch"] or row["creation"] < evaluation["cutoff"] <= row["end"]:
                continue
            match = json.loads(row["match"])
            players = sorted(
                match["info"]["participants"],
                key=lambda p: (p["teamId"], live.SOLOQ_ROLES.index(p["teamPosition"])),
            )
            training = row["creation"] < evaluation["cutoff"]
            if training:
                rows.append(
                    ([p["championId"] for p in players], int(players[0]["win"]), row["creation"], row["end"])
                )
            if row["timeline"]:
                record = {"match": match, "timeline": json.loads(row["timeline"])}
                (decisions if training else future).extend(purchases(record, players, catalog))
    report = {"draftLogLoss": draft_folds(rows)}
    engine = live.HierarchicalChoiceEngine().fit(decisions, catalog)
    baseline = np.array([engine.predict_baseline_logit(r) for r in future])
    y = np.array([r.win for r in future])
    offsets = np.array(
        [
            engine.predict_logit_components(r.champion_id, r.role, r.slot, r.option_id, context=r.context)[
                "total_offset"
            ]
            for r in future
        ]
    )
    report["laterPurchases"] = {"n": len(future), "games": len({r.match_id for r in future})}
    for key, logits in (("baseline", baseline), ("adjusted", baseline + offsets)):
        report["laterPurchases"][key] = float(np.mean(np.logaddexp(0, logits) - y * logits))
    report["transfer"] = evaluate_hidden_champion_transfer(decisions, catalog, args.hidden)
    report["placebo"] = run_random_item_placebo(decisions, catalog)
    (args.out / "coach-diagnostics.json").write_text(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
