//! `rift_ml.world_model.features`: the C2 player tensor for one match, role assignment from the
//! role prior, history masking, side swaps and tree features. Arithmetic follows NumPy's float32
//! rules (Python scalars are computed in float64, then stored).

use std::collections::HashMap;

use serde::Deserialize;
use serde::de::{self, Deserializer, MapAccess, Visitor};

use crate::entities::Entities;
use crate::error::{ApiResult, invalid};
use crate::lake::{CHAMPION_STATS, Frame, HistoryRow, MatchRow, PLAYER_FIELDS};

use rift_ml_encode::derive as layout;
pub use rift_ml_encode::derive::{FIELDS, derive, set_off_role};

pub const F: usize = layout::N_FIELDS;
pub const HISTORY: usize = layout::HISTORY;
pub const TOTAL_GOLD: usize = layout::IDX_TOTAL_GOLD;
pub const TURRET0: usize = layout::IDX_TURRET0;
pub const ROLE_COLUMNS: usize = layout::ROLE0;
pub const SHARES: usize = layout::SHARES0;
pub const LEGENDARIES: usize = layout::IDX_LEGENDARIES;
/// `OUTPUTS`: the win logit and the auxiliary horizons of the C2 Transformer.
pub const OUTPUTS: [&str; 3] = ["win_logit", "gold_delta_5m", "remaining_minutes"];
pub const HEADS: usize = OUTPUTS.len();
/// Width of `tree_features(x, None)`: ten players and the team difference from `total_gold` on.
pub const TREE_WIDTH_BASE: usize = 10 * F + (F - TOTAL_GOLD);
/// Width of `tree_features(x, Some(heads))`: `TREE_WIDTH_BASE` plus the `HEADS` Transformer outputs.
pub const TREE_WIDTH: usize = TREE_WIDTH_BASE + HEADS;

/// `SCALE` over `PLAYER` (frame stats, living..has_elder, champion stats).
pub const SCALE: [f32; 43] = [
    10000.0, 2000.0, 10000.0, 18.0, 200.0, 10.0, 10.0, 15.0, 15000.0, 15000.0, 20000.0, 20000.0,
    5000.0, 30000.0, 1.0, 60.0, 1.0, 1.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0,
    100.0, 100.0, 100.0, 3000.0, 3000.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0, 100.0,
    3000.0, 3000.0, 100.0, 100.0,
];

pub fn index(name: &str) -> usize {
    FIELDS
        .iter()
        .position(|f| *f == name)
        .unwrap_or_else(|| panic!("unknown field {name}"))
}

/// `SCALE[PLAYER.index(name)]`.
pub fn scale(name: &str) -> f32 {
    SCALE[index(name) - TOTAL_GOLD]
}

/// `PERMUTATIONS(range(5))` in itertools order.
pub fn assignments() -> &'static [[usize; 5]; 120] {
    static PERMS: std::sync::OnceLock<[[usize; 5]; 120]> = std::sync::OnceLock::new();
    PERMS.get_or_init(|| {
        let mut out = [[0usize; 5]; 120];
        let mut k = 0;
        fn rec(prefix: &mut Vec<usize>, out: &mut [[usize; 5]; 120], k: &mut usize) {
            if prefix.len() == 5 {
                out[*k].copy_from_slice(prefix);
                *k += 1;
                return;
            }
            for v in 0..5 {
                if !prefix.contains(&v) {
                    prefix.push(v);
                    rec(prefix, out, k);
                    prefix.pop();
                }
            }
        }
        rec(&mut Vec::new(), &mut out, &mut k);
        out
    })
}

/// A role prior in the legacy per-pick series format or the bucketed daily format.
#[derive(Debug, Default)]
pub enum RolePrior {
    #[default]
    Empty,
    /// `{champion: [[creation_ms, cumulative counts], ...]}`.
    Legacy(HashMap<String, Vec<(i64, Vec<f64>)>>),
    /// `{"format": "role-prior-utc-day-v1", "bucket_ms", "roles", "champions": {c: {days, counts}}}`.
    Daily {
        bucket_ms: i64,
        champions: HashMap<String, (Vec<i64>, Vec<Vec<f64>>)>,
    },
    /// A format this server does not understand; Python raises `ValueError` on use.
    Unsupported,
}

pub const DAILY_FORMAT: &str = "role-prior-utc-day-v1";

