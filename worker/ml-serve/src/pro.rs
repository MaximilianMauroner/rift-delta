//! `POST /api/pro/draft/grade`: `serve/pro.py` over the P1–P4 checkpoints.

use std::collections::{BTreeSet, HashMap, HashSet};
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
        "league" => (2.0, 365.0),
        "team" => (0.55, 300.0),
        "player" => (0.12, 200.0),
        "side" => (0.025, 40.0),
        "pick" => (0.025, 40.0),
        _ => return Err(invalid("KeyError: prior")),
    })
}

impl StateSnapshot {
    pub fn load(path: &Path) -> Result<Self> {
        crate::manifest::verify(path, Some("p1_state_space"))?;
        Self::load_verified(path)
    }

    pub(crate) fn load_verified(path: &Path) -> Result<Self> {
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
    count_map: HashMap<String, f64>,
    /// `{player: {champion: games}}` in JSON insertion order.
    experience: HashMap<String, Vec<(String, f64)>>,
    /// Recency-weighted pick mass `{champion: [mass, day]}` in insertion order.
    meta: Vec<(String, f64, f64)>,
    meta_half_life: f64,
}

const SATURATION: f64 = 1.791_759_469_228_055; // log1p(5)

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
        let mut counts: Vec<(String, f64)> = data["counts"]
            .as_object()
            .ok_or_else(|| anyhow!("counts"))?
            .iter()
            .map(|(k, v)| Ok((k.clone(), v.as_f64().ok_or_else(|| anyhow!("count"))?)))
            .collect::<Result<_>>()?;
        counts.sort_by(|a, b| a.0.cmp(&b.0));
        let count_map: HashMap<String, f64> = counts.iter().map(|(k, v)| (k.clone(), *v)).collect();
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
        // v0.1 checkpoints carry no meta and serve without pool context.
        let mut meta = Vec::new();
        if let Some(m) = data.get("meta").and_then(|m| m.as_object()) {
            for (c, v) in m {
                let pair = v
                    .as_array()
                    .filter(|a| a.len() == 2)
                    .ok_or_else(|| anyhow!("meta"))?;
                let f = |i: usize| pair[i].as_f64().ok_or_else(|| anyhow!("meta"));
                meta.push((c.clone(), f(0)?, f(1)?));
            }
        }
        let meta_half_life = match data.get("meta_half_life") {
            Some(v) => v.as_f64().ok_or_else(|| anyhow!("meta_half_life"))?,
            None => 30.0,
        };
        Ok(Draft {
            embeddings,
            weights,
            counts,
            count_map,
            experience,
            meta,
            meta_half_life,
        })
    }

    fn count(&self, champion: &str) -> f64 {
        self.count_map.get(champion).copied().unwrap_or(0.0)
    }

    /// `features(side, action, champ, rosters, excluded)` in insertion order. Bans carry no
    /// features; their value comes from the denied opponent picks in `grade`.
    fn features(
        &self,
        side: usize,
        action: &str,
        champ: &str,
        rosters: &[Vec<Value>],
    ) -> ApiResult<Vec<(String, f64)>> {
        if action != "pick" {
            return Ok(Vec::new());
        }
        let sign = 1.0 - 2.0 * side as f64;
        let mut x: Vec<(String, f64)> = vec![(format!("pick/{champ}"), sign)];
        let mut total = 0.0;
        for p in &rosters[side] {
            if p.is_array() || p.is_object() {
                return Err(invalid("TypeError: unhashable"));
            }
            let n = p
                .as_str()
                .and_then(|p| self.experience.get(p))
                .and_then(|e| e.iter().find(|(c, _)| c == champ))
                .map_or(0.0, |(_, n)| *n);
            total += n.ln_1p();
        }
        x.push(("proficiency".into(), sign * total / 5.0));
        if let Some(values) = self.embeddings.get(champ) {
            for (i, v) in py::list(values)?.iter().enumerate() {
                let key = format!("embedding/{i}");
                let value = sign * py::num(v)?;
                match x.iter_mut().find(|(k, _)| *k == key) {
                    Some(slot) => slot.1 = value,
                    None => x.push((key, value)),
                }
            }
        }
        Ok(x)
    }

    /// `shares(t)`: recency-weighted pick shares, or empty without pick mass.
    fn shares(&self, t: f64) -> HashMap<&str, f64> {
        let mass: Vec<(&str, f64)> = self
            .meta
            .iter()
            .map(|(c, m, last)| (c.as_str(), m * 2f64.powf((last - t) / self.meta_half_life)))
            .collect();
        let total: f64 = mass.iter().map(|(_, m)| m).sum();
        if total == 0.0 {
            return HashMap::new();
        }
        mass.into_iter().map(|(c, m)| (c, m / total)).collect()
    }

    /// `coverage(player, shares, excluded)`.
    fn coverage(
        &self,
        player: &Value,
        shares: &HashMap<&str, f64>,
        excluded: Option<&HashSet<&str>>,
    ) -> ApiResult<f64> {
        if player.is_array() || player.is_object() {
            return Err(invalid("TypeError: unhashable"));
        }
        let Some(row) = player.as_str().and_then(|p| self.experience.get(p)) else {
            return Ok(0.0);
        };
        let mut total = 0.0;
        for (c, n) in row {
            if excluded.is_some_and(|e| e.contains(c.as_str())) {
                continue;
            }
            total +=
                shares.get(c.as_str()).copied().unwrap_or(0.0) * (n.ln_1p() / SATURATION).min(1.0);
        }
        Ok(total)
    }

    /// `weights . context(rosters, excluded, t)`: pre-draft pool coverage and Fearless burn.
    fn context(
        &self,
        rosters: &[Vec<Value>],
        excluded: &HashSet<&str>,
        has_excluded: bool,
        t: f64,
    ) -> ApiResult<f64> {
        let shares = self.shares(t);
        if shares.is_empty() {
            return Ok(0.0);
        }
        let mut x: Vec<(&str, f64)> = Vec::new();
        let mut add = |k: &'static str, v: f64| match x.iter_mut().find(|(key, _)| *key == k) {
            Some(slot) => slot.1 += v,
            None => x.push((k, v)),
        };
        for (side, roster) in rosters.iter().enumerate() {
            if roster.is_empty() {
                continue;
            }
            let sign = 1.0 - 2.0 * side as f64;
            let n = roster.len() as f64;
            let full = roster
                .iter()
                .map(|p| self.coverage(p, &shares, None))
                .collect::<ApiResult<Vec<_>>>()?;
            add("pool/coverage", sign * 10.0 * full.iter().sum::<f64>() / n);
            if has_excluded {
                let mut burned = Vec::with_capacity(roster.len());
                for (p, f) in roster.iter().zip(&full) {
                    burned.push(f - self.coverage(p, &shares, Some(excluded))?);
                }
                add(
                    "fearless/burned",
                    sign * 10.0 * burned.iter().sum::<f64>() / n,
                );
                let most = burned.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                add("fearless/thinnest", sign * 10.0 * most);
            }
        }
        let mut total = 0.0;
        for (k, v) in x {
            total += self.weights.get(k).copied().unwrap_or(0.0) * v;
        }
        Ok(total)
    }

    fn effect(
        &self,
        side: usize,
        action: &str,
        champ: &str,
        rosters: &[Vec<Value>],
    ) -> ApiResult<f64> {
        let mut total = 0.0;
        for (k, v) in self.features(side, action, champ, rosters)? {
            total += self.weights.get(&k).copied().unwrap_or(0.0) * v;
        }
        Ok(total)
    }
}

