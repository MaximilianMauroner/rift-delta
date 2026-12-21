"""Train once, serve cell summaries and finite-dimensional contrasts."""

import json
import multiprocessing
import os
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from dataclasses import replace
from itertools import groupby
from pathlib import Path

import numpy as np
from rift_ml.contracts.manifest import verify_manifest, write_manifest
from scipy.special import expit
from threadpoolctl import threadpool_limits

from .build_paths import BuildPathObservation, compare_alternatives, first_differing_slot
from .estimator import PatchPool, _factorize, estimate, estimate_direct_batch, shrink
from .extract import composition, extract
from .runes import CellIndex, matchup_effect
from .transfer import (
    COMPOSITION_WIDTH,
    INVERTED,
    Entities,
    champion_class,
    empirical_fit,
    features,
    item_alignment,
    nuisance_design,
)
from .validation import _PackedEntityLookup, prepare_transfer_folds, transfer_gates, transfer_gates_packed

Z90 = 1.6448536269514722
TOSS_UP_MAX_BOUND = 0.03


def _supported_fork(share, overlap, imbalance):
    """Necessary for every non-descriptive path tier (no transfer donors)."""
    return share >= 0.05 and overlap >= 0.25 and imbalance <= 0.15


def tier(delta, se, n, share, overlap, imbalance, transferred=0):
    if not np.isfinite(se) or se <= 0:
        return "Descriptive"
    if delta > Z90 * se:
        if n >= 150 and share >= 0.08 and overlap >= 0.35 and imbalance <= 0.10:
            return "Strong"
        if n >= 40 and _supported_fork(share, overlap, imbalance):
            return "Lean"
        return "Transferred" if n < 40 and transferred >= 40 else "Descriptive"
    if (
        n >= 40
        and _supported_fork(share, overlap, imbalance)
        and abs(delta) + Z90 * se <= TOSS_UP_MAX_BOUND
    ):
        return "Toss-up"
    return "Descriptive"


import threading

_KIT_CACHE = {}
_KIT_CACHE_LOCK = threading.Lock()


def _kit_tables(kit):
    key = id(kit)
    with _KIT_CACHE_LOCK:
        entry = _KIT_CACHE.get(key)
        if entry is not None and entry[0] is kit:
            return entry[1]
    items = kit.items
    gold = {i: item.gold_total for i, item in items.items()}
    build = {i: tuple(c for c in item.build_from if c in items) for i, item in items.items()}
    purchasable = {i: bool(getattr(item, "purchasable", True)) for i, item in items.items()}
    parts = {}

    def collect(i):
        if i in parts:
            return parts[i]
        acc = set()
        for c in build[i]:
            acc.add(c)
            acc.update(collect(c))
        res = frozenset(acc)
        parts[i] = res
        return res

    for i in items:
        collect(i)
    # tables: (gold, build, purchasable, parts, cost_cache, recipe_cache, raw_cost_cache, raw_recipe_cache, inv_gold_cache)
    tables = (gold, build, purchasable, parts, {}, {}, {}, {}, {})
    with _KIT_CACHE_LOCK:
        if len(_KIT_CACHE) > 16:
            _KIT_CACHE.clear()
        _KIT_CACHE[key] = (kit, tables)
    return tables


def _cost_fast(tables, item, inventory):
    if not item:
        return 0
    gold, build, _, parts, cost_cache, _, raw_cost_cache, _, _ = tables
    if not inventory:
        return gold[item]
    raw_key = (item, inventory)
    hit = raw_cost_cache.get(raw_key)
    if hit is not None:
        return hit
    rp = parts[item]
    if not rp:
        val = gold[item]
        if len(raw_cost_cache) < 500_000:
            raw_cost_cache[raw_key] = val
        return val
    rel = tuple(sorted(x for x in inventory if x in rp))
    if not rel:
        val = gold[item]
        if len(raw_cost_cache) < 500_000:
            raw_cost_cache[raw_key] = val
        return val
    ckey = (item, rel)
    hit = cost_cache.get(ckey)
    if hit is not None:
        if len(raw_cost_cache) < 500_000:
            raw_cost_cache[raw_key] = hit
        return hit
    bag = list(rel)

    def discount(i):
        if i in bag:
            bag.remove(i)
            return gold[i]
        return sum(discount(c) for c in build[i])

    val = gold[item] - sum(discount(c) for c in build[item])
    if len(cost_cache) < 200_000:
        cost_cache[ckey] = val
    if len(raw_cost_cache) < 500_000:
        raw_cost_cache[raw_key] = val
    return val


def _recipe_fast(tables, item, inventory):
    _, build, _, parts, _, recipe_cache, _, raw_recipe_cache, _ = tables
    raw_key = (item, inventory)
    hit = raw_recipe_cache.get(raw_key)
    if hit is not None:
        return hit
    rp = parts[item]
    rel = tuple(sorted(x for x in inventory if x in rp)) if (inventory and rp) else ()
    rkey = (item, rel)
    hit = recipe_cache.get(rkey)
    if hit is not None:
        if len(raw_recipe_cache) < 500_000:
            raw_recipe_cache[raw_key] = hit
        return hit
    bag = list(rel)
    counts = Counter()

    def visit(parent):
        for part in build[parent]:
            if part in bag:
                bag.remove(part)
            else:
                counts[part] += 1
                visit(part)

    visit(item)
    if len(recipe_cache) < 200_000:
        recipe_cache[rkey] = counts
    if len(raw_recipe_cache) < 500_000:
        raw_recipe_cache[raw_key] = counts
    return counts


def cost(kit, item, inventory):
    if not item:
        return 0
    return _cost_fast(_kit_tables(kit), item, inventory)


def affordable(row, action, kit):
    if row.kind == "shop" and not row.gold_exact:
        return False
    return _cost_fast(_kit_tables(kit), action[0] if action else None, row.inventory) <= row.available_gold


ITEM_CHOICES = ("legendary", "boot", "component", "shop")


def recipe(kit, item, inventory=()):
    """Outstanding recipe node counts, consuming each owned copy at most once."""
    return Counter(_recipe_fast(_kit_tables(kit), item, inventory))


def _consume_fast(tables, item, bag):
    """Apply buying `item` to `bag` in place, removing consumed subcomponents."""
    gold, build = tables[0], tables[1]

    def discount(part):
        if part in bag:
            bag.remove(part)
            return gold[part]
        return sum(discount(c) for c in build[part])

    paid = gold[item] - sum(discount(c) for c in build[item])
    bag.append(item)
    return paid


def _consume(kit, item, bag):
    """Apply buying `item` to `bag` in place, removing consumed subcomponents."""
    return _consume_fast(_kit_tables(kit), item, bag)


def _row_trace(row, kit, tables):
    """Precompute history states once per row for all alternative contrasts."""
    own_id = row.action[0]
    bag = None
    spent = 0
    last_ts = None
    trace = []
    for p in row.history:
        if p.ts != last_ts:
            bag = list(p.inventory)
            spent = 0
            last_ts = p.ts
        bought = p.action[0]
        state = tuple(bag)
        own_rem = _recipe_fast(tables, own_id, state)
        if own_rem.get(bought, 0) > 0:
            trace.append((p, state, p.available_gold - spent, own_rem, bought))
        spent += _consume_fast(tables, bought, bag)
    return trace


def _inv_gold_fast(tables, inv):
    if not inv:
        return 0
    inv_gold_cache = tables[8]
    val = inv_gold_cache.get(inv)
    if val is not None:
        return val
    gold = tables[0]
    val = sum(gold.get(x, 0) for x in inv)
    if len(inv_gold_cache) < 200_000:
        inv_gold_cache[inv] = val
    return val


def _replace_fork(fork, row, fork_bag, fork_cash):
    """Direct Decision constructor avoiding dataclasses.replace() reflection overhead."""
    return type(fork)(
        fork.match,
        fork.player,
        fork.champion,
        fork.role,
        fork.opponent,
        fork.patch,
        fork.win,
        row.kind,
        row.action,
        row.slot,
        fork.ts,
        fork_cash,
        fork.inventory_gold,
        fork.component_gold,
        fork.gold_exact,
        fork_bag,
        fork.kills,
        fork.plates,
        fork.monsters,
        fork.lead,
        fork.ahead,
        fork.damage,
        fork.enemy,
        fork.ally,
        fork.z0,
        fork.skill,
        fork.history,
        fork.ahead_gold,
        fork.ahead_role,
        row.weight,
    )


def _can_afford_fast(tables, item, inv, cash, inv_gold):
    if not item:
        return 0 <= cash
    gold = tables[0][item]
    if cash >= gold:
        return True
    if cash + inv_gold < gold:
        return False
    return _cost_fast(tables, item, inv) <= cash


