//! C5 `rift_ml.ratings.performance.Ratings` and `rift_ml.ratings.impact`.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Map, Value, json};

use crate::error::{ApiResult, invalid};
use crate::lake::{EventRow, Frame};
use crate::lgb::Booster;
use crate::py::float;

pub const PILLARS: [(&str, &str); 5] = [
    ("Laning", "lane_gold_diff"),
    ("Economy", "gold_per_minute"),
    ("Combat", "kill_participation"),
    ("Vision", "wards_per_minute"),
    ("Objectives", "objective_participation"),
];
pub const OBJECTIVES: [&str; 3] = [
    "TURRET_PLATE_DESTROYED",
    "BUILDING_KILL",
    "ELITE_MONSTER_KILL",
];

pub fn is_objective(kind: &str) -> bool {
    OBJECTIVES.contains(&kind)
}

pub fn is_credit(kind: &str) -> bool {
    is_objective(kind) || kind == "CHAMPION_KILL"
}

/// `percentile(grid, value)`.
pub fn percentile(grid: &[f64], value: f64) -> f64 {
    let (lo, hi) = if value.is_nan() {
        (grid.iter().filter(|g| !g.is_nan()).count(), grid.len())
    } else {
        (
            grid.partition_point(|&g| g < value),
            grid.partition_point(|&g| g <= value),
        )
    };
    ((lo as f64 + hi as f64 - 1.0) / 2.0).clamp(0.0, 100.0)
}

/// One `observations` row: the six covariates and five metrics.
#[derive(Debug, Clone)]
pub struct Observation {
    pub champion: i64,
    pub role: usize,
    pub patch: f64,
    pub rank: f64,
    pub matchup: i64,
    pub pregame_prob: f64,
    pub metrics: [f64; 5],
}

pub struct Ratings {
    models: Vec<Booster>,
    grids: HashMap<String, (Value, Vec<f64>)>,
    pub impact_grid: Vec<f64>,
}

impl Ratings {
    pub fn load(root: &Path) -> Result<Self> {
        crate::manifest::verify(root, Some("c5_ratings"))?;
        Self::load_verified(root)
    }

    pub(crate) fn load_verified(root: &Path) -> Result<Self> {
        let models = PILLARS
            .iter()
            .map(|(_, m)| Booster::load(&root.join(format!("{m}.lgb"))))
            .collect::<Result<Vec<_>>>()?;
        let data: Value = serde_json::from_slice(&std::fs::read(root.join("grids.json"))?)
            .context("grids.json")?;
        let obj = data.as_object().ok_or_else(|| anyhow!("grids.json"))?;
        if obj.keys().any(|k| k != "grids" && k != "impact_grid")
            || !obj.contains_key("grids")
            || !obj.contains_key("impact_grid")
        {
            bail!("Ratings() got unexpected or missing arguments");
        }
        let mut grids = HashMap::new();
        for (k, v) in obj["grids"].as_object().ok_or_else(|| anyhow!("grids"))? {
            let n = v[0].clone();
            let grid = v[1]
                .as_array()
                .ok_or_else(|| anyhow!("grid"))?
                .iter()
                .map(|g| g.as_f64().unwrap_or(f64::NAN))
                .collect();
            grids.insert(k.clone(), (n, grid));
        }
        let impact_grid = obj["impact_grid"]
            .as_array()
            .ok_or_else(|| anyhow!("impact_grid"))?
            .iter()
            .map(|g| g.as_f64().unwrap_or(f64::NAN))
            .collect();
        Ok(Ratings {
            models,
            grids,
            impact_grid,
        })
    }

    pub fn performance(&self, row: &Observation) -> ApiResult<Value> {
        let features = [
            row.champion as f64,
            row.role as f64,
            row.patch,
            row.rank,
            row.matchup as f64,
            row.pregame_prob,
        ];
        let mut pillars = Map::new();
        let mut total = 0.0;
        let mut n = Value::Null;
        for (k, (pillar, metric)) in PILLARS.iter().enumerate() {
            let (count, grid) = self
                .grids
                .get(&format!("{}/{metric}", row.role))
                .ok_or_else(|| invalid("KeyError: grid"))?;
            n = count.clone();
            let median = self.models[k].predict(&features, false);
            let value = row.metrics[k];
            let score = percentile(grid, value - median);
            total += score;
            pillars.insert(
                (*pillar).into(),
                json!({
                    "score": score,
                    "evidence": format!(
                        "{} {} vs conditional median {}",
                        metric.replace('_', " "),
                        crate::py::fixed(value, 2),
                        crate::py::fixed(median, 2)
                    ),
                }),
            );
        }
        Ok(
            json!({"score": float(total / 5.0), "peerGames": n, "fallbackRate": 0, "pillars": pillars}),
        )
    }
}

