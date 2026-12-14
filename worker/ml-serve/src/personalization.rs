//! `rift_ml.personalization.engine`: descriptive personal evidence (`profile`, `personalize`).

use serde_json::{Map, Value, json};

use crate::catalog::Kit;
use crate::error::{ApiResult, invalid};
use crate::py::{self, float};

/// `statistics.mean` (sums exactly via `fsum`-like compensation, then divides).
fn mean(values: &[f64]) -> ApiResult<f64> {
    if values.is_empty() {
        return Err(invalid(
            "StatisticsError: mean requires at least one data point",
        ));
    }
    Ok(fsum(values) / values.len() as f64)
}

/// Neumaier-compensated sum, close to Python's exact rational sums for these magnitudes.
fn fsum(values: &[f64]) -> f64 {
    let mut sum = 0.0f64;
    let mut c = 0.0f64;
    for &v in values {
        let t = sum + v;
        if sum.abs() >= v.abs() {
            c += (sum - t) + v;
        } else {
            c += (v - t) + sum;
        }
        sum = t;
    }
    sum + c
}

/// `statistics.pstdev`.
fn pstdev(values: &[f64]) -> f64 {
    let m = fsum(values) / values.len() as f64;
    let ss: Vec<f64> = values.iter().map(|v| (v - m) * (v - m)).collect();
    let correction: f64 = fsum(&values.iter().map(|v| v - m).collect::<Vec<_>>());
    ((fsum(&ss) - correction * correction / values.len() as f64) / values.len() as f64).sqrt()
}

fn composition(catalog: &Kit, ids: &Value) -> ApiResult<&'static str> {
    let mut physical = Vec::new();
    let mut magic = Vec::new();
    for c in py::list(ids)? {
        let id = py::to_int(&c)?;
        let kit = catalog
            .champions
            .get(&id)
            .ok_or_else(|| invalid("KeyError: champion"))?;
        physical.push(kit.physical);
        magic.push(kit.magic);
    }
    let p = mean(&physical)?;
    let m = mean(&magic)?;
    Ok(if p > 0.65 {
        "heavy_ad"
    } else if m > 0.65 {
        "heavy_ap"
    } else {
        "mixed"
    })
}

/// `int(r["win"]) - r["pregameProb"]` and its binomial variance.
fn estimate(rows: &[&Map<String, Value>]) -> ApiResult<(f64, f64)> {
    let mut residual = Vec::new();
    let mut variance = 0.0;
    for r in rows {
        let win = py::to_int(r.get("win").ok_or_else(|| invalid("KeyError: win"))?)? as f64;
        let p = py::num(
            r.get("pregameProb")
                .ok_or_else(|| invalid("KeyError: pregameProb"))?,
        )?;
        residual.push(win - p);
        variance += p * (1.0 - p);
    }
    let n = rows.len() as f64;
    Ok((mean(&residual)?, variance / (n * n)))
}

fn not_none(r: &Map<String, Value>, key: &str) -> bool {
    r.get(key).is_some_and(|v| !v.is_null())
}

/// Python `sum(r["win"] for r in g)`: an int unless any term is a float.
fn sum_wins(rows: &[&Map<String, Value>]) -> ApiResult<Value> {
    let mut int_sum: i64 = 0;
    let mut float_sum = 0.0;
    let mut is_float = false;
    for r in rows {
        let w = r.get("win").ok_or_else(|| invalid("KeyError: win"))?;
        match w {
            Value::Bool(b) => int_sum += i64::from(*b),
            Value::Number(n) if n.is_i64() => int_sum += n.as_i64().unwrap(),
            Value::Number(n) => {
                is_float = true;
                float_sum += n.as_f64().unwrap_or(f64::NAN);
            }
            _ => return Err(invalid("TypeError: sum")),
        }
    }
    Ok(if is_float {
        float(int_sum as f64 + float_sum)
    } else {
        json!(int_sum)
    })
}