def _decision_point_fast(row, options, kit, tables, min_gold=None, max_gold=None, trace_cache=None):
    """Exact fast path for decision_point with pre-extracted kit tables and option gold bounds."""
    if row.kind not in ITEM_CHOICES:
        return row
    gold, _, purchasable, *_ = tables
    cash = row.available_gold
    inv = row.inventory
    inv_gold = _inv_gold_fast(tables, inv)
    if row.kind != "legendary":
        if row.kind == "shop" and not row.gold_exact:
            return None
        if max_gold is not None and cash >= max_gold:
            return row
        if min_gold is not None and cash + inv_gold < min_gold:
            return None
        for a in options:
            if not _can_afford_fast(tables, a[0] if a else None, inv, cash, inv_gold):
                return None
        return row

    own = row.action
    if max_gold is not None and cash >= max_gold:
        return row if _can_afford_fast(tables, own[0] if own else None, inv, cash, inv_gold) else None

    if min_gold is not None and cash + inv_gold < min_gold:
        # Mathematically impossible to afford ANY alternative at completion.
        if not row.history:
            return None
        alternatives = [a for a in options if a != own]
        if not alternatives:
            return row if _can_afford_fast(tables, own[0] if own else None, inv, cash, inv_gold) else None
    else:
        has_true = False
        has_false = False
        alternatives = []
        for a in options:
            if a == own:
                continue
            alternatives.append(a)
            if _can_afford_fast(tables, a[0] if a else None, inv, cash, inv_gold):
                has_true = True
            else:
                has_false = True
            if has_true and has_false:
                # A transfer row cannot mix completion controls and earlier controls.
                return None
        if not has_false:
            return row if _can_afford_fast(tables, own[0] if own else None, inv, cash, inv_gold) else None
        if not row.history:
            return None

    if trace_cache is not None:
        rid = id(row)
        trace = trace_cache.get(rid)
        if trace is None:
            trace = _row_trace(row, kit, tables)
            trace_cache[rid] = trace
    else:
        trace = _row_trace(row, kit, tables)
    if not trace:
        return None

    fork = None
    fork_bag = ()
    fork_cash = 0
    fork_bag_gold = 0
    for alt in alternatives:
        alt_id = alt[0]
        hit = None
        for p, state, p_cash, own_rem, bought in trace:
            alt_rem = _recipe_fast(tables, alt_id, state)
            if alt_rem.get(bought, 0) == 0:
                hit = (p, state, p_cash, own_rem, alt_rem)
                break
        if hit is None:
            return None
        first, bag, p_cash, own_rem, alt_rem = hit
        if fork is None:
            bag_gold = _inv_gold_fast(tables, bag)
            if first.ts >= row.ts or not _can_afford_fast(tables, first.action[0], bag, p_cash, bag_gold):
                return None
            fork, fork_bag, fork_cash, fork_bag_gold = first, bag, p_cash, bag_gold
        elif first.ts != fork.ts or bag != fork_bag or p_cash != fork_cash:
            return None
        if not _can_afford_fast(tables, alt_id, fork_bag, fork_cash, fork_bag_gold):
            found = False
            for i, cnt in alt_rem.items():
                if cnt > own_rem.get(i, 0) and purchasable[i] and _can_afford_fast(tables, i, fork_bag, fork_cash, fork_bag_gold):
                    found = True
                    break
            if not found:
                return None
    return _replace_fork(fork, row, fork_bag, fork_cash)


def decision_point(row, options, kit):
    """Use one pre-purchase state for the entire contrast, including its offset."""
    if row.kind not in ITEM_CHOICES:
        return row
    return _decision_point_fast(row, options, kit, _kit_tables(kit))


def _interleave_by_cost(options, kit):
    """Order options alternating cheapest/most-expensive so decision_point short-circuits early."""
    gold = _kit_tables(kit)[0]
    ordered = sorted(options, key=lambda a: (gold[a[0]] if a and a[0] in gold else 0, a))
    out = []
    lo, hi = 0, len(ordered) - 1
    while lo <= hi:
        out.append(ordered[lo])
        if lo != hi:
            out.append(ordered[hi])
        lo += 1
        hi -= 1
    return out


def common_support(rows, kit, *, trace_cache=None, dp_cache=None):
    """Every donor must be able to fund every candidate in the fold's contrast."""
    if not rows or rows[0].kind not in ITEM_CHOICES:
        return rows
    # Actions below the transfer threshold cannot qualify even before filtering.
    options = {a for a, group in by_action(rows).items() if players(group) >= 40}
    if len(options) < 2:
        return []
    tables = _kit_tables(kit)
    gold = tables[0]
    ordered = _interleave_by_cost(options, kit)
    costs = [gold[a[0]] if a and a[0] in gold else 0 for a in ordered]
    min_gold, max_gold = min(costs), max(costs)
    if dp_cache is not None:
        opt_key = frozenset(options)
        sub_cache = dp_cache.get(opt_key)
        if sub_cache is None:
            sub_cache = {}
            dp_cache[opt_key] = sub_cache
        out = []
        for r in rows:
            if r.action not in options:
                continue
            rid = id(r)
            point = sub_cache.get(rid, _MISSING)
            if point is _MISSING:
                point = _decision_point_fast(r, ordered, kit, tables, min_gold, max_gold, trace_cache)
                sub_cache[rid] = point
            if point is not None:
                out.append(point)
        return out
    return [
        point
        for r in rows
        if r.action in options
        and (point := _decision_point_fast(r, ordered, kit, tables, min_gold, max_gold, trace_cache))
    ]


_MISSING = object()


def players(rows):
    """Distinct players, each counted at their largest patch-decay weight."""
    best = {}
    for r in rows:
        best[r.player] = max(best.get(r.player, 0.0), r.weight)
    return sum(best.values())


def _prepare_direct(rows, a, b, kit, *, tables=None, trace_cache=None, match_rank=None, player_code=None, controls_cache=None):
    pair = [r for r in rows if r.action in (a, b)]
    if not pair or min(Counter(r.action for r in pair).get(v, 0) for v in (a, b)) < 2:
        return None
    if pair[0].kind in ITEM_CHOICES:
        tables = tables or _kit_tables(kit)
        gold = tables[0]
        ca = gold[a[0]] if a and a[0] in gold else 0
        cb = gold[b[0]] if b and b[0] in gold else 0
        min_g, max_g = (ca, cb) if ca <= cb else (cb, ca)
        pair = [
            point
            for r in pair
            if (point := _decision_point_fast(r, (a, b), kit, tables, min_g, max_g, trace_cache))
        ]
    if len(pair) < 10:
        return None
    inv_set = set()
    for r in pair:
        if r.inventory:
            inv_set.update(r.inventory)
    inventory = sorted(inv_set)
    n = len(pair)
    n_inv = len(inventory)
    base_controls = np.array([r.controls() for r in pair], dtype=np.float64)
    if n_inv:
        inv_pos = {item: i for i, item in enumerate(inventory)}
        inv_mat = np.zeros((n, n_inv), dtype=np.float64)
        for row_i, r in enumerate(pair):
            for item in r.inventory:
                inv_mat[row_i, inv_pos[item]] += 1.0
        x = np.hstack((base_controls, inv_mat))
    else:
        x = base_controls
    has_weight = any(r.weight != 1 for r in pair)
    matches_col = (
        np.fromiter((match_rank[r.match] for r in pair), dtype=np.int32, count=n)
        if match_rank is not None
        else [r.match for r in pair]
    )
    players_col = (
        np.fromiter((player_code[r.player] for r in pair), dtype=np.int32, count=n)
        if player_code is not None
        else [r.player for r in pair]
    )
    return (
        x,
        [r.action == a for r in pair],
        [r.win for r in pair],
        matches_col,
        players_col,
        [r.z0 for r in pair],
        [r.weight for r in pair] if has_weight else None,
    )


def direct(rows, a, b, kit):
    pair = [r for r in rows if r.action in (a, b)]
    if not pair or min(Counter(r.action for r in pair).get(v, 0) for v in (a, b)) < 2:
        return None
    pair = [point for r in pair if (point := decision_point(r, (a, b), kit))]
    if len(pair) < 10:
        return None
    inventory = sorted({i for r in pair for i in r.inventory})
    try:
        fit = estimate(
            [(*r.controls(), *(r.inventory.count(i) for i in inventory)) for r in pair],
            [r.action == a for r in pair],
            [r.win for r in pair],
            [r.match for r in pair],
            [r.player for r in pair],
            [r.z0 for r in pair],
            **({"weight": [r.weight for r in pair]} if any(r.weight != 1 for r in pair) else {}),
        )
    except ValueError:
        return None
    if np.isfinite(fit.se) and fit.se > 0:
        return [fit.delta, fit.se**2, fit.n, fit.share, fit.overlap, fit.imbalance]


_DEFAULT_DIRECT = direct
_DEFAULT_ESTIMATE = estimate


def covariance(z, h, residual, rows, width):
    weight = np.array([r.weight for r in rows])
    influence = np.linalg.solve(h, (z.T * (weight * residual))).T[:, 1 : 1 + width]

    def meat(index, groups):
        matrix = np.zeros((groups, influence.shape[1]))
        np.add.at(matrix, index, influence)
        return matrix.T @ matrix * groups / (groups - 1)

    match, n_m = _factorize([r.match for r in rows])
    player, n_p = _factorize([r.player for r in rows])
    pair, n_pair = _factorize(match.astype(np.uint64) * max(1, n_p) + player.astype(np.uint64))
    return meat(match, n_m) + meat(player, n_p) - meat(pair, n_pair)


