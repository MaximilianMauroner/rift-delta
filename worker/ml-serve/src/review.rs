//! `POST /api/coach/review/match`: `base_review` (C2 branch replay + C5 review), cached
//! `review_products`, duo `conversion` and `simulation` for whatIf.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use crate::app::{App, Model};
use crate::catalog::{Kit, StoreItem};
use crate::encode::{self, F, Game, TOTAL_GOLD, encode, mask_history_row};
use crate::entities::Entities;
use crate::error::{ApiError, ApiResult, internal, invalid};
use crate::lake::{HistoryRow, MatchRows, ROLES};
use crate::py::{self, float};
use crate::ratings::{
    self, EconomyRow, Observation, Ratings, conversion, is_credit, is_objective, title,
};
use crate::world::Runtime;

pub struct Replay {
    pub patch: Value,
    pub curve: Vec<Value>,
    pub boundaries: HashMap<String, (f64, f64)>,
    pub economy: Vec<EconomyRow>,
    pub champion_only: Value,
    pub with_history: Value,
    pub duo: Option<Value>,
}

pub struct Base {
    pub rows: Arc<MatchRows>,
    pub game: Option<Game>,
    pub result: Map<String, Value>,
}

fn curve_point(second: i64, prob: f64) -> Value {
    json!({"second": second, "blueProb": float(prob)})
}

/// `ratings.world.replay(runtime, data, rows, store, form=...)`.
pub fn world_replay(
    runtime: &Runtime,
    data: &Entities,
    rows: &MatchRows,
    history: &[HistoryRow],
    store: &HashMap<String, StoreItem>,
) -> ApiResult<(Game, Replay)> {
    let m = &rows.matches;
    let frames = &rows.frames;
    let game = encode(
        m,
        frames,
        history,
        data,
        &runtime.role_prior,
        Some(&rows.events),
    )?;
    let t = game.t;
    let stride = 10 * F;
    let interventions = ratings::economic_interventions(frames);
    let mut economy = Vec::with_capacity(interventions.len() * 10 * stride);
    for (k, states) in interventions.iter().enumerate() {
        let r = k + 2;
        for state in states {
            let mut row = game.x[r * stride..(r + 1) * stride].to_vec();
            for p in 0..10 {
                row[p * F + TOTAL_GOLD] =
                    (state[p] / f64::from(encode::scale("total_gold"))) as f32;
            }
            economy.extend(row);
        }
    }
    let n_economy = interventions.len() * 10;
    let mut state = crate::timeline::LiveState::new(store);
    let mut points = Vec::new();
    let mut prefixes: Vec<usize> = Vec::new();
    let mut boundaries = HashMap::new();
    let mut previous: Option<i64> = None;
    let mut gold = [0.0f64; 10];
    let mut cash = [0.0f64; 10];
    let mut anchor = 0usize;
    let frame_at = |idx: i64| -> ApiResult<usize> {
        let j = if idx - 1 < 0 {
            idx - 1 + frames.len() as i64
        } else {
            idx - 1
        };
        if j < 0 || j as usize >= frames.len() {
            Err(invalid("IndexError: frame"))
        } else {
            Ok(j as usize)
        }
    };
    for event in &rows.events {
        let idx = event.frame_idx;
        let raw = event.event_json()?;
        if previous != Some(idx) && idx != 0 {
            anchor = frame_at(idx)?;
            gold = frames[anchor].players[0];
            cash = frames[anchor].players[1];
            previous = Some(idx);
        }
        let credit = is_credit(&event.event_type);
        let mut boundary =
            |state: &crate::timeline::LiveState, gold: &[f64; 10], cash: &[f64; 10]| -> usize {
                if idx == 0 {
                    return 0;
                }
                points.push(state.snapshot_onto(
                    &frames[anchor],
                    event.timestamp_ms as f64,
                    gold,
                    cash,
                ));
                prefixes.push((idx + 1) as usize);
                t + n_economy + points.len()
            };
        let before = if credit {
            Some(boundary(&state, &gold, &cash))
        } else {
            None
        };
        state.apply(&raw)?;
        let pid = event
            .killer_id
            .filter(|&k| k != 0)
            .or(event.participant_id)
            .unwrap_or(0);
        if idx != 0 && pid != 0 {
            let bounty = match raw.get("shutdownBounty") {
                None => 0.0,
                Some(v) => py::num(v)?,
            };
            let amount = event.gold_delta.unwrap_or(0) as f64 + bounty;
            let j = if pid - 1 < 0 { pid - 1 + 10 } else { pid - 1 };
            if !(0..10).contains(&j) {
                return Err(invalid("IndexError: participant"));
            }
            cash[j as usize] += amount;
            if !event.event_type.starts_with("ITEM_") {
                gold[j as usize] += amount;
            }
        }
        if let Some(before) = before {
            let after = boundary(&state, &gold, &cash);
            boundaries.insert(format!("{idx}/{}", event.event_idx), (before, after));
        }
    }
    let mut states = mask_history_row(&game.x[..stride], &[false; 10]);
    states.extend(economy);
    if !points.is_empty() {
        let encoded = encode(
            m,
            &points,
            history,
            data,
            &runtime.role_prior,
            Some(&rows.events),
        )?;
        states.extend_from_slice(&encoded.x[stride..]);
    }
    let mut lengths = vec![0usize];
    for r in 2..t {
        lengths.extend(std::iter::repeat_n(r, 10));
    }
    lengths.extend(prefixes);
    let probs = runtime.branch_probabilities(&game.x, &states, &lengths)?;
    let mut seconds: Vec<i64> = Vec::new();
    let mut curve: Vec<Value> = Vec::new();
    for (frame, &prob) in frames.iter().zip(&probs[1..t]) {
        let second = frame.timestamp_ms.div_euclid(1000);
        let point = curve_point(second, prob);
        if let Some(i) = seconds.iter().position(|&s| s == second) {
            curve[i] = point;
        } else {
            seconds.push(second);
            curve.push(point);
        }
    }
    let replay = Replay {
        patch: Value::String(m.patch.clone()),
        curve,
        boundaries: boundaries
            .into_iter()
            .map(|(k, (i, j))| (k, (probs[i], probs[j])))
            .collect(),
        economy: (0..n_economy)
            .map(|i| EconomyRow {
                participant_id: (i % 10 + 1) as i64,
                before: probs[t + 1 + i],
                after: probs[2 + i / 10],
            })
            .collect(),
        champion_only: float(probs[t]),
        with_history: float(probs[0]),
        duo: None,
    };
    Ok((game, replay))
}

