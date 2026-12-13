#!/usr/bin/env python3
"""Train the pure-NumPy 45-pair FactorizedDraftModel, calibrated ConditionalPickPolicy, and RolePrior."""
from __future__ import annotations

import argparse
import json
import pickle
from pathlib import Path
from typing import Any

import numpy as np

from causal_roles import RolePrior
from draft_model import ConditionalPickPolicy, FactorizedDraftModel

STRENGTHS = (0.001, 0.005, 0.02, 0.08)
SEEDS = (17, 43)
TRAINING_FRACTION = 0.9


class EnsembleFactorizedDraftModel:
    """Average probabilities of multiple seed-trained FactorizedDraftModel instances."""

    def __init__(self, models: list[FactorizedDraftModel]) -> None:
        if not models:
            raise ValueError("Ensemble requires at least one model")
        self.models = models

    def predict_proba(
        self,
        champs: np.ndarray,
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
    ) -> np.ndarray:
        preds = [m.predict_proba(champs, history=history, history_observed=history_observed) for m in self.models]
        return np.mean(preds, axis=0)

    def predict_logit(
        self,
        champs: np.ndarray,
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
    ) -> np.ndarray:
        return np.mean(
            [m.predict_logit(champs, history=history, history_observed=history_observed) for m in self.models],
            axis=0,
        )

    def explain_draft(self, champs, *, side: str = "blue", focus_slot: int | None = None) -> list[dict[str, Any]]:
        merged: dict[tuple[str, tuple[int, ...], tuple[int, ...]], dict[str, Any]] = {}
        for m in self.models:
            for term in m.explain_draft(champs, side=side, focus_slot=focus_slot):
                key = (term["kind"], tuple(term["slots"]), tuple(term["champions"]))
                if key not in merged:
                    merged[key] = {**term, "log_odds": term["log_odds"] / len(self.models)}
                else:
                    merged[key]["log_odds"] += term["log_odds"] / len(self.models)
        terms = list(merged.values())
        terms.sort(key=lambda t: abs(t["log_odds"]), reverse=True)
        return terms


def losses(y: np.ndarray, probability: np.ndarray) -> np.ndarray:
    p = np.clip(probability, 1e-8, 1.0 - 1e-8)
    return -(y * np.log(p) + (1.0 - y) * np.log(1.0 - p))


def interval(values: np.ndarray, rng: np.random.Generator, samples: int = 2000) -> list[float]:
    means = [float(np.mean(rng.choice(values, size=len(values), replace=True))) for _ in range(samples)]
    lo, hi = np.quantile(means, [0.025, 0.975])
    return [float(np.mean(values)), float(lo), float(hi)]


def fit_seeds(
    drafts: np.ndarray,
    labels: np.ndarray,
    strength: float,
    *,
    vocab: list[int],
    rank: int = 8,
    history: np.ndarray | None = None,
    epochs: int = 30,
    mask_prob: float = 0.35,
) -> list[FactorizedDraftModel]:
    models: list[FactorizedDraftModel] = []
    h_dim = int(history.shape[2]) if history is not None else 0
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        size = max(1, int(len(labels) * TRAINING_FRACTION))
        indices = rng.choice(len(labels), size=size, replace=False)
        model = FactorizedDraftModel(vocab, rank=rank, history_dim=h_dim, seed=seed)
        sub_h = history[indices] if history is not None else None
        model.fit(
            drafts[indices],
            labels[indices],
            history=sub_h,
            epochs=epochs,
            l2=strength,
            mask_prob=mask_prob,
            seed=seed,
        )
        models.append(model)
    return models


