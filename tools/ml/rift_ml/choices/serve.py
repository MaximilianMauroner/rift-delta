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
from .estimator import estimate, shrink
from .extract import composition, extract
from .runes import matchup_effect
from .transfer import Entities, decision_controls, empirical_fit, features

Z90 = 1.6448536269514722


def tier(delta, se, n, share, overlap, imbalance, transferred=0):
    if not np.isfinite(se) or se <= 0 or delta <= Z90 * se:
        return "Descriptive"
    if n >= 150 and share >= 0.08 and overlap >= 0.35 and imbalance <= 0.10:
        return "Strong"
    if n >= 40 and share >= 0.05 and overlap >= 0.25 and imbalance <= 0.15:
        return "Lean"
    return "Transferred" if n < 40 and transferred >= 40 else "Descriptive"


def cost(kit, item, inventory):
    bag = list(inventory)

    def discount(i):
        if i in bag:
            bag.remove(i)
            return kit.items[i].gold_total
        return sum(discount(c) for c in kit.items[i].build_from if c in kit.items)

    if not item:
        return 0
    return kit.items[item].gold_total - sum(
        discount(c) for c in kit.items[item].build_from if c in kit.items
    )


def affordable(row, action, kit):
    if row.kind == "shop" and not row.gold_exact:
        return False
    return cost(kit, action[0] if action else None, row.inventory) <= row.available_gold


ITEM_CHOICES = ("legendary", "boot", "component", "shop")


def recipe(kit, item, inventory=()):
    """Outstanding recipe node counts, consuming each owned copy at most once."""
    bag = list(inventory)
    counts = Counter()

    def visit(parent):
        for part in kit.items[parent].build_from:
            if part not in kit.items:
                continue
            if part in bag:
                bag.remove(part)
            else:
                counts[part] += 1
                visit(part)

    visit(item)
    return counts


def _consume(kit, item, bag):
    """Apply buying `item` to `bag` in place, removing consumed subcomponents."""

    def discount(part):
        if part in bag:
            bag.remove(part)
            return kit.items[part].gold_total
        return sum(discount(c) for c in kit.items[part].build_from if c in kit.items)

    paid = kit.items[item].gold_total - sum(
        discount(c) for c in kit.items[item].build_from if c in kit.items
    )
    bag.append(item)
    return paid


def _first_divergence(row, alt_id, kit):
    """Find the earliest history purchase exceeding the alternative's remaining recipe."""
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
        own_rem = recipe(kit, own_id, state)
        alt_rem = recipe(kit, alt_id, state)
        if own_rem[bought] > 0 and alt_rem[bought] == 0:
            return p, state, p.available_gold - spent, own_rem, alt_rem
        spent += _consume(kit, bought, bag)
    return None


def decision_point(row, options, kit):
    """Use one pre-purchase state for the entire contrast, including its offset."""
    if row.kind not in ITEM_CHOICES:
        return row
    if row.kind != "legendary":
        return row if all(affordable(row, a, kit) for a in options) else None

    alternatives = [a for a in options if a != row.action]
    funded = [affordable(row, a, kit) for a in alternatives]
    if all(funded):
        return row if affordable(row, row.action, kit) else None
    if any(funded):
        # A transfer row cannot mix completion controls and earlier controls.
        return None

    fork = None
    fork_bag = ()
    fork_cash = 0
    for alt in alternatives:
        hit = _first_divergence(row, alt[0], kit)
        if hit is None:
            return None
        first, bag, cash, own_rem, alt_rem = hit
        if (
            first.ts >= row.ts
            or cash < cost(kit, first.action[0], bag)
        ):
            return None
        if fork is not None and (first.ts != fork.ts or bag != fork_bag or cash != fork_cash):
            return None
        if cost(kit, alt[0], bag) > cash and not any(
            kit.items[i].purchasable and cost(kit, i, bag) <= cash
            for i in (alt_rem - own_rem)
        ):
            return None
        fork, fork_bag, fork_cash = first, bag, cash
    return replace(
        fork,
        kind=row.kind,
        action=row.action,
        slot=row.slot,
        inventory=fork_bag,
        available_gold=fork_cash,
    )


def common_support(rows, kit):
    """Every donor must be able to fund every candidate in the fold's contrast."""
    if not rows or rows[0].kind not in ITEM_CHOICES:
        return rows
    # Actions below the transfer threshold cannot qualify even before filtering.
    options = {
        a
        for a, group in by_action(rows).items()
        if len({r.player for r in group}) >= 40
    }
    if len(options) < 2:
        return []
    return [
        point
        for r in rows
        if r.action in options and (point := decision_point(r, options, kit))
    ]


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
        )
    except ValueError:
        return None
    if np.isfinite(fit.se) and fit.se > 0:
        return [fit.delta, fit.se**2, fit.n, fit.share, fit.overlap, fit.imbalance]


