//! `POST /api/pro/draft/grade`: `serve/pro.py` over the P1–P4 checkpoints.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;

use anyhow::{Context, Result, anyhow};
use serde_json::{Map, Value, json};

use crate::app::{App, Model};
use crate::error::{ApiError, ApiResult, invalid};
use crate::py::{self, float};
use crate::world::expit;

const DAY: f64 = 86_400_000.0;

fn model_json(path: &Path) -> Result<Value> {
    serde_json::from_slice(&std::fs::read(path.join("model.json"))?).context("model.json")
}

/// P1 state-space snapshot: `(restore_state(path), data["throughMs"])`.
pub struct StateSnapshot {
    states: HashMap<String, (f64, f64, f64)>,
    rosters: Map<String, Value>,
    leagues: Map<String, Value>,
    through: Value,
}

fn prior(key: &str) -> ApiResult<(f64, f64)> {
    Ok(match key.split('/').next().unwrap_or("") {
        "league" => (0.35, 365.0),
        "team" => (0.55, 135.0),
        "player" => (0.12, 200.0),
        "side" => (0.025, 40.0),
        "pick" => (0.025, 40.0),
        _ => return Err(invalid("KeyError: prior")),
    })
}

impl StateSnapshot {
    pub fn load(path: &Path) -> Result<Self> {
        crate::manifest::verify(path, Some("p1_state_space"))?;
        let data = model_json(path)?;
        let mut states = HashMap::new();
        for (k, v) in data["states"]
            .as_object()
            .ok_or_else(|| anyhow!("states"))?
        {
            let a = v
                .as_array()
                .filter(|a| a.len() == 3)
                .ok_or_else(|| anyhow!("state {k}"))?;
            let f = |i: usize| a[i].as_f64().ok_or_else(|| anyhow!("state {k}"));
            states.insert(k.clone(), (f(0)?, f(1)?, f(2)?));
        }
        for key in [
            "records",
            "pickCounts",
            "meta",
            "mapping",
            "slope",
            "precision",
        ] {
            if data.get(key).is_none() {
                return Err(anyhow!("model.json lacks {key}"));
            }
        }
        Ok(StateSnapshot {
            states,
            rosters: data["rosters"]
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("rosters"))?,
            leagues: data["leagues"]
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("leagues"))?,
            through: data
                .get("throughMs")
                .cloned()
                .ok_or_else(|| anyhow!("throughMs"))?,
        })
    }

    fn state(&self, key: &str, t: f64) -> ApiResult<f64> {
        let (var, half) = prior(key)?;
        let (mu, _v, last) = self.states.get(key).copied().unwrap_or((0.0, var, t));
        if !t.is_finite() || t < last {
            return Err(invalid("Invalid snapshot time"));
        }
        let decay = 2f64.powf((last - t) / half);
        Ok(mu * decay)
    }

    /// `snapshot(team, t_days)[1]`: the summed league, team and player means.
    fn mean(&self, team: &str, t: f64) -> ApiResult<f64> {
        let league = self
            .leagues
            .get(team)
            .map(py::to_str)
            .unwrap_or_else(|| "unknown".into());
        let mut keys = vec![format!("league/{league}"), format!("team/{team}")];
        if let Some(players) = self.rosters.get(team) {
            for p in py::list(players)? {
                keys.push(format!("player/{}", py::to_str(&p)));
            }
        }
        let mut total = 0.0;
        for k in keys {
            total += self.state(&k, t)?;
        }
        Ok(total)
    }
}

/// P2 RAPM player ratings (`data["players"]`).
pub struct Players(Map<String, Value>);

impl Players {
    pub fn load(path: &Path) -> Result<Self> {
        let data = model_json(path)?;
        Ok(Players(
            data["players"]
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("players"))?,
        ))
    }
}

/// P3 prefix-safe draft grader.
pub struct Draft {
    embeddings: Map<String, Value>,
    weights: HashMap<String, f64>,
    counts: Vec<(String, f64)>,
    experience: HashMap<String, HashMap<String, f64>>,
}

