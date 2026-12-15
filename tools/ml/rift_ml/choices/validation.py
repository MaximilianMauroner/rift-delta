"""Offline falsification diagnostics, reported separately from recommendations."""

from collections import defaultdict

import numpy as np
from rift_ml.contracts.metrics import assert_placebo_centered, log_loss
from scipy.special import expit
from threadpoolctl import threadpool_limits

from .build_paths import BuildPathObservation, compare_paths
from .estimator import estimate, grouped_folds, logistic, totals
from .transfer import (
    ALIGNED,
    INVERTED,
    Entities,
    champion_class,
    empirical_fit,
    features,
    fit_transfer,
    item_alignment,
    nuisance_design,
)


def random_item_placebo(x, treatment, win, matches, players, z0=0.0, draws=64, seed=0):
    rng = np.random.default_rng(seed)
    effects = np.array(
        [
            estimate(x, rng.permutation(treatment), win, matches, players, z0).delta
            for _ in range(draws)
        ]
    )
    assert_placebo_centered(
        effects, atol=max(0.001, 1.96 * effects.std(ddof=1) / np.sqrt(draws))
    )
    return effects


def lead_balance(lead, treatment, propensity):
    lead, t, e = map(np.asarray, (lead, treatment, propensity))

    def diff(a, b):
        return float(np.average(lead, weights=a) - np.average(lead, weights=b))

    return {"raw": diff(t, 1 - t), "adjusted": diff(t * (1 - e), (1 - t) * e)}


def survivorship_null(n=12000, seed=13):
    rng = np.random.default_rng(seed)
    rows = []
    for i, (z, u, v, s, w) in enumerate(
        zip(rng.normal(size=n), *rng.random((4, n)), strict=True)
    ):
        arm = 1 if u < expit(z) else 2
        win = int(w < expit(z))
        items = (arm,)
        if s < (0.75 if win else 0.3):
            items += (3 if v < (0.25 if arm == 1 else 0.8) else 4,)
        rows.append(BuildPathObservation(str(i), str(i % 500), items, win, (z, z)))
    return compare_paths(rows, (1, 3), (2, 3))


@threadpool_limits.wrap(limits=1, user_api="blas")
def hidden_champion_ll(rows, kits, embeddings=None):
    """Only kit, item and optional frozen entity vectors enter either model."""
    rows = [r for r in rows if r.kind in ("component", "boot", "legendary")]
    entities = Entities(kits, embeddings)
    champions = np.array([r.champion for r in rows])
    if len(set(champions)) < 5:
        raise ValueError("Need five distinct champions")
    folds = grouped_folds(champions)
    x = features(
        np.array([entities.champion(r.patch, r.champion) for r in rows]),
        np.array([entities.action(r.patch, r.kind, r.action) for r in rows]),
    )
    y = np.array([r.win for r in rows])
    cells = np.array([str((r.champion, r.action)) for r in rows])
    pred, base = np.empty((2, len(rows)))
    for f in range(5):
        train, test = folds != f, folds == f
        p = y[train].mean()
        offset = np.log(p / (1 - p))
        beta, *_, intercept = empirical_fit(
            x[train], y[train], np.full(train.sum(), offset), cells[train]
        )
        pred[test] = expit(offset + intercept + x[test] @ beta)
        base[test] = p
    return {
        "hiddenLogLoss": log_loss(y, pred),
        "baselineLogLoss": log_loss(y, base),
        "champions": len(set(champions)),
        "folds": 5,
    }


GAIN_TOLERANCE = 1e-6


def _design(rows, entities, context=True, controls=True):
    """Champion, action and interaction context, plus the shared nuisance
    main effects every compared model receives."""
    c = np.array([entities.champion(r.patch, r.champion) for r in rows])
    a = np.array([entities.action(r.patch, r.kind, r.action) for r in rows])
    observed = np.array([entities.context(r) for r in rows], float).reshape(len(rows), -1)
    ctx = observed if context else np.zeros((len(rows), 0))
    return c, a, ctx, nuisance_design(rows, c, observed, controls)


def _loss(logit, y):
    return np.logaddexp(0, logit) - y * logit


def _gain(base, model, matches):
    """Mean held-out loss reduction and its match-clustered standard error."""
    diff = base - model
    mean = float(diff.mean())
    sums = totals(diff - mean, matches)
    n = len(sums)
    se = float(np.sqrt(n / (n - 1) * (sums @ sums)) / len(diff)) if n > 1 else float("nan")
    return mean, se