#[derive(Deserialize)]
struct DailyEntry {
    days: Vec<i64>,
    counts: Vec<Vec<f64>>,
}

impl<'de> Deserialize<'de> for RolePrior {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RolePrior;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a role prior object")
            }
            fn visit_unit<E: de::Error>(self) -> Result<RolePrior, E> {
                Ok(RolePrior::Empty)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<RolePrior, A::Error> {
                let mut legacy: HashMap<String, Vec<(i64, Vec<f64>)>> = HashMap::new();
                let mut format: Option<String> = None;
                let mut bucket: Option<i64> = None;
                let mut roles: Option<Vec<String>> = None;
                let mut champions: Option<HashMap<String, DailyEntry>> = None;
                let mut other = false;
                let mut malformed = false;
                // Every value is read whole as JSON first, then typed. Typing straight off a
                // streaming deserializer and discarding the error would leave the stream
                // mid-value, and a shape error would silently become an empty prior.
                while let Some(key) = map.next_key::<String>()? {
                    let value = map.next_value::<serde_json::Value>()?;
                    match key.as_str() {
                        "format" => format = Some(value.as_str().unwrap_or("").to_string()),
                        "bucket_ms" => bucket = value.as_i64(),
                        "roles" => match serde_json::from_value(value) {
                            Ok(r) => roles = r,
                            Err(_) => malformed = true,
                        },
                        "champions" => match serde_json::from_value(value) {
                            Ok(c) => champions = Some(c),
                            Err(_) => malformed = true,
                        },
                        _ => match serde_json::from_value::<Vec<(i64, Vec<f64>)>>(value) {
                            Ok(series) => {
                                legacy.insert(key, series);
                            }
                            Err(_) => other = true,
                        },
                    }
                }
                if let Some(format) = format {
                    let roles_ok = roles
                        .as_deref()
                        .is_some_and(|r| r.iter().map(String::as_str).eq(crate::lake::ROLES));
                    if format != DAILY_FORMAT || !roles_ok || malformed {
                        return Ok(RolePrior::Unsupported);
                    }
                    let (Some(bucket_ms), Some(champions)) = (bucket, champions) else {
                        return Ok(RolePrior::Unsupported);
                    };
                    return Ok(RolePrior::Daily {
                        bucket_ms,
                        champions: champions
                            .into_iter()
                            .map(|(k, e)| (k, (e.days, e.counts)))
                            .collect(),
                    });
                }
                if other || malformed {
                    return Ok(RolePrior::Unsupported);
                }
                if legacy.is_empty() {
                    Ok(RolePrior::Empty)
                } else {
                    Ok(RolePrior::Legacy(legacy))
                }
            }
        }
        d.deserialize_any(V)
    }
}

impl RolePrior {
    /// `role_prior_counts(prior, champion, creation_ms)`.
    pub fn counts(&self, champion: i64, creation_ms: i64) -> ApiResult<Option<&[f64]>> {
        match self {
            RolePrior::Empty => Ok(None),
            RolePrior::Unsupported => Err(invalid("Unsupported role prior format")),
            RolePrior::Legacy(series) => {
                let Some(series) = series.get(&champion.to_string()) else {
                    return Ok(None);
                };
                let j = series.partition_point(|(ms, _)| *ms < creation_ms);
                Ok(if j > 0 {
                    Some(series[j - 1].1.as_slice())
                } else {
                    None
                })
            }
            RolePrior::Daily {
                bucket_ms,
                champions,
            } => {
                let Some((days, counts)) = champions.get(&champion.to_string()) else {
                    return Ok(None);
                };
                let day = creation_ms.div_euclid(*bucket_ms);
                let j = days.partition_point(|d| *d < day);
                Ok(if j > 0 {
                    Some(counts[j - 1].as_slice())
                } else {
                    None
                })
            }
        }
    }
}

/// One encoded match: `x[t, player, field]` row-major, `t` = 0 is the draft.
#[derive(Debug, Clone)]
pub struct Game {
    pub creation_ms: i64,
    pub champions: Vec<i64>,
    pub t: usize,
    pub x: Vec<f32>,
}

impl Game {
    #[inline]
    pub fn at(&self, t: usize, p: usize, f: usize) -> f32 {
        self.x[(t * 10 + p) * F + f]
    }
}

#[inline]
pub fn offset(t: usize, p: usize, f: usize) -> usize {
    (t * 10 + p) * F + f
}

