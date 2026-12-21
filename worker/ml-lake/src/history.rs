//! Port of `rift_ml.lake.history`: only completed matches enter player and
//! role statistics. Float64 arithmetic follows the numpy evaluation order.

use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashMap, VecDeque};

use anyhow::{Result, anyhow, bail};

use crate::py::{Obj, Value, get_or, iso_millis, obj, truthy};

pub const ROLES: [&str; 5] = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
pub const TIERS: [&str; 10] = [
    "IRON",
    "BRONZE",
    "SILVER",
    "GOLD",
    "PLATINUM",
    "EMERALD",
    "DIAMOND",
    "MASTER",
    "GRANDMASTER",
    "CHALLENGER",
];
pub const STATS: [&str; 5] = [
    "goldEarned",
    "champExperience",
    "totalDamageDealtToChampions",
    "visionScore",
    "deaths",
];

/// `rank_observation(rec)`: `Ok(None)` where Python returns None, `Err` where it raises.
pub type Obs = Result<Option<(i64, f64)>, String>;

fn saturate(f: f64) -> i64 {
    f as i64
}

fn python_float(v: &Value) -> Result<f64> {
    match v {
        Value::Bool(b) => Ok(f64::from(u8::from(*b))),
        Value::Number(n) => n.as_f64().ok_or_else(|| anyhow!("float({n})")),
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .map_err(|_| anyhow!("ValueError: could not convert string to float: {s:?}")),
        other => {
            bail!("TypeError: float() argument must be a string or a real number, not {other}")
        }
    }
}

pub fn rank_observation(rec: &Obj) -> Obs {
    let stamp = match get_or(rec, "asOf", "asOfMs") {
        Some(Value::String(s)) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => {
            s.parse::<i64>().unwrap_or(i64::MAX)
        }
        Some(Value::String(s)) => match iso_millis(s) {
            Some(ms) => ms,
            None => return Ok(None),
        },
        Some(Value::Bool(b)) => i64::from(*b),
        Some(Value::Number(n)) => match (n.as_i64(), n.as_u64(), n.as_f64()) {
            (Some(i), _, _) => i,
            (None, Some(_), _) => i64::MAX,
            (None, None, Some(f)) if f.is_nan() => return Ok(None),
            (None, None, Some(f)) if f.is_infinite() => {
                return Err("OverflowError: cannot convert float infinity to integer".into());
            }
            (None, None, Some(f)) => saturate(f.trunc()),
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    let empty = Obj::new();
    let entry = match rec.get("entry") {
        None => rec,
        Some(v) if !truthy(Some(v)) => &empty,
        Some(v) => obj(v, "entry").map_err(|e| format!("AttributeError: {e}"))?,
    };
    let tier = match entry.get("tier") {
        None => String::new(),
        Some(Value::String(s)) => s.to_uppercase(),
        Some(other) => return Err(format!("AttributeError: {other} has no attribute 'upper'")),
    };
    let Some(i) = TIERS.iter().position(|t| *t == tier) else {
        return Ok(None);
    };
    if stamp < 0 {
        return Ok(None);
    }
    let lp_value = entry.get("leaguePoints");
    let lp = if truthy(lp_value) {
        python_float(lp_value.expect("truthy")).map_err(|e| e.to_string())?
    } else {
        0.0
    };
    let lp = if lp > 0.0 { lp } else { 0.0 };
    let mmr = if i >= 7 {
        2800.0 + lp
    } else {
        let bonus = match entry.get("rank").and_then(Value::as_str) {
            Some("I") => 300,
            Some("II") => 200,
            Some("III") => 100,
            _ => 0,
        };
        (400 * i as i64 + bonus) as f64 + if 100.0 < lp { 100.0 } else { lp }
    };
    Ok(Some((stamp, mmr)))
}

/// `causal_ranks(records, puuids, start)` over `(puuid, observation)` pairs.
pub fn causal_ranks<'a>(
    records: impl IntoIterator<Item = (Option<&'a str>, &'a Obs)>,
    puuids: &[String],
    start: i64,
) -> Result<Vec<(Option<i64>, Option<f64>)>> {
    let mut best: HashMap<&str, (i64, f64)> = HashMap::new();
    for (pid, obs) in records {
        let Some(pid) = pid.and_then(|p| puuids.iter().find(|x| x.as_str() == p)) else {
            continue;
        };
        let obs = obs.as_ref().map_err(|e| anyhow!("{e}"))?;
        if let Some(obs) = obs
            && best.get(pid.as_str()).map_or(-1, |b| b.0) < obs.0
            && obs.0 < start
        {
            best.insert(pid.as_str(), *obs);
        }
    }
    Ok(puuids
        .iter()
        .map(|p| {
            best.get(p.as_str())
                .map_or((None, None), |(t, m)| (Some(*t), Some(*m)))
        })
        .collect())
}

/// One participant as `HistoryStream.observe` reads it.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct PlayerIn {
    pub puuid: String,
    pub champion: i64,
    pub role: String,
    pub win: bool,
    /// `np.array([p[k] for k in STATS]) * 60 / duration_s`.
    pub x: [f64; 5],
}

