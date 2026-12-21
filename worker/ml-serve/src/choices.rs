//! C3 `ChoiceModel.recommend`, `serve.builds.evaluate`/`setup` and the ONNX alternative slot.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::catalog::Kit;
use crate::entities::Entities;
use crate::error::{ApiError, ApiResult, invalid};
use crate::npz::{Array, Data};
use crate::onnx::{Onnx, Tensor};
use crate::py::{self, float};
use crate::world::expit;

const Z90: f64 = 1.6448536269514722;

const SLOTS: [(&str, &str, i64); 8] = [
    ("runes", "runes", 0),
    ("spells", "spells", 0),
    ("starters", "start", 0),
    ("boots", "boot", 1),
    ("core1", "legendary", 1),
    ("core2", "legendary", 2),
    ("core3", "legendary", 3),
    ("builds", "path", 0),
];

#[derive(Deserialize)]
struct Champion(Vec<f64>, Vec<f64>, #[serde(default)] String);

#[derive(Deserialize)]
struct Fit {
    key: String,
    mean: Vec<f64>,
    support: Vec<serde_json::Number>,
    tau: f64,
}

#[derive(Deserialize)]
struct Gate {
    passed: bool,
}

// Keep the sample count's original JSON number representation.
#[derive(Deserialize)]
struct Effect(f64, f64, serde_json::Number, f64, f64, f64);
type Pair = (Effect, HashMap<String, Effect>);

#[derive(Deserialize)]
struct Local {
    #[serde(rename = "ref")]
    reference: usize,
    popularity: Value,
    pairs: HashMap<usize, Pair>,
}

fn deserialize_donors<'de, D>(deserializer: D) -> Result<Vec<Vec<(String, Option<i64>)>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw: Vec<HashMap<String, serde::de::IgnoredAny>> = Vec::deserialize(deserializer)?;
    Ok(raw
        .into_iter()
        .map(|m| {
            m.into_keys()
                .map(|k| {
                    let parsed = k.trim().parse::<i64>().ok();
                    (k, parsed)
                })
                .collect()
        })
        .collect())
}

#[derive(Deserialize)]
struct Group {
    #[serde(rename = "ref")]
    reference: usize,
    popularity: Value,
    options: Vec<Value>,
    cells: HashMap<String, Local>,
    models: HashMap<i64, Fit>,
    #[serde(deserialize_with = "deserialize_donors")]
    donors: Vec<Vec<(String, Option<i64>)>>,
    gate: Option<Gate>,
    align: Option<Vec<String>>,
}

#[derive(Default)]
struct Cells {
    patches: HashMap<String, HashMap<String, Champion>>,
    paths: HashMap<String, HashMap<String, Value>>,
    groups: HashMap<String, Group>,
}

// The top-level key determines the schema. Dispatch before parsing the value
// so large groups never need an intermediate JSON tree.
impl<'de> Deserialize<'de> for Cells {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Cells;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a choice checkpoint")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Cells, A::Error> {
                let mut out = Cells::default();
                while let Some(key) = map.next_key::<String>()? {
                    if !key.contains('/') {
                        out.patches.insert(key, map.next_value()?);
                    } else if key.contains("/path/") {
                        out.paths.insert(key, map.next_value()?);
                    } else {
                        out.groups.insert(key, map.next_value()?);
                    }
                }
                Ok(out)
            }
        }
        d.deserialize_map(Visitor)
    }
}

pub struct ChoiceModel {
    cells: Cells,
    arrays: HashMap<String, Array>,
}

const TOSS_UP_MAX_BOUND: f64 = 0.03;

fn tier(
    delta: f64,
    se: f64,
    n: f64,
    share: f64,
    overlap: f64,
    imbalance: f64,
    transferred: f64,
) -> &'static str {
    if !se.is_finite() || se <= 0.0 {
        return "Descriptive";
    }
    if delta > Z90 * se {
        if n >= 150.0 && share >= 0.08 && overlap >= 0.35 && imbalance <= 0.10 {
            return "Strong";
        }
        if n >= 40.0 && share >= 0.05 && overlap >= 0.25 && imbalance <= 0.15 {
            return "Lean";
        }
        return if n < 40.0 && transferred >= 40.0 {
            "Transferred"
        } else {
            "Descriptive"
        };
    }
    if n >= 40.0
        && share >= 0.05
        && overlap >= 0.25
        && imbalance <= 0.15
        && delta.abs() + Z90 * se <= TOSS_UP_MAX_BOUND
    {
        return "Toss-up";
    }
    "Descriptive"
}