fn strengths(rows: &[Map<String, Value>], key: &str) -> ApiResult<Vec<Value>> {
    let mut names: Vec<(String, Value)> = Vec::new();
    let mut groups: Vec<Vec<&Map<String, Value>>> = Vec::new();
    for r in rows {
        if not_none(r, key) && not_none(r, "pregameProb") {
            let name = &r[key];
            if name.is_array() || name.is_object() {
                return Err(invalid("TypeError: unhashable"));
            }
            let k = py::key(name);
            match names.iter().position(|(n, _)| *n == k) {
                Some(i) => groups[i].push(r),
                None => {
                    names.push((k, name.clone()));
                    groups.push(vec![r]);
                }
            }
        }
    }
    if groups.is_empty() {
        return Ok(vec![]);
    }
    let effects = groups
        .iter()
        .map(|g| estimate(g))
        .collect::<ApiResult<Vec<_>>>()?;
    let e: Vec<f64> = effects.iter().map(|(e, _)| *e).collect();
    let v: Vec<f64> = effects.iter().map(|(_, v)| *v).collect();
    let center = mean(&e)?;
    let m = crate::numeric::pairwise_sum(&e) / e.len() as f64;
    let var_e =
        crate::numeric::pairwise_sum(&e.iter().map(|x| (x - m) * (x - m)).collect::<Vec<_>>())
            / e.len() as f64;
    let between = (var_e - mean(&v)?).max(0.0);
    let mut result = Vec::new();
    for (((_, name), g), (effect, var)) in names.iter().zip(&groups).zip(&effects) {
        let weight = if between + var != 0.0 {
            between / (between + var)
        } else {
            1.0
        };
        let adjusted = center + weight * (effect - center);
        let strength = (0.5 + adjusted).clamp(0.0, 1.0);
        let mut row = Map::new();
        row.insert(key.into(), name.clone());
        row.insert("games".into(), json!(g.len()));
        row.insert("wins".into(), sum_wins(g)?);
        row.insert("adjustedStrength".into(), float(strength));
        row.insert("se".into(), float(var.sqrt()));
        result.push((strength, Value::Object(row)));
    }
    result.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    Ok(result.into_iter().map(|(_, r)| r).collect())
}

fn timestamp(m: &Value) -> ApiResult<f64> {
    match py::get(m, "gameEndTimestamp")? {
        Some(v) if py::truthy(v) => py::num(v),
        _ => Ok(0.0),
    }
}

/// `profile(matches, as_of_ms, catalog)`.
pub fn profile(
    matches: &[Value],
    as_of_ms: Option<&Value>,
    catalog: Option<&Kit>,
) -> ApiResult<Value> {
    let cutoff = match as_of_ms.filter(|v| !v.is_null()) {
        Some(v) => py::num(v)?,
        None => std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0),
    };
    let mut rows: Vec<(f64, Map<String, Value>)> = Vec::new();
    for m in matches {
        let t = timestamp(m)?;
        if !(0.0 < t && t < cutoff) {
            continue;
        }
        let id = match py::get(m, "championId")? {
            Some(v) if py::truthy(v) => v.clone(),
            _ => py::item(m, "champion")?.clone(),
        };
        let mut row = py::object(m)?.clone();
        row.insert("champion".into(), json!(py::to_int(&id)?));
        rows.push((t, row));
    }
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let rows: Vec<Map<String, Value>> = rows.into_iter().map(|(_, r)| r).collect();
    let performance = rows
        .iter()
        .filter(|r| not_none(r, "performance"))
        .map(|r| py::num(&r["performance"]))
        .collect::<ApiResult<Vec<_>>>()?;
    let consistency = if performance.len() > 1 {
        float((100.0 - 2.0 * pstdev(&performance)).max(0.0))
    } else {
        Value::Null
    };
    let comparable: Vec<&Map<String, Value>> =
        rows.iter().filter(|r| not_none(r, "pregameProb")).collect();
    let mut change = Value::Null;
    if comparable.len() >= 4 {
        let middle = comparable.len() / 2;
        let (old, va) = estimate(&comparable[..middle])?;
        let (new, vb) = estimate(&comparable[middle..])?;
        change = json!({"observedDeltaPp": float(100.0 * (new - old)), "sePp": float(100.0 * (va + vb).sqrt())});
    }
    let mut comps = Vec::new();
    if let Some(catalog) = catalog {
        for r in &rows {
            if let Some(enemy) = r.get("enemyTeam").filter(|v| py::truthy(v)) {
                comps.push(json!(composition(catalog, enemy)?));
            }
        }
    }
    let champion_strength = strengths(&rows, "champion")?;
    let mut hardest = strengths(&rows, "laneOpponent")?;
    hardest.reverse();
    Ok(json!({
        "matchCount": rows.len(),
        "excludedFutureMatches": matches.len() as i64 - rows.len() as i64,
        "consistency": consistency,
        "championStrength": champion_strength,
        "hardestMatchups": hardest,
        "observedChange": change,
        "enemyCompositions": comps,
        "sparseHistory": comparable.len() < 10,
    }))
}