/// A `replays.json` entry, read with the same key accesses as Python.
fn json_replay(v: &Value) -> ApiResult<Replay> {
    let curve = py::array(py::item(v, "timelineCurve")?)?.clone();
    let mut boundaries = HashMap::new();
    for (k, pair) in py::object(py::item(v, "boundaries")?)? {
        let p = py::array(pair)?;
        if p.len() != 2 {
            return Err(invalid("ValueError: unpack"));
        }
        boundaries.insert(k.clone(), (py::num(&p[0])?, py::num(&p[1])?));
    }
    let economy = py::array(py::item(v, "economy")?)?
        .iter()
        .map(|row| {
            Ok(EconomyRow {
                participant_id: py::int(py::item(row, "participant_id")?)?,
                before: py::num(py::item(row, "before")?)?,
                after: py::num(py::item(row, "after")?)?,
            })
        })
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(Replay {
        patch: py::get(v, "patch")?.cloned().unwrap_or(Value::Null),
        curve,
        boundaries,
        economy,
        champion_only: py::item(v, "championOnlyProb")?.clone(),
        with_history: py::get(v, "pregameWithHistoryProb")?
            .cloned()
            .unwrap_or(Value::Null),
        duo: py::get(v, "duo")?.cloned(),
    })
}

fn observations(rows: &MatchRows, pregame: f64) -> ApiResult<Vec<Observation>> {
    let m = &rows.matches;
    let frames = &rows.frames;
    let lane = frames
        .iter()
        .filter(|f| f.timestamp_ms <= 600000)
        .fold(None::<&crate::lake::Frame>, |best, f| match best {
            Some(b) if b.timestamp_ms >= f.timestamp_ms => Some(b),
            _ => Some(f),
        })
        .ok_or_else(|| invalid("ValueError: max() arg is an empty sequence"))?;
    let end = frames.last().ok_or_else(|| invalid("IndexError"))?;
    let duration = m.duration_s / 60.0;
    if duration == 0.0 {
        return Err(internal("ZeroDivisionError"));
    }
    let patch: f64 = m
        .patch
        .replace('.', "")
        .trim()
        .parse::<i64>()
        .map_err(|_| invalid("ValueError: int(patch)"))? as f64;
    let mut out = Vec::new();
    for (i, role) in m.roles.iter().enumerate() {
        let from = if i < 5 { 5 } else { 0 };
        let j = m
            .roles
            .iter()
            .skip(from)
            .position(|r| r == role)
            .map(|k| k + from)
            .ok_or_else(|| invalid("ValueError: role"))?;
        let team = if i < 5 { 0..5 } else { 5..10 };
        let pid = (i + 1) as i64;
        let participation = rows
            .events
            .iter()
            .filter(|e| is_objective(&e.event_type))
            .filter(|e| {
                e.killer_id == Some(pid) || e.assisting_ids.as_deref().unwrap_or(&[]).contains(&pid)
            })
            .count() as f64;
        let wards = rows
            .events
            .iter()
            .filter(|e| e.event_type == "WARD_PLACED" && e.participant_id == Some(pid))
            .count() as f64;
        let kills: f64 = team.map(|s| end.players[5][s]).sum();
        let history = rows
            .history
            .get(i)
            .ok_or_else(|| invalid("IndexError: history"))?;
        let role_index = ROLES
            .iter()
            .position(|r| r == role)
            .ok_or_else(|| invalid("ValueError: role"))?;
        out.push(Observation {
            champion: *m.champions.get(i).ok_or_else(|| invalid("IndexError"))?,
            role: role_index,
            patch,
            rank: history.pregame_rank_mmr.unwrap_or(f64::NAN),
            matchup: *m.champions.get(j).ok_or_else(|| invalid("IndexError"))?,
            pregame_prob: if i < 5 { pregame } else { 1.0 - pregame },
            metrics: [
                lane.gold(i) - lane.gold(j),
                end.gold(i) / duration,
                (end.players[5][i] + end.players[7][i]) / kills.max(1.0),
                wards / duration,
                participation,
            ],
        });
    }
    Ok(out)
}