#[allow(clippy::too_many_arguments)]
fn summary(
    reference: &Value,
    best: &Value,
    d: f64,
    se: Option<f64>,
    n: Value,
    transfer: Value,
    analogs: Vec<i64>,
    confidence: &str,
) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("mostPlayed".into(), reference.clone());
    out.insert("modelBest".into(), best.clone());
    out.insert(
        "deltaWRpp".into(),
        if se.is_some() {
            float(100.0 * d)
        } else {
            Value::Null
        },
    );
    out.insert(
        "ci90pp".into(),
        match se {
            Some(se) => json!([float(100.0 * (d - Z90 * se)), float(100.0 * (d + Z90 * se))]),
            None => Value::Null,
        },
    );
    out.insert("directN".into(), n);
    out.insert("transferredN".into(), transfer);
    out.insert("analogs".into(), json!(analogs));
    out.insert("confidence".into(), json!(confidence));
    out.insert("changedChoices".into(), json!([]));
    out
}

/// `shrink(value, variance, prior, prior_variance)`.
fn shrink(value: f64, variance: f64, prior: f64, prior_variance: f64) -> (f64, f64) {
    if prior_variance <= 0.0 {
        return (prior, 0.0);
    }
    let weight = prior_variance / (prior_variance + variance);
    (prior + weight * (value - prior), weight * variance)
}

fn lt(a: &Value, b: &Value) -> ApiResult<bool> {
    Ok(py::num(a)? < py::num(b)?)
}

/// Python list equality for JSON scalars and lists.
fn list_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| list_eq(p, q))
        }
        _ => py::eq(a, b),
    }
}

/// `build_paths.first_differing_slot(a, b)`.
fn first_differing_slot(a: &Value, b: &Value) -> ApiResult<usize> {
    let (x, y) = (py::array(a)?, py::array(b)?);
    if x.is_empty() || y.is_empty() || list_eq(a, b) {
        return Err(invalid("Expected two different nonempty paths"));
    }
    Ok(x.iter()
        .zip(y)
        .position(|(p, q)| !list_eq(p, q))
        .unwrap_or(x.len().min(y.len())))
}

fn f32s(a: &Array) -> ApiResult<std::borrow::Cow<'_, [f32]>> {
    match &a.data {
        Data::F32(v) => Ok(std::borrow::Cow::Borrowed(v)),
        _ => a
            .f32()
            .map(std::borrow::Cow::Owned)
            .map_err(|e| ApiError::Internal(e.to_string())),
    }
}

impl ChoiceModel {
    pub fn load(root: &Path) -> Result<Self> {
        crate::manifest::verify(root, Some("c3_choices"))?;
        Self::load_verified(root)
    }

    pub(crate) fn load_verified(root: &Path) -> Result<Self> {
        let cells = serde_json::from_slice(&std::fs::read(root.join("cells.json"))?)
            .context("cells.json")?;
        let arrays = crate::npz::load(&root.join("weights.npz")).context("weights.npz")?;
        Ok(ChoiceModel { cells, arrays })
    }

    fn array(&self, key: &str) -> ApiResult<&Array> {
        self.arrays
            .get(key)
            .ok_or_else(|| invalid(format!("KeyError: {key}")))
    }

