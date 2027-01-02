"""Offline falsification diagnostics, reported separately from recommendations."""

import multiprocessing
import os
import struct
import subprocess
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from itertools import batched

import numpy as np
from rift_ml import native
from rift_ml.contracts.metrics import assert_placebo_centered, log_loss
from scipy.special import expit
from threadpoolctl import threadpool_limits

from .build_paths import BuildPathObservation, compare_paths
from .estimator import _factorize, design, estimate, grouped_folds, logistic, totals
from .transfer import (
    ALIGNED,
    INVERTED,
    ActionFeatures,
    Entities,
    _logistic_cuda,
    champion_class,
    empirical_fit,
    features,
    fit_transfer,
    item_alignment,
    nuisance_design,
)


@threadpool_limits.wrap(limits=1, user_api="blas")
def _placebo_block(x_arr, y_arr, offset, folds, permutations):
    """Keep only the reusable training and test slices for each fold."""
    fold_ids = np.unique(folds)
    fold_cache = []
    for f in fold_ids:
        train, test = folds != f, folds == f
        z = design(x_arr, train)
        fold_cache.append((
            train, test, z[train], z[test], y_arr[train], offset[train], offset[test],
            np.zeros(train.sum()),
        ))
    del z

    def placebo_delta(t_perm):
        t = np.asarray(t_perm, dtype=np.float64)
        e, m0, m1 = np.empty((3, len(y_arr)))
        for train, test, z_tr, z_te, y_train, base_train, base_test, zeros in fold_cache:
            t_tr = t[train]
            if len(np.unique(t_tr)) < 2:
                raise ValueError("Insufficient fold support")
            b_e = logistic(z_tr, t_tr, zeros, need_hessian=False)[0]
            e[test] = expit(z_te @ b_e)
            for arm, pred in ((0, m0), (1, m1)):
                sel = t_tr == arm
                y_sub = y_train[sel]
                if len(np.unique(y_sub)) < 2:
                    raise ValueError("Insufficient fold support")
                b_m = logistic(z_tr[sel], y_sub, base_train[sel], need_hessian=False)[0]
                pred[test] = expit(base_test + z_te @ b_m)
        e = e.clip(1e-6, 1 - 1e-6)
        h = e * (1 - e)
        w1, w0 = t * (1 - e), (1 - t) * e
        num = h * (m1 - m0) + w1 * (y_arr - m1) - w0 * (y_arr - m0)
        return float(num.sum() / h.sum())

    return list(map(placebo_delta, permutations))


_PLACEBO_MAGIC = b"C3PL"
_PLACEBO_VERSION = 1


def _run_placebo_native(x_arr, y_arr, offset, folds, perms, threads):
    binary = native.binary("ml-choices")
    if binary is None:
        return None
    x_c = np.ascontiguousarray(x_arr, dtype=np.float64)
    y_c = np.ascontiguousarray(y_arr, dtype=np.float64)
    off_c = np.ascontiguousarray(offset, dtype=np.float64)
    folds_c = np.ascontiguousarray(folds, dtype=np.int32)
    perms_c = np.ascontiguousarray(perms, dtype=np.uint8)
    draws, n = perms_c.shape
    p = x_c.shape[1]
    payload = b"".join((
        _PLACEBO_MAGIC,
        struct.pack("<IIII", _PLACEBO_VERSION, n, p, draws),
        x_c.tobytes(),
        y_c.tobytes(),
        off_c.tobytes(),
        folds_c.tobytes(),
        perms_c.tobytes(),
    ))
    try:
        proc = subprocess.run(
            [str(binary), "--solve-placebo", "--threads", str(max(1, int(threads)))],
            input=payload,
            capture_output=True,
            check=False,
        )
    except OSError:
        return None
    if proc.returncode != 0 or len(proc.stdout) < 9 or proc.stdout[:4] != _PLACEBO_MAGIC:
        return None
    ver, ok = struct.unpack_from("<IB", proc.stdout, 4)
    if ver != _PLACEBO_VERSION or not ok:
        if ver == _PLACEBO_VERSION and not ok:
            raise ValueError("Insufficient fold support")
        return None
    if len(proc.stdout) < 9 + 8 * draws:
        return None
    effects = np.frombuffer(proc.stdout, dtype="<f8", count=draws, offset=9).copy()
    return effects