def transfer_fit(rows, entities, key, arrays, context=True):
    """`context=False` fits the kit-only level of the hierarchy: the context
    interactions are fixed at zero but keep their serving layout."""
    if (
        len({r.match for r in rows}) < 5
        or len({r.player for r in rows}) < 3
        or len({r.win for r in rows}) < 2
    ):
        return None
    c = np.array([entities.champion(r.patch, r.champion) for r in rows])
    a = np.array([entities.action(r.patch, r.kind, r.action) for r in rows])
    observed = np.array([entities.context(r) for r in rows], float)
    ctx = observed if context else np.zeros_like(observed)
    mean = ctx.mean(axis=0)
    x = features(c, a, ctx - mean)
    cells = [(r.champion, r.action) for r in rows]
    extra = {}
    if any(r.weight != 1 for r in rows):
        extra["weight"] = np.array([r.weight for r in rows])
    if context and ctx.shape[1] > COMPOSITION_WIDTH:
        # The fed-enemy state gets its own variance component.
        extra["splits"] = (6, 42, 42 + 6 * COMPOSITION_WIDTH)
    try:
        beta, tau, z, h, errors, selected, _ = empirical_fit(
            x,
            np.array([r.win for r in rows]),
            np.array([r.z0 for r in rows]),
            cells,
            controls=nuisance_design(rows, c, observed, bool(rows[0].ts)),
            **extra,
        )
    except (ValueError, np.linalg.LinAlgError):
        return None
    if not selected.any():
        return None
    arrays[key] = beta.astype("f")
    arrays[key + "v"] = covariance(z, h, errors, rows, selected.sum()).astype("f")
    arrays[key + "i"] = np.flatnonzero(selected)
    return {"key": key, "tau": tau, "mean": mean.tolist(), "context": bool(context)}


def rune_adjustments(rows, pairs, kit):
    groups = defaultdict(list)
    for r in rows:
        groups[r.champion, r.role, r.opponent].append(r)
    by_action_keys = defaultdict(set)
    for key, group in groups.items():
        ac = Counter(r.action for r in group)
        for a, cnt in ac.items():
            if cnt >= 2:
                by_action_keys[a].add(key)
    champions = defaultdict(list)
    for c, a, b in pairs:
        champions[a, b].append(c)
    result = defaultdict(dict)
    for a, b in {(a, b) for _, a, b in pairs}:
        candidate_keys = sorted(by_action_keys.get(a, set()) & by_action_keys.get(b, set()))
        if not candidate_keys:
            continue
        cells, support = {}, {}
        if direct is _DEFAULT_DIRECT and estimate is _DEFAULT_ESTIMATE:
            batch_keys = []
            batch_problems = []
            for key in candidate_keys:
                if prepared := _prepare_direct(groups[key], a, b, kit):
                    batch_keys.append(key)
                    batch_problems.append(prepared)
            for key, fit in zip(batch_keys, estimate_direct_batch(batch_problems), strict=True):
                if fit is not None:
                    cells[key] = fit[:2]
                    support[key] = fit[2:]
        else:
            for key in candidate_keys:
                if fit := direct(groups[key], a, b, kit):
                    cells[key] = fit[:2]
                    support[key] = fit[2:]
        if not cells:
            continue
        index = CellIndex(cells)
        # Each (role, opponent) once, in first-cell order; repeats computed the same value.
        targets = list(dict.fromkeys((r, o) for _, r, o in cells))
        for c in champions[a, b]:
            for r, o in targets:
                value = matchup_effect(cells, c, r, o, index=index)
                if value:
                    result[c, a, b][str(o)] = (
                        *value,
                        *support.get((c, r, o), (0, 0, 0, 0)),
                    )
    return result


def _retained_bound(path, fork, endings, prefixes):
    """Upper bound on effective buyers, counting unfinished games in this arm."""
    if fork == len(path):
        # The unrestricted arm includes every game reaching the next purchase.
        return prefixes[path] - endings[path]
    # A positive weight requires following every observed step. Games may
    # stop after any purchase from the fork through the penultimate slot.
    return prefixes[path] + sum(endings[path[:i]] for i in range(fork + 1, len(path)))


def path_rank(rows):
    games = defaultdict(list)
    for r in rows:
        games[r.match, r.player].append(r)
    paths = []
    for (m, p), game in games.items():
        game.sort(key=lambda r: r.ts)
        paths.append(
            BuildPathObservation(
                m,
                p,
                tuple(r.action[0] for r in game),
                game[0].win,
                tuple(r.z0 for r in game),
                tuple(r.controls() for r in game),
            )
        )
    endings = Counter(r.items for r in paths)
    completed = [path for path in endings if len(path) >= 2]
    if not completed:
        return None
    ref = max(completed, key=endings.get)
    if len({r.player_id for r in paths}) < 40:
        return summary(ref, ref, 0, None, 0, 0, [], "Descriptive")
    prefix_players = defaultdict(set)
    prefix_counts = Counter()
    for r in paths:
        for k in range(1, len(r.items) + 1):
            pref = r.items[:k]
            prefix_counts[pref] += 1
            prefix_players[pref].add(r.player_id)
    candidates = []
    for path in completed:
        if path == ref:
            continue
        fork = first_differing_slot(path, ref)
        # Preserve the existing candidate screen. Unfinished games remain in
        # the risk sets used to evaluate a qualifying candidate.
        fork_pref = path if fork == len(path) else path[: fork + 1]
        if len(prefix_players.get(fork_pref, ())) >= 40 and prefix_counts[path] >= 4:
            candidates.append(path)
    def viable(path, fork):
        # Effective N cannot exceed the number of observations with weight.
        # No path has transfer donors, so both arms must reach the Lean floor.
        return _retained_bound(path, fork, endings, prefix_counts) >= 40

    scores = []
    toss_ups = []
    for path, fit in compare_alternatives(
        paths, candidates, ref, viable=viable, supported=_supported_fork
    ):
        confidence = tier(
            fit.delta, fit.se, fit.n, fit.share, fit.overlap, fit.imbalance
        )
        if confidence in ("Strong", "Lean", "Transferred"):
            scores.append((fit.delta, path, fit.se, fit.n, confidence))
        elif confidence == "Toss-up":
            toss_ups.append((fit.n, fit.delta, fit.se, fit.n))
    best = max(scores, default=None)
    if best is None or best[0] <= 0:
        if toss_ups:
            _, delta, se, n = max(toss_ups)
            return summary(ref, ref, delta, se, n, 0, [], "Toss-up")
        return summary(ref, ref, 0, None, 0, 0, [], "Descriptive")
    delta, path, se, n, confidence = best
    return summary(
        ref,
        path,
        delta,
        se,
        n,
        0,
        [],
        confidence,
    )


def summary(ref, best, d, se, n, transfer, analogs, confidence):
    return {
        "mostPlayed": list(ref),
        "modelBest": list(best),
        "deltaWRpp": 100 * d if se is not None else None,
        "ci90pp": [100 * (d - Z90 * se), 100 * (d + Z90 * se)]
        if se is not None
        else None,
        "directN": n,
        "transferredN": transfer,
        "analogs": analogs,
        "confidence": confidence,
        "changedChoices": [],
    }


def by_action(rows):
    result = defaultdict(list)
    for row in rows:
        result[row.action].append(row)
    return result