/// Compute `x` with numpy dtype promotion: an all-int array stays int64
/// through `* 60`, then true division promotes to float64.
pub fn per_minute(p: &Obj, duration_s: i64) -> Result<[f64; 5]> {
    let mut vals = Vec::with_capacity(5);
    for k in STATS {
        vals.push(p.get(k).ok_or_else(|| anyhow!("KeyError: {k}"))?);
    }
    let all_int = vals.iter().all(|v| v.is_i64() || v.is_boolean());
    let mut x = [0.0; 5];
    for (o, v) in x.iter_mut().zip(vals) {
        *o = if all_int {
            let i = v
                .as_i64()
                .unwrap_or_else(|| i64::from(v.as_bool() == Some(true)));
            (i.wrapping_mul(60)) as f64 / duration_s as f64
        } else {
            let f = match v {
                Value::Bool(b) => f64::from(u8::from(*b)),
                Value::Number(n) => n.as_f64().expect("number"),
                other => bail!("{other} is not a number"),
            };
            f * 60.0 / duration_s as f64
        };
    }
    Ok(x)
}

#[derive(Clone, Debug)]
struct Player {
    games: i64,
    wins: i64,
    champions: HashMap<i64, i64>,
    victories: HashMap<i64, i64>,
    roles: HashMap<String, i64>,
    recent: VecDeque<i64>,
    end: Option<i64>,
    session: i64,
    skill: f64,
    var: f64,
    residuals: [f64; 5],
}

impl Default for Player {
    fn default() -> Self {
        Self {
            games: 0,
            wins: 0,
            champions: HashMap::new(),
            victories: HashMap::new(),
            roles: HashMap::new(),
            recent: VecDeque::with_capacity(20),
            end: None,
            session: 0,
            skill: 0.0,
            var: 1.0,
            residuals: [0.0; 5],
        }
    }
}

