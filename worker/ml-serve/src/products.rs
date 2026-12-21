//! `rift_ml.world_model.products`: entity swaps, scaling curves and gold/objective values.

use serde_json::{Map, Value};

use crate::encode::{F, Game, ROLE_COLUMNS, TOTAL_GOLD, index, offset, scale};
use crate::entities::{CHAMPION_KIT_FEATURE_NAMES, Entities, ITEM_STAT_FEATURE_NAMES};
use crate::error::{ApiResult, invalid};
use crate::lake::{OBJECTIVES, ROLES};
use crate::py::float;
use crate::world::Runtime;

const CHAMPION_MAPPING: [(&str, &str); 7] = [
    ("attackDamage", "ad_base"),
    ("healthMax", "hp_base"),
    ("armor", "armor_base"),
    ("magicResist", "mr_base"),
    ("movementSpeed", "movespeed"),
    ("powerMax", "mp_base"),
    ("attackSpeed", "as_base"),
];
const ITEM_MAPPING: [(&str, &str); 9] = [
    ("attackDamage", "ad"),
    ("abilityPower", "ap"),
    ("healthMax", "hp"),
    ("armor", "armor"),
    ("magicResist", "mr"),
    ("abilityHaste", "ability_haste"),
    ("powerMax", "mana"),
    ("movementSpeed", "ms_flat"),
    ("magicPen", "flat_magic_pen"),
];

fn name_index(names: &[&str], name: &str) -> Option<usize> {
    names.iter().position(|n| *n == name)
}

/// `replace_entity(x, data, slot, start, new_id, item_slot)` over rows `start..t` of `x`.
pub fn replace_entity(
    x: &mut [f32],
    t: usize,
    data: &Entities,
    slot: usize,
    start: usize,
    new_id: i64,
    item_slot: Option<usize>,
) -> ApiResult<()> {
    let champion = item_slot.is_none();
    let (ids, raw_all, names): (&[i64], &crate::entities::Raw, &[&str]) = if champion {
        (
            &data.champions_ids,
            &data.champions_raw,
            &CHAMPION_KIT_FEATURE_NAMES,
        )
    } else {
        (&data.items_ids, &data.items_raw, &ITEM_STAT_FEATURE_NAMES)
    };
    let col = if champion { 2 } else { 3 + item_slot.unwrap() };
    let n_ids = ids.len();
    if start >= t {
        return Err(invalid("IndexError"));
    }
    let patch =
        (x[offset(start, slot, 2)] as i64).div_euclid(data.champions_ids.len() as i64) as usize;
    let new = ids
        .iter()
        .position(|&v| v == new_id)
        .ok_or_else(|| invalid("ValueError: not in list"))?;
    if patch >= raw_all.shape[0] {
        return Err(invalid("IndexError: patch"));
    }
    if (champion || new_id != 0) && !raw_all.row(patch, new).iter().any(|&v| v != 0.0) {
        return Err(invalid("Entity absent on patch"));
    }
    let rows: Vec<usize> = (start..t).collect();
    let old: Vec<usize> = rows
        .iter()
        .map(|&r| (x[offset(r, slot, col)] as i64).rem_euclid(n_ids as i64) as usize)
        .collect();
    if old.iter().all(|&o| o == new) {
        return Ok(());
    }
    let value = if new != 0 {
        (patch * n_ids + new) as f32
    } else {
        0.0
    };
    for &r in &rows {
        x[offset(r, slot, col)] = value;
    }
    if !champion {
        // An item swap changes the completed-legendary count the DERIVED columns read.
        let legendaries = crate::encode::LEGENDARIES;
        for &r in &rows {
            let mut flags = 0f32;
            for k in 0..6 {
                flags += data.legendary(x[offset(r, slot, 3 + k)] as usize);
            }
            x[offset(r, slot, legendaries)] = flags * x[offset(r, slot, 1)];
        }
    }
    if champion {
        for &r in &rows {
            for f in index("log_champion_games")..=index("champion_win_rate") {
                x[offset(r, slot, f)] = 0.0;
            }
        }
    }
    let mapping: &[(&str, &str)] = if champion {
        &CHAMPION_MAPPING
    } else {
        &ITEM_MAPPING
    };
    let level = index("level");
    let as_base = name_index(names, "as_base");
    let as_per_level = name_index(names, "as_per_level");
    for (stat, source) in mapping {
        let src = name_index(names, source).ok_or_else(|| invalid("ValueError: feature"))?;
        let growth = format!(
            "{}_per_level",
            source.strip_suffix("_base").unwrap_or(source)
        );
        let target = index(stat);
        let s = scale(stat);
        for (k, &r) in rows.iter().enumerate() {
            let raw_new = raw_all.row(patch, new);
            let raw_old = raw_all.row(patch, old[k]);
            let mut diff = raw_new[src] - raw_old[src];
            let levels = (x[offset(r, slot, level)] * 18.0 - 1.0).max(0.0);
            if *stat == "attackSpeed" {
                let (b, g) = (as_base.unwrap(), as_per_level.unwrap());
                let rate_new = raw_new[b] * raw_new[g] / 100.0;
                let rate_old = raw_old[b] * raw_old[g] / 100.0;
                diff += (rate_new - rate_old) * levels * (0.7025 + 0.0175 * levels);
            } else if champion && let Some(gi) = name_index(names, &growth) {
                diff += (raw_new[gi] - raw_old[gi]) * levels * (0.7025 + 0.0175 * levels);
            }
            let in_game = x[offset(r, slot, 1)];
            x[offset(r, slot, target)] += in_game * diff / s;
        }
    }
    Ok(())
}

