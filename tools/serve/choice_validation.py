"""Chronological choice diagnostics. Keep the final review window out of selection."""

from collections import defaultdict

import numpy as np
from scipy.special import expit, logit

from tools.soloq.choices.evidence import contrast

from .choice_prior import comparison_sets, controls, fit_prior, prediction, selection
from .schemas import ROLES
from .validate_entities import HIDDEN


def probability(p):
    return np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)


def apply_change(p, change):
    # A one-point change at 50% is approximately 0.04 log-odds.
    return expit(logit(probability(p)) + 4 * change)


def loss(y, p):
    p = probability(p)
    return -(y * np.log(p) + (1 - y) * np.log1p(-p))


def purchase_features(rows, catalog):
    """Interactions of the first observed completion with its prior state."""
    minute = rows["minute"][:, 0].astype(float)
    lead = rows["lead"][:, 0].astype(float) / 1000
    cash = rows["cash"][:, 0].astype(float) / 1000
    log_odds = logit(probability(rows["prob"][:, 0]))
    ids = rows["items"][:, 0]
    items = catalog["items"]
    price = np.array([items[str(i)][1] for i in ids]) / 1000
    boots = np.isin(ids, catalog["boots"])
    time = (minute - 10) / 5
    cost = price - 2
    elapsed = minute % 1
    pace = price / np.maximum(minute, 1)
    state = np.column_stack(
        [
            np.ones(len(rows)),
            log_odds,
            time,
            time**2,
            lead,
            lead * time,
            lead * log_odds,
            rows["experience"],
            rows["historyKnown"],
            rows["blue"],
            rows["rank"],
            rows["rankKnown"],
            cash,
            cash * log_odds,
            cash * time,
            elapsed,
            np.log(minute),
        ]
    )
    item = np.column_stack(
        [
            cost,
            cost**2,
            boots,
            cost * time,
            cost * cash,
            cost * lead,
            cost * log_odds,
            boots * time,
            boots * cash,
            boots * lead,
            boots * log_odds,
            pace,
            np.log(np.maximum(pace, 0.001)),
            pace**2,
            (price - cash) / np.maximum(minute, 1),
            price * elapsed,
            (price - cash) * elapsed,
        ]
    )
    return state, item


def completion_predictions(train, held, catalog):
    """Estimate predictive transfer beyond available state, never a causal recommendation."""
    from scipy.optimize import minimize

    state, item = purchase_features(train, catalog)
    test_state, test_item = purchase_features(held, catalog)
    target = train["win"].astype(float)
    offset = logit(probability(train["prob"][:, 0]))
    base = logit(probability(held["prob"][:, 0]))

    def predict(x, test):
        penalty = 400 * np.maximum(0.04, np.mean(x * x, axis=0))

        def objective(coef):
            z = x @ coef + offset
            value = (np.logaddexp(0, z) - target * z).sum() + 0.5 * (
                penalty * coef
            ) @ coef
            return value, x.T @ (expit(z) - target) + penalty * coef

        fit = minimize(
            objective,
            np.zeros(x.shape[1]),
            jac=True,
            method="L-BFGS-B",
            options={"maxiter": 500},
        )
        if not fit.success:
            raise RuntimeError(fit.message)
        return expit(base + test @ fit.x)

    return predict(state, test_state), predict(
        np.column_stack([state, item]), np.column_stack([test_state, test_item])
    )


def transfer(rows, games, fit, test, catalog, patches):
    """Hide whole games for C3 only. C2 may already know the champions."""
    champions = rows["champion"]
    hidden = np.isin(champions, list(HIDDEN))
    training = fit & ~hidden.any(axis=1)
    results = []
    for patch in patches:
        same_patch = games["patch"] == patch
        # Pool across roles only within this training patch. Hold out entire
        # games, including teammates and opponents of an unseen champion.
        pooled = rows[training & same_patch].ravel()
        pooled = pooled[pooled["items"][:, 0] > 0]
        for role in range(5):
            train = rows[training & same_patch, role::5].ravel()
            later = rows[test & same_patch, role::5].ravel()
            train = train[train["items"][:, 0] > 0]
            later = later[later["items"][:, 0] > 0]
            if not len(train):
                continue
            unseen = later[np.isin(later["champion"], list(HIDDEN))]
            if not len(unseen):
                continue
            blind, local = completion_predictions(train, unseen, catalog[patch])
            common_blind, common = completion_predictions(
                pooled, unseen, catalog[patch]
            )
            cross = (local + common) / 2
            shared_state = (blind + common_blind) / 2
            for cid in HIDDEN:
                mask = unseen["champion"] == cid
                held = unseen[mask]
                if not len(held):
                    continue
                analogs = catalog[patch]["analogs"].get(str(cid), [])
                borrowed = train[np.isin(train["champion"], analogs)]
                observed = held["items"][:, 0]
                vocab = int(max(train["items"][:, 0].max(), observed.max())) + 1

                def effect(group, vocab=vocab):
                    token = group["items"][:, 0]
                    pre = group["prob"][:, 0]
                    return np.bincount(token, group["win"] - pre, minlength=vocab) / (
                        np.bincount(token, minlength=vocab) + 100
                    )

                option = effect(train)[observed]
                neighbor = effect(borrowed)[observed]
                y = held["win"].astype(float)
                p = held["prob"][:, 0]
                kernel = 0.5 * (option + neighbor)
                results.append(
                    np.column_stack(
                        [
                            loss(y, p),
                            loss(y, p + option),
                            loss(y, cross[mask]),
                            cross[mask] - p,
                            y - p,
                            loss(y, blind[mask]),
                            loss(y, p + kernel),
                            loss(y, shared_state[mask]),
                            loss(y, local[mask]),
                        ]
                    )
                )
    if not results:
        return {"games": 0, "validated": False}
    scores = np.concatenate(results)
    base, simple, predicted = scores[:, :3].mean(axis=0).tolist()
    controls, neighbor_loss, pooled_state, role_only = (
        scores[:, 5:].mean(axis=0).tolist()
    )
    slope = float(scores[:, 3] @ scores[:, 4] / max(1e-9, scores[:, 3] @ scores[:, 3]))
    return {
        "playerGames": len(scores),
        "reference": base,
        "optionOnly": simple,
        "analogs": neighbor_loss,
        "stateOnly": controls,
        "pooledStateOnly": pooled_state,
        "roleStateAndItem": role_only,
        "stateAndItem": predicted,
        "slope": slope,
        "validated": predicted
        < min(base, simple, controls, neighbor_loss, pooled_state)
        and 0.5 <= slope <= 1.5,
    }