impl Draft {
    pub fn load(path: &Path) -> Result<Self> {
        let data = model_json(path)?;
        let embeddings = match &data["embeddings"] {
            Value::Object(m) => m.clone(),
            Value::Null => Map::new(),
            _ => return Err(anyhow!("embeddings")),
        };
        let weights = data["weights"]
            .as_object()
            .ok_or_else(|| anyhow!("weights"))?
            .iter()
            .map(|(k, v)| Ok((k.clone(), v.as_f64().ok_or_else(|| anyhow!("weight"))?)))
            .collect::<Result<_>>()?;
        let counts = data["counts"]
            .as_object()
            .ok_or_else(|| anyhow!("counts"))?
            .iter()
            .map(|(k, v)| Ok((k.clone(), v.as_f64().ok_or_else(|| anyhow!("count"))?)))
            .collect::<Result<_>>()?;
        let mut experience = HashMap::new();
        for (p, champions) in data["experience"]
            .as_object()
            .ok_or_else(|| anyhow!("experience"))?
        {
            let row = champions
                .as_object()
                .ok_or_else(|| anyhow!("experience"))?
                .iter()
                .map(|(c, n)| Ok((c.clone(), n.as_f64().ok_or_else(|| anyhow!("experience"))?)))
                .collect::<Result<_>>()?;
            experience.insert(p.clone(), row);
        }
        Ok(Draft {
            embeddings,
            weights,
            counts,
            experience,
        })
    }

    fn count(&self, champion: &str) -> f64 {
        self.counts
            .iter()
            .find(|(c, _)| c == champion)
            .map_or(0.0, |(_, n)| *n)
    }

    /// `features(side, action, champ, rosters, excluded)` in insertion order.
    fn features(
        &self,
        side: usize,
        action: &str,
        champ: &Value,
        rosters: &[Vec<Value>],
        excluded: usize,
    ) -> ApiResult<Vec<(String, f64)>> {
        let champ = champ
            .as_str()
            .ok_or_else(|| invalid("TypeError: can only concatenate str"))?;
        let sign = 1.0 - 2.0 * side as f64;
        let mut x: Vec<(String, f64)> = vec![(format!("{action}/{champ}"), sign)];
        let set = |x: &mut Vec<(String, f64)>, k: String, v: f64| match x
            .iter_mut()
            .find(|(key, _)| *key == k)
        {
            Some(slot) => slot.1 = v,
            None => x.push((k, v)),
        };
        if action == "pick" {
            let mut total = 0.0;
            for p in &rosters[side] {
                if p.is_array() || p.is_object() {
                    return Err(invalid("TypeError: unhashable"));
                }
                let n = p
                    .as_str()
                    .and_then(|p| self.experience.get(p))
                    .and_then(|e| e.get(champ))
                    .copied()
                    .unwrap_or(0.0);
                total += n.ln_1p();
            }
            set(&mut x, "proficiency".into(), sign * total / 5.0);
            set(
                &mut x,
                format!("depth/{champ}"),
                sign * excluded as f64 / 10.0,
            );
            if let Some(values) = self.embeddings.get(champ) {
                for (i, v) in py::list(values)?.iter().enumerate() {
                    set(&mut x, format!("embedding/{i}"), sign * py::num(v)?);
                }
            }
        }
        Ok(x)
    }

    fn effect(
        &self,
        side: usize,
        action: &str,
        champ: &Value,
        rosters: &[Vec<Value>],
        excluded: usize,
    ) -> ApiResult<f64> {
        let mut total = 0.0;
        for (k, v) in self.features(side, action, champ, rosters, excluded)? {
            total += self.weights.get(&k).copied().unwrap_or(0.0) * v;
        }
        Ok(total)
    }
}

/// P4 opponent-adjusted style profiles.
pub struct Style {
    profiles: Map<String, Value>,
    beta: Vec<f64>,
}

impl Style {
    pub fn load(path: &Path) -> Result<Self> {
        let data = model_json(path)?;
        let beta = data["beta"]
            .as_array()
            .ok_or_else(|| anyhow!("beta"))?
            .iter()
            .map(|v| v.as_f64().unwrap_or(f64::NAN))
            .collect();
        Ok(Style {
            profiles: data["profiles"]
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("profiles"))?,
            beta,
        })
    }
}

const AXES: [&str; 4] = ["Fight tempo", "Damage", "Dragon control", "Tower pressure"];
const PAIRS: [(usize, usize); 6] = [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)];