def train_draft_bundle(
    c: np.ndarray,
    h: np.ndarray | None,
    y: np.ndarray,
    split: np.ndarray,
    *,
    rank: int = 8,
    epochs: int = 30,
    strengths: tuple[float, ...] = STRENGTHS,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Train the pure-NumPy 45-pair draft bundle and return `(bundle, evaluation_report)`."""
    if np.any(split == 3):
        raise ValueError("Final exam rows are forbidden")
    train = (split == 0) | (split == 4)
    tune = split == 1
    if not train.any() or not tune.any():
        raise ValueError("Need both training and earlyStop splits")
    tune_y = y[tune]
    vocab = sorted({int(cid) for cid in c[train].flat if int(cid) > 0})
    rng = np.random.default_rng(42)

    def select(drafts_tr, labels_tr, drafts_tu, hist_tr=None, hist_tu=None, label="draft"):
        results = []
        for strength in strengths:
            models = fit_seeds(
                drafts_tr,
                labels_tr,
                strength,
                vocab=vocab,
                rank=rank,
                history=hist_tr,
                epochs=epochs,
            )
            per_seed = [losses(tune_y, m.predict_proba(drafts_tu, history=hist_tu)[:, 1]) for m in models]
            per_match = np.mean(per_seed, axis=0)
            results.append((float(per_match.mean()), strength, models, per_match))
        results.sort(key=lambda r: r[0])
        best = results[0]
        runner_up = results[1] if len(results) > 1 else results[0]
        details = {
            "selected_l2": best[1],
            "seeds": list(SEEDS),
            "training_fraction": TRAINING_FRACTION,
            "candidates": {str(r[1]): r[0] for r in results},
            "difference_vs_next": interval(best[3] - runner_up[3], rng),
        }
        return EnsembleFactorizedDraftModel(best[2]), details

    draft_model, draft_sel = select(c[train], y[train], c[tune], label="draft")
    history_model = None
    history_sel = None
    history_mean = None
    if h is not None:
        hist_train = train & ~np.isnan(h).any(axis=(1, 2))
        if hist_train.any():
            history_model, history_sel = select(
                c[hist_train], y[hist_train], c[tune], hist_tr=h[hist_train], hist_tu=h[tune], label="history"
            )
            history_mean = np.nanmean(h[hist_train], axis=0)

    policy = ConditionalPickPolicy.fit(c[train], val_drafts=c[tune])
    role_prior = RolePrior.fit(c[train])

    report: dict[str, Any] = {
        "selection": {"draft": draft_sel, "history": history_sel},
        "policy": {
            "alpha_ally": policy.alpha_ally,
            "alpha_enemy": policy.alpha_enemy,
            "temperature": policy.temperature,
        },
    }
    for code, name in ((1, "earlyStop"), (2, "calibrate")):
        mask = split == code
        if not mask.any():
            continue
        yy = y[mask]
        pred = draft_model.predict_proba(c[mask])[:, 1]
        rate = np.full(len(yy), float(np.mean(y[train])))
        entry: dict[str, Any] = {
            "matches": int(len(yy)),
            "draft": interval(losses(yy, pred), rng),
            "base_rate": interval(losses(yy, rate), rng),
            "difference_vs_base_rate": interval(losses(yy, pred) - losses(yy, rate), rng),
        }
        if history_model is not None and h is not None:
            hp = history_model.predict_proba(c[mask], history=h[mask])[:, 1]
            entry["draft_and_history"] = interval(losses(yy, hp), rng)
        report[name] = entry

    bundle = {
        "schema": "rift-delta-draft-factorized-v2",
        "value": draft_model,
        "history_value": history_model or draft_model,
        "history_mean": history_mean,
        "policy": policy,
        "role_prior": role_prior,
    }
    return bundle, report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--table", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--supplement", type=Path)
    parser.add_argument("--rank", type=int, default=8)
    parser.add_argument("--epochs", type=int, default=30)
    args = parser.parse_args()
    with np.load(args.table, allow_pickle=False) as table:
        c, h, y, split = (table[k] for k in ("champion", "history", "y", "split"))
    if args.supplement:
        with np.load(args.supplement, allow_pickle=False) as extra:
            c, h, y, split = (
                np.concatenate((column, extra[key]))
                for column, key in zip((c, h, y, split), ("champion", "history", "y", "split"))
            )
    bundle, report = train_draft_bundle(c, h, y, split, rank=args.rank, epochs=args.epochs)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("wb") as handle:
        pickle.dump(bundle, handle)
    args.out.with_suffix(".json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