class ChoiceModel:
    def __init__(self, cells, arrays):
        self.cells, self.arrays = cells, arrays

    def export(self, directory):
        root = Path(directory)
        root.mkdir(parents=True, exist_ok=True)
        # Workers finish in arbitrary order. Sort mapping keys on disk so an
        # unchanged fit keeps its identity. Option lists and arrays stay ordered.
        np.savez_compressed(root / "weights.npz", **dict(sorted(self.arrays.items())))
        (root / "cells.json").write_text(
            json.dumps(self.cells, sort_keys=True, separators=(",", ":"), allow_nan=False)
        )
        return write_manifest(root, "c3_choices")

    @classmethod
    def load(cls, directory):
        root = Path(directory)
        verify_manifest(root, "c3_choices")
        with np.load(root / "weights.npz", allow_pickle=False) as data:
            return cls(json.loads((root / "cells.json").read_text()), dict(data))

    def recommend(
        self,
        patch,
        champion,
        role,
        kind,
        slot=0,
        *,
        enemy=None,
        ally=None,
        ahead=None,
        opponent=None,
        ahead_gold=None,
        ahead_role=None,
    ):
        """Best supported option. `ahead`, `ahead_gold` and `ahead_role` describe
        the most-fed enemy at the decision; all context arguments are optional."""
        key = f"{patch}/{role}/{kind}/{slot}"
        group = self.cells.get(key)
        if not group:
            return None
        if kind == "path":
            return group.get(str(champion))
        evaluated = self._evaluate(
            patch, champion, role, kind, slot, enemy, ally, ahead, opponent, ahead_gold, ahead_role
        )
        if evaluated is None:
            return None
        options, ref, stats, rows, context = evaluated
        result = summary(options[ref], options[ref], 0, None, 0, 0, [], "Descriptive")
        best_toss_up = None
        for row in rows:
            if row["confidence"] in ("Strong", "Lean", "Transferred") and row["d"] * 100 > (
                result["deltaWRpp"] or 0
            ):
                result = summary(
                    options[ref],
                    row["option"],
                    row["d"],
                    row["se"],
                    row["n"],
                    row["transfer"],
                    row["analogs"],
                    row["confidence"],
                )
            elif row["confidence"] == "Toss-up":
                if best_toss_up is None or row["n"] > best_toss_up["n"]:
                    best_toss_up = row
        if result["confidence"] == "Descriptive" and best_toss_up is not None:
            result = summary(
                options[ref],
                options[ref],
                best_toss_up["d"],
                best_toss_up["se"],
                best_toss_up["n"],
                best_toss_up["transfer"],
                best_toss_up["analogs"],
                "Toss-up",
            )
        changes = [k for k, v in context.items() if v is not None]
        if changes:
            original = self.recommend(patch, champion, role, kind, slot)
            if original["modelBest"] != result["modelBest"]:
                result["changedChoices"] = [
                    {
                        "previous": original["modelBest"],
                        "current": result["modelBest"],
                        "reason": "Adjusted for " + ", ".join(changes),
                        "context": context,
                    }
                ]
        return result | stats

    def item_values(self, patch, champion, role, kind, slot=0, **context):
        """Every supported option against the reference under the given enemy
        state, for comparing how a purchase's value moves with who is fed."""
        if kind == "path" or f"{patch}/{role}/{kind}/{slot}" not in self.cells:
            return None
        evaluated = self._evaluate(
            patch,
            champion,
            role,
            kind,
            slot,
            *(context.get(k) for k in ("enemy", "ally", "ahead", "opponent", "ahead_gold", "ahead_role")),
        )
        if evaluated is None:
            return None
        options, ref, _, rows, _ = evaluated
        return [
            {
                "option": list(r["option"]),
                "reference": list(options[ref]),
                "deltaWRpp": 100 * r["d"],
                "ci90pp": [100 * (r["d"] - Z90 * r["se"]), 100 * (r["d"] + Z90 * r["se"])],
                "directN": r["n"],
                "transferredN": r["transfer"],
                "confidence": r["confidence"],
            }
            for r in rows
        ]

    def _evaluate(
        self, patch, champion, role, kind, slot, enemy, ally, ahead, opponent, ahead_gold, ahead_role
    ):
        key = f"{patch}/{role}/{kind}/{slot}"
        group = self.cells[key]
        info = self.cells[patch]
        if str(champion) not in info:
            return None
        local = group["cells"].get(str(champion))
        ref = local["ref"] if local else group["ref"]
        fit = group["models"].get(str(champion % 5))
        gate = group.get("gate")
        if gate is not None and not gate.get("passed"):
            # Unvalidated transfer is neither served nor used as a prior.
            fit = None
        options = group["options"]
        stats = {"popularity": (local or group)["popularity"]}
        context = {"enemy": enemy, "ally": ally, "ahead": ahead, "opponent": opponent}
        if ahead_gold is not None:
            context["ahead_gold"] = ahead_gold
        if ahead_role is not None:
            context["ahead_role"] = ahead_role
        if fit and fit["support"][ref] < 40 and not (local and local["pairs"]):
            fit = None
        if not fit and not (local and local["pairs"]):
            return options, ref, stats, [], context
        if fit:
            mean = np.array(fit["mean"])
            ctx = mean.copy()
            for j, ids in enumerate((enemy, ally, ahead, opponent)):
                if ids is not None:
                    ids = [ids] if j >= 2 else ids
                    ctx[3 * j : 3 * j + 3] = (
                        np.sum([info[str(i)][1] for i in ids], axis=0) if ids else 0
                    )
            if len(mean) > COMPOSITION_WIDTH and ahead_gold is not None:
                lead = max(float(ahead_gold), 0.0) / 1000 if ahead else 0.0
                lane = ahead is not None and (ahead == opponent or ahead_role == role)
                magic, physical, _ = info[str(ahead)][1] if ahead else (0, 0, 0)
                ctx[COMPOSITION_WIDTH : COMPOSITION_WIDTH + 3] = (
                    lead,
                    lead * lane,
                    lead * (magic - physical),
                )
            c = np.array(info[str(champion)][0])
            actions = self.arrays[key]
            x = features(
                np.broadcast_to(c, (len(actions), len(c))),
                actions - actions[ref],
                np.broadcast_to(ctx - mean, (len(actions), len(mean))),
            )
            name = fit["key"]
            raw = np.einsum("ij,j->i", x, self.arrays[name])
            u = x[:, self.arrays[name + "i"]]
            var = np.einsum("ij,jk,ik->i", u, self.arrays[name + "v"], u)
        kit_class = info[str(champion)][2] if len(info[str(champion)]) > 2 else ""
        align = group.get("align")
        rows = []
        for i, action in enumerate(options):
            if i == ref:
                continue
            pair = local["pairs"].get(str(i)) if local else None
            n = share = overlap = imbalance = transfer = 0
            analogs = []
            d = v = None
            if fit and var[i] > 0 and min(fit["support"][i], fit["support"][ref]) > 0:
                transfer = min(fit["support"][i], fit["support"][ref])
                if not pair and transfer < 40:
                    continue
                d = float(expit(raw[i]) - 0.5)
                # The largest logistic slope bounds uncertainty even for
                # saturated logits extrapolated beyond the training support.
                v = float((var[i] + 2 * fit["tau"]) / 16)
            if pair:
                (direct_delta, direct_v, n, share, overlap, imbalance), matchups = pair
                if str(opponent) in matchups:
                    d, v, n, share, overlap, imbalance = matchups[str(opponent)]
                elif v is not None and transfer:
                    d, v = shrink(direct_delta, direct_v, d, v)
                else:
                    d, v = direct_delta, direct_v
            if v is None or (not pair and not transfer):
                continue
            se = float(np.sqrt(v))
            confidence = tier(d, se, n, share, overlap, imbalance, transfer)
            if (
                confidence == "Transferred"
                and align
                and kit_class
                and align[i] == INVERTED[kit_class]
                and align[ref] != INVERTED[kit_class]
            ):
                # Never transfer an off-kit item onto a pure marksman or mage.
                confidence = "Descriptive"
            if confidence in ("Strong", "Lean", "Transferred") and transfer:
                donors = group["donors"][i]
                distances = [
                    (np.linalg.norm(c - np.array(info[k][0])), int(k))
                    for k in donors
                    if int(k) % 5 != champion % 5
                ]
                analogs = [k for _, k in sorted(distances)[:3]]
            rows.append(
                {
                    "option": action,
                    "d": float(d),
                    "se": se,
                    "n": n,
                    "transfer": transfer,
                    "analogs": analogs,
                    "confidence": confidence,
                }
            )
        return options, ref, stats, rows, context


_FIT_CONTEXT = None

ITEM_KINDS = ("legendary", "boot", "component", "shop", "start")


def _items(kind, action):
    """Items whose patch changes break pooling for this decision kind."""
    return tuple(action) if kind in ITEM_KINDS else ()


def pooled_rows(own, earlier, pool, patch, kind):
    """Current-patch rows plus decayed earlier-patch rows whose champion, own
    option and the current-patch reference option are all unchanged since."""
    if not earlier:
        return list(own)
    counts = Counter(r.action for r in own)
    ref = counts.most_common(1)[0][0] if counts else ()
    rows = list(own)
    for r in earlier:
        w = pool.weight(r.patch, patch, r.champion, _items(kind, r.action) + _items(kind, ref))
        if w > 0:
            rows.append(replace(r, weight=w))
    return rows


def _brief(gate):
    keys = ("variant", "passed", "reasons", "evaluated", "gainVsZero", "gainVsOption")
    return {k: gate[k] for k in keys if k in gate}


def _init_fit_worker(kits, embeddings, pool=None, gates=True):
    global _FIT_CONTEXT
    _FIT_CONTEXT = (Entities(kits, embeddings), kits, pool, gates)


def _path_rank_worker(item):
    key_tuple, game = item
    with threadpool_limits(limits=1, user_api="blas"):
        return key_tuple, path_rank(game)


@threadpool_limits.wrap(limits=1, user_api="blas")
def _rank_role(task):
    """Read only one role's legendary purchases, in the original slot order."""
    from .extract import load_decisions

    role, files = task
    builds = defaultdict(list)
    for path in files:
        for row in load_decisions(path, include_history=False):
            builds[row.patch, row.role, row.champion].append(row)
    cells = {}
    for (patch, r_role, champion), game in sorted(builds.items(), key=lambda kv: -len(kv[1])):
        if paths := path_rank(game):
            cells.setdefault(f"{patch}/{r_role}/path/0", {})[str(champion)] = paths
    return role, len(builds), cells