fn upset(style: &Style, team_a: &str, team_b: &str, baseline: f64) -> ApiResult<Value> {
    if !(0.0 < baseline && baseline < 1.0) {
        return Err(invalid("Expected a non-degenerate pregame probability"));
    }
    let profile = |t: &str| -> ApiResult<Vec<f64>> {
        py::list(&style.profiles[t])?.iter().map(py::num).collect()
    };
    let (a, b) = (profile(team_a)?, profile(team_b)?);
    let teams = [team_a, team_b];
    let mut terms: Vec<(f64, Value)> = Vec::new();
    for (&(i, j), &weight) in PAIRS.iter().zip(&style.beta) {
        let get = |v: &[f64], k: usize| v.get(k).copied().ok_or_else(|| invalid("IndexError"));
        let values = [
            weight * get(&a, i)? * get(&b, j)?,
            -weight * get(&b, i)? * get(&a, j)?,
        ];
        for (s, &value) in values.iter().enumerate() {
            if value != 0.0 {
                let winner = usize::from(value < 0.0);
                let (own, other) = if winner == s { (i, j) } else { (j, i) };
                let (mine, theirs) = if winner == 0 { (&a, &b) } else { (&b, &a) };
                terms.push((
                    value,
                    json!({
                        "contrib": float(value),
                        "beneficiary": teams[winner],
                        "axis": AXES[own],
                        "axisValue": float(get(mine, own)?),
                        "opponent": teams[1 - winner],
                        "opponentAxis": AXES[other],
                        "opponentValue": float(get(theirs, other)?),
                    }),
                ));
            }
        }
    }
    terms.sort_by(|x, y| {
        y.0.abs()
            .partial_cmp(&x.0.abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut total = 0.0;
    for (c, _) in &terms {
        total += c;
    }
    let p = expit((baseline / (1.0 - baseline)).ln() + total);
    Ok(json!({
        "probability": float(p),
        "underdog": if baseline < 0.5 { team_a } else { team_b },
        "upsetDeltaPp": float(100.0 * (p - baseline) * if baseline < 0.5 { 1.0 } else { -1.0 }),
        "drivers": terms.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    }))
}

fn slot<'a, T>(
    app: &'a App,
    name: &str,
    pick: impl Fn(&'a Model) -> Option<&'a T>,
) -> ApiResult<&'a T> {
    pick(app.require_model(name)?).ok_or_else(|| ApiError::Internal("slot type".into()))
}

pub fn route(app: &App, body: &Value) -> ApiResult<Value> {
    let draft = slot(app, "p3_pro_draft", |m| {
        if let Model::ProDraft(d) = m {
            Some(d.as_ref())
        } else {
            None
        }
    })?;
    let snapshot = slot(app, "p1_state_space", |m| {
        if let Model::ProState(d) = m {
            Some(d.as_ref())
        } else {
            None
        }
    })?;
    let players = slot(app, "p2_rapm", |m| {
        if let Model::ProRapm(d) = m {
            Some(d.as_ref())
        } else {
            None
        }
    })?;
    let style = slot(app, "p4_style", |m| {
        if let Model::ProStyle(d) = m {
            Some(d.as_ref())
        } else {
            None
        }
    })?;
    grade(body, draft, snapshot, players, style)
}

fn grade(
    body: &Value,
    draft: &Draft,
    snapshot: &StateSnapshot,
    players: &Players,
    style: &Style,
) -> ApiResult<Value> {
    let empty = json!({});
    let teams: Vec<&Value> = ["blueTeam", "redTeam"]
        .iter()
        .map(|k| py::get(body, k).map(|v| v.unwrap_or(&empty)))
        .collect::<ApiResult<_>>()?;
    let mut names = Vec::new();
    for team in &teams {
        names.push(py::get(team, "name")?.cloned().unwrap_or(Value::Null));
    }
    let cutoff = py::num(&snapshot.through)?;
    let rating = |lineup: &[Value]| -> ApiResult<f64> {
        let mut total = 0.0;
        for p in lineup {
            let entry = p.as_str().and_then(|p| players.0.get(p));
            total += match entry {
                Some(e) => match py::get(e, "mean")? {
                    Some(v) => py::num(v)?,
                    None => 0.0,
                },
                None => 0.0,
            };
        }
        Ok(total)
    };
    let mut rosters: Vec<Vec<Value>> = Vec::new();
    let mut strengths = Vec::new();
    for (name, team) in names.iter().zip(&teams) {
        if name.is_array() || name.is_object() {
            return Err(invalid("TypeError: unhashable"));
        }
        let current = match name.as_str().and_then(|n| snapshot.rosters.get(n)) {
            Some(v) => py::list(v)?,
            None => vec![],
        };
        let roster = match py::get(team, "players")? {
            Some(v) => py::list(v)?,
            None => current.clone(),
        };
        let mut baseline = if !current.is_empty() {
            snapshot.mean(name.as_str().unwrap_or(""), cutoff / DAY)?
        } else {
            0.0
        };
        if let Some(r) = py::get(team, "rating")? {
            baseline = (py::num(r)? - 1500.0) * 10f64.ln() / 130.0;
        }
        strengths.push(baseline + rating(&roster)? - rating(&current)?);
        rosters.push(roster);
    }
    let offset = strengths[0] - strengths[1];
    let pre = expit(offset);
    let matchup = if names
        .iter()
        .all(|n| n.as_str().is_some_and(|n| style.profiles.contains_key(n)))
    {
        upset(
            style,
            names[0].as_str().unwrap(),
            names[1].as_str().unwrap(),
            pre,
        )?
    } else {
        Value::Null
    };
    let turns: Vec<Value> = match py::get(body, "turns")?.filter(|v| py::truthy(v)) {
        Some(v) => py::list(v)?,
        None => {
            let mut rows = Vec::new();
            for action in ["pick", "ban"] {
                if let Some(list) = py::get(body, &format!("{action}s"))? {
                    for row in py::list(list)? {
                        let mut r = py::object(&row)
                            .map_err(|_| invalid("TypeError: dict()"))?
                            .clone();
                        r.insert("action".into(), json!(action));
                        rows.push(Value::Object(r));
                    }
                }
            }
            let keys = rows
                .iter()
                .map(|r| py::num(py::item(r, "turn")?))
                .collect::<ApiResult<Vec<_>>>()?;
            let mut order: Vec<usize> = (0..rows.len()).collect();
            order.sort_by(|&a, &b| {
                keys[a]
                    .partial_cmp(&keys[b])
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            order.into_iter().map(|i| rows[i].clone()).collect()
        }
    };
    if turns.is_empty() {
        return Err(invalid("Invalid draft"));
    }
    for t in &turns {
        let a = py::item(t, "action")?;
        if a.as_str() != Some("pick") && a.as_str() != Some("ban") {
            return Err(invalid("Invalid draft"));
        }
    }
    let mut actions = Vec::new();
    for t in &turns {
        let side = match py::item(t, "side")?.as_str() {
            Some("blue") => 0usize,
            Some("red") => 1,
            _ => return Err(invalid("ValueError: side")),
        };
        actions.push((
            side,
            py::item(t, "action")?.as_str().unwrap().to_string(),
            py::item(t, "champion")?.clone(),
        ));
    }
    let mut excluded_keys = BTreeSet::new();
    if let Some(list) = py::get(body, "fearlessRestricted")? {
        for v in py::list(list)? {
            if v.is_array() || v.is_object() {
                return Err(invalid("TypeError: unhashable"));
            }
            excluded_keys.insert(py::key(&v));
        }
    }
    let excluded = excluded_keys.len();
    let mut unavailable = excluded_keys.clone();
    let mut grades = Vec::new();
    let mut z = offset;
    let mut zg = offset;
    for (side, action, champ) in &actions {
        if champ.is_array() || champ.is_object() {
            return Err(invalid("TypeError: unhashable"));
        }
        if unavailable.contains(&py::key(champ)) {
            return Err(invalid(format!("Illegal {action}")));
        }
        let change = draft.effect(*side, action, champ, &rosters, excluded)?;
        let mut delta = expit(zg + change) - expit(zg);
        if action == "ban" {
            let champ_s = champ.as_str().unwrap_or("");
            let pool: Vec<&(String, f64)> = draft
                .counts
                .iter()
                .filter(|(c, _)| !unavailable.contains(&format!("s{c}")))
                .collect();
            let total: f64 = pool.iter().map(|(_, n)| n).sum();
            let own = draft.count(champ_s);
            if own != 0.0 && total > own {
                let mut sorted: Vec<&(String, f64)> = pool.clone();
                sorted.sort_by(|a, b| a.0.cmp(&b.0));
                let mut with_ban = 0.0;
                for (c, n) in sorted.iter().filter(|(c, _)| c != champ_s) {
                    with_ban += n * expit(
                        zg + change
                            + draft.effect(1 - side, "pick", &json!(c), &rosters, excluded)?,
                    );
                }
                with_ban /= total - own;
                let mut without = 0.0;
                for (c, n) in &sorted {
                    without += n * expit(
                        zg + draft.effect(1 - side, "pick", &json!(c), &rosters, excluded)?,
                    );
                }
                without /= total;
                delta = with_ban - without;
            }
        }
        unavailable.insert(py::key(champ));
        zg += change;
        let delta_pp = 100.0 * delta * (1.0 - 2.0 * *side as f64);
        z += draft.effect(*side, action, champ, &rosters, excluded)?;
        let signed = delta_pp * (1.0 - 2.0 * *side as f64);
        grades.push(json!({
            "side": if *side == 0 { "blue" } else { "red" },
            "action": action,
            "champion": champ,
            "deltaPp": float(signed),
            "alternative": null,
            "grade": if delta_pp > 0.0 { "Positive" } else if delta_pp < 0.0 { "Negative" } else { "Neutral" },
        }));
    }
    Ok(json!({
        "preDraftWinProbability": float(pre),
        "postDraftWinProbability": float(expit(z)),
        "draftGrades": grades,
        "modelVersion": "p3_pro_draft",
        "styleMatchup": matchup,
    }))
}