/// `counterfactual_path(game, data, slot, start, new_id, item_slot)`.
pub fn counterfactual_path(
    game: &Game,
    data: &Entities,
    slot: i64,
    start: i64,
    new_id: i64,
    item_slot: Option<i64>,
) -> ApiResult<Vec<f32>> {
    let t = game.t as i64;
    if !(0..10).contains(&slot)
        || !(0..t).contains(&start)
        || item_slot.is_some_and(|s| start == 0 || !(0..6).contains(&s))
    {
        return Err(invalid("Invalid swap"));
    }
    let (slot, start) = (slot as usize, start as usize);
    let mut x = game.x.clone();
    match item_slot {
        None => replace_entity(&mut x, game.t, data, slot, start, new_id, None)?,
        Some(s) => {
            let mut item_slot = s as usize;
            let original = x[offset(start, slot, 3 + item_slot)];
            for r in start..game.t {
                let positions: Vec<usize> = (0..6)
                    .filter(|&k| x[offset(r, slot, 3 + k)] == original)
                    .collect();
                if positions.is_empty() {
                    break;
                }
                if !positions.contains(&item_slot) {
                    item_slot = positions[0];
                }
                let stride = 10 * F;
                let row = &mut x[r * stride..(r + 1) * stride];
                replace_entity(row, 1, data, slot, 0, new_id, Some(item_slot))?;
            }
        }
    }
    Ok(x)
}

/// `scaling_paths(game, data, slot, champions, lead)` as `(name, champion key, path)`.
pub fn scaling_paths(
    game: &Game,
    data: &Entities,
    slot: usize,
    champions: &[Value],
    lead: f64,
) -> ApiResult<Vec<(&'static str, Value, Vec<f32>)>> {
    let mut out = Vec::new();
    let team = slot / 5;
    for (name, gap) in [("behind", -lead), ("even", 0.0), ("ahead", lead)] {
        let mut x = game.x.clone();
        let sign = if gap > 0.0 {
            1.0
        } else if gap < 0.0 {
            -1.0
        } else {
            0.0
        };
        for r in 1..game.t {
            let gold: Vec<f32> = (0..10).map(|p| x[offset(r, p, TOTAL_GOLD)]).collect();
            let total: f32 = crate::numeric::pairwise(&gold);
            let target = f64::from(total.min((gap.abs() / 10000.0) as f32)) * sign;
            for side in 0..2 {
                let values = &gold[5 * side..5 * side + 5];
                let mut sum = values[0];
                for v in &values[1..] {
                    sum += v;
                }
                let denom = sum.max(1e-8);
                let share = (f64::from(total) + if side == team { target } else { -target }) / 2.0;
                for (k, v) in values.iter().enumerate() {
                    let weight = v / denom;
                    x[offset(r, 5 * side + k, TOTAL_GOLD)] = (f64::from(weight) * share) as f32;
                }
            }
        }
        for c in champions {
            let id = crate::py::intlike(c)?;
            let mut a = x.clone();
            replace_entity(&mut a, game.t, data, slot, 0, id, None)?;
            out.push((name, c.clone(), a));
        }
    }
    Ok(out)
}