/// P4 opponent-adjusted style profiles.
pub struct Style {
    profiles: Map<String, Value>,
    beta: Vec<f64>,
    /// Tested axis pairs; v0.1 models omit them and use every pair of their axes.
    pairs: Option<Vec<(usize, usize)>>,
    /// The gated forecast weight; v0.1 models omit it and always blend.
    blend_weight: f64,
    blend_value: Value,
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
        let pairs = match data.get("pairs") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let rows = v.as_array().ok_or_else(|| anyhow!("pairs"))?;
                let mut out = Vec::new();
                for row in rows {
                    let ij = row
                        .as_array()
                        .filter(|a| a.len() == 2)
                        .ok_or_else(|| anyhow!("pairs"))?;
                    let f = |k: usize| {
                        ij[k]
                            .as_u64()
                            .map(|x| x as usize)
                            .ok_or_else(|| anyhow!("pairs"))
                    };
                    out.push((f(0)?, f(1)?));
                }
                // `model.get("pairs") or combinations(...)`: an empty list falls back too.
                (!out.is_empty()).then_some(out)
            }
        };
        let blend_value = data.get("blendWeight").cloned().unwrap_or(json!(1.0));
        let blend_weight = blend_value.as_f64().ok_or_else(|| anyhow!("blendWeight"))?;
        Ok(Style {
            profiles: data["profiles"]
                .as_object()
                .cloned()
                .ok_or_else(|| anyhow!("profiles"))?,
            beta,
            pairs,
            blend_weight,
            blend_value,
        })
    }
}

const AXES: [&str; 6] = [
    "Fight tempo",
    "Damage",
    "Dragon control",
    "Tower pressure",
    "Early leads",
    "Late scaling",
];