def prepare_transfer_folds(rows, kit, seed=0):
    """Precompute the 5 hidden-champion train/test common-support folds once."""
    from .serve import _interleave_by_cost, common_support, decision_point

    rows = list(rows)
    folds = (
        grouped_folds([r.match for r in rows], seed=seed)
        if len({r.match for r in rows}) > 1
        else np.zeros(len(rows), int)
    )
    prepared = []
    for f in range(5):
        train = common_support(
            [r for r, m in zip(rows, folds) if r.champion % 5 != f and m != f], kit
        )
        options = {r.action for r in train}
        if len(options) < 2 or len({r.win for r in train}) < 2:
            continue
        ordered = _interleave_by_cost(options, kit) if rows and rows[0].kind in ("legendary", "boot", "component", "shop") else options
        test = [
            p
            for r, m in zip(rows, folds)
            if r.champion % 5 == f
            and m == f
            and r.weight == 1
            and r.action in options
            and (p := decision_point(r, ordered, kit))
        ]
        if not test:
            continue
        prepared.append((train, test, options))
    return prepared


def transfer_gates(
    rows,
    entities,
    kit,
    *,
    splits=(6, 42, 114),
    draws=2,
    seed=0,
    min_eval=100,
    max_smd=0.10,
    min_side=20,
    context=True,
    prepared=None,
):
    """Five-fold hidden-champion validation of the transfer prior.

    Fold f trains on champions with id % 5 != f in matches outside match fold f
    and scores current-patch decisions of champions id % 5 == f in match fold f,
    so neither the champion nor the scored games enter the fit. The transfer
    model must have strictly lower adjusted held-out logit loss than both a
    zero action effect and option-only shrinkage, rank no misaligned option
    first for a pure marksman or mage, not credit options to players already
    ahead before the decision, and beat fits on randomly permuted options.
    """
    if not context:
        splits = (6, 42)
    report = _transfer_gates(
        rows, entities, kit, splits, draws, seed, min_eval, max_smd, min_side, context, prepared
    )
    report["variant"] = "kit+context" if context else "kit"
    return _finite(report)