fn nan_to_num(v: f32) -> f32 {
    if v.is_nan() {
        0.0
    } else if v == f32::INFINITY {
        f32::MAX
    } else if v == f32::NEG_INFINITY {
        f32::MIN
    } else {
        v
    }
}

/// `form_vector(row, start, champion_win_rate)`: zeros without a `FormStream` row or prior game.
fn form_vector(row: &HistoryRow, start: i64, champion_win_rate: f64) -> ApiResult<[f64; 15]> {
    let Some(f) = &row.form else {
        return Ok([0.0; 15]);
    };
    let Some(last) = f.last_end_ms else {
        return Ok([0.0; 15]);
    };
    if last >= start {
        return Err(invalid("Future form"));
    }
    let need = |v: Option<f64>| v.ok_or_else(|| invalid("TypeError: NoneType"));
    let games = need(f.games_30d)?;
    let champ = need(f.champ_games_30d)?;
    let days = need(f.days_since_champ)?;
    let hours = need(f.hours_since_last)?;
    if hours < 0.0 {
        return Err(invalid("Form row has a previous game but no elapsed hours"));
    }
    let streak = need(f.streak)?;
    let rate = (need(f.wins_30d)? + 5.0) / (games + 10.0);
    Ok([
        1.0,
        games.ln_1p(),
        rate,
        champ.ln_1p(),
        (need(f.champ_wins_30d)? + 5.0) / (champ + 10.0),
        f64::from(u8::from(days >= 0.0)),
        days.max(0.0).ln_1p() / 6.0,
        hours.ln_1p() / 5.0,
        streak.clamp(0.0, 10.0) / 5.0,
        (-streak).clamp(0.0, 10.0) / 5.0,
        need(f.session_losses)?.min(10.0) / 5.0,
        need(f.residual)?,
        need(f.rating)?,
        need(f.rated_games)?.ln_1p() / 5.0,
        champion_win_rate - rate,
    ])
}

fn history_vector(row: &HistoryRow, start: i64) -> ApiResult<[f64; F - HISTORY]> {
    let games = row.games;
    let ranked = row.pregame_rank_observed;
    let before = |t: Option<i64>| -> ApiResult<bool> {
        t.map(|v| v < start)
            .ok_or_else(|| invalid("TypeError: None < int"))
    };
    if (games != 0 && !before(row.last_end_ms)?) || (ranked && !before(row.rank_as_of_ms)?) {
        return Err(invalid("Future history"));
    }
    let g = games as f64;
    if row.role_counts.len() != 5 {
        return Err(invalid("role_counts"));
    }
    let mut v = [0.0f64; F - HISTORY];
    v[0] = f64::from(u8::from(games != 0));
    v[1] = g.ln_1p();
    v[2] = (row.wins + 5.0) / (g + 10.0);
    v[3] = row.champ_games.ln_1p();
    v[4] = (row.champ_wins + 5.0) / (10.0 + row.champ_games);
    for (k, c) in row.role_counts.iter().enumerate() {
        v[5 + k] = c / g.max(1.0);
    }
    v[10] = row.recent_games / 20.0;
    v[11] = (row.recent_wins + 5.0) / (10.0 + row.recent_games);
    v[12] = row.session_games / 10.0;
    v[13] = row.skill;
    v[14] = if games != 0 { row.skill_var } else { 0.0 };
    v[15..20].copy_from_slice(&row.residuals);
    v[20] = f64::from(u8::from(ranked));
    v[21] = if ranked {
        row.pregame_rank_mmr
            .ok_or_else(|| invalid("TypeError: None / int"))?
            / 3000.0
    } else {
        0.0
    };
    // off_role (the last column) is set by derive().
    let form = form_vector(row, start, v[4])?;
    v[22..37].copy_from_slice(&form);
    Ok(v)
}

/// `structure_values(counts, side)`: has_structure, own plates lost per lane, own nexus turrets
/// down and own dragons by element.
fn structure_values(counts: Option<&[f64; crate::lake::STRUCTURE_SIZE]>, side: usize) -> [f64; 11] {
    let Some(c) = counts else {
        return [0.0; 11];
    };
    let mut out = [0.0; 11];
    out[0] = 1.0;
    for lane in 0..3 {
        out[1 + lane] = c[3 * side + lane] / 10.0;
    }
    out[4] = c[6 + side] / 2.0;
    for k in 0..6 {
        out[5 + k] = c[8 + 6 * side + k];
    }
    out
}