/// `value_paths(game, t, team, step)`.
pub fn value_paths(
    game: &Game,
    t: usize,
    team: usize,
    step: f64,
) -> ApiResult<Vec<(Vec<f32>, usize)>> {
    if !(0 < t && t < game.t) || step <= 0.0 {
        return Err(invalid("Expected an in-game state and positive step"));
    }
    let len = t + 1;
    let stride = 10 * F;
    let x = game.x[..len * stride].to_vec();
    let mut out = vec![(x.clone(), len)];
    let last = len - 1;
    for slot in 5 * team..5 * team + 5 {
        for amount in [step, -step] {
            let mut a = x.clone();
            for field in ["total_gold", "current_gold"] {
                a[offset(last, slot, index(field))] += (amount as f32) / scale(field);
            }
            out.push((a, len));
        }
    }
    for key in OBJECTIVES {
        let mut a = x.clone();
        for p in 5 * team..5 * team + 5 {
            a[offset(last, p, index(key))] += 1.0;
            if key == "baron" || key == "elder" {
                a[offset(last, p, index(&format!("{key}_buff_s")))] = 1.0;
                a[offset(last, p, index(&format!("has_{key}")))] =
                    a[offset(last, p, index("living"))];
            }
        }
        out.push((a, len));
    }
    Ok(out)
}

fn value_result(game: &Game, probs: &[Vec<f64>], team: usize, step: f64) -> Value {
    let sign = 1.0 - 2.0 * team as f64;
    let values: Vec<f64> = probs.iter().map(|p| p[p.len() - 1] * sign).collect();
    let mut gold = Map::new();
    for k in 0..5 {
        let p = 5 * team + k;
        let mut best = 0;
        for r in 1..5 {
            if game.at(0, p, ROLE_COLUMNS + r) > game.at(0, p, ROLE_COLUMNS + best) {
                best = r;
            }
        }
        gold.insert(
            ROLES[best].into(),
            float((values[1 + 2 * k] - values[2 + 2 * k]) / (2.0 * step)),
        );
    }
    let mut objectives = Map::new();
    for (k, key) in OBJECTIVES.iter().enumerate() {
        objectives.insert((*key).into(), float(values[11 + k] - values[0]));
    }
    let mut out = Map::new();
    out.insert("gold".into(), Value::Object(gold));
    out.insert("objectives".into(), Value::Object(objectives));
    Value::Object(out)
}

/// `review_products(runtime, game, data, slot, picks, t)`.
pub fn review_products(
    runtime: &Runtime,
    game: &Game,
    data: &Entities,
    slot: usize,
    picks: &[Value],
    t: usize,
) -> ApiResult<Map<String, Value>> {
    let team = slot / 5;
    let paths = scaling_paths(game, data, slot, picks, 1500.0)?;
    let scaling_inputs: Vec<(Vec<f32>, usize)> =
        paths.iter().map(|(_, _, a)| (a.clone(), game.t)).collect();
    let value_inputs = value_paths(game, t, team, 1.0)?;
    // Evaluate scaling paths (full game.t) and value paths (t + 1) separately so the 18 short
    // value paths are not right-padded to game.t through ONNX and LightGBM.
    let scaling_probs = runtime.trajectories(&scaling_inputs)?;
    let value_probs = runtime.terminal_scores(&value_inputs)?;
    let mut scaling: Map<String, Value> = Map::new();
    for ((name, c, _), p) in paths.iter().zip(&scaling_probs) {
        let curve: Vec<Value> = p[1..]
            .iter()
            .map(|&v| float(if team == 0 { v } else { 1.0 - v }))
            .collect();
        let group = scaling
            .entry(name.to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        group
            .as_object_mut()
            .unwrap()
            .insert(crate::py::to_str(c), Value::Array(curve));
    }
    let mut out = Map::new();
    out.insert("scaling".into(), Value::Object(scaling));
    out.insert("values".into(), value_result(game, &value_probs, team, 1.0));
    Ok(out)
}