    /// `ChoiceModel.recommend(patch, champion, role, kind, slot, enemy=, ally=, ahead=, opponent=)`.
    #[allow(clippy::too_many_arguments)]
    pub fn recommend(
        &self,
        patch: &str,
        champion: i64,
        role: &str,
        kind: &str,
        slot: i64,
        context: &[(&str, Option<Value>); 4],
    ) -> ApiResult<Option<Value>> {
        let key = format!("{patch}/{role}/{kind}/{slot}");
        let champion_key = champion.to_string();
        if kind == "path" {
            return Ok(self
                .cells
                .paths
                .get(&key)
                .and_then(|g| g.get(&champion_key))
                .cloned());
        }
        let Some(group) = self.cells.groups.get(&key) else {
            return Ok(None);
        };
        let info = self
            .cells
            .patches
            .get(patch)
            .ok_or_else(|| invalid(format!("KeyError: {patch}")))?;
        let Some(champion_info) = info.get(&champion_key) else {
            return Ok(None);
        };
        let info_of = |k: &str| info.get(k).ok_or_else(|| invalid(format!("KeyError: {k}")));
        let local = group.cells.get(&champion_key);
        let reference = local.map_or(group.reference, |l| l.reference);
        let mut fit = group
            .models
            .get(&champion.rem_euclid(5))
            .filter(|_| group.gate.as_ref().is_none_or(|g| g.passed));
        let options = &group.options;
        let popularity = local.map_or(&group.popularity, |l| &l.popularity);
        let has_pairs = local.is_some_and(|l| !l.pairs.is_empty());
        let index_error = || invalid("IndexError: list index out of range");
        let changes: Vec<&str> = context
            .iter()
            .filter(|(_, v)| v.is_some())
            .map(|(k, _)| *k)
            .collect();
        let option = |i: usize| {
            options
                .get(i)
                .ok_or_else(|| invalid("IndexError: list index out of range"))
        };
        if let Some(f) = fit
            && f.support
                .get(reference)
                .ok_or_else(index_error)?
                .as_f64()
                .unwrap()
                < 40.0
            && !has_pairs
        {
            fit = None;
        }
        let with_stats = |mut m: Map<String, Value>| {
            m.insert("popularity".into(), popularity.clone());
            Value::Object(m)
        };
        if fit.is_none() && !has_pairs {
            let r = option(reference)?;
            return Ok(Some(with_stats(summary(
                r,
                r,
                0.0,
                None,
                json!(0),
                json!(0),
                vec![],
                "Descriptive",
            ))));
        }
        let champion_vector = &champion_info.0;
        struct FitArrays<'a> {
            n: usize,
            width: usize,
            values: std::borrow::Cow<'a, [f32]>,
            beta: std::borrow::Cow<'a, [f32]>,
            selected: Vec<i64>,
            covariance: std::borrow::Cow<'a, [f32]>,
            columns: usize,
            floor: f64,
        }
        let fit_arrays: Option<FitArrays<'_>> = match fit {
            Some(f) => {
                let actions = self.array(&key)?;
                let (n, width) = (actions.shape[0], actions.shape[1]);
                let values = f32s(actions)?;
                // v0.1 fits hold 12 context means; v0.2 adds the fed-enemy state, which stays at
                // its mean (zero after centring) because the route passes no enemy gold.
                if champion_vector.is_empty() || f.mean.len() < 12 || reference >= n {
                    return Err(invalid("ValueError: could not broadcast"));
                }
                let (cw, mw) = (champion_vector.len(), f.mean.len());
                let name = &f.key;
                let beta = f32s(self.array(name)?)?;
                let selected = self
                    .array(&format!("{name}i"))?
                    .i64()
                    .map_err(|e| ApiError::Internal(e.to_string()))?;
                let covariance = f32s(self.array(&format!("{name}v"))?)?;
                let s = selected.len();
                let columns = (1 + cw + mw) * width;
                if beta.len() != columns
                    || covariance.len() != s * s
                    || selected.iter().any(|&k| k < 0 || k as usize >= columns)
                {
                    return Err(invalid("ValueError: shapes not aligned"));
                }
                let floor = f
                    .support
                    .get(reference)
                    .ok_or_else(index_error)?
                    .as_f64()
                    .unwrap();
                Some(FitArrays {
                    n,
                    width,
                    values,
                    beta,
                    selected,
                    covariance,
                    columns,
                    floor,
                })
            }
            None => None,
        };
        let evaluate = |context: &[(&str, Option<Value>); 4],
                        baseline: bool|
         -> ApiResult<(Map<String, Value>, bool)> {
            let opponent_key = context[3]
                .1
                .as_ref()
                .map(py::to_str)
                .unwrap_or_else(|| "None".into());
            let mut sensitive = fit.is_some();
            let mut raw = Vec::new();
            let mut var = Vec::new();
            if let (Some(f), Some(fa)) = (fit, fit_arrays.as_ref()) {
                let mean = &f.mean;
                let mut ctx = mean.clone();
                for (j, (_, ids)) in context.iter().enumerate() {
                    let Some(ids) = ids else { continue };
                    let ids: Vec<Value> = if j >= 2 {
                        vec![ids.clone()]
                    } else {
                        py::list(ids)?
                    };
                    let mut total = [0f64; 3];
                    for i in &ids {
                        let composition = &info_of(&py::to_str(i))?.1;
                        if composition.len() != 3 {
                            return Err(invalid("ValueError: could not broadcast"));
                        }
                        for (t, c) in total.iter_mut().zip(composition) {
                            *t += c;
                        }
                    }
                    if ctx.len() < 3 * j + 3 {
                        return Err(invalid("ValueError: could not broadcast"));
                    }
                    ctx[3 * j..3 * j + 3].copy_from_slice(&total);
                }
                let (n, width) = (fa.n, fa.width);
                let values = &*fa.values;
                let cw = champion_vector.len();
                let centered: Vec<f64> = ctx.iter().zip(mean).map(|(a, b)| a - b).collect();
                let beta = &*fa.beta;
                let selected = &fa.selected;
                let covariance = &*fa.covariance;
                let s = selected.len();
                let base = &values[reference * width..(reference + 1) * width];
                let mut x = vec![0f64; fa.columns];
                let mut delta = vec![0f64; width];
                let mut u = vec![0f64; s];
                raw.reserve(n);
                var.reserve(n);
                // Options without support on both sides are skipped below whatever their variance.
                let support = &f.support;
                let floor = fa.floor;
                for i in 0..n {
                    let skip = match support.get(i) {
                        Some(v) => v.as_f64().unwrap().min(floor) <= 0.0,
                        None => false,
                    };
                    if skip {
                        raw.push(0.0);
                        var.push(0.0);
                        continue;
                    }
                    let row = &values[i * width..(i + 1) * width];
                    for (d, (a, b)) in delta.iter_mut().zip(row.iter().zip(base)) {
                        *d = f64::from(a - b);
                    }
                    x[..width].copy_from_slice(&delta);
                    for (k, c) in champion_vector.iter().enumerate() {
                        for a in 0..width {
                            x[width + k * width + a] = c * delta[a];
                        }
                    }
                    for (k, c) in centered.iter().enumerate() {
                        for a in 0..width {
                            x[(1 + cw) * width + k * width + a] = c * delta[a];
                        }
                    }
                    raw.push(
                        x.iter()
                            .zip(beta)
                            .map(|(a, &b)| a * f64::from(b))
                            .sum::<f64>(),
                    );
                    for (dst, &k) in u.iter_mut().zip(selected) {
                        *dst = x[k as usize];
                    }
                    // `einsum("ij,jk,ik->i")` as u·(V u); only the rounding order differs.
                    let mut total = 0f64;
                    let split = s - s % 4;
                    for (j, uj) in u.iter().enumerate() {
                        let row = &covariance[j * s..(j + 1) * s];
                        let mut acc = [0f64; 4];
                        let (head, tail) = row.split_at(split);
                        for (c, x) in head.chunks_exact(4).zip(u.chunks_exact(4)) {
                            for t in 0..4 {
                                acc[t] += f64::from(c[t]) * x[t];
                            }
                        }
                        let mut dot = (acc[0] + acc[1]) + (acc[2] + acc[3]);
                        for (c, x) in tail.iter().zip(&u[split..]) {
                            dot += f64::from(*c) * x;
                        }
                        total += uj * dot;
                    }
                    var.push(total);
                }
            }
            let kit_class = &champion_info.2;
            let align = group.align.as_ref().filter(|a| !a.is_empty());
            let r = option(reference)?;
            let mut result = summary(r, r, 0.0, None, json!(0), json!(0), vec![], "Descriptive");
            let mut best_pp: Option<f64> = None;
            let mut best_toss_up: Option<(f64, Map<String, Value>)> = None;
            for (i, action) in options.iter().enumerate() {
                if i == reference {
                    continue;
                }
                let pair = local.and_then(|l| l.pairs.get(&i));
                let (mut n, mut share, mut overlap, mut imbalance) = (json!(0), 0.0, 0.0, 0.0);
                let mut transfer = json!(0);
                let mut analogs = vec![];
                let mut d: Option<f64> = None;
                let mut v: Option<f64> = None;
                if let Some(f) = fit {
                    let si = f.support.get(i).ok_or_else(index_error)?;
                    let sr = f.support.get(reference).ok_or_else(index_error)?;
                    let m = if sr.as_f64() < si.as_f64() { sr } else { si };
                    let vi = *var.get(i).ok_or_else(|| invalid("IndexError"))?;
                    if vi > 0.0 && m.as_f64().unwrap() > 0.0 {
                        transfer = Value::Number(m.clone());
                        if pair.is_none() && m.as_f64().unwrap() < 40.0 {
                            continue;
                        }
                        d = Some(expit(raw[i]) - 0.5);
                        v = Some((vi + 2.0 * f.tau) / 16.0);
                    }
                }
                let transfer_value = py::num(&transfer)?;
                if let Some((direct, matchups)) = pair {
                    let matched = matchups.get(&opponent_key);
                    sensitive |= matched.is_some() || matchups.contains_key("None");
                    let fields = matched.unwrap_or(direct);
                    let (effect, variance) = match (matched, d, v) {
                        (None, Some(prior), Some(prior_v)) if transfer_value != 0.0 => {
                            shrink(fields.0, fields.1, prior, prior_v)
                        }
                        _ => (fields.0, fields.1),
                    };
                    d = Some(effect);
                    v = Some(variance);
                    n = Value::Number(fields.2.clone());
                    share = fields.3;
                    overlap = fields.4;
                    imbalance = fields.5;
                }
                let Some(variance) = v else { continue };
                if pair.is_none() && transfer_value == 0.0 {
                    continue;
                }
                let d = d.unwrap_or(0.0);
                let se = variance.sqrt();
                let mut confidence = tier(
                    d,
                    se,
                    py::num(&n)?,
                    share,
                    overlap,
                    imbalance,
                    transfer_value,
                );
                if confidence == "Transferred"
                    && let Some(align) = align
                    && !kit_class.is_empty()
                {
                    // Never transfer an off-kit item onto a pure marksman or mage.
                    let inverted = match kit_class.as_str() {
                        "marksman" => "ap",
                        "mage" => "ad",
                        other => return Err(invalid(format!("KeyError: {other}"))),
                    };
                    if align.get(i).ok_or_else(index_error)? == inverted
                        && align.get(reference).ok_or_else(index_error)? != inverted
                    {
                        confidence = "Descriptive";
                    }
                }
                if matches!(confidence, "Strong" | "Lean" | "Transferred") {
                    if baseline {
                        if d * 100.0 > best_pp.unwrap_or(0.0) {
                            result.insert("modelBest".into(), action.clone());
                            best_pp = Some(100.0 * d);
                        }
                        continue;
                    }
                    if transfer_value != 0.0 {
                        let donors = group.donors.get(i).ok_or_else(index_error)?;
                        let mut distances = Vec::new();
                        for (k, parsed_id) in donors {
                            let id = match *parsed_id {
                                Some(id) => id,
                                None => py::to_int(&json!(k))?,
                            };
                            if id.rem_euclid(5) == champion.rem_euclid(5) {
                                continue;
                            }
                            let other = &info_of(k)?.0;
                            if other.len() != champion_vector.len() {
                                return Err(invalid("ValueError: could not broadcast"));
                            }
                            let norm = champion_vector
                                .iter()
                                .zip(other)
                                .map(|(a, b)| (a - b) * (a - b))
                                .sum::<f64>()
                                .sqrt();
                            distances.push((norm, id));
                        }
                        distances
                            .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                        analogs = distances.into_iter().take(3).map(|(_, k)| k).collect();
                    }
                    if d * 100.0 > best_pp.unwrap_or(0.0) {
                        result = summary(r, action, d, Some(se), n, transfer, analogs, confidence);
                        best_pp = Some(100.0 * d);
                    }
                } else if !baseline && confidence == "Toss-up" {
                    let n_val = py::num(&n)?;
                    if best_toss_up
                        .as_ref()
                        .is_none_or(|(prev_n, _)| n_val > *prev_n)
                    {
                        best_toss_up = Some((
                            n_val,
                            summary(r, r, d, Some(se), n, transfer, vec![], "Toss-up"),
                        ));
                    }
                }
            }
            if best_pp.is_none()
                && let Some((_, toss_up)) = best_toss_up
            {
                result = toss_up;
            }
            Ok((result, sensitive))
        };
        let (mut result, sensitive) = evaluate(context, false)?;
        if sensitive && !changes.is_empty() {
            let none: [(&str, Option<Value>); 4] = [
                ("enemy", None),
                ("ally", None),
                ("ahead", None),
                ("opponent", None),
            ];
            let (original, _) = evaluate(&none, true)?;
            if !list_eq(&original["modelBest"], &result["modelBest"]) {
                let context_map: Map<String, Value> = context
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), v.clone().unwrap_or(Value::Null)))
                    .collect();
                result.insert(
                    "changedChoices".into(),
                    json!([{
                        "previous": original["modelBest"],
                        "current": result["modelBest"],
                        "reason": format!("Adjusted for {}", changes.join(", ")),
                        "context": context_map,
                    }]),
                );
            }
        }
        Ok(Some(with_stats(result)))
    }
}