def _finite(value):
    """JSON-safe report: undefined statistics become None."""
    if isinstance(value, dict):
        return {k: _finite(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_finite(v) for v in value]
    if isinstance(value, float | np.floating):
        return float(value) if np.isfinite(value) else None
    if isinstance(value, np.integer):
        return int(value)
    return value


def _transfer_gates(
    rows, entities, kit, splits, draws, seed, min_eval, max_smd, min_side, context, prepared=None
):
    rows = list(rows)
    rng = np.random.default_rng(seed)
    use_controls = bool(rows and rows[0].ts)
    losses = {k: [] for k in ("zero", "option", "transfer")}
    y_all, matches_all = [], []
    leads, credit = [], []
    kit_checks = inversions = 0
    real_gain = 0.0
    placebo = np.zeros(draws)
    fitted = []
    if prepared is None:
        prepared = prepare_transfer_folds(rows, kit, seed=seed)
    for train, test, options in prepared:
        weight = np.array([r.weight for r in train])
        counts = defaultdict(float)
        for r in train:
            counts[r.action] += r.weight
        ref = max(sorted(counts), key=counts.get)
        c, a, ctx, controls = _design(train, entities, context, use_controls)
        mean = ctx.mean(axis=0)
        y = np.array([r.win for r in train], float)
        z0 = np.array([r.z0 for r in train])
        cells = np.array([str((r.champion, r.action)) for r in train])
        try:
            full = fit_transfer(features(c, a, ctx - mean), y, z0, cells, controls, weight, splits)
            option = fit_transfer(a, y, z0, cells, controls, weight, ())
        except (ValueError, np.linalg.LinAlgError):
            continue
        tc, ta, tctx, tcontrols = _design(test, entities, context, use_controls)
        ty = np.array([r.win for r in test], float)
        tz0 = np.array([r.z0 for r in test])
        # The zero-effect model shares every nuisance main effect.
        n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
        design0 = np.column_stack((np.ones(len(train)), (controls - n_mean) / n_sd))
        beta0 = logistic(design0, y, z0, weight=weight)[0]
        zero = tz0 + np.column_stack((np.ones(len(test)), (tcontrols - n_mean) / n_sd)) @ beta0
        tx = features(tc, ta, tctx - mean)
        l_zero = _loss(zero, ty)
        l_option = _loss(option.predict(ta, tz0, tcontrols), ty)
        l_full = _loss(full.predict(tx, tz0, tcontrols), ty)
        for k, v in (("zero", l_zero), ("option", l_option), ("transfer", l_full)):
            losses[k].append(v)
        y_all.append(ty)
        matches_all.extend(r.match for r in test)
        real_gain += float((l_zero - l_full).sum())
        fitted.append((train, test, c, a, ctx, mean, y, z0, controls, weight, ta, tx, tz0, tcontrols, ty, l_zero))
        # Credit given to the chosen option over the fold reference, per decision.
        ref_vec = entities.action(test[0].patch, test[0].kind, ref)
        chosen = np.array([r.action != ref for r in test])
        delta = features(tc, ta - ref_vec, tctx - mean) @ full.weights
        leads.extend(r.lead for r, keep in zip(test, chosen) if keep)
        credit.extend(delta[chosen])
        # Kit inversions among held-out pure marksmen and mages.
        align = {o: item_alignment(kit, o) for o in options}
        for champion in sorted({r.champion for r in test}):
            role = champion_class(kit, champion)
            if not role:
                continue
            good = [o for o in options if align[o] == ALIGNED[role]]
            bad = [o for o in options if align[o] == INVERTED[role]]
            if not good or not bad:
                continue
            mine = [i for i, r in enumerate(test) if r.champion == champion]
            cvec = tc[mine[0]]
            cbar = tctx[mine].mean(axis=0) - mean
            vecs = np.array([entities.action(test[0].patch, test[0].kind, o) for o in good + bad])
            score = features(
                np.broadcast_to(cvec, (len(vecs), len(cvec))),
                vecs - ref_vec,
                np.broadcast_to(cbar, (len(vecs), len(cbar))),
            ) @ full.weights
            kit_checks += 1
            best_good, best_bad = score[: len(good)].max(), score[len(good) :].max()
            inversions += int(best_bad > max(best_good, 0) + 1e-12)
    evaluated = int(sum(len(v) for v in y_all))
    report = {"evaluated": evaluated, "folds": len(y_all), "passed": False, "reasons": []}
    if evaluated < min_eval:
        report["reasons"].append("insufficient held-out decisions")
        return report
    loss = {k: np.concatenate(v) for k, v in losses.items()}
    matches_all = np.array(matches_all)
    report["logLoss"] = {k: float(v.mean()) for k, v in loss.items()}
    report["gainVsZero"], report["seVsZero"] = _gain(loss["zero"], loss["transfer"], matches_all)
    report["gainVsOption"], report["seVsOption"] = _gain(loss["option"], loss["transfer"], matches_all)
    report["kitChecks"], report["kitInversions"] = kit_checks, inversions
    credit, leads = np.array(credit), np.array(leads, float)
    pos, neg = credit > 1e-9, credit < -1e-9
    if not (pos.any() or neg.any()):
        smd = 0.0
    elif min(pos.sum(), neg.sum()) >= min_side:
        smd = float((leads[pos].mean() - leads[neg].mean()) / max(leads.std(), 1e-8))
    else:
        smd = float("nan")
    report["leadSmd"] = smd
    reasons = report["reasons"]
    # Strictly lower beyond floating-point noise: an unselected model ties zero.
    if not report["gainVsZero"] > GAIN_TOLERANCE:
        reasons.append("not better than zero effect")
    if not report["gainVsOption"] > GAIN_TOLERANCE:
        reasons.append("not better than option-only shrinkage")
    if inversions:
        reasons.append("kit inversion")
    if not abs(smd) <= max_smd:
        reasons.append("pre-decision lead bias")
    if reasons:
        return report
    # Random-option placebo: permute options among training decisions and refit.
    for d in range(draws):
        for train, test, c, a, ctx, mean, y, z0, controls, weight, ta, tx, tz0, tcontrols, ty, l_zero in fitted:
            perm = rng.permutation(len(train))
            cells = np.array([str((r.champion, train[j].action)) for r, j in zip(train, perm)])
            try:
                fake = fit_transfer(features(c, a[perm], ctx - mean), y, z0, cells, controls, weight, splits)
            except (ValueError, np.linalg.LinAlgError):
                continue
            placebo[d] += float((l_zero - _loss(fake.predict(tx, tz0, tcontrols), ty)).sum())
    report["placeboGains"] = (placebo / evaluated).tolist()
    if draws and not real_gain > placebo.max():
        reasons.append("random-option placebo")
    report["passed"] = not reasons
    return report