/// `encode(match, frames, history, data, prior, events=events)`. `events` attaches structure
/// counters to frames that lack them.
pub fn encode(
    m: &MatchRow,
    frames: &[Frame],
    history: &[HistoryRow],
    data: &Entities,
    prior: &RolePrior,
    events: Option<&[crate::lake::EventRow]>,
) -> ApiResult<Game> {
    let attached;
    let frames = match events {
        Some(events) if !frames.is_empty() && frames[0].structure.is_none() => {
            let mut copy = frames.to_vec();
            crate::lake::attach_structure(&mut copy, events);
            attached = copy;
            &attached[..]
        }
        _ => frames,
    };
    let p = data
        .patch_index(&m.patch)
        .ok_or_else(|| invalid(format!("KeyError: patch {}", m.patch)))?;
    let t = 1 + frames.len();
    let mut x = vec![0f32; t * 10 * F];
    let n_champs = data.champions_ids.len();
    let n_items = data.items_ids.len();
    if m.champions.len() != 10 {
        return Err(invalid("Expected ten champions"));
    }
    for (s, &c) in m.champions.iter().enumerate() {
        let i = data
            .champion_index(c)
            .filter(|&i| data.champion_available(p, i));
        let Some(i) = i else {
            return Err(invalid("Champion absent on patch"));
        };
        let value = (p * n_champs + i) as f32;
        for row in 0..t {
            x[offset(row, s, 2)] = value;
        }
    }
    for row in history {
        let v = history_vector(row, m.creation_ms)?;
        let slot = usize::try_from(row.player_slot)
            .ok()
            .filter(|&s| s < 10)
            .ok_or_else(|| invalid("IndexError"))?;
        for r in 0..t {
            for (k, &val) in v.iter().enumerate() {
                x[offset(r, slot, HISTORY + k)] = val as f32;
            }
        }
    }
    let inv: Vec<f32> = SCALE.iter().map(|s| 1.0f32 / s).collect();
    for (ti, f) in frames.iter().enumerate() {
        let r = ti + 1;
        let minute = (f.timestamp_ms as f64 / 60000.0) as f32;
        for s in 0..10 {
            x[offset(r, s, 0)] = minute;
            x[offset(r, s, 1)] = 1.0;
            for k in 0..6 {
                let raw = f.items[s][k];
                let i = data
                    .items_ids
                    .partition_point(|&v| v < raw)
                    .min(n_items - 1);
                x[offset(r, s, 3 + k)] = if data.items_ids[i] == raw && raw != 0 {
                    (p * n_items + i) as f32
                } else {
                    0.0
                };
            }
            for k in 0..PLAYER_FIELDS {
                x[offset(r, s, TOTAL_GOLD + k)] = nan_to_num(f.players[k][s] as f32) * inv[k];
            }
            for k in 0..CHAMPION_STATS.len() {
                let v = f.champion_stats[s]
                    .map(|row| if row[k].is_nan() { 0.0 } else { row[k] })
                    .unwrap_or(0.0);
                x[offset(r, s, TOTAL_GOLD + PLAYER_FIELDS + k)] =
                    nan_to_num(v as f32) * inv[PLAYER_FIELDS + k];
            }
        }
        let stamp = f.timestamp_ms as f64;
        for side in 0..2 {
            let mut team = Vec::with_capacity(LEGENDARIES - TURRET0);
            team.extend(f.turrets[side].iter().map(|&v| v as f32));
            team.extend(f.inhibitors[side].iter().map(|&v| (v / 300.0) as f32));
            team.extend(f.counts.iter().map(|c| c[side] as f32));
            team.push((f.baron_buff_s[side] / 180.0) as f32);
            team.push((f.elder_buff_s[side] / 150.0) as f32);
            for last in &f.recent {
                team.push(match last[side] {
                    Some(t) if t <= stamp => {
                        (1.0 - (stamp - t) / rift_ml_encode::derive::RECENT_MS).max(0.0) as f32
                    }
                    _ => 0.0,
                });
            }
            team.extend(
                structure_values(f.structure.as_ref(), side)
                    .iter()
                    .map(|&v| v as f32),
            );
            for s in 5 * side..5 * side + 5 {
                for (k, &v) in team.iter().enumerate() {
                    x[offset(r, s, TURRET0 + k)] = v;
                }
            }
        }
        for s in 0..10 {
            let mut total = 0f32;
            for k in 0..6 {
                total += data.legendary(x[offset(r, s, 3 + k)] as usize);
            }
            x[offset(r, s, LEGENDARIES)] = total;
        }
    }
    derive(&mut x);
    let mut game = Game {
        creation_ms: m.creation_ms,
        champions: m.champions.clone(),
        t,
        x,
    };
    assign_roles(&mut game, prior)?;
    Ok(game)
}

