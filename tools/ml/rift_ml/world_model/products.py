"""Model sensitivities at observed states. These are descriptive simulations."""

import gc
import logging

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import torch

from rift_ml import entities
from rift_ml.contracts.metrics import purged_splits
from rift_ml.contracts.soloq_schema import OBJECTIVES, ROLES
from rift_ml.lake.ddragon import CHAMPION_KIT_FEATURE_NAMES, ITEM_STAT_FEATURE_NAMES

from .features import (
    INDEX,
    PLAYER,
    ROLE_COLUMNS,
    SCALE,
    assign_roles,
    legendary_lookup,
    mask_history,
    read_games,
)
from .train import fit, split


def oof_predict(lake, ddragon, directory, n_splits=5, c1_epochs=10, prepared=None, **config):
    if prepared is not None:
        rows, catalog, games = prepared
    else:
        rows = list(entities.examples(lake))
        catalog = entities.catalog(ddragon, {r["patch"] for r in rows})
        games = read_games(lake, catalog)
    starts = [g.match["creation_ms"] for g in games]
    ends = [g.match["end_ms"] for g in games]
    path = directory / "oof_c2.parquet"
    directory.mkdir(exist_ok=True, parents=True)
    schema = pa.schema(
        {
            "match_id": pa.string(),
            "frame_idx": pa.int32(),
            "fold": pa.int32(),
            "champion_only": pa.float64(),
            "with_history": pa.float64(),
            "probability": pa.float64(),
        }
    )
    with pq.ParquetWriter(path, schema) as writer:
        for fold, (past, future) in enumerate(purged_splits(starts, ends, n_splits)):
            train = [games[i] for i in past]
            earlier, _ = split(train, 0.9)
            base, _ = split(earlier, 0.85)
            cutoff = max(g.match["end_ms"] for g in base)
            data = entities.pretrain(
                [r for r in rows if r["end_ms"] <= cutoff], catalog, c1_epochs
            ).arrays()
            runtime = fit(train, data, **config)
            device = config.get("device")
            future_games = [games[i] for i in future]
            for game in future_games:
                assign_roles(game, runtime.role_prior)
            full_probs = runtime.probability_many(
                [g.x for g in future_games], device=device, derived=True
            )
            champ_only_probs = runtime.probability_many(
                [mask_history(g.x[:1], np.zeros(10)) for g in future_games],
                device=device,
                derived=True,
            )
            match_ids, frame_idxs, folds_col, champ_col, hist_col, prob_col = [], [], [], [], [], []
            for game, full_p, champ_p in zip(future_games, full_probs, champ_only_probs, strict=True):
                n_frames = len(game.frame_idx)
                match_ids.extend([game.match["match_id"]] * n_frames)
                frame_idxs.extend(game.frame_idx)
                folds_col.extend([fold] * n_frames)
                champ_col.extend([float(champ_p[0])] * n_frames)
                hist_col.extend([float(full_p[0])] * n_frames)
                prob_col.extend(float(p) for p in full_p[1:])
            if match_ids:
                writer.write_table(
                    pa.table(
                        {
                            "match_id": match_ids,
                            "frame_idx": frame_idxs,
                            "fold": folds_col,
                            "champion_only": champ_col,
                            "with_history": hist_col,
                            "probability": prob_col,
                        },
                        schema=schema,
                    )
                )
            logging.getLogger(__name__).info(
                "oof fold %d/%d done: train=%d future=%d",
                fold + 1,
                n_splits,
                len(train),
                len(future_games),
            )
            del runtime, data, full_probs, champ_only_probs, future_games
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
    return path


def replace_entity(x, data, slot, start, new_id, item_slot=None):
    champion = item_slot is None
    key = "champions" if champion else "items"
    ids = data[key + "_ids"]
    a = x[start:, slot]
    col = 2 if champion else 3 + item_slot
    patch = int(a[0, 2]) // len(data["champions_ids"])
    new = ids.tolist().index(new_id)
    raw = data[key + "_raw"][patch]
    if (champion or new_id) and not raw[new].any():
        raise ValueError("Entity absent on patch")
    old = a[:, col].astype(int) % len(ids)
    if np.all(old == new):
        return
    a[:, col] = patch * len(ids) + new if new else 0
    if not champion:
        flags = legendary_lookup(data)[a[:, 3:9].astype(int)].sum(1)
        a[:, INDEX["legendaries"]] = flags * a[:, INDEX["in_game"]]
    names = CHAMPION_KIT_FEATURE_NAMES if champion else ITEM_STAT_FEATURE_NAMES
    delta = raw[new] - raw[old]
    if champion:
        a[:, INDEX["log_champion_games"] : INDEX["champion_win_rate"] + 1] = 0
        mapping = {
            "attackDamage": "ad_base",
            "healthMax": "hp_base",
            "armor": "armor_base",
            "magicResist": "mr_base",
            "movementSpeed": "movespeed",
            "powerMax": "mp_base",
            "attackSpeed": "as_base",
        }
    else:
        mapping = {
            "attackDamage": "ad",
            "abilityPower": "ap",
            "healthMax": "hp",
            "armor": "armor",
            "magicResist": "mr",
            "abilityHaste": "ability_haste",
            "powerMax": "mana",
            "movementSpeed": "ms_flat",
            "magicPen": "flat_magic_pen",
        }
    for stat, source in mapping.items():
        diff = delta[:, names.index(source)].copy()
        growth = source.removesuffix("_base") + "_per_level"
        if stat == "attackSpeed":
            levels = np.maximum(0, a[:, INDEX["level"]] * 18 - 1)
            rates = raw[:, names.index("as_base")] * raw[:, names.index("as_per_level")] / 100
            diff += (rates[new] - rates[old]) * levels * (0.7025 + 0.0175 * levels)
        elif champion and growth in names:
            levels = np.maximum(0, a[:, INDEX["level"]] * 18 - 1)
            diff += delta[:, names.index(growth)] * levels * (0.7025 + 0.0175 * levels)
        a[:, INDEX[stat]] += a[:, 1] * diff / SCALE[PLAYER.index(stat)]