fn slice(v: &Value, start: usize, end: Option<usize>) -> ApiResult<Value> {
    let a = py::array(v)?;
    let s = start.min(a.len());
    let e = end.map_or(a.len(), |e| e.min(a.len())).max(s);
    Ok(Value::Array(a[s..e].to_vec()))
}

fn integral(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| {
            n.as_f64()
                .filter(|f| f.fract() == 0.0 && f.is_finite())
                .map(|f| f as i64)
        }),
        Value::Bool(b) => Some(i64::from(*b)),
        _ => None,
    }
}

fn champion_name(catalog: &Kit, c: &Value) -> ApiResult<String> {
    integral(c)
        .and_then(|k| catalog.champions.get(&k))
        .map(|c| c.name.clone())
        .ok_or_else(|| invalid("KeyError: champion"))
}

/// `serve.builds.evaluate(model, data, body, catalog)`.
pub fn evaluate(
    model: &ChoiceModel,
    data: &Entities,
    body: &Value,
    catalog: &Kit,
) -> ApiResult<Value> {
    let patch_value = py::item(body, "patch")?;
    let role_value = py::item(body, "role")?;
    let champion = match py::get(body, "championId")? {
        Some(c) if py::truthy(c) => py::to_int(c)?,
        _ => py::to_int(py::item(body, "champion")?)?,
    };
    let or_none = |v: Option<&Value>| v.filter(|v| py::truthy(v)).cloned();
    let context: [(&str, Option<Value>); 4] = [
        ("enemy", or_none(py::get(body, "enemyTeam")?)),
        ("ally", or_none(py::get(body, "allyTeam")?)),
        (
            "ahead",
            py::get(body, "aheadEnemy")?
                .filter(|v| !v.is_null())
                .cloned(),
        ),
        (
            "opponent",
            py::get(body, "laneOpponent")?
                .filter(|v| !v.is_null())
                .cloned(),
        ),
    ];
    let patch = py::to_str(patch_value);
    let role = py::to_str(role_value);
    let mut best = Map::new();
    let mut popular = Map::new();
    let mut decisions = Map::new();
    for (slot, kind, index) in SLOTS {
        let Some(row) = model.recommend(&patch, champion, &role, kind, index, &context)? else {
            continue;
        };
        if !py::truthy(&row) {
            continue;
        }
        best.insert(slot.into(), py::item(&row, "modelBest")?.clone());
        popular.insert(slot.into(), py::item(&row, "mostPlayed")?.clone());
        decisions.insert(slot.into(), row);
        if slot == "runes" {
            for page in [&mut best, &mut popular] {
                let runes = page["runes"].clone();
                page.insert("runes".into(), slice(&runes, 0, Some(6))?);
                page.insert("shards".into(), slice(&runes, 6, None)?);
            }
        }
    }
    let mut recommendations = Vec::new();
    for (slot, option) in &best {
        let row = &decisions[if slot == "shards" {
            "runes"
        } else {
            slot.as_str()
        }];
        let named = !matches!(slot.as_str(), "runes" | "shards" | "spells");
        let label = |ids: &Value| -> ApiResult<String> {
            let mut parts = Vec::new();
            for i in py::list(ids)? {
                match integral(&i)
                    .and_then(|k| catalog.items.get(&k))
                    .filter(|_| named)
                {
                    Some(name) => parts.push(name.clone()),
                    None => parts.push(py::to_str(&i)),
                }
            }
            Ok(parts.join(" + "))
        };
        let direct_n = py::item(row, "directN")?;
        let transferred_n = py::item(row, "transferredN")?;
        let effective = if lt(direct_n, transferred_n)? {
            transferred_n
        } else {
            direct_n
        };
        let mut analogs = Vec::new();
        for c in py::list(py::item(row, "analogs")?)? {
            analogs.push(json!(champion_name(catalog, &c)?));
        }
        let mut result = Map::new();
        result.insert("slot".into(), json!(slot));
        result.insert("option".into(), json!(label(option)?));
        result.insert("mostPlayed".into(), json!(label(&popular[slot])?));
        result.insert("confidence".into(), py::item(row, "confidence")?.clone());
        result.insert("effectiveGames".into(), effective.clone());
        result.insert("analogs".into(), Value::Array(analogs));
        if !py::item(row, "ci90pp")?.is_null() {
            result.insert("interval90Pp".into(), row["ci90pp"].clone());
            result.insert("adjustedPp".into(), py::item(row, "deltaWRpp")?.clone());
        }
        if slot == "builds" {
            result.insert("includesUnfinished".into(), json!(true));
            if !list_eq(option, &popular[slot]) {
                result.insert(
                    "firstDifference".into(),
                    json!(first_differing_slot(option, &popular[slot])? + 1),
                );
            }
        }
        recommendations.push(Value::Object(result));
    }
    if best.is_empty() {
        return Err(invalid("No matching patch and role"));
    }
    let patch_str =
        py::string(patch_value).map_err(|_| invalid("ValueError: patch not in list"))?;
    let mut similar = Vec::new();
    for (c, score) in data.analogs(patch_str, champion, 5)? {
        if let Some(kit) = catalog.champions.get(&c) {
            similar.push(json!({"championId": c, "name": kit.name, "similarity": float(score)}));
        }
    }
    Ok(json!({
        "modelBest": best,
        "mostPlayed": popular,
        "decisions": decisions,
        "recommendations": recommendations,
        "analogs": similar,
    }))
}