def covariance(z, h, residual, rows, width):
    influence = np.linalg.solve(h, (z.T * residual)).T[:, 1 : 1 + width]

    def meat(keys):
        groups = defaultdict(lambda: np.zeros(influence.shape[1]))
        for key, row in zip(keys, influence):
            groups[key] += row
        matrix = np.stack(list(groups.values()))
        return matrix.T @ matrix * len(groups) / (len(groups) - 1)

    m = meat(r.match for r in rows)
    p = meat(r.player for r in rows)
    return m + p - meat((r.match, r.player) for r in rows)


def transfer_fit(rows, entities, key, arrays):
    if (
        len({r.match for r in rows}) < 5
        or len({r.player for r in rows}) < 3
        or len({r.win for r in rows}) < 2
    ):
        return None
    c = np.array([entities.champion(r.patch, r.champion) for r in rows])
    a = np.array([entities.action(r.patch, r.kind, r.action) for r in rows])
    ctx = np.array([entities.context(r) for r in rows])
    mean = ctx.mean(axis=0)
    x = features(c, a, ctx - mean)
    cells = [str((r.champion, r.action)) for r in rows]
    try:
        beta, tau, z, h, errors, selected, _ = empirical_fit(
            x,
            np.array([r.win for r in rows]),
            np.array([r.z0 for r in rows]),
            cells,
            controls=decision_controls(rows) if rows[0].ts else None,
        )
    except (ValueError, np.linalg.LinAlgError):
        return None
    if not selected.any():
        return None
    arrays[key] = beta.astype("f")
    arrays[key + "v"] = covariance(z, h, errors, rows, selected.sum()).astype("f")
    arrays[key + "i"] = np.flatnonzero(selected)
    return {"key": key, "tau": tau, "mean": mean.tolist()}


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
        for c, left, right in pairs:
            if (left, right) != (a, b):
                continue
            for _, r, o in cells:
                value = matchup_effect(cells, c, r, o)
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
        if confidence != "Descriptive":
            scores.append((fit.delta, path, fit.se, fit.n, confidence))
    best = max(scores, default=None)
    if best is None or best[0] <= 0:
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
    ):
        key = f"{patch}/{role}/{kind}/{slot}"
        group = self.cells.get(key)
        if not group:
            return None
        if kind == "path":
            return group.get(str(champion))
        info = self.cells[patch]
        if str(champion) not in info:
            return None
        local = group["cells"].get(str(champion))
        ref = local["ref"] if local else group["ref"]
        fit = group["models"].get(str(champion % 5))
        options = group["options"]
        stats = {"popularity": (local or group)["popularity"]}
        context = {"enemy": enemy, "ally": ally, "ahead": ahead, "opponent": opponent}
        changes = [k for k, v in context.items() if v is not None]
        if fit and fit["support"][ref] < 40 and not (local and local["pairs"]):
            fit = None
        if not fit and not (local and local["pairs"]):
            return (
                summary(options[ref], options[ref], 0, None, 0, 0, [], "Descriptive")
                | stats
            )
        if fit:
            mean = np.array(fit["mean"])
            ctx = mean.copy()
            for j, ids in enumerate(context.values()):
                if ids is not None:
                    ids = [ids] if j >= 2 else ids
                    ctx[3 * j : 3 * j + 3] = (
                        np.sum([info[str(i)][1] for i in ids], axis=0) if ids else 0
                    )
            c = np.array(info[str(champion)][0])
            actions = self.arrays[key]
            x = features(
                np.broadcast_to(c, (len(actions), 6)),
                actions - actions[ref],
                np.broadcast_to(ctx - mean, (len(actions), 12)),
            )
            name = fit["key"]
            raw = np.einsum("ij,j->i", x, self.arrays[name])
            u = x[:, self.arrays[name + "i"]]
            var = np.einsum("ij,jk,ik->i", u, self.arrays[name + "v"], u)
        result = summary(options[ref], options[ref], 0, None, 0, 0, [], "Descriptive")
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
            if confidence != "Descriptive" and d * 100 > (result["deltaWRpp"] or 0):
                if transfer:
                    donors = group["donors"][i]
                    distances = [
                        (np.linalg.norm(c - np.array(info[k][0])), int(k))
                        for k in donors
                        if int(k) % 5 != champion % 5
                    ]
                    analogs = [k for _, k in sorted(distances)[:3]]
                result = summary(
                    options[ref], action, d, se, n, transfer, analogs, confidence
                )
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


_FIT_CONTEXT = None