def study(group, train, test, values, slot, rng, contexts, offsets):
    p = group["pregame"] if slot is None else group["prob"][:, slot]
    pair = selection(values, p, train)
    if pair is None:
        return None
    a, b, action, selected = pair
    fit = train & selected
    held = test & selected
    if not held.any():
        return None
    x = controls(group, slot)
    lead = x[:, 0]
    y = group["win"].astype(float)
    inputs = (y[fit], p[fit], x[fit], group["player"][fit], np.ones(fit.sum()))
    effect = contrast(action[fit], *inputs, likelihood=True)
    if effect["adjustedPp"] is None:
        return None
    placebo = contrast(rng.permutation(action[fit]), *inputs)
    arm = action[held].astype(float)
    base = p[held]
    # The forecast already averages the observed mixture of choices.
    estimate = prediction(effect, a, b, offsets)
    change = estimate / 100 * (arm - action[fit].mean())
    corrected = apply_change(base, change)
    target = y[held]
    if slot == 0:
        context_effects(
            group, fit, held, x, action, y, p, corrected, contexts, a, b, offsets
        )
    return np.array(
        [
            fit.sum(),
            held.sum(),
            loss(target, base).sum(),
            loss(target, corrected).sum(),
            effect["effectiveN"],
            effect["overlap"],
            effect["maxImbalance"],
            effect["leadGap"],
            placebo["adjustedPp"] or 0,
            effect["confidenceTier"] != "Descriptive"
            and estimate * effect["adjustedPp"] > 0,
            lead[fit & action].mean() - lead[fit & ~action].mean(),
        ]
    )


def context_effects(
    group, fit, held, x, action, y, p, marginal, contexts, a, b, offsets
):
    """Select the most frequent prior context, then measure its forecast on later occurrences."""
    for name in ("opponent", "allies", "enemies", "ahead"):
        ids = group[name]
        if name == "ahead":
            ids = ids[:, 0]
        if name == "allies":
            ids = np.where(ids == group["champion"][:, None], 0, ids)
        counts = np.bincount(ids[fit].ravel())
        if len(counts) < 2:
            continue
        target = 1 + counts[1:].argmax()
        match = (ids == target).reshape(len(ids), -1).any(axis=1)
        matched = held & match
        if not matched.any():
            continue
        weight = 1 + (3 if name in ("opponent", "ahead") else 1) * match[fit]
        effect = contrast(
            action[fit],
            y[fit],
            p[fit],
            np.column_stack([x[fit], match[fit]]),
            group["player"][fit],
            weight,
            likelihood=True,
        )
        if effect["adjustedPp"] is None:
            continue
        change = (
            prediction(effect, a, b, offsets)
            / 100
            * (action[matched] - np.average(action[fit], weights=weight))
        )
        contextual = apply_change(p[matched], change)
        contexts[name].append(
            [
                matched.sum(),
                loss(y[matched], marginal[match[held]]).sum(),
                loss(y[matched], contextual).sum(),
            ]
        )


