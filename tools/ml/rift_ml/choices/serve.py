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

from .build_paths import BuildPathObservation, compare_paths, first_differing_slot
from .estimator import PatchPool, estimate, shrink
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
from .validation import prepare_transfer_folds, transfer_gates

Z90 = 1.6448536269514722
TOSS_UP_MAX_BOUND = 0.03


def tier(delta, se, n, share, overlap, imbalance, transferred=0):
    if not np.isfinite(se) or se <= 0:
        return "Descriptive"
    if delta > Z90 * se:
        if n >= 150 and share >= 0.08 and overlap >= 0.35 and imbalance <= 0.10:
            return "Strong"
        if n >= 40 and share >= 0.05 and overlap >= 0.25 and imbalance <= 0.15:
            return "Lean"
        return "Transferred" if n < 40 and transferred >= 40 else "Descriptive"
    if (
        n >= 40
        and share >= 0.05
        and overlap >= 0.25
        and imbalance <= 0.15
        and abs(delta) + Z90 * se <= TOSS_UP_MAX_BOUND
    ):
        return "Toss-up"
    return "Descriptive"


_KIT_CACHE = {}


def _kit_tables(kit):
    key = id(kit)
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
    tables = (gold, build, purchasable, parts, {}, {})
    if len(_KIT_CACHE) > 16:
        _KIT_CACHE.clear()
    _KIT_CACHE[key] = (kit, tables)
    return tables


def _cost_fast(tables, item, inventory):
    if not item:
        return 0
    gold, build, _, parts, cost_cache, _ = tables
    if not inventory:
        return gold[item]
    rp = parts[item]
    if not rp:
        return gold[item]
    rel = tuple(sorted(x for x in inventory if x in rp))
    if not rel:
        return gold[item]
    ckey = (item, rel)
    hit = cost_cache.get(ckey)
    if hit is not None:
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
    return val


def _recipe_fast(tables, item, inventory):
    _, build, _, parts, _, recipe_cache = tables
    rp = parts[item]
    rel = tuple(sorted(x for x in inventory if x in rp)) if (inventory and rp) else ()
    rkey = (item, rel)
    hit = recipe_cache.get(rkey)
    if hit is not None:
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


def _consume(kit, item, bag):
    """Apply buying `item` to `bag` in place, removing consumed subcomponents."""
    gold, build, *_ = _kit_tables(kit)

    def discount(part):
        if part in bag:
            bag.remove(part)
            return gold[part]
        return sum(discount(c) for c in build[part])

    paid = gold[item] - sum(discount(c) for c in build[item])
    bag.append(item)
    return paid


def _first_divergence(row, alt_id, kit):
    """Find the earliest history purchase exceeding the alternative's remaining recipe."""
    tables = _kit_tables(kit)
    own_id = row.action[0]
    bag = None
    spent = 0
    last_ts = None
    for p in row.history:
        if p.ts != last_ts:
            bag = list(p.inventory)
            spent = 0
            last_ts = p.ts
        bought = p.action[0]
        state = tuple(bag)
        own_rem = _recipe_fast(tables, own_id, state)
        alt_rem = _recipe_fast(tables, alt_id, state)
        if own_rem[bought] > 0 and alt_rem[bought] == 0:
            return p, state, p.available_gold - spent, own_rem, alt_rem
        spent += _consume(kit, bought, bag)
    return None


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
        if own_rem[bought] > 0:
            trace.append((p, state, p.available_gold - spent, own_rem, bought))
        spent += _consume(kit, bought, bag)
    return trace


def _can_afford_fast(tables, item, inv, cash, inv_gold):
    if not item:
        return 0 <= cash
    gold = tables[0][item]
    if cash >= gold:
        return True
    if cash + inv_gold < gold:
        return False
    return _cost_fast(tables, item, inv) <= cash


def _decision_point_fast(row, options, kit, tables, min_gold=None, max_gold=None):
    """Exact fast path for decision_point with pre-extracted kit tables and option gold bounds."""
    if row.kind not in ITEM_CHOICES:
        return row
    gold, _, purchasable, *_ = tables
    cash = row.available_gold
    inv = row.inventory
    inv_gold = sum(gold.get(x, 0) for x in inv) if inv else 0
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
            bag_gold = sum(gold.get(x, 0) for x in bag) if bag else 0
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
    return replace(
        fork,
        kind=row.kind,
        action=row.action,
        slot=row.slot,
        inventory=fork_bag,
        available_gold=fork_cash,
        weight=row.weight,
    )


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