/// `serve.builds.setup(result, champion)`.
pub fn setup(result: &Value, champion: &Value) -> ApiResult<Value> {
    let page = py::item(result, "modelBest")?;
    let strings =
        |v: &Value| -> ApiResult<Vec<String>> { Ok(py::list(v)?.iter().map(py::to_str).collect()) };
    let runes = strings(py::item(page, "runes")?)?;
    let split = runes.len().min(4);
    let build = match py::get(page, "builds")?.filter(|v| py::truthy(v)) {
        Some(b) => b,
        None => py::item(page, "core1")?,
    };
    Ok(json!({
        "championId": champion,
        "primary": runes[..split],
        "secondary": runes[split..],
        "shards": strings(py::item(page, "shards")?)?,
        "spells": strings(py::item(page, "spells")?)?,
        "build": strings(build)?,
        "reason": "C3 matchup estimates with descriptive defaults for sparse choices",
    }))
}

/// Flatten a nested JSON list the way `np.asarray` does, rejecting ragged input.
fn flatten(v: &Value, shape: &mut Vec<usize>, depth: usize, out: &mut Vec<Value>) -> ApiResult<()> {
    match v {
        Value::Array(items) => {
            if shape.len() == depth {
                if !out.is_empty() {
                    return Err(invalid("ValueError: inhomogeneous shape"));
                }
                shape.push(items.len());
            } else if shape.get(depth) != Some(&items.len()) {
                return Err(invalid("ValueError: inhomogeneous shape"));
            }
            for item in items {
                flatten(item, shape, depth + 1, out)?;
            }
            Ok(())
        }
        Value::Object(_) => Err(invalid("TypeError: float() argument")),
        _ => {
            if shape.len() != depth {
                return Err(invalid("ValueError: inhomogeneous shape"));
            }
            out.push(v.clone());
            Ok(())
        }
    }
}