/// `assign_roles(game, prior)`: the most likely role permutation per team, applied to every row.
pub fn assign_roles(game: &mut Game, prior: &RolePrior) -> ApiResult<()> {
    let mut scores = [[0f32; 5]; 10];
    for (i, row) in scores.iter_mut().enumerate() {
        for (r, v) in row.iter_mut().enumerate() {
            *v = game.at(0, i, SHARES + r) * 5.0 + 0.5;
        }
    }
    for (i, &c) in game.champions.iter().enumerate() {
        if let Some(counts) = prior.counts(c, game.creation_ms)? {
            if counts.len() != 5 {
                return Err(invalid("ValueError: role prior shape"));
            }
            for r in 0..5 {
                scores[i][r] = (f64::from(scores[i][r]) * (counts[r] + 0.5)) as f32;
            }
        }
    }
    let perms = assignments();
    for start in [0usize, 5] {
        let mut logp = [[0f32; 5]; 5];
        for j in 0..5 {
            for r in 0..5 {
                logp[j][r] = f64::from(scores[start + j][r]).ln() as f32;
            }
        }
        let mut best = 0;
        let mut best_score = f32::NAN;
        for (k, perm) in perms.iter().enumerate() {
            let mut s = logp[0][perm[0]];
            for j in 1..5 {
                s += logp[j][perm[j]];
            }
            // np.argmax returns the first maximum and the first NaN.
            if k == 0 || (!best_score.is_nan() && (s > best_score || s.is_nan())) {
                best = k;
                best_score = s;
            }
        }
        let chosen = perms[best];
        for t in 0..game.t {
            for j in 0..5 {
                for r in 0..5 {
                    game.x[offset(t, start + j, ROLE_COLUMNS + r)] =
                        if chosen[j] == r { 1.0 } else { 0.0 };
                }
            }
        }
    }
    set_off_role(&mut game.x);
    Ok(())
}

/// `mask_history(x[:1], known)` for one row of ten players.
pub fn mask_history_row(row: &[f32], known: &[bool; 10]) -> Vec<f32> {
    let mut a = row.to_vec();
    for p in 0..10 {
        if !known[p] {
            for f in HISTORY..F {
                a[p * F + f] *= 0.0;
            }
        }
    }
    for start in [0usize, 5] {
        if !(start..start + 5).all(|p| known[p]) {
            for p in start..start + 5 {
                for r in 0..5 {
                    a[p * F + ROLE_COLUMNS + r] = 0.0;
                }
            }
        }
    }
    set_off_role(&mut a);
    a
}

/// `swap(x)`: roll the player axis by five, for any number of rows.
pub fn swap_rows(x: &[f32]) -> Vec<f32> {
    let mut out = vec![0f32; x.len()];
    let stride = 10 * F;
    for (row, dst) in x.chunks_exact(stride).zip(out.chunks_exact_mut(stride)) {
        dst[..5 * F].copy_from_slice(&row[5 * F..]);
        dst[5 * F..].copy_from_slice(&row[..5 * F]);
    }
    out
}