fn upset(style: &Style, team_a: &str, team_b: &str, baseline: f64) -> ApiResult<Value> {
    if !(0.0 < baseline && baseline < 1.0) {
        return Err(invalid("Expected a non-degenerate pregame probability"));
    }
    let profile = |t: &str| -> ApiResult<Vec<f64>> {
        py::list(&style.profiles[t])?.iter().map(py::num).collect()
    };
    let (a, b) = (profile(team_a)?, profile(team_b)?);
    let teams = [team_a, team_b];
    let pairs: Vec<(usize, usize)> = match &style.pairs {
        Some(p) => p.clone(),
        None => (0..a.len())
            .flat_map(|i| (i + 1..a.len()).map(move |j| (i, j)))
            .collect(),
    };
    let mut terms: Vec<(f64, Value)> = Vec::new();
    for (&(i, j), &weight) in pairs.iter().zip(&style.beta) {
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
                        "axis": *AXES.get(own).ok_or_else(|| invalid("IndexError"))?,
                        "axisValue": float(get(mine, own)?),
                        "opponent": teams[1 - winner],
                        "opponentAxis": *AXES.get(other).ok_or_else(|| invalid("IndexError"))?,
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
    let p = expit((baseline / (1.0 - baseline)).ln() + style.blend_weight * total);
    Ok(json!({
        "probability": float(p),
        "underdog": if baseline < 0.5 { team_a } else { team_b },
        "upsetDeltaPp": float(100.0 * (p - baseline) * if baseline < 0.5 { 1.0 } else { -1.0 }),
        "blendWeight": style.blend_value,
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
    let cutoff = match &snapshot.through {
        Value::Null => None,
        v => Some(py::num(v)?),
    };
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
            let cutoff = cutoff.ok_or_else(|| invalid("TypeError: None / float"))?;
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
    let mut excluded_owned: Vec<String> = Vec::new();
    if let Some(list) = py::get(body, "fearlessRestricted")? {
        for v in py::list(list)? {
            if v.is_array() || v.is_object() {
                return Err(invalid("TypeError: unhashable"));
            }
            excluded_keys.insert(py::key(&v));
            if let Some(s) = v.as_str() {
                excluded_owned.push(s.to_owned());
            }
        }
    }
    let mut unavailable = excluded_keys.clone();
    let mut unavailable_strs: HashSet<&str> = excluded_owned.iter().map(String::as_str).collect();
    let mut grades = Vec::new();
    // `t = cutoff / DAY`: the pool context enters both the posted logit and the grader's.
    let context = match cutoff {
        Some(c) => draft.context(
            &rosters,
            &unavailable_strs,
            !excluded_keys.is_empty(),
            c / DAY,
        )?,
        None => 0.0,
    };
    let mut z = offset + context;
    let mut zg = offset + context;
    // Pick effects depend only on `(side, champ, rosters)`, which stay constant across bans.
    let mut pick_effect_cache: [HashMap<&str, f64>; 2] = [HashMap::new(), HashMap::new()];
    for (side, action, champ) in &actions {
        if champ.is_array() || champ.is_object() {
            return Err(invalid("TypeError: unhashable"));
        }
        if unavailable.contains(&py::key(champ)) {
            return Err(invalid(format!("Illegal {action}")));
        }
        let change = if action == "pick" {
            let s = champ
                .as_str()
                .ok_or_else(|| invalid("TypeError: can only concatenate str"))?;
            draft.effect(*side, action, s, &rosters)?
        } else {
            0.0
        };
        let mut delta = expit(zg + change) - expit(zg);
        if action == "ban" {
            let champ_s = champ.as_str().unwrap_or("");
            let opp_side = 1 - *side;
            let mut total = 0.0;
            let mut pool: Vec<(&str, f64)> = Vec::with_capacity(draft.counts.len());
            for (c, n) in &draft.counts {
                if !unavailable_strs.contains(c.as_str()) {
                    total += n;
                    pool.push((c.as_str(), *n));
                }
            }
            let own = draft.count(champ_s);
            if own != 0.0 && total > own {
                let mut with_ban = 0.0;
                let mut without = 0.0;
                for &(c, n) in &pool {
                    let eff = match pick_effect_cache[opp_side].get(c) {
                        Some(&v) => v,
                        None => {
                            let v = draft.effect(opp_side, "pick", c, &rosters)?;
                            pick_effect_cache[opp_side].insert(c, v);
                            v
                        }
                    };
                    if c != champ_s {
                        with_ban += n * expit(zg + change + eff);
                    }
                    without += n * expit(zg + eff);
                }
                with_ban /= total - own;
                without /= total;
                delta = with_ban - without;
            }
        }
        unavailable.insert(py::key(champ));
        if let Some(s) = champ.as_str() {
            unavailable_strs.insert(s);
        }
        zg += change;
        let delta_pp = 100.0 * delta * (1.0 - 2.0 * *side as f64);
        z += change;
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