pub fn sign(pid: i64) -> f64 {
    if pid <= 5 { 1.0 } else { -1.0 }
}

pub fn event_side(e: &EventRow) -> ApiResult<f64> {
    if let Some(k) = e.killer_id.filter(|&k| k != 0) {
        return Ok(sign(k));
    }
    if e.event_type == "CHAMPION_KILL" {
        let v = e
            .victim_id
            .ok_or_else(|| invalid("TypeError: None <= int"))?;
        return Ok(-sign(v));
    }
    let side = if e.team_id == Some(100) { 1.0 } else { -1.0 };
    Ok(if e.event_type == "ELITE_MONSTER_KILL" {
        side
    } else {
        -side
    })
}

pub fn title(e: &EventRow) -> String {
    [&e.monster_subtype, &e.monster_type, &e.building_type]
        .into_iter()
        .find_map(|v| v.as_ref().filter(|s| !s.is_empty()).cloned())
        .unwrap_or_else(|| e.event_type.clone())
}

pub struct EconomyRow {
    pub participant_id: i64,
    pub before: f64,
    pub after: f64,
}

/// `attribute(start, end, events, economy, grid)` with `before`/`after` per credited event.
pub fn attribute(
    start: f64,
    end: f64,
    events: &[EventRow],
    swings: &HashMap<usize, (f64, f64)>,
    economy: &[EconomyRow],
    grid: &[f64],
) -> ApiResult<(Vec<Map<String, Value>>, Vec<Value>, Value)> {
    let mut players: Vec<(Vec<(Value, f64)>, f64)> = (0..10).map(|_| (Vec::new(), 0.0)).collect();
    let mut shared = Vec::new();
    let mut individual = 0.0;
    let mut team = 0.0;
    let slot = |pid: i64| -> ApiResult<usize> {
        if (1..=10).contains(&pid) {
            Ok((pid - 1) as usize)
        } else {
            Err(invalid("KeyError: participant"))
        }
    };
    for (i, e) in events.iter().enumerate() {
        if !is_credit(&e.event_type) {
            continue;
        }
        let side = event_side(e)?;
        let (before, after) = swings[&i];
        let swing = after - before;
        let mut actors: Vec<i64> = std::iter::once(e.killer_id)
            .flatten()
            .chain(e.assisting_ids.clone().unwrap_or_default())
            .filter(|&a| a != 0)
            .collect();
        actors.sort_unstable();
        actors.dedup();
        let victim = if e.event_type == "CHAMPION_KILL" {
            e.victim_id
        } else {
            None
        };
        let has_victim = victim.is_some_and(|v| v != 0);
        if side * swing <= 0.0 || (actors.is_empty() && !has_victim) {
            team += swing;
            shared.push(json!({
                "eventId": format!("team-{i}"),
                "deltaPp": float(100.0 * side * swing),
                "evidence": title(e),
                "side": if side == 1.0 { "Blue" } else { "Red" },
            }));
            continue;
        }
        let mut contributors = actors.clone();
        if let Some(v) = victim.filter(|&v| v != 0) {
            contributors.push(v);
        }
        for &pid in &contributors {
            let share = swing / contributors.len() as f64;
            individual += share;
            let evidence = if Some(pid) == victim {
                "Death".to_string()
            } else {
                title(e)
            };
            let delta = 100.0 * sign(pid) * share;
            players[slot(pid)?].0.push((
                json!({"eventId": format!("{i}-{pid}"), "deltaPp": float(delta), "evidence": evidence}),
                delta,
            ));
        }
    }
    for row in economy {
        let change = row.after - row.before;
        individual += change;
        players[slot(row.participant_id)?].1 += 100.0 * sign(row.participant_id) * change;
    }
    let out = players
        .into_iter()
        .map(|(events, economy)| {
            let mut pp = economy;
            let mut sum = 0.0;
            for (_, d) in &events {
                sum += d;
            }
            pp += sum;
            let mut m = Map::new();
            m.insert(
                "events".into(),
                Value::Array(events.into_iter().map(|(v, _)| v).collect()),
            );
            m.insert("economyPp".into(), float(economy));
            m.insert("score".into(), float(percentile(grid, pp)));
            m
        })
        .collect();
    let ledger = json!({"individual": float(individual), "shared": float(team), "unexplained": float(end - start - individual - team)});
    Ok((out, shared, ledger))
}