def shop_support(rows, visits, catalog, patches):
    from tools.soloq.choices.shop import supported_pairs

    # Row order groups the visits by champion and role. Don't pool different patches.
    counts = defaultdict(int)
    for k, patch in enumerate(patches):
        subset = visits[rows["patch"][visits["row"]] == k]
        if not len(subset):
            continue
        keys = (
            rows["champion"][subset["row"]].astype(np.int32) * 5
            + rows["role"][subset["row"]]
        )
        for group in np.split(subset, np.flatnonzero(np.diff(keys)) + 1):
            matched = defaultdict(int)
            for _, a, b, (base, alt) in supported_pairs(group, catalog[patch]["items"]):
                family = "wait" if a == 0 else "purchase"
                counts[family] += 1
                players = min(
                    len(np.unique(rows["player"][group["row"][idx]]))
                    for idx in (base, alt)
                )
                # Upper bound on disjoint pairs, even if a player repeats across strata.
                matched[family, a, b] += players
                counts[family + "MaxMatchedPairs"] = max(
                    counts[family + "MaxMatchedPairs"], matched[family, a, b]
                )
                counts[family + "MaxPlayersPerArm"] = max(
                    counts[family + "MaxPlayersPerArm"], players
                )
                if players >= 40:
                    counts[family + "AtLeast40"] += 1
    return {"visits": len(visits), **counts}


def summarize(metrics):
    if not metrics:
        return {"cells": 0, "eligible": False}
    total = np.sum(metrics, axis=0)
    mean = np.mean(metrics, axis=0)
    absolute = np.abs(metrics).mean(axis=0)
    n = len(metrics)
    placebo_se = float(np.std(np.asarray(metrics)[:, 8]) / np.sqrt(n))
    controls = abs(mean[8]) <= 1.96 * placebo_se and absolute[7] <= absolute[10]
    return {
        "cells": n,
        "trainDecisions": int(total[0]),
        "testDecisions": int(total[1]),
        "baselineLoss": float(total[2] / total[1]),
        "candidateLoss": float(total[3] / total[1]),
        "meanEffectiveN": float(mean[4]),
        "meanOverlap": float(mean[5]),
        "meanMaxImbalance": float(mean[6]),
        "absoluteLeadBefore": float(absolute[10]),
        "absoluteLeadAfter": float(absolute[7]),
        "placeboPp": float(mean[8]),
        "placeboSE": placebo_se,
        "supported": int(total[9]),
        "eligible": bool(n > 1 and controls and total[9] and total[3] < total[2]),
    }


def path_study(data, fit, test):
    from .choice_model import path_comparison

    completed = data["items"][fit & (data["items"][:, 2] > 0), :3]
    paths, counts = np.unique(completed, axis=0, return_counts=True)
    order = np.argsort(-counts)
    if len(paths) < 2 or counts[order[1]] < 10:
        return None
    a, b = paths[order[:2]].tolist()
    result = path_comparison(data[test], a, b, {})
    if not result:
        return None
    return [
        result["pathA"]["nEntering"] + result["pathB"]["nEntering"],
        result["unfinishedGamesRetained"],
        result["effectiveN"],
    ]


def validate(rows, games, development, catalog, patches):
    start, end = games["creation"], games["end"]
    pivot = np.quantile(start[development], 0.8, method="higher")
    fit, test = development & (end < pivot), development & (start >= pivot)
    report = {
        "cutoff": int(pivot),
        "fitGames": int(fit.sum()),
        "testGames": int(test.sum()),
        "hiddenTransfer": transfer(rows, games, fit, test, catalog, patches),
    }
    priors = fit_prior(rows, fit)
    groups = defaultdict(list)
    roles = defaultdict(list)
    contexts = defaultdict(list)
    role_cells = defaultdict(list)
    paths = []
    rng = np.random.default_rng(451)
    for i, role in enumerate(ROLES):
        population = rows[:, i::5].ravel()
        keys = population["champion"].astype(np.int64) + 65536 * population[
            "patch"
        ].astype(np.int64)
        ids = np.argsort(keys, kind="stable")
        for idx in np.split(ids, np.flatnonzero(np.diff(keys[ids])) + 1):
            if len(idx) < 60 or not test[idx // 2].any():
                continue
            data = population[idx]
            path = path_study(data, fit[idx // 2], test[idx // 2])
            if path:
                paths.append(path)
            prior = priors.get(str(data["patch"][0]), {})
            for label, values, slot, mask in comparison_sets(data, fit[idx // 2]):
                result = study(
                    data,
                    fit[idx // 2] & mask,
                    test[idx // 2] & mask,
                    values,
                    slot,
                    rng,
                    contexts,
                    prior.get(label, {}),
                )
                if result is not None:
                    groups[label].append(result)
                    roles[role].append(result)
                    role_cells[role, label].append(result)
    report["paths"] = {
        "comparisons": len(paths),
        "entering": int(sum(p[0] for p in paths)),
        "unfinishedRetained": int(sum(p[1] for p in paths)),
        "maxEffectiveN": max((p[2] for p in paths), default=0),
    }
    report["firstPurchaseContexts"] = {}
    for key, scores in contexts.items():
        n, marginal, contextual = np.sum(scores, axis=0)
        report["firstPurchaseContexts"][key] = {
            "testDecisions": int(n),
            "unconditionalLoss": float(marginal / n),
            "conditionalLoss": float(contextual / n),
        }
    report["decisions"] = {k: summarize(v) for k, v in groups.items()}
    report["roles"] = {role: summarize(roles[role]) for role in ROLES}
    report["byRole"] = {
        role: {k: summarize(role_cells[role, k]) for k in groups} for role in ROLES
    }
    report["eligible"] = {k: v["eligible"] for k, v in report["decisions"].items()}
    return report