def counterfactual_path(game, data, slot, start, new_id, item_slot=None):
    """start indexes the sequence, including the draft at zero."""
    x = game.x.copy()
    if (
        not 0 <= slot < 10
        or not 0 <= start < len(x)
        or (item_slot is not None and (not start or not 0 <= item_slot < 6))
    ):
        raise ValueError("Invalid swap")
    if item_slot is None:
        replace_entity(x, data, slot, start, new_id)
    else:
        original = x[start, slot, 3 + item_slot]
        for t in range(start, len(x)):
            inventory = x[t, slot, 3:9]
            positions = np.flatnonzero(inventory == original)
            if not len(positions):
                break
            if item_slot not in positions:
                item_slot = int(positions[0])
            replace_entity(x[t : t + 1], data, slot, 0, new_id, item_slot)
    return x


def simulate_counterfactual(runtime, game, data, slot, start, new_id, item_slot=None):
    x = counterfactual_path(game, data, slot, start, new_id, item_slot)
    return {
        "is_simulation": True,
        "observed": runtime.probability(game.x),
        "simulated": runtime.probability(x),
    }


def scaling_paths(game, data, slot, champions, lead):
    """Hold the same trajectory fixed across picks and set the team's gold gap at each minute."""
    for name, gap in (("behind", -lead), ("even", 0), ("ahead", lead)):
        x = game.x.copy()
        gold = x[1:, :, INDEX["total_gold"]].reshape(-1, 2, 5)
        team = slot // 5
        target = np.minimum(gold.sum((1, 2)), abs(gap) / 10000) * np.sign(gap)
        total = gold.sum((1, 2))
        for side in range(2):
            weight = gold[:, side] / gold[:, side].sum(1, keepdims=True).clip(min=1e-8)
            gold[:, side] = weight * ((total + (target if side == team else -target)) / 2)[:, None]
        for c in champions:
            a = x.copy()
            replace_entity(a, data, slot, 0, c)
            yield name, c, a


def scaling_curves(runtime, game, data, slot, champions, lead=1500):
    paths = list(scaling_paths(game, data, slot, champions, lead))
    probs = runtime.trajectories([x for _, _, x in paths])
    return scaling_result(paths, probs, slot // 5)


def scaling_result(paths, probs, team):
    result = {}
    for (name, c, _), p in zip(paths, probs, strict=True):
        result.setdefault(name, {})[c] = p[1:] if team == 0 else 1 - p[1:]
    return result


def value_paths(game, t, team, step):
    if not 0 < t < len(game.x) or step <= 0:
        raise ValueError("Expected an in-game state and positive step")
    x = game.x[: t + 1]
    yield x
    side = slice(5 * team, 5 * team + 5)
    for slot in range(side.start, side.stop):
        for amount in (step, -step):
            a = x.copy()
            for field in ("total_gold", "current_gold"):
                a[-1, slot, INDEX[field]] += amount / SCALE[PLAYER.index(field)]
            yield a
    for key in OBJECTIVES:
        a = x.copy()
        a[-1, side, INDEX[key]] += 1
        if key in ("baron", "elder"):
            a[-1, side, INDEX[key + "_buff_s"]] = 1
            a[-1, side, INDEX["has_" + key]] = a[-1, side, INDEX["living"]]
        yield a


def value_result(game, probs, team, step):
    values = np.array([p[-1] for p in probs]) * (1 - 2 * team)
    roles = [ROLES[i] for i in game.x[0, 5 * team : 5 * team + 5, ROLE_COLUMNS].argmax(1)]
    gold = (values[1:11:2] - values[2:11:2]) / (2 * step)
    return dict(
        gold=dict(zip(roles, gold)), objectives=dict(zip(OBJECTIVES, values[11:] - values[0]))
    )


def gold_and_objective_values(runtime, game, t, team=0, step=1):
    """Central probability difference per gold at t, holding previous frames and inventory fixed."""
    return value_result(
        game, runtime.trajectories(list(value_paths(game, t, team, step))), team, step
    )


def review_products(runtime, game, data, slot, picks, t):
    team = slot // 5
    paths = list(scaling_paths(game, data, slot, picks, 1500))
    probs = runtime.trajectories([a for _, _, a in paths] + list(value_paths(game, t, team, 1)))
    scaling = scaling_result(paths, probs[: len(paths)], team)
    return dict(
        scaling={
            key: {str(c): p.tolist() for c, p in group.items()} for key, group in scaling.items()
        },
        values=value_result(game, probs[len(paths) :], team, 1),
    )