/// `economic_interventions(frames)`: `[frame - 1][slot][player]` gold after removing one excess gain.
pub fn economic_interventions(frames: &[Frame]) -> Vec<[[f64; 10]; 10]> {
    let mut out = Vec::new();
    for w in frames.windows(2) {
        let gain: Vec<f64> = (0..10).map(|j| w[1].gold(j) - w[0].gold(j)).collect();
        let mean = crate::numeric::pairwise_sum(&gain) / 10.0;
        let mut states = [[0.0; 10]; 10];
        for (j, state) in states.iter_mut().enumerate() {
            for (k, v) in state.iter_mut().enumerate() {
                *v = w[1].gold(k);
            }
            state[j] -= gain[j] - mean;
        }
        out.push(states);
    }
    out
}

fn team_lead(f: &Frame) -> f64 {
    (0..5).map(|i| f.gold(i)).sum::<f64>() - (5..10).map(|i| f.gold(i)).sum::<f64>()
}

/// `conversion(frames, events, duo)`.
pub fn conversion(frames: &[Frame], events: &[EventRow], duo: Option<&Value>) -> ApiResult<Value> {
    let times: Vec<i64> = frames.iter().map(|f| f.timestamp_ms).collect();
    let lead: Vec<f64> = frames.iter().map(team_lead).collect();
    let mut objectives = Vec::new();
    for e in events {
        if is_objective(&e.event_type) {
            objectives.push((e.timestamp_ms, event_side(e)?));
        }
    }
    let mut teams = [(0i64, 0i64), (0, 0)];
    for i in 0..times.len().saturating_sub(1) {
        if lead[i] == 0.0 {
            continue;
        }
        let side = lead[i].signum();
        let row = &mut teams[if side > 0.0 { 0 } else { 1 }];
        row.0 += 1;
        let t = times[i];
        row.1 += i64::from(
            objectives
                .iter()
                .any(|&(s, d)| t < s && s <= times[i + 1] && d == side),
        );
    }
    let mut gains = Vec::new();
    if let Some(duo) = duo.filter(|d| crate::py::truthy(d)) {
        let pair = crate::py::list(duo)?;
        if pair.len() != 2 {
            return Err(invalid("ValueError: unpack"));
        }
        let a = crate::py::int(&pair[0])?;
        let b = crate::py::int(&pair[1])?;
        if a == b || sign(a) != sign(b) {
            return Err(invalid("Expected teammates"));
        }
        for e in events {
            let Some(k) = e.killer_id.filter(|_| e.event_type == "CHAMPION_KILL") else {
                continue;
            };
            if k != a && k != b {
                continue;
            }
            if !e
                .assisting_ids
                .as_deref()
                .unwrap_or(&[])
                .contains(&(a + b - k))
            {
                continue;
            }
            let i = times.partition_point(|&t| t <= e.timestamp_ms) as i64 - 1;
            let j = times.partition_point(|&t| t < e.timestamp_ms + 60000) as i64;
            if 0 <= i && i < j && (j as usize) < times.len() {
                gains.push(sign(a) * (lead[j as usize] - lead[i as usize]));
            }
        }
    }
    let side = |t: (i64, i64)| json!({"leads": t.0, "objectives": t.1});
    Ok(json!({
        "leads": teams[0].0 + teams[1].0,
        "objectives": teams[0].1 + teams[1].1,
        "bySide": {"Blue": side(teams[0]), "Red": side(teams[1])},
        "duoKills": gains.len(),
        "followUpGold": if gains.is_empty() { Value::Null } else { float(crate::numeric::pairwise_sum(&gains) / gains.len() as f64) },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_matches_numpy_searchsorted() {
        let grid: Vec<f64> = (0..101).map(f64::from).collect();
        assert_eq!(percentile(&grid, 50.0), 50.0);
        assert_eq!(percentile(&grid, 50.5), 50.5);
        assert_eq!(percentile(&grid, -10.0), 0.0);
        assert_eq!(percentile(&grid, 1000.0), 100.0);
        assert_eq!(percentile(&[1.0, 1.0, 1.0], 1.0), 1.0);
    }
}