/// `clamp_pool(pool)`.
fn clamp_pool(pool: &[Value]) -> ApiResult<Vec<Value>> {
    let mut out = Vec::new();
    for entry in pool {
        let games_raw = py::num(py::item(entry, "games")?)?;
        let games = games_raw.max(0.0);
        let recent_raw = match py::get(entry, "recentGames")? {
            Some(v) => py::num(v)?,
            None => 0.0,
        };
        let recent = games.min(recent_raw.max(0.0));
        let wins = match py::get(entry, "recentWins")? {
            Some(v) => py::num(v)?,
            None => 0.0,
        };
        let mut row = py::object(entry)?.clone();
        let number = |x: f64, like: &[&Value]| -> Value {
            if like
                .iter()
                .all(|v| v.is_i64() || v.is_u64() || v.is_boolean())
                && x.fract() == 0.0
            {
                json!(x as i64)
            } else {
                float(x)
            }
        };
        let g_src = py::item(entry, "games")?;
        let zero = json!(0);
        let rg_src = py::get(entry, "recentGames")?.unwrap_or(&zero);
        let rw_src = py::get(entry, "recentWins")?.unwrap_or(&zero);
        row.insert("games".into(), number(games, &[g_src]));
        row.insert("recentGames".into(), number(recent, &[g_src, rg_src]));
        row.insert(
            "recentWins".into(),
            number(recent.min(wins), &[g_src, rg_src, rw_src]),
        );
        out.push(Value::Object(row));
    }
    Ok(out)
}

/// `personalize(request, catalog)` returning the enriched request and the report.
pub fn personalize(request: &Value, catalog: Option<&Kit>) -> ApiResult<(Value, Value)> {
    let matches = match py::get(request, "personalMatches")? {
        Some(v) => py::list(v)?,
        None => vec![],
    };
    let report = profile(&matches, py::get(request, "asOfMs")?, catalog)?;
    let pool_raw = match py::get(request, "pool")? {
        Some(v) => py::list(v)?,
        None => vec![],
    };
    let mut pool = clamp_pool(&pool_raw)?;
    let strengths = report["championStrength"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if pool.is_empty() {
        pool = strengths
            .iter()
            .map(|r| json!({"championId": r["champion"], "games": r["games"], "wins": r["wins"]}))
            .collect();
    }
    let mut mastery = Map::new();
    for r in &strengths {
        mastery.insert(py::to_str(&r["champion"]), r["adjustedStrength"].clone());
    }
    let mut out = py::object(request)?.clone();
    out.insert("pool".into(), Value::Array(pool));
    out.insert("mastery".into(), Value::Object(mastery));
    Ok((Value::Object(out), report))
}