fn recorded_item(second: i64, id: Option<i64>, name: String) -> Map<String, Value> {
    let mut item = Map::new();
    item.insert("second".into(), json!(second));
    item.insert("item".into(), Value::String(name));
    if let Some(id) = id {
        item.insert("itemId".into(), json!(id));
    }
    item
}

/// The pregame prediction to show and the one to score against. Training scores against the full
/// prediction, which can know ranks without earlier games.
fn pregame_inputs(replay: &Replay, any_history: bool) -> ApiResult<(Value, f64)> {
    let full = &replay.with_history;
    let scoring = if full.is_null() {
        &replay.champion_only
    } else {
        full
    };
    let shown = if any_history {
        full.clone()
    } else {
        Value::Null
    };
    Ok((shown, py::num(scoring)?))
}

fn decisive_moments(
    curve: &[Value],
    frame_times: impl Iterator<Item = i64>,
    events: &[crate::lake::EventRow],
    swings: &HashMap<usize, (f64, f64)>,
) -> ApiResult<Vec<(f64, Value)>> {
    let point = |v: &Value, key: &str| -> ApiResult<f64> { py::num(py::item(v, key)?) };
    // The curve keeps the last frame for each display second. Older saved
    // curves can have points without a corresponding frame.
    let ends: HashMap<_, _> = frame_times.map(|ms| (ms.div_euclid(1000), ms)).collect();
    let boundary = |v: &Value| -> ApiResult<i64> {
        let second = py::intlike(py::item(v, "second")?)?;
        Ok(ends
            .get(&second)
            .copied()
            .unwrap_or_else(|| second.saturating_mul(1000)))
    };
    let mut moments = Vec::new();
    for w in curve.windows(2) {
        let (prev, here) = (&w[0], &w[1]);
        let (lo, hi) = (boundary(prev)?, boundary(here)?);
        let mut relevant: Vec<(usize, f64)> = events
            .iter()
            .enumerate()
            .filter(|(i, e)| swings.contains_key(i) && lo < e.timestamp_ms && e.timestamp_ms <= hi)
            .map(|(i, _)| (i, (swings[&i].1 - swings[&i].0).abs()))
            .collect();
        relevant.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        let deaths = relevant
            .iter()
            .filter(|(i, _)| events[*i].event_type == "CHAMPION_KILL")
            .map(|(_, d)| *d);
        // `100 * max(deaths, default=0)` stays the int 0 without kills.
        let death_cost = deaths.fold(None::<f64>, |m, d| {
            Some(m.map_or(d, |m| if d > m { d } else { m }))
        });
        let cross: Vec<String> = relevant
            .iter()
            .skip(1)
            .take(3)
            .map(|(i, _)| title(&events[*i]))
            .collect();
        let cross = if cross.is_empty() {
            "No other recorded objective or kill".to_string()
        } else {
            cross.join(", ")
        };
        let delta = 100.0 * (point(here, "blueProb")? - point(prev, "blueProb")?);
        moments.push((
            delta,
            json!({
                "second": py::item(here, "second")?.clone(),
                "title": relevant.first().map(|(i, _)| title(&events[*i])).unwrap_or_else(|| "State change".into()),
                "deltaPp": float(delta),
                "deathCostPp": death_cost.map_or(json!(0), |d| float(100.0 * d)),
                "crossMap": cross,
            }),
        ));
    }
    moments.sort_by(|a, b| {
        b.0.abs()
            .partial_cmp(&a.0.abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(moments)
}

/// `ratings.review.review(model, lake, mid, replay, catalog, duo, rows)`.
pub fn review(
    model: &Ratings,
    mid: &Value,
    replay: &Replay,
    catalog: &Kit,
    duo: Option<&Value>,
    rows: &MatchRows,
) -> ApiResult<Map<String, Value>> {
    let curve = &replay.curve;
    let point = |v: &Value, key: &str| -> ApiResult<f64> { py::num(py::item(v, key)?) };
    let mut swings = HashMap::new();
    for (i, e) in rows.events.iter().enumerate() {
        if is_credit(&e.event_type) {
            let key = format!("{}/{}", e.frame_idx, e.event_idx);
            let pair = replay
                .boundaries
                .get(&key)
                .ok_or_else(|| invalid(format!("KeyError: {key}")))?;
            swings.insert(i, *pair);
        }
    }
    let first = curve.first().ok_or_else(|| invalid("IndexError: curve"))?;
    let last = curve.last().unwrap();
    let (impact, shared, ledger) = ratings::attribute(
        point(first, "blueProb")?,
        point(last, "blueProb")?,
        &rows.events,
        &swings,
        &replay.economy,
        &model.impact_grid,
    )?;
    let any_history = rows.history.iter().any(|h| h.games != 0);
    let (pregame, prior) = pregame_inputs(replay, any_history)?;
    let observations = observations(rows, prior)?;
    let mut players = Vec::new();
    for (i, row) in observations.iter().enumerate() {
        let pid = (i + 1) as i64;
        let purchases: Vec<Value> = rows
            .events
            .iter()
            .filter(|e| e.event_type == "ITEM_PURCHASED" && e.participant_id == Some(pid))
            .map(|e| {
                let name = e.item_id.and_then(|id| catalog.items.get(&id).cloned());
                let label = name.unwrap_or_else(|| {
                    format!(
                        "Item #{}",
                        e.item_id
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| "None".into())
                    )
                });
                Value::Object(recorded_item(
                    e.timestamp_ms.div_euclid(1000),
                    e.item_id,
                    label,
                ))
            })
            .collect();
        let mut player = Map::new();
        player.insert("playerId".into(), Value::String(pid.to_string()));
        player.insert("championId".into(), json!(row.champion));
        player.insert("side".into(), json!(if i < 5 { "Blue" } else { "Red" }));
        player.insert("role".into(), json!(ROLES[row.role]));
        player.insert("missingHistory".into(), json!(rows.history[i].games == 0));
        player.insert("performance".into(), model.performance(row)?);
        player.insert("impact".into(), Value::Object(impact[i].clone()));
        player.insert("purchases".into(), Value::Array(purchases));
        players.push(Value::Object(player));
    }
    let moments = decisive_moments(
        curve,
        rows.frames.iter().map(|f| f.timestamp_ms),
        &rows.events,
        &swings,
    )?;
    let mut out = Map::new();
    out.insert("matchId".into(), mid.clone());
    out.insert("scope".into(), json!("C5 · C2 replay"));
    out.insert("timelineCurve".into(), Value::Array(curve.clone()));
    out.insert("players".into(), Value::Array(players));
    out.insert("sharedTeamImpact".into(), Value::Array(shared));
    out.insert("championOnlyProb".into(), replay.champion_only.clone());
    out.insert("pregameWithHistoryProb".into(), pregame);
    out.insert("ledger".into(), ledger);
    out.insert(
        "decisiveMoments".into(),
        Value::Array(moments.into_iter().take(3).map(|(_, v)| v).collect()),
    );
    out.insert(
        "conversion".into(),
        conversion(&rows.frames, &rows.events, duo)?,
    );
    Ok(out)
}

fn ratings_model(app: &App) -> ApiResult<Arc<Ratings>> {
    match app.loaded("c5_ratings") {
        Some(Model::Ratings(r)) => Ok(r.clone()),
        _ => Err(ApiError::Untrained("c5_ratings".into())),
    }
}

fn loaded_world(app: &App) -> ApiResult<(Arc<Runtime>, Arc<Entities>)> {
    let runtime = match app.loaded("c2_world") {
        Some(Model::World(r)) => r.clone(),
        _ => return Err(internal("KeyError: c2_world")),
    };
    let data = match app.loaded("c1_entities") {
        Some(Model::Entities(e)) => e.clone(),
        _ => return Err(internal("KeyError: c1_entities")),
    };
    Ok((runtime, data))
}

fn supported_patch(data: &Entities, patch: &str) -> ApiResult<()> {
    if data.patch_index(patch).is_none() {
        return Err(ApiError::UnsupportedPatch(patch.to_string()));
    }
    Ok(())
}

/// Merge `FormStream` rows into `rows.history` when `history.parquet` does not already carry them,
/// matching `serve/app.py:form(rows)` and `features.encode(..., form=...)`.
fn history_with_form(app: &App, rows: &MatchRows) -> ApiResult<Vec<HistoryRow>> {
    if rows.history.is_empty() || rows.history.iter().all(|h| h.form.is_some()) {
        return Ok(rows.history.clone());
    }
    let mid = &rows.matches.match_id;
    let cached = app.form_cache.lock().unwrap().get(mid);
    let form = match cached {
        Some(f) => f,
        None => {
            let index = app.match_index()?;
            let computed = Arc::new(
                index
                    .match_form(mid)
                    .map_err(|e| ApiError::Internal(format!("form: {e:#}")))?,
            );
            app.form_cache
                .lock()
                .unwrap()
                .put(mid.clone(), computed.clone());
            computed
        }
    };
    rows.history
        .iter()
        .map(|h| {
            let slot = usize::try_from(h.player_slot)
                .ok()
                .filter(|&s| s < form.len())
                .ok_or_else(|| invalid("IndexError: form slot"))?;
            let mut merged = h.clone();
            merged.form = Some(form[slot].clone());
            Ok(merged)
        })
        .collect()
}

/// `base_review(mid, digest)`, cached per match like `lru_cache(maxsize=32)`.
pub fn base_review(app: &App, mid: &Value) -> ApiResult<Arc<Base>> {
    let key = py::key(mid);
    // A cached result is only admissible while its snapshot remains intact.
    let index = app.match_index()?;
    if let Some(hit) = app.base_cache.lock().unwrap().get(&key) {
        return Ok(hit);
    }
    let rows = match mid {
        Value::String(s) => index
            .load(s)
            .map_err(|e| ApiError::Internal(format!("lake: {e:#}")))?,
        _ => None,
    };
    let Some(rows) = rows else {
        return Err(ApiError::NotFound);
    };
    let rows = Arc::new(rows);
    let mut game = None;
    let replay = match mid.as_str().and_then(|s| app.replays.get(s)) {
        Some(v) => json_replay(v)?,
        None => {
            let (runtime, data) = loaded_world(app)?;
            if runtime.branches.is_none() {
                return Err(ApiError::Untrained("c2_world".into()));
            }
            supported_patch(&data, &rows.matches.patch)?;
            let store = app.kit(Some(&Value::String(rows.matches.patch.clone())))?;
            let history = history_with_form(app, &rows)?;
            let (g, replay) = world_replay(&runtime, &data, &rows, &history, &store.store)?;
            game = Some(g);
            replay
        }
    };
    let model = ratings_model(app)?;
    let catalog = app.kit(Some(&replay.patch))?;
    let mut result = review(&model, mid, &replay, &catalog, replay.duo.as_ref(), &rows)?;
    if game.is_some() {
        result.insert(
            "championOnly".into(),
            json!([{"second": 0, "blueProb": replay.champion_only}]),
        );
        result.insert(
            "pregameWithHistory".into(),
            json!([{"second": 0, "blueProb": replay.with_history}]),
        );
        result.insert("timeline".into(), Value::Array(replay.curve.clone()));
    }
    let base = Arc::new(Base { rows, game, result });
    app.base_cache.lock().unwrap().put(key, base.clone());
    Ok(base)
}

fn participant(v: Option<&Value>) -> ApiResult<i64> {
    let pid = match v {
        None => 1,
        Some(v) => py::int(v).map_err(|_| invalid("TypeError: participant"))?,
    };
    if !(1..=10).contains(&pid) {
        return Err(invalid("Invalid participant"));
    }
    Ok(pid)
}

/// Python's `round(x)` (banker's rounding) to an int.
fn py_round(x: f64) -> ApiResult<i64> {
    if !x.is_finite() {
        return Err(invalid("ValueError: round"));
    }
    let r = x.round();
    let r = if (x - x.trunc()).abs() == 0.5 {
        2.0 * (x / 2.0).round()
    } else {
        r
    };
    Ok(r as i64)
}

/// `ratings.world.simulation(runtime, game, data, change, pid, rows, catalog)`.
fn simulation(
    runtime: &Runtime,
    game: &Game,
    data: &Entities,
    change: &Value,
    pid: i64,
    rows: &MatchRows,
    catalog: &Kit,
) -> ApiResult<Value> {
    let slot = pid - 1;
    let minute = match py::get(change, "minute")? {
        None => 0.0,
        Some(v) => py::num(v)?,
    };
    let second = py_round(60.0 * minute)?;
    let mut detail = Map::new();
    detail.insert("second".into(), json!(second));
    detail.insert("playerId".into(), json!(pid.to_string()));
    let frames = &rows.frames;
    let (start, new, item_slot) = if py::get(change, "itemId")?.is_some() {
        let from = py::get(change, "from")?;
        let purchase = rows.events.iter().find(|e| {
            e.event_type == "ITEM_PURCHASED"
                && e.participant_id == Some(pid)
                && e.timestamp_ms.div_euclid(1000) == second
                && from.is_none_or(|f| e.item_id.is_some_and(|id| py::eq_int(f, id)))
        });
        let purchase = purchase.ok_or_else(|| invalid("Unknown purchase"))?;
        let old = purchase
            .item_id
            .ok_or_else(|| invalid("Unknown purchase"))?;
        let new_value = py::item(change, "itemId")?;
        let new = py::intlike(new_value)?;
        let start = purchase.frame_idx + 1;
        let anchor = frames
            .get(usize::try_from(start - 1).map_err(|_| invalid("IndexError"))?)
            .ok_or_else(|| invalid("IndexError"))?;
        let item_slot = anchor.items[slot as usize]
            .iter()
            .position(|&i| i == old)
            .ok_or_else(|| invalid("ValueError: not in list"))?;
        let name = |id: i64| {
            catalog
                .items
                .get(&id)
                .cloned()
                .ok_or_else(|| invalid("KeyError: item"))
        };
        detail.insert("kind".into(), json!("item"));
        detail.extend(recorded_item(second, Some(old), name(old)?));
        detail.insert("replacement".into(), json!(name(new)?));
        (start, new, Some(item_slot as i64))
    } else {
        let new_value = py::item(change, "championId")?;
        if rows
            .matches
            .champions
            .iter()
            .any(|&c| py::eq_int(new_value, c))
        {
            return Err(invalid("Duplicate champion"));
        }
        let new = py::intlike(new_value)?;
        let start = if second != 0 {
            frames.partition_point(|f| f.timestamp_ms < second * 1000) as i64 + 1
        } else {
            0
        };
        detail.insert("kind".into(), json!("champion"));
        detail.insert("championId".into(), new_value.clone());
        (start, new, None)
    };
    let x = crate::products::counterfactual_path(game, data, slot, start, new, item_slot)?;
    let sim = runtime.probability(&x, game.t, true)?;
    let mut seconds: Vec<i64> = Vec::new();
    let mut values: Vec<f64> = Vec::new();
    for (f, &p) in frames.iter().zip(&sim[1..]) {
        let s = f.timestamp_ms.div_euclid(1000);
        if let Some(i) = seconds.iter().position(|&v| v == s) {
            values[i] = p;
        } else {
            seconds.push(s);
            values.push(p);
        }
    }
    let curve: Vec<Value> = seconds
        .iter()
        .zip(&values)
        .map(|(&s, &p)| curve_point(s, p))
        .collect();
    Ok(
        json!({"isSimulation": true, "label": "Simulation", "change": detail, "timelineCurve": curve}),
    )
}

/// The `match` route of `create_app`.
pub fn route(app: &App, body: &Value) -> ApiResult<Value> {
    app.require_model("c5_ratings")?;
    let mid = py::get(body, "matchId")?.cloned().unwrap_or(Value::Null);
    if mid.is_array() || mid.is_object() {
        return Err(invalid("TypeError: unhashable"));
    }
    let change = py::get(body, "whatIf")?.filter(|v| py::truthy(v)).cloned();
    let in_replays = mid.as_str().is_some_and(|s| app.replays.contains_key(s));
    let mut required = None;
    if !in_replays || change.is_some() {
        let runtime = app.world()?;
        let data = app.entities()?;
        required = Some((runtime, data));
    }
    let base = base_review(app, &mid)?;
    let rows = &base.rows;
    let mut result = base.result.clone();
    if let Some(duo) = py::get(body, "duo")? {
        result.insert(
            "conversion".into(),
            conversion(&rows.frames, &rows.events, Some(duo))?,
        );
    }
    let mut game = base.game.clone();
    if let Some(g) = &game {
        let pid = participant(py::get(body, "participantId")?)?;
        let picks: Vec<Value> = match py::get(body, "scalingChampions")?.filter(|v| py::truthy(v)) {
            Some(v) => py::list(v)?,
            None => vec![json!(rows.matches.champions[(pid - 1) as usize])],
        };
        if picks.iter().any(|p| p.is_array() || p.is_object()) {
            return Err(invalid("TypeError: unhashable"));
        }
        let frame = match py::get(body, "frame")? {
            Some(v) => v.clone(),
            None => json!(16.min(rows.frames.len())),
        };
        if frame.is_array() || frame.is_object() {
            return Err(invalid("TypeError: unhashable"));
        }
        let key = format!(
            "{}|{}|{}|{}",
            py::key(&mid),
            pid - 1,
            picks.iter().map(py::key).collect::<Vec<_>>().join(","),
            py::key(&frame)
        );
        let cached = app.products_cache.lock().unwrap().get(&key);
        let products = match cached {
            Some(p) => p,
            None => {
                let (runtime, data) = loaded_world(app)?;
                let t = match &frame {
                    Value::Number(n) if n.is_i64() => n.as_i64().unwrap(),
                    Value::Bool(b) => i64::from(*b),
                    _ => return Err(invalid("TypeError: frame")),
                };
                let t = usize::try_from(t)
                    .map_err(|_| invalid("Expected an in-game state and positive step"))?;
                let p = Arc::new(crate::products::review_products(
                    &runtime,
                    g,
                    &data,
                    (pid - 1) as usize,
                    &picks,
                    t,
                )?);
                app.products_cache.lock().unwrap().put(key, p.clone());
                p
            }
        };
        for (k, v) in products.iter() {
            result.insert(k.clone(), v.clone());
        }
    }
    if let Some(change) = change {
        let (runtime, data) = required.expect("whatIf requires C2");
        let fallback = py::get(body, "participantId")?;
        let pid_value = py::get(&change, "participantId")?.or(fallback);
        let pid = participant(pid_value)?;
        if game.is_none() {
            supported_patch(&data, &rows.matches.patch)?;
            let history = history_with_form(app, rows)?;
            game = Some(encode(
                &rows.matches,
                &rows.frames,
                &history,
                &data,
                &runtime.role_prior,
                Some(&rows.events),
            )?);
        }
        let catalog = app.kit(Some(&Value::String(rows.matches.patch.clone())))?;
        result.insert(
            "simulation".into(),
            simulation(
                &runtime,
                game.as_ref().unwrap(),
                &data,
                &change,
                pid,
                rows,
                &catalog,
            )?,
        );
    }
    Ok(Value::Object(result))
}

#[test]
fn recorded_starters_keep_their_ids() {
    let purchases: Vec<Value> =
        serde_json::from_str(include_str!("../../../tests/fixtures/reviewPurchases.json")).unwrap();
    for purchase in purchases {
        let id = purchase["itemId"].as_i64().unwrap();
        let name = purchase["item"].as_str().unwrap();
        assert_eq!(
            Value::Object(recorded_item(60, Some(id), name.into())),
            purchase
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_frame_boundaries_include_the_final_kill_once() {
        let curve = [
            curve_point(0, 0.25),
            curve_point(60, 0.5),
            curve_point(120, 0.625),
        ];
        for (times, timestamp_ms, expected) in [
            (vec![0, 60500, 120500], 60250, 60),
            (vec![0, 60500, 120500], 120250, 120),
            (vec![0, 60100, 60900, 120500], 60900, 60),
            (vec![0, 60100, 60900, 120500], 60901, 120),
        ] {
            let mut kill = crate::lake::EventRow::default();
            kill.timestamp_ms = timestamp_ms;
            kill.event_type = "CHAMPION_KILL".into();
            let swings = HashMap::from([(0, (0.25, 0.5))]);
            let moments = decisive_moments(&curve, times.into_iter(), &[kill], &swings).unwrap();
            assert_eq!(moments.len(), 2);
            for ((_, m), second) in moments.iter().zip([60, 120]) {
                assert_eq!(m["second"], second);
                assert_eq!(
                    m["title"],
                    if second == expected {
                        "CHAMPION_KILL"
                    } else {
                        "State change"
                    }
                );
                assert_eq!(
                    m["deathCostPp"].as_f64(),
                    Some(if second == expected { 25.0 } else { 0.0 })
                );
            }
        }
    }

    #[test]
    fn scores_use_the_full_prediction_even_without_earlier_games() {
        let replay = |with_history: Value| Replay {
            patch: Value::Null,
            curve: vec![],
            boundaries: HashMap::new(),
            economy: vec![],
            champion_only: json!(0.5),
            with_history,
            duo: None,
        };
        let full = replay(json!(0.75));
        assert_eq!(pregame_inputs(&full, true).unwrap(), (json!(0.75), 0.75));
        assert_eq!(pregame_inputs(&full, false).unwrap(), (Value::Null, 0.75));
        let none = replay(Value::Null);
        assert_eq!(pregame_inputs(&none, true).unwrap(), (Value::Null, 0.5));
    }
}