fn scalar(v: &Value) -> ApiResult<f64> {
    match v {
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .map_err(|_| invalid("ValueError: could not convert string to float")),
        Value::Null => Err(invalid(
            "TypeError: float() argument must be a string or a real number",
        )),
        _ => py::num(v),
    }
}

fn nest(shape: &[usize], flat: &mut impl Iterator<Item = Value>) -> Value {
    match shape.split_first() {
        None => flat.next().unwrap_or(Value::Null),
        Some((&n, rest)) => Value::Array((0..n).map(|_| nest(rest, flat)).collect()),
    }
}

/// `Onnx.predict(features)`.
pub fn predict_onnx(model: &Onnx, features: &Value) -> ApiResult<Value> {
    use ort::value::TensorElementType as T;
    let mut inputs = Vec::new();
    for (name, ty) in &model.inputs {
        let value = py::item(features, name)?;
        let mut shape = Vec::new();
        let mut flat = Vec::new();
        flatten(value, &mut shape, 0, &mut flat)?;
        let tensor = match ty {
            T::Float32 => Tensor::F32(
                shape,
                flat.iter()
                    .map(|v| scalar(v).map(|x| x as f32))
                    .collect::<ApiResult<_>>()?,
            ),
            T::Float64 => Tensor::F64(shape, flat.iter().map(scalar).collect::<ApiResult<_>>()?),
            T::Int64 => Tensor::I64(
                shape,
                flat.iter()
                    .map(|v| match v {
                        Value::String(s) => s
                            .trim()
                            .parse::<i64>()
                            .map_err(|_| invalid("ValueError: invalid literal for int()")),
                        _ => scalar(v).map(|x| x.trunc() as i64),
                    })
                    .collect::<ApiResult<_>>()?,
            ),
            T::Bool => Tensor::Bool(shape, flat.iter().map(py::truthy).collect()),
            other => return Err(ApiError::Internal(format!("KeyError: {other:?}"))),
        };
        inputs.push((name.clone(), tensor));
    }
    let outputs = model
        .run(inputs)
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    let mut result = Map::new();
    for (name, tensor) in outputs {
        let value = match tensor {
            Tensor::F32(s, v) => nest(&s, &mut v.into_iter().map(|x| float(f64::from(x)))),
            Tensor::F64(s, v) => nest(&s, &mut v.into_iter().map(float)),
            Tensor::I64(s, v) => nest(&s, &mut v.into_iter().map(|x| json!(x))),
            Tensor::Bool(s, v) => nest(&s, &mut v.into_iter().map(|x| json!(x))),
        };
        result.insert(name, value);
    }
    Ok(Value::Object(result))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn first_difference_matches_python() {
        assert_eq!(
            super::first_differing_slot(&json!([1, 2, 3]), &json!([1, 4])).unwrap(),
            1
        );
        assert_eq!(
            super::first_differing_slot(&json!([1, 2]), &json!([1, 2, 3])).unwrap(),
            2
        );
        assert!(super::first_differing_slot(&json!([1]), &json!([1.0])).is_err());
    }

    #[test]
    fn tiers() {
        assert_eq!(super::tier(0.1, 0.01, 200.0, 0.1, 0.4, 0.05, 0.0), "Strong");
        assert_eq!(
            super::tier(0.003, 0.012, 200.0, 0.3, 0.6, 0.05, 0.0),
            "Toss-up"
        );
        assert_eq!(
            super::tier(0.00001, 0.05, 500.0, 0.5, 0.9, 0.03, 0.0),
            "Descriptive"
        );
        assert_eq!(
            super::tier(0.1, 0.01, 10.0, 0.1, 0.4, 0.05, 50.0),
            "Transferred"
        );
        assert_eq!(
            super::tier(0.01, 0.01, 200.0, 0.1, 0.4, 0.05, 0.0),
            "Toss-up"
        );
        assert_eq!(
            super::tier(0.01, 0.01, 20.0, 0.1, 0.4, 0.05, 0.0),
            "Descriptive"
        );
    }
}