/// `tree_features(x, heads)` for rows of ten players and optional `HEADS` Transformer outputs.
pub fn tree_features(x: &[f32], heads: Option<&[f32]>) -> Vec<f32> {
    let stride = 10 * F;
    let n = x.len() / stride;
    let row_width = if heads.is_some() {
        TREE_WIDTH
    } else {
        TREE_WIDTH_BASE
    };
    let mut out = Vec::with_capacity(n * row_width);
    let width = F - TOTAL_GOLD;
    for (idx, row) in x.chunks_exact(stride).enumerate() {
        out.extend_from_slice(row);
        let mut teams = [vec![0f32; width], vec![0f32; width]];
        for (side, team) in teams.iter_mut().enumerate() {
            for p in 0..5 {
                let base = (5 * side + p) * F + TOTAL_GOLD;
                for (k, v) in team.iter_mut().enumerate() {
                    if p == 0 {
                        *v = row[base + k];
                    } else {
                        *v += row[base + k];
                    }
                }
            }
        }
        out.extend(teams[0].iter().zip(&teams[1]).map(|(a, b)| a - b));
        if let Some(all_heads) = heads {
            out.extend_from_slice(&all_heads[idx * HEADS..(idx + 1) * HEADS]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_match_python() {
        assert_eq!(index("total_gold"), TOTAL_GOLD);
        assert_eq!(index("turret0"), TURRET0);
        assert_eq!(index("has_history"), HISTORY);
        assert_eq!(index("share_TOP"), SHARES);
        assert_eq!(index("TOP"), ROLE_COLUMNS);
        assert_eq!(index("legendaries"), LEGENDARIES);
        assert_eq!(TREE_WIDTH, 1859);
        assert_eq!(scale("attackSpeed"), 100.0);
        assert_eq!(scale("total_gold"), 10000.0);
        assert_eq!(assignments()[1], [0, 1, 2, 4, 3]);
        assert_eq!(assignments()[119], [4, 3, 2, 1, 0]);
    }

    #[test]
    fn role_prior_formats() {
        let legacy: RolePrior =
            serde_json::from_str(r#"{"5": [[10, [1,0,0,0,0]], [20, [2,0,0,0,0]]]}"#).unwrap();
        assert_eq!(legacy.counts(5, 10).unwrap(), None);
        assert_eq!(legacy.counts(5, 11).unwrap().unwrap()[0], 1.0);
        assert_eq!(legacy.counts(5, 21).unwrap().unwrap()[0], 2.0);
        let daily: RolePrior = serde_json::from_str(
            r#"{"format": "role-prior-utc-day-v1", "bucket_ms": 86400000, "roles": ["TOP","JUNGLE","MIDDLE","BOTTOM","UTILITY"], "champions": {"5": {"days": [1, 3], "counts": [[1,0,0,0,0],[3,0,0,0,0]]}}}"#,
        )
        .unwrap();
        assert_eq!(daily.counts(5, 86_400_000).unwrap(), None);
        assert_eq!(daily.counts(5, 2 * 86_400_000).unwrap().unwrap()[0], 1.0);
        assert_eq!(daily.counts(5, 4 * 86_400_000).unwrap().unwrap()[0], 3.0);
        let bad: RolePrior =
            serde_json::from_str(r#"{"format": "v9", "roles": [], "champions": {}}"#).unwrap();
        assert!(bad.counts(5, 1).is_err());
    }

    #[test]
    fn malformed_daily_champions_are_unsupported_not_empty() {
        let roles = r#"["TOP","JUNGLE","MIDDLE","BOTTOM","UTILITY"]"#;
        // A bad entry mid-object, with keys after it: the stream must stay in sync and the
        // prior must refuse to answer rather than report "no prior" for every champion.
        for champions in [
            r#"{"5": {"days": [1], "counts": [[1,0,0,0,0]]}, "6": {"days": "x", "counts": []}}"#,
            r#"{"5": {"days": [1]}}"#,
            r#"[1, 2, 3]"#,
            r#"null"#,
        ] {
            for text in [
                format!(
                    r#"{{"format": "{DAILY_FORMAT}", "bucket_ms": 86400000, "roles": {roles}, "champions": {champions}}}"#
                ),
                format!(
                    r#"{{"champions": {champions}, "format": "{DAILY_FORMAT}", "roles": {roles}, "bucket_ms": 86400000}}"#
                ),
            ] {
                let prior: RolePrior =
                    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{text}: {e}"));
                assert!(matches!(prior, RolePrior::Unsupported), "{text}");
                assert!(prior.counts(5, 2 * 86_400_000).is_err(), "{text}");
            }
        }
        let bad_roles: RolePrior = serde_json::from_str(&format!(
            r#"{{"format": "{DAILY_FORMAT}", "bucket_ms": 1, "roles": "TOP", "champions": {{}}}}"#
        ))
        .unwrap();
        assert!(matches!(bad_roles, RolePrior::Unsupported));
        let legacy_bad_series: RolePrior = serde_json::from_str(
            r#"{"5": [[10, [1,0,0,0,0]]], "6": {"x": 1}, "7": [[1, [0,0,0,0,1]]]}"#,
        )
        .unwrap();
        assert!(matches!(legacy_bad_series, RolePrior::Unsupported));
    }
}