def random_item_placebo(x, treatment, win, matches, players, z0=0.0, draws=64, seed=0, *, workers=None):
    """Run independent draws in seeded order, then check the complete sample."""
    rng = np.random.default_rng(seed)
    x_arr = np.asarray(x, dtype=np.float64)
    y_arr = np.asarray(win, dtype=np.float64)
    offset = np.broadcast_to(np.asarray(z0, dtype=np.float64), y_arr.shape)
    folds = grouped_folds(matches, k=5, seed=0)
    inputs = (x_arr, y_arr, offset, folds)
    if workers is None:
        limit = int(os.environ.get("RIFT_ML_WORKERS", "").strip() or 1)
        workers = min(4, limit) if len(y_arr) >= 10_000 and draws >= 16 else 1
    t_arr = np.asarray(treatment)
    perm_list = [rng.permutation(t_arr) for _ in range(draws)]
    native_threads = int(os.environ.get("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1))
    effects = None
    if draws >= 2 and len(y_arr) >= 500:
        perms_u8 = np.asarray(perm_list, dtype=np.uint8)
        effects = _run_placebo_native(x_arr, y_arr, offset, folds, perms_u8, native_threads)
    if effects is None:
        if workers <= 1 or draws < 2:
            effects = np.array(_placebo_block(*inputs, perm_list))
        else:
            # Generate draws only in the parent and collect in submission order.
            # Limit the in-flight data to one block of up to 16 draws per worker.
            size = min(16, (draws + workers - 1) // workers)
            with ProcessPoolExecutor(
                max_workers=workers, mp_context=multiprocessing.get_context("spawn")
            ) as pool:
                results = []
                for group in batched(batched(perm_list, size), workers):
                    jobs = [pool.submit(_placebo_block, *inputs, block) for block in group]
                    for job in jobs:
                        results.extend(job.result())
                effects = np.array(results)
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


def _hidden_split(folds, matches, fold):
    test = folds == fold
    # Teammates and opponents share the scored outcome, even across champion folds.
    train = ~np.isin(matches, matches[test])
    if not train.any():
        raise ValueError("No independent matches for hidden champion evaluation")
    return train, test


def hidden_champion_ll_arrays(patches, champions, action0, win, kits, embeddings=None, *, matches):
    """Vectorized parallel-fold equivalent of `hidden_champion_ll` for legendary slot-1 arrays."""
    from concurrent.futures import ThreadPoolExecutor

    entities = Entities(kits, embeddings)
    champions = np.asarray(champions, dtype=np.int64)
    action0 = np.asarray(action0, dtype=np.int64)
    y = np.asarray(win, dtype=np.float64)
    uniq_champs = np.unique(champions)
    if len(uniq_champs) < 5:
        raise ValueError("Need five distinct champions")
    folds = grouped_folds(champions)
    match_ids, _ = _factorize(matches)
    uniq_patches = sorted(set(patches))
    p_map = {p: i for i, p in enumerate(uniq_patches)}
    p_idx = np.fromiter((p_map[p] for p in patches), dtype=np.int32, count=len(patches))
    max_c = int(max(max(uniq_champs), max(c for p in uniq_patches for c in kits[p].champions))) + 1
    max_i = int(max(max(action0), max(i for p in uniq_patches for i in kits[p].items))) + 1
    c_tbl = np.zeros((len(uniq_patches), max_c, 6), dtype=np.float64)
    i_tbl = np.zeros((len(uniq_patches), max_i, 6), dtype=np.float64)
    for pi, p in enumerate(uniq_patches):
        for cid, vec in entities.vectors[p, "champion"].items():
            if 0 <= cid < max_c:
                c_tbl[pi, cid] = vec
        for iid, vec in entities.vectors[p, "item"].items():
            if 0 <= iid < max_i:
                i_tbl[pi, iid] = vec
    x = features(c_tbl[p_idx, champions], i_tbl[p_idx, action0])
    cells = champions * (max_i + 1) + action0
    pred, base = np.empty((2, len(y)))

    def _fit_fold(f):
        train, test = _hidden_split(folds, match_ids, f)
        p_val = y[train].mean()
        offset = np.log(p_val / (1 - p_val))
        # Number the cells by first appearance in the training rows, as `hidden_champion_ll` does.
        # It sums over them in that order.
        train_cells, _ = _factorize(cells[train].tolist())
        beta, *_, intercept = empirical_fit(
            x[train], y[train], np.full(int(train.sum()), offset), train_cells
        )
        return test, expit(offset + intercept + x[test] @ beta), p_val

    with threadpool_limits(limits=1, user_api="blas"):
        with ThreadPoolExecutor(max_workers=5) as ex:
            for test, pr, p_val in ex.map(_fit_fold, range(5)):
                pred[test] = pr
                base[test] = p_val
    return {
        "hiddenLogLoss": log_loss(y, pred),
        "baselineLogLoss": log_loss(y, base),
        "champions": int(len(uniq_champs)),
        "folds": 5,
    }


def hidden_champion_ll(rows, kits, embeddings=None):
    """Only kit, item and optional frozen entity vectors enter either model."""
    rows = [r for r in rows if r.kind in ("component", "boot", "legendary")]
    entities = Entities(kits, embeddings)
    champions = np.array([r.champion for r in rows])
    if len(set(champions)) < 5:
        raise ValueError("Need five distinct champions")
    folds = grouped_folds(champions)
    match_ids, _ = _factorize([r.match for r in rows])
    x = features(
        np.array([entities.champion(r.patch, r.champion) for r in rows]),
        np.array([entities.action(r.patch, r.kind, r.action) for r in rows]),
    )
    y = np.array([r.win for r in rows])
    cells = [(r.champion, r.action) for r in rows]
    pred, base = np.empty((2, len(rows)))
    for f in range(5):
        train, test = _hidden_split(folds, match_ids, f)
        p = y[train].mean()
        offset = np.log(p / (1 - p))
        train_cells = [c for c, keep in zip(cells, train, strict=True) if keep]
        beta, *_, intercept = empirical_fit(
            x[train], y[train], np.full(train.sum(), offset), train_cells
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
    from .serve import (
        ITEM_CHOICES,
        _decision_point_fast,
        _interleave_by_cost,
        _kit_tables,
        by_action,
        common_support,
        players,
    )

    rows = list(rows)
    if not rows:
        return []
    is_item = rows[0].kind in ITEM_CHOICES
    if is_item:
        # A subset fold cannot exceed the superset's distinct-player count per option.
        if sum(1 for grp in by_action(rows).values() if players(grp) >= 40) < 2:
            return []
    folds = (
        grouped_folds([r.match for r in rows], seed=seed)
        if len({r.match for r in rows}) > 1
        else np.zeros(len(rows), int)
    )
    tables = _kit_tables(kit) if is_item else None
    trace_cache = {} if rows[0].kind == "legendary" else None
    dp_cache = {} if is_item else None
    prepared = []
    for f in range(5):
        train = common_support(
            [r for r, m in zip(rows, folds) if r.champion % 5 != f and m != f],
            kit,
            trace_cache=trace_cache,
            dp_cache=dp_cache,
        )
        options = {r.action for r in train}
        if len(options) < 2 or len({r.win for r in train}) < 2:
            continue
        if is_item:
            ordered = _interleave_by_cost(options, kit)
            gold = tables[0]
            costs = [gold[a[0]] if a and a[0] in gold else 0 for a in ordered]
            min_g, max_g = min(costs), max(costs)
            sub_cache = dp_cache.setdefault(frozenset(options), {})
            test = []
            for r, m in zip(rows, folds):
                if r.champion % 5 == f and m == f and r.weight == 1 and r.action in options:
                    rid = id(r)
                    p = sub_cache.get(rid)
                    if p is None and rid not in sub_cache:
                        p = _decision_point_fast(r, ordered, kit, tables, min_g, max_g, trace_cache)
                        sub_cache[rid] = p
                    if p is not None:
                        test.append(p)
        else:
            test = [
                r
                for r, m in zip(rows, folds)
                if r.champion % 5 == f and m == f and r.weight == 1 and r.action in options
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
    shared_cache=None,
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
        rows, entities, kit, splits, draws, seed, min_eval, max_smd, min_side, context, prepared, shared_cache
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
    rows, entities, kit, splits, draws, seed, min_eval, max_smd, min_side, context, prepared=None, shared_cache=None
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
    for fold_idx, (train, test, options) in enumerate(prepared):
        cached = shared_cache.get(fold_idx) if shared_cache is not None else None
        if cached is not None:
            if cached is False:
                continue
            (
                weight, ref, c, a, observed_ctx, controls, y, z0, cells,
                nuisance_cache, tc, ta, t_observed_ctx, tcontrols, ty, tz0,
                l_zero, l_option,
            ) = cached
            ctx = observed_ctx if context else np.zeros((len(train), 0))
            tctx = t_observed_ctx if context else np.zeros((len(test), 0))
            mean = ctx.mean(axis=0)
            try:
                full = fit_transfer(
                    features(c, a, ctx - mean),
                    y,
                    z0,
                    cells,
                    controls,
                    weight,
                    splits,
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                continue
        else:
            weight = np.array([r.weight for r in train])
            counts = defaultdict(float)
            for r in train:
                counts[r.action] += r.weight
            ref = max(sorted(counts), key=counts.get)
            c, a, observed_ctx, controls = _design(train, entities, True, use_controls)
            ctx = observed_ctx if context else np.zeros((len(train), 0))
            mean = ctx.mean(axis=0)
            y = np.array([r.win for r in train], float)
            z0 = np.array([r.z0 for r in train])
            cells = [(r.champion, r.action) for r in train]
            # Fit the shared nuisance model once per fold and reuse across full, option, zero, placebo, and fallback.
            n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
            nuisance = (controls - n_mean) / n_sd
            design0 = np.column_stack((np.ones(len(train)), nuisance))
            try:
                use_gpu = False
                if os.getenv("RIFT_ML_C3_GPU", "1") != "0" and len(design0) >= 4096:
                    try:
                        import torch

                        use_gpu = torch.cuda.is_available()
                    except ImportError:
                        use_gpu = False
                if use_gpu:
                    try:
                        beta0 = _logistic_cuda(design0, y, z0, 1.0, weight, need_hessian=False)[0]
                    except (ValueError, RuntimeError, np.linalg.LinAlgError):
                        beta0 = logistic(design0, y, z0, weight=weight, need_hessian=False)[0]
                else:
                    beta0 = logistic(design0, y, z0, weight=weight, need_hessian=False)[0]
                nuisance_cache = (n_mean, n_sd, nuisance, z0 + design0 @ beta0)
                option = fit_transfer(
                    a,
                    y,
                    z0,
                    cells,
                    controls,
                    weight,
                    (),
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                if shared_cache is not None:
                    shared_cache[fold_idx] = False
                continue
            tc, ta, t_observed_ctx, tcontrols = _design(test, entities, True, use_controls)
            tctx = t_observed_ctx if context else np.zeros((len(test), 0))
            ty = np.array([r.win for r in test], float)
            tz0 = np.array([r.z0 for r in test])
            zero = tz0 + np.column_stack((np.ones(len(test)), (tcontrols - n_mean) / n_sd)) @ beta0
            l_zero = _loss(zero, ty)
            l_option = _loss(option.predict(ta, tz0, tcontrols), ty)
            if shared_cache is not None:
                shared_cache[fold_idx] = (
                    weight, ref, c, a, observed_ctx, controls, y, z0, cells,
                    nuisance_cache, tc, ta, t_observed_ctx, tcontrols, ty, tz0,
                    l_zero, l_option,
                )
            try:
                full = fit_transfer(
                    features(c, a, ctx - mean),
                    y,
                    z0,
                    cells,
                    controls,
                    weight,
                    splits,
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                continue
        tx = features(tc, ta, tctx - mean)
        l_full = _loss(full.predict(tx, tz0, tcontrols), ty)
        for k, v in (("zero", l_zero), ("option", l_option), ("transfer", l_full)):
            losses[k].append(v)
        y_all.append(ty)
        matches_all.extend(r.match for r in test)
        real_gain += float((l_zero - l_full).sum())
        fitted.append((train, test, c, a, ctx, mean, y, z0, controls, weight, ta, tx, tz0, tcontrols, ty, l_zero, nuisance_cache))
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
        for train, test, c, a, ctx, mean, y, z0, controls, weight, ta, tx, tz0, tcontrols, ty, l_zero, nuisance_cache in fitted:
            perm = rng.permutation(len(train))
            cells = [(r.champion, train[j].action) for r, j in zip(train, perm)]
            try:
                fake = fit_transfer(
                    features(c, a[perm], ctx - mean),
                    y,
                    z0,
                    cells,
                    controls,
                    weight,
                    splits,
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                continue
            placebo[d] += float((l_zero - _loss(fake.predict(tx, tz0, tcontrols), ty)).sum())
    report["placeboGains"] = (placebo / evaluated).tolist()
    if draws and not real_gain > placebo.max():
        reasons.append("random-option placebo")
    report["passed"] = not reasons
    return report


class _PackedEntityLookup:
    """Vectorized lookup tables for `(patch_idx, champion/action)` over `TransferRow` arrays."""

    def __init__(self, entities, patch_list, kind, options):
        self.entities = entities
        self.patch_list = patch_list
        self.kind = kind
        self.options = options
        n_p = len(patch_list)
        all_champs = sorted({c for p in patch_list for c in entities.kits[p].champions})
        self.max_champ = (max(all_champs) + 1) if all_champs else 1
        self.champ_vecs = np.zeros((n_p, self.max_champ, 6), dtype=np.float64)
        self.comp_vecs = np.zeros((n_p, self.max_champ, 3), dtype=np.float64)
        for pi, p in enumerate(patch_list):
            c_map = entities.vectors[p, "champion"]
            for cid, vec in c_map.items():
                if 0 <= cid < self.max_champ:
                    self.champ_vecs[pi, cid] = vec
                    self.comp_vecs[pi, cid] = entities._composition(p, cid)
        self.act_vecs = np.zeros((n_p, len(options), 6), dtype=np.float64)
        self.available = np.ones((n_p, len(options)), dtype=bool)
        for pi, p in enumerate(patch_list):
            for oi, opt in enumerate(options):
                # The packed vocabulary spans patches. Only item actions depend on the catalog.
                if kind not in ("runes", "spells") and any(
                    item not in entities.vectors[p, "item"] for item in opt or ()
                ):
                    self.available[pi, oi] = False
                    continue
                self.act_vecs[pi, oi] = entities.action(p, kind, opt)

    def design(self, sub, context=True, controls=True):
        p_idx = sub["patch_idx"]
        if not self.available[p_idx, sub["action_idx"]].all():
            raise ValueError("Observed action unavailable on its patch")
        c_ids = sub["champion"]
        c = self.champ_vecs[p_idx, c_ids]
        a = self.act_vecs[p_idx, sub["action_idx"]]
        ahead_ids = sub["ahead"]
        opp_ids = sub["opponent"]
        ahead_valid = (ahead_ids >= 0) & (ahead_ids < self.max_champ)
        opp_valid = (opp_ids >= 0) & (opp_ids < self.max_champ)
        ahead_comp = np.where(
            ahead_valid[:, None],
            self.comp_vecs[p_idx, np.where(ahead_valid, ahead_ids, 0)],
            0.0,
        )
        opp_comp = np.where(
            opp_valid[:, None],
            self.comp_vecs[p_idx, np.where(opp_valid, opp_ids, 0)],
            0.0,
        )
        has_fed = (ahead_ids != 0) & (sub["ahead_gold"] != 0)
        lead_k = np.where(
            has_fed,
            np.maximum(sub["ahead_gold"].astype(np.float64), 0.0) / 1000.0,
            0.0,
        )
        lane = (ahead_ids == opp_ids).astype(np.float64)
        fed = np.column_stack((lead_k, lead_k * lane, lead_k * (ahead_comp[:, 0] - ahead_comp[:, 1])))
        observed = np.column_stack((sub["enemy"], sub["ally"], ahead_comp, opp_comp, fed))
        ctx = observed if context else np.zeros((len(sub), 0), dtype=np.float64)
        blocks = []
        if controls:
            blocks.append(
                np.column_stack((
                    sub["z0"],
                    sub["ts"] / 60000.0,
                    sub["available_gold"],
                    sub["inventory_gold"],
                    sub["lead"],
                    sub["component_gold"],
                    sub["kills"],
                    sub["plates"],
                    sub["monsters"],
                    sub["skill"],
                )).astype(np.float64, copy=False)
            )
        blocks.append(c)
        blocks.append(observed)
        return c, a, ctx, np.column_stack(blocks)


def transfer_gates_packed(
    pool_arr,
    gate_folds,
    options,
    patch_list,
    patch,
    kind,
    lookup,
    kit,
    use_controls,
    *,
    splits=(6, 42, 114),
    draws=2,
    seed=0,
    min_eval=100,
    max_smd=0.10,
    min_side=20,
    context=True,
    shared_cache=None,
):
    """Vectorized equivalent of `transfer_gates` over Rust-emitted `TransferRow` arrays."""
    if not context:
        splits = (6, 42)
    rng = np.random.default_rng(seed)
    losses = {k: [] for k in ("zero", "option", "transfer")}
    y_all, matches_all = [], []
    leads, credit = [], []
    kit_checks = inversions = 0
    real_gain = 0.0
    placebo = np.zeros(draws)
    fitted = []
    n_opt = len(options)
    patch_i = patch_list.index(patch) if patch in patch_list else 0
    align_by_idx = [item_alignment(kit, o) for o in options]

    for fold_idx, (tr_idx, te_idx, fold_opt_indices) in enumerate(gate_folds):
        cached = shared_cache.get(fold_idx) if shared_cache is not None else None
        train_sub = pool_arr[tr_idx]
        test_sub = pool_arr[te_idx]
        if cached is not None:
            if cached is False:
                continue
            (
                weight, ref_idx, c, a, observed_ctx, controls, y, z0, cells_code,
                nuisance_cache, gram_cache, tc, ta, t_observed_ctx, tcontrols, ty, tz0,
                l_zero, l_option,
            ) = cached
            ctx = observed_ctx if context else np.zeros((len(train_sub), 0))
            tctx = t_observed_ctx if context else np.zeros((len(test_sub), 0))
            mean = ctx.mean(axis=0)
            try:
                full = fit_transfer(
                    ActionFeatures(c, a, ctx - mean),
                    y,
                    z0,
                    cells_code,
                    controls,
                    weight,
                    splits,
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                    gram_cache=gram_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                continue
        else:
            weight = train_sub["weight"].astype(np.float64, copy=False)
            act_tr = train_sub["action_idx"]
            mass_by_act = np.bincount(act_tr, weights=weight, minlength=n_opt)
            present = sorted(set(int(v) for v in fold_opt_indices), key=lambda oi: options[oi])
            ref_idx = max(present, key=lambda oi: float(mass_by_act[oi]))
            c, a, observed_ctx, controls = lookup.design(train_sub, True, use_controls)
            ctx = observed_ctx if context else np.zeros((len(train_sub), 0))
            mean = ctx.mean(axis=0)
            y = train_sub["win"].astype(np.float64)
            z0 = train_sub["z0"].astype(np.float64, copy=False)
            cells_code = train_sub["champion"].astype(np.int64) * max(1, n_opt) + act_tr.astype(np.int64)
            n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
            nuisance = (controls - n_mean) / n_sd
            design0 = np.column_stack((np.ones(len(train_sub)), nuisance))
            gram_cache = {}
            try:
                use_gpu = False
                if os.getenv("RIFT_ML_C3_GPU", "1") != "0" and len(design0) >= 4096:
                    try:
                        import torch

                        use_gpu = torch.cuda.is_available()
                    except ImportError:
                        use_gpu = False
                if use_gpu:
                    try:
                        beta0 = _logistic_cuda(design0, y, z0, 1.0, weight, need_hessian=False)[0]
                    except (ValueError, RuntimeError, np.linalg.LinAlgError):
                        beta0 = logistic(design0, y, z0, weight=weight, need_hessian=False)[0]
                else:
                    beta0 = logistic(design0, y, z0, weight=weight, need_hessian=False)[0]
                nuisance_cache = (n_mean, n_sd, nuisance, z0 + design0 @ beta0, beta0)
                # Fit full first so `gram_cache` populates all blocks (6, 42, 114); then `option`
                # ([:6]) and any `context=False` fallback ([:42]) reuse the exact Gram & cell sums.
                full_err = None
                try:
                    full = fit_transfer(
                        ActionFeatures(c, a, ctx - mean),
                        y,
                        z0,
                        cells_code,
                        controls,
                        weight,
                        splits,
                        need_hessian=False,
                        nuisance_cache=nuisance_cache,
                        gram_cache=gram_cache,
                    )
                except (ValueError, np.linalg.LinAlgError) as exc:
                    full_err = exc
                    full = None
                option = fit_transfer(
                    a,
                    y,
                    z0,
                    cells_code,
                    controls,
                    weight,
                    (),
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                    gram_cache=gram_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                if shared_cache is not None:
                    shared_cache[fold_idx] = False
                continue
            tc, ta, t_observed_ctx, tcontrols = lookup.design(test_sub, True, use_controls)
            tctx = t_observed_ctx if context else np.zeros((len(test_sub), 0))
            ty = test_sub["win"].astype(np.float64)
            tz0 = test_sub["z0"].astype(np.float64, copy=False)
            zero = tz0 + np.column_stack((np.ones(len(test_sub)), (tcontrols - n_mean) / n_sd)) @ beta0
            l_zero = _loss(zero, ty)
            l_option = _loss(option.predict(ta, tz0, tcontrols), ty)
            if shared_cache is not None:
                shared_cache[fold_idx] = (
                    weight, ref_idx, c, a, observed_ctx, controls, y, z0, cells_code,
                    nuisance_cache, gram_cache, tc, ta, t_observed_ctx, tcontrols, ty, tz0,
                    l_zero, l_option,
                )
            if full_err is not None:
                continue

        tx = features(tc, ta, tctx - mean)
        l_full = _loss(full.predict(tx, tz0, tcontrols), ty)
        for k, v in (("zero", l_zero), ("option", l_option), ("transfer", l_full)):
            losses[k].append(v)
        y_all.append(ty)
        matches_all.append(test_sub["match_code"])
        real_gain += float((l_zero - l_full).sum())
        fitted.append((
            train_sub, c, a, ctx, mean, y, z0, controls, weight, tx, tz0, tcontrols, ty, l_zero, nuisance_cache
        ))
        te_p0 = int(test_sub["patch_idx"][0]) if len(test_sub) else patch_i
        ref_vec = lookup.act_vecs[te_p0, ref_idx]
        chosen = test_sub["action_idx"] != ref_idx
        if chosen.any():
            delta = features(tc[chosen], ta[chosen] - ref_vec, tctx[chosen] - mean) @ full.weights
            leads.append(test_sub["lead"][chosen].astype(np.float64))
            credit.append(delta)
        te_champs = test_sub["champion"]
        for champ in np.unique(te_champs):
            cid = int(champ)
            role = champion_class(kit, cid)
            if not role:
                continue
            good = [oi for oi in fold_opt_indices if align_by_idx[oi] == ALIGNED[role]]
            bad = [oi for oi in fold_opt_indices if align_by_idx[oi] == INVERTED[role]]
            if not good or not bad:
                continue
            mine = np.flatnonzero(te_champs == champ)
            cvec = tc[mine[0]]
            cbar = tctx[mine].mean(axis=0) - mean
            vecs = lookup.act_vecs[te_p0, good + bad]
            score = features(
                np.broadcast_to(cvec, (len(vecs), len(cvec))),
                vecs - ref_vec,
                np.broadcast_to(cbar, (len(vecs), len(cbar))),
            ) @ full.weights
            kit_checks += 1
            best_good, best_bad = score[: len(good)].max(), score[len(good) :].max()
            inversions += int(best_bad > max(best_good, 0) + 1e-12)

    evaluated = int(sum(len(v) for v in y_all))
    report = {
        "evaluated": evaluated,
        "folds": len(y_all),
        "passed": False,
        "reasons": [],
        "variant": "kit+context" if context else "kit",
    }
    if evaluated < min_eval:
        report["reasons"].append("insufficient held-out decisions")
        return _finite(report)
    loss = {k: np.concatenate(v) for k, v in losses.items()}
    matches_arr = np.concatenate(matches_all)
    report["logLoss"] = {k: float(v.mean()) for k, v in loss.items()}
    report["gainVsZero"], report["seVsZero"] = _gain(loss["zero"], loss["transfer"], matches_arr)
    report["gainVsOption"], report["seVsOption"] = _gain(loss["option"], loss["transfer"], matches_arr)
    report["kitChecks"], report["kitInversions"] = kit_checks, inversions
    credit_arr = np.concatenate(credit) if credit else np.empty(0, dtype=np.float64)
    leads_arr = np.concatenate(leads) if leads else np.empty(0, dtype=np.float64)
    pos, neg = credit_arr > 1e-9, credit_arr < -1e-9
    if not (pos.any() or neg.any()):
        smd = 0.0
    elif min(pos.sum(), neg.sum()) >= min_side:
        smd = float((leads_arr[pos].mean() - leads_arr[neg].mean()) / max(leads_arr.std(), 1e-8))
    else:
        smd = float("nan")
    report["leadSmd"] = smd
    reasons = report["reasons"]
    if not report["gainVsZero"] > GAIN_TOLERANCE:
        reasons.append("not better than zero effect")
    if not report["gainVsOption"] > GAIN_TOLERANCE:
        reasons.append("not better than option-only shrinkage")
    if inversions:
        reasons.append("kit inversion")
    if not abs(smd) <= max_smd:
        reasons.append("pre-decision lead bias")
    if reasons:
        return _finite(report)
    for d in range(draws):
        for (
            train_sub, c, a, ctx, mean, y, z0, controls, weight, tx, tz0, tcontrols, ty, l_zero, nuisance_cache
        ) in fitted:
            perm = rng.permutation(len(train_sub))
            cells_perm = train_sub["champion"].astype(np.int64) * max(1, n_opt) + train_sub["action_idx"][perm].astype(np.int64)
            try:
                fake = fit_transfer(
                    ActionFeatures(c, a[perm], ctx - mean),
                    y,
                    z0,
                    cells_perm,
                    controls,
                    weight,
                    splits,
                    need_hessian=False,
                    nuisance_cache=nuisance_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                continue
            placebo[d] += float((l_zero - _loss(fake.predict(tx, tz0, tcontrols), ty)).sum())
    report["placeboGains"] = (placebo / evaluated).tolist()
    if draws and not real_gain > placebo.max():
        reasons.append("random-option placebo")
    report["passed"] = not reasons
    return _finite(report)