def _init_fit_worker(kits, embeddings):
    global _FIT_CONTEXT
    _FIT_CONTEXT = (Entities(kits, embeddings), kits)


def _path_rank_worker(item):
    key_tuple, game = item
    with threadpool_limits(limits=1, user_api="blas"):
        return key_tuple, path_rank(game)


def _fit_group_worker(item):
    key_tuple, group = item
    entities, kits = _FIT_CONTEXT
    patch, role, kind, slot = key_tuple
    key = f"{patch}/{role}/{kind}/{slot}"
    kit = kits[patch]
    local_arrays = {}
    with threadpool_limits(limits=1, user_api="blas"):
        actions = by_action(group)
        options = sorted(actions, key=lambda a: -len(actions[a]))
        local_arrays[key] = np.array([entities.action(patch, kind, a) for a in options], "f")
        models, local = {}, {}
        eligible = defaultdict(lambda: defaultdict(set))
        for fold in range(5):
            train = common_support([r for r in group if r.champion % 5 != fold], kit)
            if len({r.action for r in train}) < 2:
                continue
            if model := transfer_fit(train, entities, key + f"/{fold}", local_arrays):
                buyers = defaultdict(Counter)
                for r in train:
                    buyers[r.action][r.player] += 1
                    eligible[r.action][str(r.champion)].add(r.player)
                model["support"] = [
                    sum(buyers[a].values()) ** 2
                    / max(1, sum(n * n for n in buyers[a].values()))
                    for a in options
                ]
                models[str(fold)] = model
        donors = []
        for a in options:
            buyers = eligible[a]
            donors.append({c: len(s) for c, s in buyers.items()})
        pairs = {}
        for c, values in groupby(
            sorted(group, key=lambda r: r.champion), key=lambda r: r.champion
        ):
            sample = list(values)
            counts = Counter(r.action for r in sample)
            ref = counts.most_common(1)[0][0]
            local[str(c)] = {
                "ref": options.index(ref),
                "pairs": {},
                "popularity": counts[ref] / len(sample),
            }
            for a in counts:
                if a != ref and (effect := direct(sample, a, ref, kit)):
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
            "popularity": len(actions[options[0]]) / len(group),
        }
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
def fit_choices(rows, kits, embeddings=None):
    global _FIT_CONTEXT
    entities = Entities(kits, embeddings)
    cells, arrays = {}, {}
    for patch, kit in kits.items():
        cells[patch] = {
            str(c): [entities.champion(patch, c).tolist(), composition(kit, [c])]
            for c in kit.champions
        }
    groups, builds = defaultdict(list), defaultdict(list)
    for r in rows:
        groups[r.patch, r.role, r.kind, r.slot].append(r)
        if r.kind == "legendary":
            builds[r.patch, r.role, r.champion].append(r)

    n_workers = min(6, os.cpu_count() or 1) if len(rows) > 50_000 else 1
    build_items = sorted(builds.items(), key=lambda kv: -len(kv[1]))
    group_items = sorted(groups.items(), key=lambda kv: -len(kv[1]))
    if n_workers > 1:
        with ProcessPoolExecutor(
            max_workers=n_workers,
            mp_context=multiprocessing.get_context("spawn"),
            initializer=_init_fit_worker,
            initargs=(kits, embeddings),
        ) as pool:
            for done, ((patch, role, c), paths) in enumerate(
                _run_bounded(pool, _path_rank_worker, build_items, n_workers * 2), 1
            ):
                if paths:
                    cells.setdefault(f"{patch}/{role}/path/0", {})[str(c)] = paths
                if done % 250 == 0 or done == len(build_items):
                    print(f"[c3] path_rank {done}/{len(build_items)} done", flush=True)
            build_items.clear()
            builds.clear()
            for done, (key, cell_entry, local_arrays) in enumerate(
                _run_bounded(pool, _fit_group_worker, group_items, n_workers), 1
            ):
                cells[key] = cell_entry
                arrays.update(local_arrays)
                if done % 10 == 0 or done == len(group_items):
                    print(f"[c3] fit_choices {done}/{len(group_items)} groups done", flush=True)
    else:
        for (patch, role, c), game in build_items:
            if paths := path_rank(game):
                cells.setdefault(f"{patch}/{role}/path/0", {})[str(c)] = paths
        _FIT_CONTEXT = (entities, kits)
        for item in group_items:
            key, cell_entry, local_arrays = _fit_group_worker(item)
            cells[key] = cell_entry
            arrays.update(local_arrays)
        _FIT_CONTEXT = None
    return ChoiceModel(cells, arrays)


def fit_lake(lake, ddragon, *, embeddings=None, oof_c2=None):
    return fit_choices(*extract(lake, ddragon, oof_c2), embeddings=embeddings)