def common_support(rows, kit):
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
    return [
        point
        for r in rows
        if r.action in options
        and (point := _decision_point_fast(r, ordered, kit, tables, min_gold, max_gold))
    ]


def players(rows):
    """Distinct players, each counted at their largest patch-decay weight."""
    best = {}
    for r in rows:
        best[r.player] = max(best.get(r.player, 0.0), r.weight)
    return sum(best.values())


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


def covariance(z, h, residual, rows, width):
    weight = np.array([r.weight for r in rows])
    influence = np.linalg.solve(h, (z.T * (weight * residual))).T[:, 1 : 1 + width]

    def codes(keys):
        return np.unique(np.array(keys, dtype=object).astype(str), return_inverse=True)[1]

    def meat(index):
        groups = int(index.max()) + 1 if len(index) else 0
        matrix = np.zeros((groups, influence.shape[1]))
        np.add.at(matrix, index, influence)
        return matrix.T @ matrix * groups / (groups - 1)

    match = codes([r.match for r in rows])
    player = codes([r.player for r in rows])
    pair = np.unique(match * (int(player.max()) + 1) + player, return_inverse=True)[1]
    return meat(match) + meat(player) - meat(pair)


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
    cells = [str((r.champion, r.action)) for r in rows]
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
        candidate_keys = by_action_keys.get(a, set()) & by_action_keys.get(b, set())
        if not candidate_keys:
            continue
        cells, support = {}, {}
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
    counts = Counter(r.items for r in paths if len(r.items) >= 2)
    if not counts:
        return None
    ref = counts.most_common(1)[0][0]
    if len({r.player_id for r in paths}) < 40:
        return summary(ref, ref, 0, None, 0, 0, [], "Descriptive")
    prefix_players = defaultdict(set)
    prefix_counts = Counter()
    for r in paths:
        for k in range(1, len(r.items) + 1):
            pref = r.items[:k]
            prefix_counts[pref] += 1
            prefix_players[pref].add(r.player_id)
    scores = []
    toss_ups = []
    for path in counts:
        if path == ref:
            continue
        fork = first_differing_slot(path, ref)
        # Mathematically impossible to reach tier() threshold (n >= 40 with cap=10.0)
        # without >= 40 distinct players at the fork and >= 4 full-path continuations.
        fork_pref = path if fork == len(path) else path[: fork + 1]
        if len(prefix_players.get(fork_pref, ())) < 40 or prefix_counts[path] < 4:
            continue
        try:
            fit = compare_paths(paths, path, ref)
        except ValueError:
            continue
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
        np.savez_compressed(root / "weights.npz", **self.arrays)
        (root / "cells.json").write_text(
            json.dumps(self.cells, separators=(",", ":"), allow_nan=False)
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
            # Validate the full hierarchy first; fall back to the kit level, reusing fold support.
            prepared_folds = prepare_transfer_folds(group, kit)
            gate = transfer_gates(group, entities, kit, prepared=prepared_folds)
            if not gate["passed"] and gate.get("logLoss"):
                fallback = transfer_gates(
                    group, entities, kit, context=False, prepared=prepared_folds
                )
                if fallback["passed"]:
                    fallback["rejected"] = _brief(gate)
                    gate, context = fallback, False
                else:
                    gate["fallback"] = _brief(fallback)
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
        for c, values in groupby(
            sorted(group, key=lambda r: r.champion), key=lambda r: r.champion
        ):
            if c not in own_by_champion:
                continue
            sample = list(values)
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
                if a == ref:
                    continue
                items = _items(kind, a) + _items(kind, ref)
                pair = [
                    r
                    for r in map(sample.__getitem__, sorted(rows_by_action[a] + rows_by_action[ref]))
                    if r.patch == patch or pool.weight(r.patch, patch, c, items) > 0
                ]
                if effect := direct(pair, a, ref, kit):
                    pairs[c, a, ref] = effect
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


def fit_lake(lake, ddragon, *, embeddings=None, oof_c2=None):
    return fit_choices(*extract(lake, ddragon, oof_c2), embeddings=embeddings)