impl Player {
    fn session_at(&self, start: i64) -> i64 {
        match self.end {
            Some(end) if start - end < 7200000 => self.session,
            _ => 0,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct OnlineRoleScaler {
    n: i64,
    mean: [f64; 5],
    m2: [f64; 5],
}

impl OnlineRoleScaler {
    pub fn update(&mut self, x: [f64; 5]) -> [f64; 5] {
        let mut delta = [0.0; 5];
        let mut z = [0.0; 5];
        for k in 0..5 {
            delta[k] = x[k] - self.mean[k];
        }
        if self.n >= 2 {
            let div = (self.n - 1).max(1) as f64;
            for k in 0..5 {
                let v = self.m2[k] / div;
                let v = if v.is_nan() || v >= 1e-8 { v } else { 1e-8 };
                z[k] = delta[k] / v.sqrt();
            }
        }
        self.n += 1;
        let n = self.n as f64;
        for k in 0..5 {
            self.mean[k] += delta[k] / n;
            self.m2[k] += delta[k] * (x[k] - self.mean[k]);
        }
        z.map(|v| v.clamp(-4.0, 4.0))
    }
}

/// One `history.parquet` row.
#[derive(Clone, Debug, PartialEq)]
pub struct HistoryRow {
    pub player_slot: i32,
    pub puuid: String,
    /// games, wins, champ_games, champ_wins.
    pub counts: [i32; 4],
    pub role_counts: [i32; 5],
    pub recent_games: i32,
    pub recent_wins: i32,
    pub session_games: i32,
    pub skill: f32,
    pub skill_var: f32,
    pub residuals: [f32; 5],
    pub last_end_ms: Option<i64>,
    pub pregame_rank_mmr: Option<f32>,
    pub pregame_rank_observed: bool,
    pub rank_as_of_ms: Option<i64>,
}

struct Result5 {
    pid: String,
    champion: i64,
    role: String,
    won: i64,
    x: [f64; 5],
}

struct Pending {
    end: i64,
    match_id: String,
    start: i64,
    results: Vec<Result5>,
}

impl PartialEq for Pending {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Pending {}
impl PartialOrd for Pending {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Pending {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.end, &self.match_id, self.start).cmp(&(other.end, &other.match_id, other.start))
    }
}

#[derive(Default)]
pub struct HistoryStream {
    pending: BinaryHeap<Reverse<Pending>>,
    players: HashMap<String, Player>,
    scalers: HashMap<String, OnlineRoleScaler>,
    start: Option<i64>,
}

fn i32c(v: i64) -> Result<i32> {
    i32::try_from(v).map_err(|_| anyhow!("{v} out of int32 range"))
}

impl HistoryStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe(
        &mut self,
        match_id: &str,
        start: i64,
        end_ms: i64,
        players: &[PlayerIn],
        ranks: &[(Option<i64>, Option<f64>)],
    ) -> Result<Vec<HistoryRow>> {
        if start < self.start.unwrap_or(-1) {
            bail!("Matches must be chronological");
        }
        self.start = Some(start);
        while self.pending.peek().is_some_and(|p| p.0.end < start) {
            let Reverse(p) = self.pending.pop().expect("peeked");
            self.finish(p.end, p.start, &p.results);
        }
        if players.len() != ranks.len() {
            bail!("zip() argument 2 is shorter or longer than argument 1");
        }
        let mut rows = Vec::with_capacity(players.len());
        let mut results = Vec::with_capacity(players.len());
        for (i, (p, &(stamp, mmr))) in players.iter().zip(ranks).enumerate() {
            let a = self.players.entry(p.puuid.clone()).or_default();
            if stamp.is_some_and(|s| s >= start) {
                bail!("Late rank");
            }
            let c = p.champion;
            rows.push(HistoryRow {
                player_slot: i32c(i as i64)?,
                puuid: p.puuid.clone(),
                counts: [
                    i32c(a.games)?,
                    i32c(a.wins)?,
                    i32c(a.champions.get(&c).copied().unwrap_or(0))?,
                    i32c(a.victories.get(&c).copied().unwrap_or(0))?,
                ],
                role_counts: {
                    let mut out = [0; 5];
                    for (o, r) in out.iter_mut().zip(ROLES) {
                        *o = i32c(a.roles.get(r).copied().unwrap_or(0))?;
                    }
                    out
                },
                recent_games: i32c(a.recent.len() as i64)?,
                recent_wins: i32c(a.recent.iter().sum())?,
                session_games: i32c(a.session_at(start))?,
                skill: a.skill as f32,
                skill_var: a.var as f32,
                residuals: a.residuals.map(|v| v as f32),
                last_end_ms: a.end,
                pregame_rank_mmr: mmr.map(|v| v as f32),
                pregame_rank_observed: stamp.is_some(),
                rank_as_of_ms: stamp,
            });
            results.push(Result5 {
                pid: p.puuid.clone(),
                champion: c,
                role: p.role.clone(),
                won: i64::from(p.win),
                x: p.x,
            });
        }
        self.pending.push(Reverse(Pending {
            end: end_ms,
            match_id: match_id.to_owned(),
            start,
            results,
        }));
        Ok(rows)
    }

    fn finish(&mut self, end: i64, start: i64, results: &[Result5]) {
        // Scalar Kalman update on signed team result with a shared observation.
        let signs: Vec<f64> = results
            .iter()
            .map(|r| if r.won != 0 { 1.0 } else { -1.0 } / 5.0)
            .collect();
        let mut dot = 0.0;
        let mut dot_var = 0.0;
        for (r, h) in results.iter().zip(&signs) {
            let a = &self.players[&r.pid];
            dot += h * a.skill;
            dot_var += (h * h) * a.var;
        }
        let error = 1.0 - dot;
        let variance = 1.0 + dot_var;
        for (r, h) in results.iter().zip(signs) {
            let z = self.scalers.entry(r.role.clone()).or_default().update(r.x);
            let a = self.players.get_mut(&r.pid).expect("observed");
            let gain = a.var * h / variance;
            a.skill += gain * error;
            a.var = (1.0 - gain * h) * a.var + 0.005;
            for (r, z) in a.residuals.iter_mut().zip(z) {
                *r = 0.8 * *r + 0.2 * z;
            }
            a.games += 1;
            a.wins += r.won;
            *a.champions.entry(r.champion).or_default() += 1;
            *a.victories.entry(r.champion).or_default() += r.won;
            *a.roles.entry(r.role.clone()).or_default() += 1;
            if a.recent.len() == 20 {
                a.recent.pop_front();
            }
            a.recent.push_back(r.won);
            a.session = a.session_at(start) + 1;
            a.end = Some(end);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rec(v: serde_json::Value) -> Obj<'static> {
        crate::py::from_serde(&v).as_object().unwrap().clone()
    }

    #[test]
    fn rank_parsing() {
        let cases = [
            (
                json!({"asOf": "2026-12-11T16:56:46.596Z", "entry": {"tier": "MASTER", "leaguePoints": 1254}}),
                Ok(Some((1797008206596, 4054.0))),
            ),
            (
                json!({"asOfMs": 5, "entry": {"tier": "gold", "rank": "II", "leaguePoints": 150}}),
                Ok(Some((5, 1500.0))),
            ),
            (
                json!({"asOf": "123", "tier": "IRON", "rank": "IV", "leaguePoints": 40.5}),
                Ok(Some((123, 40.5))),
            ),
            (
                json!({"asOf": 7.9, "tier": "SILVER", "rank": "I"}),
                Ok(Some((7, 1100.0))),
            ),
            (json!({"asOf": -1, "tier": "MASTER"}), Ok(None)),
            (
                json!({"asOf": null, "asOfMs": 4, "tier": "MASTER"}),
                Ok(None),
            ),
            (json!({"asOf": "not a date", "tier": "MASTER"}), Ok(None)),
            (json!({"asOf": 1, "tier": "WOOD"}), Ok(None)),
            (
                json!({"asOf": 1, "entry": null, "tier": "MASTER"}),
                Ok(None),
            ),
            (
                json!({"asOf": 1, "tier": "MASTER", "leaguePoints": -5}),
                Ok(Some((1, 2800.0))),
            ),
        ];
        for (input, want) in cases {
            assert_eq!(rank_observation(&rec(input.clone())), want, "{input}");
        }
        assert!(rank_observation(&rec(json!({"asOf": 1, "tier": null}))).is_err());
    }

    #[test]
    fn causal_ranks_are_strictly_before_start() {
        let obs = |v: serde_json::Value| rank_observation(&rec(v));
        let records = [
            obs(json!({"asOf": 20, "tier": "MASTER"})),
            obs(json!({"asOf": 19, "tier": "MASTER", "leaguePoints": 19})),
            obs(json!({"asOf": 18, "tier": "MASTER", "leaguePoints": 18})),
            obs(json!({"asOf": 19, "tier": "MASTER", "leaguePoints": 50})),
        ];
        let ids = vec!["p".to_owned(), "q".to_owned()];
        let got = causal_ranks(records.iter().map(|o| (Some("p"), o)), &ids, 20).unwrap();
        assert_eq!(got, vec![(Some(19), Some(2819.0)), (None, None)]);
    }

    fn player() -> PlayerIn {
        PlayerIn {
            puuid: "p".into(),
            champion: 1,
            role: "TOP".into(),
            win: true,
            x: [120.0; 5],
        }
    }

    #[test]
    fn history_ordering() {
        // Mirrors tools/ml/tests/test_lake_and_contracts.py::test_strict_history.
        let mut stream = HistoryStream::new();
        let mut observe = |start: i64, end: i64| {
            let obs: Vec<Obs> = [start, start - 1, start + 1]
                .iter()
                .map(|s| {
                    rank_observation(&rec(
                        json!({"puuid": "p", "asOf": s, "tier": "MASTER", "leaguePoints": s}),
                    ))
                })
                .collect();
            let ranks =
                causal_ranks(obs.iter().map(|o| (Some("p"), o)), &["p".to_owned()], start).unwrap();
            stream
                .observe(&start.to_string(), start, end, &[player()], &ranks)
                .unwrap()
                .remove(0)
        };
        assert_eq!(observe(10, 40).counts[0], 0);
        assert_eq!(observe(20, 30).counts[0], 0);
        assert_eq!(observe(30, 90).counts[0], 0);
        let a = observe(40, 100);
        assert_eq!(
            (
                a.counts[0],
                a.last_end_ms,
                a.rank_as_of_ms,
                a.pregame_rank_mmr
            ),
            (1, Some(30), Some(39), Some(2839.0))
        );
        assert_eq!(observe(41, 110).counts[0], 2);
        let mut stream = HistoryStream::new();
        stream
            .observe("b", 5, 6, &[player()], &[(None, None)])
            .unwrap();
        assert!(
            stream
                .observe("a", 4, 6, &[player()], &[(None, None)])
                .is_err()
        );
    }

    #[test]
    fn pending_ties_break_by_match_id() {
        let mut stream = HistoryStream::new();
        let mut p = player();
        stream
            .observe("B", 0, 10, &[p.clone()], &[(None, None)])
            .unwrap();
        p.win = false;
        stream
            .observe("A", 1, 10, &[p.clone()], &[(None, None)])
            .unwrap();
        let row = stream
            .observe("C", 11, 20, &[p], &[(None, None)])
            .unwrap()
            .remove(0);
        // "A" (a loss) finishes before "B" (a win), so the last result is a win.
        assert_eq!(row.counts[..2], [2, 1]);
        assert_eq!(stream.players["p"].recent, VecDeque::from([0, 1]));
    }
}