def _rank_roles(shard_paths, max_workers):
    from rift_ml import native
    import subprocess
    import tempfile

    by_role = defaultdict(list)
    for (role, kind, _), path in sorted(shard_paths.items()):
        if kind == "legendary":
            by_role[role].append(path)
    if not by_role:
        return
    binary = native.binary("ml-choices")
    if binary is not None:
        all_files = [str(p) for files in by_role.values() for p in files]
        threads = int(os.environ.get("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1))
        with tempfile.NamedTemporaryFile(prefix="c3-paths-", suffix=".json", delete=False) as tf:
            out_path = Path(tf.name)
        try:
            proc = subprocess.run(
                [str(binary), "--rank-paths", "--out", str(out_path), "--threads", str(threads), *all_files],
                capture_output=True,
                check=False,
            )
            if proc.returncode == 0 and out_path.is_file():
                cells = json.loads(out_path.read_text())
                by_role_cells = defaultdict(dict)
                for key, val in cells.items():
                    role = key.split("/")[1]
                    by_role_cells[role][key] = val
                for role in sorted(by_role):
                    rc = by_role_cells.get(role, {})
                    count = sum(len(v) for v in rc.values())
                    yield role, count, rc
                return
        finally:
            try:
                out_path.unlink(missing_ok=True)
            except OSError:
                pass
    # Processes reopen their own files. Passing millions of decisions through
    # the process pool would duplicate their nested Python objects in memory.
    workers = min(max_workers, len(by_role))
    if workers < 2:
        yield from map(_rank_role, by_role.items())
        return
    with ProcessPoolExecutor(
        max_workers=workers, mp_context=multiprocessing.get_context("spawn")
    ) as executor:
        yield from _run_bounded(executor, _rank_role, by_role.items(), workers)


def _fit_group_worker(item):
    key_tuple, own, earlier = item if len(item) == 3 else (*item, ())
    entities, kits, pool, gates = _FIT_CONTEXT
    pool = pool or PatchPool({})
    patch, role, kind, slot = key_tuple
    key = f"{patch}/{role}/{kind}/{slot}"
    kit = kits[patch]
    group = pooled_rows(own, earlier, pool, patch, kind)
    local_arrays = {}
    with threadpool_limits(limits=1, user_api="blas"):
        mass = defaultdict(float)
        for r in group:
            mass[r.action] += r.weight
        current = Counter(r.action for r in own)
        options = sorted(mass, key=lambda a: (-current[a], -mass[a]))
        local_arrays[key] = np.array([entities.action(patch, kind, a) for a in options], "f")
        models, local = {}, {}
        eligible = defaultdict(lambda: defaultdict(dict))
        gate, context = None, True
        if gates and len(mass) > 1:
            # Validate the full hierarchy first; fall back to the kit level, reusing fold support & shared fits.
            prepared_folds = prepare_transfer_folds(group, kit)
            gate_cache = {}
            gate = transfer_gates(group, entities, kit, prepared=prepared_folds, shared_cache=gate_cache)
            if not gate["passed"] and gate.get("logLoss"):
                fallback = transfer_gates(
                    group, entities, kit, context=False, prepared=prepared_folds, shared_cache=gate_cache
                )
                if fallback["passed"]:
                    fallback["rejected"] = _brief(gate)
                    gate, context = fallback, False
                else:
                    gate["fallback"] = _brief(fallback)
            del prepared_folds, gate_cache
        if gate is None or gate["passed"]:
            for fold in range(5):
                train = common_support([r for r in group if r.champion % 5 != fold], kit)
                if len({r.action for r in train}) < 2:
                    continue
                if model := transfer_fit(
                    train, entities, key + f"/{fold}", local_arrays, context
                ):
                    buyers = defaultdict(lambda: defaultdict(float))
                    for r in train:
                        buyers[r.action][r.player] += r.weight
                        who = eligible[r.action][str(r.champion)]
                        who[r.player] = max(who.get(r.player, 0.0), r.weight)
                    model["support"] = [
                        sum(buyers[a].values()) ** 2
                        / max(1, sum(n * n for n in buyers[a].values()))
                        for a in options
                    ]
                    models[str(fold)] = model
        donors = [
            {c: sum(who.values()) for c, who in eligible[a].items()} for a in options
        ]
        if gate is not None and gate["passed"] and not models:
            gate = None
        pairs = {}
        own_by_champion = defaultdict(list)
        for r in own:
            own_by_champion[r.champion].append(r)
        direct_keys = []
        direct_problems = []
        tables = _kit_tables(kit)
        for c, values in groupby(
            sorted(group, key=lambda r: r.champion), key=lambda r: r.champion
        ):
            if c not in own_by_champion:
                continue
            sample = list(values)
            trace_cache = {} if kind == "legendary" else None
            # Rank-preserving match integer codes give bit-exact grouped_folds without re-sorting strings.
            match_rank = {m: idx for idx, m in enumerate(sorted({r.match for r in sample}))}
            player_code = {}
            for r in sample:
                if r.player not in player_code:
                    player_code[r.player] = len(player_code)
            # Row indices per action, so each pair reads only its own two actions' rows.
            rows_by_action = defaultdict(list)
            for i, r in enumerate(sample):
                rows_by_action[r.action].append(i)
            counts = Counter(r.action for r in own_by_champion[c])
            ref = counts.most_common(1)[0][0]
            local[str(c)] = {
                "ref": options.index(ref),
                "pairs": {},
                "popularity": counts[ref] / len(own_by_champion[c]),
            }
            for a in {r.action for r in sample}:
                # Even before eligibility filtering, a singleton or <10 combined rows
                # cannot satisfy direct()'s minimum requirements.
                na = len(rows_by_action[a])
                nref = len(rows_by_action[ref])
                if a == ref or min(na, nref) < 2 or (na + nref) < 10:
                    continue
                items = _items(kind, a) + _items(kind, ref)
                pair = [
                    r
                    for r in map(sample.__getitem__, sorted(rows_by_action[a] + rows_by_action[ref]))
                    if r.patch == patch or pool.weight(r.patch, patch, c, items) > 0
                ]
                if direct is _DEFAULT_DIRECT and estimate is _DEFAULT_ESTIMATE:
                    if prepared := _prepare_direct(
                        pair,
                        a,
                        ref,
                        kit,
                        tables=tables,
                        trace_cache=trace_cache,
                        match_rank=match_rank,
                        player_code=player_code,
                    ):
                        direct_keys.append((c, a, ref))
                        direct_problems.append(prepared)
                elif effect := direct(pair, a, ref, kit):
                    pairs[c, a, ref] = effect
        if direct_problems:
            for key_t, effect in zip(direct_keys, estimate_direct_batch(direct_problems), strict=True):
                if effect is not None:
                    pairs[key_t] = effect
        adjustments = rune_adjustments(group, pairs, kit) if kind == "runes" else {}
        for (c, a, b), effect in pairs.items():
            local[str(c)]["pairs"][str(options.index(a))] = (
                effect,
                adjustments.get((c, a, b), {}),
            )
        cell_entry = {
            "options": options,
            "ref": 0,
            "cells": local,
            "models": models,
            "donors": donors,
            "popularity": current[options[0]] / max(1, len(own)),
            "pooled": {
                "rows": len(group) - len(own),
                "weight": float(sum(r.weight for r in group) - len(own)),
            },
        }
        if gate is not None:
            cell_entry["gate"] = gate
        if kind in ("legendary", "boot", "component", "shop"):
            cell_entry["align"] = [item_alignment(kit, a) for a in options]
    return key, cell_entry, local_arrays


def _run_bounded(pool, fn, items, max_inflight):
    it = iter(items)
    pending = set()
    for _ in range(max_inflight):
        try:
            pending.add(pool.submit(fn, next(it)))
        except StopIteration:
            break
    while pending:
        done, pending = wait(pending, return_when=FIRST_COMPLETED)
        for fut in done:
            yield fut.result()
            try:
                pending.add(pool.submit(fn, next(it)))
            except StopIteration:
                pass


@threadpool_limits.wrap(limits=1, user_api="blas")
def fit_choices(rows, kits, embeddings=None, *, changes=None, patch_decay=0.5, gates=True):
    """`changes` defaults to the Data Dragon diffs carried by `extract` kits.
    Without diffs, no patch is pooled."""
    global _FIT_CONTEXT
    entities = Entities(kits, embeddings)
    if changes is None:
        changes = getattr(kits, "changes", None)
    pool = PatchPool(changes or {}, decay=patch_decay)
    cells, arrays = {}, {}
    for patch, kit in kits.items():
        cells[patch] = {
            str(c): [
                entities.champion(patch, c).tolist(),
                composition(kit, [c]),
                champion_class(kit, c),
            ]
            for c in kit.champions
        }
    groups, builds = defaultdict(list), defaultdict(list)
    for r in rows:
        groups[r.patch, r.role, r.kind, r.slot].append(r)
        if r.kind == "legendary":
            builds[r.patch, r.role, r.champion].append(r)

    def donors(key):
        patch, role, kind, slot = key
        return [r for q in pool.sources(patch) for r in groups.get((q, role, kind, slot), ())]

    env_workers = os.getenv("RIFT_ML_WORKERS", "").strip()
    max_workers = max(1, int(env_workers)) if env_workers else min(6, os.cpu_count() or 1)
    n_workers = max_workers if len(rows) > 50_000 else 1
    build_items = sorted(builds.items(), key=lambda kv: -len(kv[1]))
    group_keys = sorted(groups, key=lambda k: -len(groups[k]))
    group_items = ((k, groups[k], donors(k)) for k in group_keys)
    if n_workers > 1:
        with ProcessPoolExecutor(
            max_workers=n_workers,
            mp_context=multiprocessing.get_context("spawn"),
            initializer=_init_fit_worker,
            initargs=(kits, embeddings, pool, gates),
        ) as pool_executor:
            for done, ((patch, role, c), paths) in enumerate(
                _run_bounded(pool_executor, _path_rank_worker, build_items, n_workers * 2), 1
            ):
                if paths:
                    cells.setdefault(f"{patch}/{role}/path/0", {})[str(c)] = paths
                if done % 250 == 0 or done == len(build_items):
                    print(f"[c3] path_rank {done}/{len(build_items)} done", flush=True)
            build_items.clear()
            builds.clear()
            for done, (key, cell_entry, local_arrays) in enumerate(
                _run_bounded(pool_executor, _fit_group_worker, group_items, n_workers), 1
            ):
                cells[key] = cell_entry
                arrays.update(local_arrays)
                if done % 10 == 0 or done == len(group_keys):
                    print(f"[c3] fit_choices {done}/{len(group_keys)} groups done", flush=True)
    else:
        for (patch, role, c), game in build_items:
            if paths := path_rank(game):
                cells.setdefault(f"{patch}/{role}/path/0", {})[str(c)] = paths
        _FIT_CONTEXT = (entities, kits, pool, gates)
        for item in group_items:
            key, cell_entry, local_arrays = _fit_group_worker(item)
            cells[key] = cell_entry
            arrays.update(local_arrays)
        _FIT_CONTEXT = None
    return ChoiceModel(cells, arrays)


TRANSFER_ROW_DTYPE = np.dtype(
    [
        ("champion", "<i8"),
        ("opponent", "<i8"),
        ("ahead", "<i8"),
        ("ts", "<i8"),
        ("available_gold", "<i8"),
        ("inventory_gold", "<i8"),
        ("component_gold", "<i8"),
        ("lead", "<i8"),
        ("kills", "<i8"),
        ("plates", "<i8"),
        ("monsters", "<i8"),
        ("ahead_gold", "<i8"),
        ("z0", "<f8"),
        ("skill", "<f8"),
        ("weight", "<f8"),
        ("enemy", "<f8", (3,)),
        ("ally", "<f8", (3,)),
        ("action_idx", "<u4"),
        ("match_code", "<u4"),
        ("player_code", "<u4"),
        ("patch_idx", "<u2"),
        ("win", "u1"),
        ("pad", "u1"),
    ],
    align=False,
)


def _covariance_packed(z, h, residual, sub, width):
    weight = sub["weight"].astype(np.float64, copy=False)
    influence = np.linalg.solve(h, (z.T * (weight * residual))).T[:, 1 : 1 + width]

    def meat(index, groups):
        matrix = np.zeros((groups, influence.shape[1]))
        np.add.at(matrix, index, influence)
        return matrix.T @ matrix * groups / (groups - 1)

    match, n_m = _factorize(sub["match_code"])
    player, n_p = _factorize(sub["player_code"])
    pair, n_pair = _factorize(match.astype(np.uint64) * max(1, n_p) + player.astype(np.uint64))
    return meat(match, n_m) + meat(player, n_p) - meat(pair, n_pair)


def _transfer_fit_packed(sub, lookup, n_options, key, arrays, context=True, use_controls=True):
    if (
        len(np.unique(sub["match_code"])) < 5
        or len(np.unique(sub["player_code"])) < 3
        or len(np.unique(sub["win"])) < 2
    ):
        return None
    c, a, observed, controls = lookup.design(sub, True, use_controls)
    ctx = observed if context else np.zeros_like(observed)
    mean = ctx.mean(axis=0)
    x = features(c, a, ctx - mean)
    cells_code = sub["champion"].astype(np.int64) * max(1, n_options) + sub["action_idx"].astype(np.int64)
    w = sub["weight"].astype(np.float64, copy=False)
    extra = {}
    if np.any(w != 1.0):
        extra["weight"] = w
    if context and ctx.shape[1] > COMPOSITION_WIDTH:
        extra["splits"] = (6, 42, 42 + 6 * COMPOSITION_WIDTH)
    try:
        beta, tau, z, h, errors, selected, _ = empirical_fit(
            x,
            sub["win"].astype(np.float64),
            sub["z0"].astype(np.float64, copy=False),
            cells_code,
            controls=controls,
            **extra,
        )
    except (ValueError, np.linalg.LinAlgError):
        return None
    if not selected.any():
        return None
    arrays[key] = beta.astype("f")
    arrays[key + "v"] = _covariance_packed(z, h, errors, sub, int(selected.sum())).astype("f")
    arrays[key + "i"] = np.flatnonzero(selected)
    return {"key": key, "tau": tau, "mean": mean.tolist(), "context": bool(context)}


def _export_c3_meta(kits, pool, path):
    doc = {
        "patches": list(pool.order),
        "decay": float(pool.decay),
        "max_lag": int(pool.max_lag),
        "changes": [
            {
                "src": str(a),
                "dst": str(b),
                "champions": sorted(int(c) for c in ch.champions),
                "items": sorted(int(i) for i in ch.items),
            }
            for (a, b), ch in pool.changes.items()
        ],
        "kits": {
            str(patch): {
                "items": {
                    str(iid): {
                        "gold": int(item.gold_total),
                        "build": [int(c) for c in item.build_from if c in kit.items],
                        "purchasable": bool(getattr(item, "purchasable", True)),
                    }
                    for iid, item in kit.items.items()
                }
            }
            for patch, kit in kits.items()
        },
    }
    Path(path).write_text(json.dumps(doc, separators=(",", ":")))


def _fit_parquet_rks_native(shard_path, role, kind, slot, meta_path, binary, rust_threads):
    """Run Rust `--fit-shard` for all direct solves & support extraction, then vectorized transfer."""
    import shutil
    import subprocess
    import tempfile

    entities, kits, _, gates = _FIT_CONTEXT
    use_gpu_direct = False
    if os.getenv("RIFT_ML_C3_GPU", "1") != "0":
        try:
            import torch

            use_gpu_direct = torch.cuda.is_available()
        except ImportError:
            use_gpu_direct = False
    shm_dir = None
    if Path("/dev/shm").is_dir() and os.access("/dev/shm", os.W_OK):
        try:
            if shutil.disk_usage("/dev/shm").free >= 512 * 1024 * 1024:
                shm_dir = "/dev/shm"
        except OSError:
            shm_dir = None
    with tempfile.TemporaryDirectory(prefix="c3-native-shard-", dir=shm_dir) as tmp:
        out_json = Path(tmp) / "out.json"
        out_bin = Path(tmp) / "out.bin"
        probs_bin = Path(tmp) / "probs.bin"
        cmd = [
            str(binary),
            "--fit-shard",
            "--parquet",
            str(shard_path),
            "--meta",
            str(meta_path),
            "--role",
            str(role),
            "--kind",
            str(kind),
            "--slot",
            str(slot),
            "--out-json",
            str(out_json),
            "--out-bin",
            str(out_bin),
            "--threads",
            str(max(1, int(rust_threads))),
            "--gates",
            "1" if gates else "0",
        ]
        if use_gpu_direct:
            cmd.extend(["--probs-bin", str(probs_bin), "--gpu-min-n", "128"])
        proc = subprocess.run(cmd, capture_output=True, check=False)
        if proc.returncode != 0:
            return None
        doc = json.loads(out_json.read_text())
        raw_bin = out_bin.read_bytes()
        if use_gpu_direct and probs_bin.is_file() and probs_bin.stat().st_size > 12:
            from .gpu_solve import solve_probs_file_cuda

            for p_idx, champ, a_opt, eff6 in solve_probs_file_cuda(
                str(probs_bin), native_bin=str(binary)
            ):
                entry = doc["groups"][p_idx]["cells"].get(str(champ))
                if entry is not None:
                    entry["pairs"][str(a_opt)] = eff6

    patch_list = doc["patches"]
    results = []
    with threadpool_limits(limits=1, user_api="blas"):
        for g in doc["groups"]:
            patch = g["patch"]
            key = g["key"]
            kit = kits[patch]
            options = [tuple(o) for o in g["options"]]
            local_arrays = {
                key: np.array([entities.action(patch, kind, a) for a in options], "f")
            }
            local = g["cells"]
            # Attach rune matchup shrinkage (fast: cells already solved in Rust!).
            if kind == "runes":
                champions_by_ab = defaultdict(list)
                for c_str, c_entry in local.items():
                    ref_i = int(c_entry["ref"])
                    for a_str in c_entry["pairs"]:
                        champions_by_ab[int(a_str), ref_i].append(int(c_str))
                adjustments = defaultdict(dict)
                for ab_str, rows_ab in g["runeCells"].items():
                    a_i, b_i = (int(v) for v in ab_str.split(","))
                    cells_ab = {}
                    support_ab = {}
                    for r_entry in rows_ab:
                        c_id, opp_id = int(r_entry[0]), int(r_entry[1])
                        ck = (c_id, role, opp_id)
                        cells_ab[ck] = r_entry[2:4]
                        support_ab[ck] = r_entry[4:8]
                    if not cells_ab:
                        continue
                    index = CellIndex(cells_ab)
                    targets = list(dict.fromkeys((r, o) for _, r, o in cells_ab))
                    for c_id in champions_by_ab.get((a_i, b_i), ()):
                        for r_r, o_id in targets:
                            value = matchup_effect(cells_ab, c_id, r_r, o_id, index=index)
                            if value:
                                adjustments[c_id, a_i][str(o_id)] = (
                                    *value,
                                    *support_ab.get((c_id, r_r, o_id), (0, 0, 0, 0)),
                                )
                for c_str, c_entry in local.items():
                    c_id = int(c_str)
                    for a_str, eff in list(c_entry["pairs"].items()):
                        c_entry["pairs"][a_str] = (
                            eff,
                            adjustments.get((c_id, int(a_str)), {}),
                        )
            else:
                for c_entry in local.values():
                    for a_str, eff in list(c_entry["pairs"].items()):
                        c_entry["pairs"][a_str] = (eff, {})

            # Vectorized transfer gates + serving fits on TransferRow pool.
            pool_off = int(g["poolOffset"])
            pool_len = int(g["poolLen"])
            idx_meta = g["indexSlices"]
            models = {}
            eligible = defaultdict(lambda: defaultdict(dict))
            gate, context = None, True
            if pool_len > 0:
                pool_arr = np.frombuffer(
                    raw_bin, dtype=TRANSFER_ROW_DTYPE, count=pool_len, offset=pool_off
                )
                idx_arrays = [
                    np.frombuffer(raw_bin, dtype="<u4", count=int(cnt), offset=int(off))
                    for off, cnt in idx_meta
                ]
                lookup = _PackedEntityLookup(entities, patch_list, kind, options)
                use_controls = bool(g["groupHasTs"])
                if gates and len(options) > 1:
                    gate_folds = [
                        (idx_arrays[int(gf["trainSlot"])], idx_arrays[int(gf["testSlot"])], gf["options"])
                        for gf in g["gateFolds"]
                    ]
                    gate_cache = {}
                    gate = transfer_gates_packed(
                        pool_arr,
                        gate_folds,
                        options,
                        patch_list,
                        patch,
                        kind,
                        lookup,
                        kit,
                        use_controls,
                        shared_cache=gate_cache,
                    )
                    if not gate["passed"] and gate.get("logLoss"):
                        fallback = transfer_gates_packed(
                            pool_arr,
                            gate_folds,
                            options,
                            patch_list,
                            patch,
                            kind,
                            lookup,
                            kit,
                            use_controls,
                            context=False,
                            shared_cache=gate_cache,
                        )
                        if fallback["passed"]:
                            fallback["rejected"] = _brief(gate)
                            gate, context = fallback, False
                        else:
                            gate["fallback"] = _brief(fallback)
                if gate is None or gate["passed"]:
                    serve_folds_iter = g["serveFolds"]
                    serve_pool = pool_arr
                    serve_idx_arrays = idx_arrays
                    if g.get("serveOmitted") and not serve_folds_iter:
                        # Rare pass on legendary/component: fetch exact serve folds from Rust.
                        with tempfile.TemporaryDirectory(prefix="c3-srv-") as stmp:
                            sj, sb = Path(stmp) / "s.json", Path(stmp) / "s.bin"
                            sproc = subprocess.run(
                                [
                                    str(binary),
                                    "--fit-shard",
                                    "--parquet",
                                    str(shard_path),
                                    "--meta",
                                    str(meta_path),
                                    "--role",
                                    str(role),
                                    "--kind",
                                    str(kind),
                                    "--slot",
                                    str(slot),
                                    "--out-json",
                                    str(sj),
                                    "--out-bin",
                                    str(sb),
                                    "--threads",
                                    str(max(1, int(rust_threads))),
                                    "--gates",
                                    "0",
                                ],
                                capture_output=True,
                                check=False,
                            )
                            if sproc.returncode != 0:
                                raise RuntimeError(
                                    f"native --fit-shard --gates 0 failed for {role}/{kind}/{slot}: "
                                    f"{sproc.stderr.decode(errors='replace')[:300]}"
                                )
                            sdoc = json.loads(sj.read_text())
                            sbin = sb.read_bytes()
                            sg = next((x for x in sdoc["groups"] if x["patch"] == patch), None)
                            if sg and int(sg["poolLen"]) > 0:
                                serve_pool = np.frombuffer(
                                    sbin,
                                    dtype=TRANSFER_ROW_DTYPE,
                                    count=int(sg["poolLen"]),
                                    offset=int(sg["poolOffset"]),
                                )
                                serve_idx_arrays = [
                                    np.frombuffer(sbin, dtype="<u4", count=int(cnt), offset=int(off))
                                    for off, cnt in sg["indexSlices"]
                                ]
                                serve_folds_iter = sg["serveFolds"]
                    for sf in serve_folds_iter:
                        fold = int(sf["fold"])
                        tr_sub = serve_pool[serve_idx_arrays[int(sf["slot"])]]
                        if model := _transfer_fit_packed(
                            tr_sub,
                            lookup,
                            len(options),
                            key + f"/{fold}",
                            local_arrays,
                            context=context,
                            use_controls=use_controls,
                        ):
                            buyers = defaultdict(lambda: defaultdict(float))
                            for oi, p_code, c_id, w in zip(
                                tr_sub["action_idx"].tolist(),
                                tr_sub["player_code"].tolist(),
                                tr_sub["champion"].tolist(),
                                tr_sub["weight"].tolist(),
                                strict=True,
                            ):
                                buyers[oi][p_code] += w
                                who = eligible[oi][str(c_id)]
                                if w > who.get(p_code, 0.0):
                                    who[p_code] = w
                            model["support"] = [
                                sum(buyers[oi].values()) ** 2
                                / max(1, sum(n * n for n in buyers[oi].values()))
                                for oi in range(len(options))
                            ]
                            models[str(fold)] = model
            elif gates and len(options) > 1:
                gate = {
                    "evaluated": 0,
                    "folds": 0,
                    "passed": False,
                    "reasons": ["insufficient held-out decisions"],
                    "variant": "kit+context",
                }
            donors = [
                {c: sum(who.values()) for c, who in eligible[oi].items()}
                for oi in range(len(options))
            ]
            if gate is not None and gate["passed"] and not models:
                gate = None
            cell_entry = {
                "options": options,
                "ref": 0,
                "cells": local,
                "models": models,
                "donors": donors,
                "popularity": g["popularity"],
                "pooled": g["pooled"],
            }
            if gate is not None:
                cell_entry["gate"] = gate
            if kind in ("legendary", "boot", "component", "shop"):
                cell_entry["align"] = [item_alignment(kit, a) for a in options]
            results.append((key, cell_entry, local_arrays))
    return results


def _fit_parquet_rks_worker(item):
    """Load one pre-partitioned (role, kind, slot) Parquet shard and fit all its patches."""
    if len(item) == 7:
        shard_path, role, kind, slot, meta_path, native_bin, rust_threads = item
        if (
            native_bin
            and direct is _DEFAULT_DIRECT
            and estimate is _DEFAULT_ESTIMATE
            and os.getenv("RIFT_ML_NATIVE_SHARD", "1") != "0"
        ):
            res = _fit_parquet_rks_native(
                shard_path, role, kind, slot, meta_path, native_bin, rust_threads
            )
            if res is not None:
                return res
    else:
        shard_path, role, kind, slot = item
    from .extract import load_decisions

    rows = load_decisions(shard_path, include_history=(kind == "legendary"))
    by_patch = defaultdict(list)
    for r in rows:
        by_patch[r.patch].append(r)
    del rows
    _, _, pool, _ = _FIT_CONTEXT
    pool = pool or PatchPool({})
    results = []
    for patch in sorted(by_patch):
        earlier = [r for q in pool.sources(patch) for r in by_patch.get(q, ())]
        results.append(_fit_group_worker(((patch, role, kind, slot), by_patch[patch], earlier)))
    return results


@threadpool_limits.wrap(limits=1, user_api="blas")
def fit_choices_parquet(
    parquet_path, kits, embeddings=None, *, changes=None, patch_decay=0.5, gates=True, progress=None
):
    """Low-RAM equivalent of `fit_choices`: partitions once by (role, kind, slot), then fits per shard."""
    global _FIT_CONTEXT
    import gc
    import tempfile
    import pyarrow as pa
    import pyarrow.parquet as pq

    parquet_path = Path(parquet_path)
    entities = Entities(kits, embeddings)
    if changes is None:
        changes = getattr(kits, "changes", None)
    pool = PatchPool(changes or {}, decay=patch_decay)
    cells, arrays = {}, {}
    for patch, kit in kits.items():
        cells[patch] = {
            str(c): [
                entities.champion(patch, c).tolist(),
                composition(kit, [c]),
                champion_class(kit, c),
            ]
            for c in kit.champions
        }

    env_workers = os.getenv("RIFT_ML_WORKERS", "").strip()
    max_workers = max(1, int(env_workers)) if env_workers else min(4, os.cpu_count() or 1)

    with tempfile.TemporaryDirectory(prefix="c3-shards-") as shard_root:
        from rift_ml import native
        import subprocess
        from concurrent.futures import ThreadPoolExecutor

        shard_dir = Path(shard_root)
        native_bin = native.binary("ml-choices")
        total_cpus = int(os.environ.get("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1))
        shard_paths = {}
        rks_counts = Counter()

        used_native_partition = False
        pre_dir = parquet_path.with_name(parquet_path.name + ".shards")
        pre_manifest = pre_dir / "manifest.json"
        pre_meta = pre_dir / "meta.json"
        if pre_manifest.is_file() and pre_meta.is_file():
            try:
                expected_rows = pq.ParquetFile(parquet_path).metadata.num_rows
                if json.loads(pre_meta.read_text()).get("sourceRows") == expected_rows:
                    for entry in json.loads(pre_manifest.read_text()):
                        key = (entry["role"], entry["kind"], int(entry["slot"]))
                        shard_paths[key] = pre_dir / entry["file"]
                        rks_counts[key] = int(entry["rows"])
                    if sum(rks_counts.values()) == expected_rows and all(
                        p.is_file() for p in shard_paths.values()
                    ):
                        used_native_partition = True
                    else:
                        shard_paths.clear()
                        rks_counts.clear()
            except Exception:
                shard_paths.clear()
                rks_counts.clear()

        if not used_native_partition and native_bin is not None:
            proc = subprocess.run(
                [
                    str(native_bin),
                    "--partition",
                    "--in",
                    str(parquet_path),
                    "--out-dir",
                    str(shard_dir),
                    "--threads",
                    str(max(1, total_cpus)),
                ],
                capture_output=True,
                check=False,
            )
            manifest_path = shard_dir / "manifest.json"
            if proc.returncode == 0 and manifest_path.is_file():
                for entry in json.loads(manifest_path.read_text()):
                    key = (entry["role"], entry["kind"], int(entry["slot"]))
                    shard_paths[key] = shard_dir / entry["file"]
                    rks_counts[key] = int(entry["rows"])
                used_native_partition = True

        if not used_native_partition:
            pf = pq.ParquetFile(parquet_path)
            schema = pf.schema_arrow
            writers = {}
            pieces = defaultdict(list)
            sizes = Counter()

            def flush(key):
                if pieces[key]:
                    writers[key].write_table(pa.Table.from_batches(pieces[key], schema=schema))
                    pieces[key].clear()
                    sizes[key] = 0

            try:
                for batch in pf.iter_batches(batch_size=65536):
                    if not batch.num_rows:
                        continue
                    role_dict = batch.column("role").dictionary_encode()
                    kind_dict = batch.column("kind").dictionary_encode()
                    r_vals = role_dict.dictionary.to_pylist()
                    k_vals = kind_dict.dictionary.to_pylist()
                    r_idx = role_dict.indices.to_numpy(zero_copy_only=False).astype(np.int64)
                    k_idx = kind_dict.indices.to_numpy(zero_copy_only=False).astype(np.int64)
                    s_arr = batch.column("slot").to_numpy(zero_copy_only=False).astype(np.int64)
                    nk = max(1, len(k_vals))
                    s_min = int(s_arr.min()) if len(s_arr) else 0
                    s_span = int(s_arr.max()) - s_min + 1 if len(s_arr) else 1
                    code = (r_idx * nk + k_idx) * s_span + (s_arr - s_min)
                    order = np.argsort(code, kind="stable")
                    sorted_code = code[order]
                    cuts = np.flatnonzero(sorted_code[1:] != sorted_code[:-1]) + 1
                    starts = np.r_[0, cuts]
                    stops = np.r_[cuts, len(order)]
                    for lo, hi in zip(starts, stops):
                        idxs = order[lo:hi]
                        first = int(idxs[0])
                        key = (r_vals[int(r_idx[first])], k_vals[int(k_idx[first])], int(s_arr[first]))
                        rks_counts[key] += len(idxs)
                        w = writers.get(key)
                        if w is None:
                            p = shard_dir / f"part-{len(shard_paths)}.parquet"
                            shard_paths[key] = p
                            w = pq.ParquetWriter(p, schema, compression="snappy")
                            writers[key] = w
                        sub = batch.take(pa.array(idxs, type=pa.int32()))
                        pieces[key].append(sub)
                        sizes[key] += sub.nbytes
                        if sizes[key] >= 4 * 1024**2 or len(pieces[key]) >= 64:
                            flush(key)
                for key in writers:
                    flush(key)
            finally:
                for w in writers.values():
                    w.close()
            writers.clear()
        gc.collect()
        print(
            f"[c3] partitioned {sum(rks_counts.values()):,} rows into {len(shard_paths)} shards",
            flush=True,
        )

        # 1. Keep small fits in process. Large fits use a separate pool so
        # the role data is released before fitting the decision models.
        purchases = sum(n for (_, kind, _), n in rks_counts.items() if kind == "legendary")
        for role, count, results in _rank_roles(shard_paths, max_workers if purchases > 50_000 else 1):
            cells.update(results)
            print(f"[c3] path_rank role={role} ({count} champions) done", flush=True)
            gc.collect()

        # 2. Fit each (role, kind, slot) shard independently so peak RAM stays ~1-2 GiB.
        use_native_shards = (
            native_bin is not None
            and direct is _DEFAULT_DIRECT
            and estimate is _DEFAULT_ESTIMATE
            and os.getenv("RIFT_ML_NATIVE_SHARD", "1") != "0"
        )
        meta_path = None
        if use_native_shards:
            meta_path = str(shard_dir / "c3_meta.json")
            _export_c3_meta(kits, pool, meta_path)
        n_shard_workers = min(max(4, max_workers + 2), max(1, total_cpus)) if use_native_shards else max_workers
        rust_threads = max(1, total_cpus // max(1, min(n_shard_workers, 4)))
        rks_keys = [k for k, _ in rks_counts.most_common()]
        work_items = []
        for key in rks_keys:
            previous = progress.load(key) if progress is not None else None
            if previous is None:
                work_items.append((
                    str(shard_paths[key]),
                    *key,
                    meta_path,
                    str(native_bin) if use_native_shards else None,
                    rust_threads,
                ))
            else:
                cells.update(previous.cells)
                arrays.update(previous.arrays)

        def collect(done, group_results):
            group_cells, group_arrays = {}, {}
            for key, cell_entry, local_arrays in group_results:
                group_cells[key] = cell_entry
                group_arrays.update(local_arrays)
            if progress is not None and group_cells:
                _, role, kind, slot = next(iter(group_cells)).split("/")
                progress.save((role, kind, int(slot)), ChoiceModel(group_cells, group_arrays))
            cells.update(group_cells)
            arrays.update(group_arrays)
            if done % 10 == 0 or done == len(work_items):
                print(f"[c3] fit_choices_parquet {done}/{len(work_items)} shards done", flush=True)

        if use_native_shards and len(work_items) > 1:
            # Rust subprocesses and CUDA kernels release the GIL; ThreadPoolExecutor avoids
            # process spawn overhead and shares a single CUDA context cleanly across shards.
            _FIT_CONTEXT = (entities, kits, pool, gates)
            try:
                with ThreadPoolExecutor(max_workers=n_shard_workers) as pool_executor:
                    for done, group_results in enumerate(
                        _run_bounded(pool_executor, _fit_parquet_rks_worker, work_items, n_shard_workers), 1
                    ):
                        collect(done, group_results)
            finally:
                _FIT_CONTEXT = None
        elif max_workers > 1 and len(work_items) > 4:
            with ProcessPoolExecutor(
                max_workers=max_workers,
                mp_context=multiprocessing.get_context("spawn"),
                initializer=_init_fit_worker,
                initargs=(kits, embeddings, pool, gates),
            ) as pool_executor:
                for done, group_results in enumerate(
                    _run_bounded(pool_executor, _fit_parquet_rks_worker, work_items, max_workers), 1
                ):
                    collect(done, group_results)
        else:
            _FIT_CONTEXT = (entities, kits, pool, gates)
            try:
                for done, item in enumerate(work_items, 1):
                    collect(done, _fit_parquet_rks_worker(item))
                    gc.collect()
            finally:
                _FIT_CONTEXT = None
    return ChoiceModel(cells, arrays)


def fit_lake(lake, ddragon, *, embeddings=None, oof_c2=None):
    return fit_choices(*extract(lake, ddragon, oof_c2), embeddings=embeddings)
