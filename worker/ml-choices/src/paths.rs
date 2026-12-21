//! Native Rust port of `serve.path_rank` + `build_paths.compare_alternatives`.
//!
//! `rift-ml-choices --rank-paths --out JSON [--threads N] FILE [FILE ...]`
//!
//! Reads legendary rows directly from Parquet (without `history`), groups by
//! `(patch, role, champion)`, and runs all path comparisons in parallel via Rayon.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use arrow::array::ListArray;
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use rayon::prelude::*;
use serde_json::{Map, Value, json};

use crate::pcg::grouped_folds_sorted_keys;
use crate::solve::{effective_n, expit, logistic_newton_warm, variance_by_code};

const Z90: f64 = 1.6448536269514722;
const TOSS_UP_MAX_BOUND: f64 = 0.03;
const CAP: f64 = 10.0;
const CTRL_LEN: usize = 19;

struct LegRow {
    match_code: u32,
    player_code: u32,
    item: i64,
    ts: i64,
    win: i64,
    z0: f64,
    controls: [f64; CTRL_LEN],
}

struct BuildPathObs {
    match_code: u32,
    player_code: u32,
    items: Vec<i64>,
    win: f64,
    slot_z0: Vec<f64>,
    states: Vec<[f64; CTRL_LEN]>,
}

struct PathEffect {
    delta: f64,
    se: f64,
    n: f64,
    share: f64,
    overlap: f64,
    imbalance: f64,
}

fn supported_fork(share: f64, overlap: f64, imbalance: f64) -> bool {
    share >= 0.05 && overlap >= 0.25 && imbalance <= 0.15
}

fn tier(delta: f64, se: f64, n: f64, share: f64, overlap: f64, imbalance: f64) -> &'static str {
    if !se.is_finite() || se <= 0.0 {
        return "Descriptive";
    }
    if delta > Z90 * se {
        if n >= 150.0 && share >= 0.08 && overlap >= 0.35 && imbalance <= 0.10 {
            return "Strong";
        }
        if n >= 40.0 && supported_fork(share, overlap, imbalance) {
            return "Lean";
        }
        return "Descriptive";
    }
    if n >= 40.0
        && supported_fork(share, overlap, imbalance)
        && delta.abs() + Z90 * se <= TOSS_UP_MAX_BOUND
    {
        return "Toss-up";
    }
    "Descriptive"
}

fn summary(
    ref_path: &[i64],
    best: &[i64],
    d: f64,
    se: Option<f64>,
    n: f64,
    confidence: &str,
) -> Value {
    json!({
        "mostPlayed": ref_path,
        "modelBest": best,
        "deltaWRpp": se.map(|_| 100.0 * d),
        "ci90pp": se.map(|s| vec![100.0 * (d - Z90 * s), 100.0 * (d + Z90 * s)]),
        "directN": n,
        "transferredN": 0,
        "analogs": [],
        "confidence": confidence,
        "changedChoices": [],
    })
}

fn first_differing_slot(a: &[i64], b: &[i64]) -> usize {
    for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
        if x != y {
            return i;
        }
    }
    a.len().min(b.len())
}

fn retained_bound(
    path: &[i64],
    fork: usize,
    endings: &HashMap<Vec<i64>, usize>,
    prefixes: &HashMap<Vec<i64>, usize>,
) -> usize {
    let p_cnt = prefixes.get(path).copied().unwrap_or(0);
    if fork == path.len() {
        return p_cnt - endings.get(path).copied().unwrap_or(0);
    }
    let mut sum = p_cnt;
    for i in (fork + 1)..path.len() {
        sum += endings.get(&path[..i]).copied().unwrap_or(0);
    }
    sum
}

/// Brent's root-finding algorithm matching `scipy.optimize.brentq` on a monotone bracket `[a, b]`.
fn brentq(mut f: impl FnMut(f64) -> f64, mut a: f64, mut b: f64) -> Option<f64> {
    let mut fa = f(a);
    let mut fb = f(b);
    if !fa.is_finite() || !fb.is_finite() {
        return None;
    }
    if fa == 0.0 {
        return Some(a);
    }
    if fb == 0.0 {
        return Some(b);
    }
    if (fa > 0.0) == (fb > 0.0) {
        return None;
    }
    let mut c = a;
    let mut fc = fa;
    let mut d = b - a;
    let mut e = d;
    let xtol = 2e-12;
    let rtol = 4.0 * f64::EPSILON;
    for _ in 0..100 {
        if (fb > 0.0 && fc > 0.0) || (fb < 0.0 && fc < 0.0) {
            c = a;
            fc = fa;
            d = b - a;
            e = d;
        }
        if fc.abs() < fb.abs() {
            a = b;
            b = c;
            c = a;
            fa = fb;
            fb = fc;
            fc = fa;
        }
        let tol1 = 2.0 * rtol * b.abs() + 0.5 * xtol;
        let xm = 0.5 * (c - b);
        if xm.abs() <= tol1 || fb == 0.0 {
            return Some(b);
        }
        if e.abs() >= tol1 && fa.abs() > fb.abs() {
            let s = fb / fa;
            let (mut p, mut q) = if (a - c).abs() == 0.0 {
                (2.0 * xm * s, 1.0 - s)
            } else {
                let q0 = fa / fc;
                let r = fb / fc;
                (
                    s * (2.0 * xm * q0 * (q0 - r) - (b - a) * (r - 1.0)),
                    (q0 - 1.0) * (r - 1.0) * (s - 1.0),
                )
            };
            if p > 0.0 {
                q = -q;
            }
            p = p.abs();
            let min1 = 3.0 * xm * q - (tol1 * q).abs();
            let min2 = (e * q).abs();
            if 2.0 * p < min1.min(min2) {
                e = d;
                d = p / q;
            } else {
                d = xm;
                e = d;
            }
        } else {
            d = xm;
            e = d;
        }
        a = b;
        fa = fb;
        if d.abs() > tol1 {
            b += d;
        } else {
            b += if xm >= 0.0 { tol1 } else { -tol1 };
        }
        fb = f(b);
    }
    Some(b)
}

fn probabilities(
    rows: &[&BuildPathObs],
    slot: usize,
    item: i64,
    folds: &[i32],
) -> Option<(Vec<bool>, Vec<f64>)> {
    let n = rows.len();
    let p = 1 + CTRL_LEN;
    let q = p + 1;
    let mut x = vec![0.0f64; n * p];
    let mut y = vec![0.0f64; n];
    let mut sel = vec![false; n];
    for (i, r) in rows.iter().enumerate() {
        x[i * p] = r.slot_z0[slot];
        x[i * p + 1..i * p + p].copy_from_slice(&r.states[slot]);
        let hit = r.items[slot] == item;
        sel[i] = hit;
        y[i] = if hit { 1.0 } else { 0.0 };
    }
    let ones = vec![1.0f64; n];
    let mut unique_folds: Vec<i32> = folds.to_vec();
    unique_folds.sort_unstable();
    unique_folds.dedup();
    let mut prob = vec![0.0f64; n];
    let mut warm: Option<(Vec<f64>, Option<Vec<f64>>)> = None;
    for f in unique_folds {
        let mut train = Vec::with_capacity(n);
        let mut test = Vec::new();
        for (i, &fi) in folds.iter().enumerate() {
            if fi == f {
                test.push(i);
            } else {
                train.push(i);
            }
        }
        if train.is_empty() {
            return None;
        }
        let y_sum: f64 = train.iter().map(|&i| y[i]).sum();
        if y_sum == 0.0 || y_sum == train.len() as f64 {
            let v = (y_sum + 1.0) / (train.len() as f64 + 2.0);
            for &i in &test {
                prob[i] = v.clamp(0.05, 0.95);
            }
            continue;
        }
        let m_tr = train.len() as f64;
        let mut mean = vec![0.0f64; p];
        for &i in &train {
            let row = &x[i * p..(i + 1) * p];
            for j in 0..p {
                mean[j] += row[j];
            }
        }
        for m in &mut mean {
            *m /= m_tr;
        }
        let mut var = vec![0.0f64; p];
        for &i in &train {
            let row = &x[i * p..(i + 1) * p];
            for j in 0..p {
                let d = row[j] - mean[j];
                var[j] += d * d;
            }
        }
        let mut inv_sd = vec![1.0f64; p];
        for j in 0..p {
            let sd = (var[j] / m_tr).sqrt();
            if sd > 1e-8 {
                inv_sd[j] = 1.0 / sd;
            }
        }
        let mut z = vec![0.0f64; n * q];
        for i in 0..n {
            let xr = &x[i * p..(i + 1) * p];
            let zr = &mut z[i * q..(i + 1) * q];
            zr[0] = 1.0;
            for j in 0..p {
                zr[1 + j] = (xr[j] - mean[j]) * inv_sd[j];
            }
        }
        let (wb, wl) = match warm {
            Some((ref b, ref l)) => (Some(b.as_slice()), l.as_deref()),
            None => (None, None),
        };
        let (beta, chol, _, _) =
            logistic_newton_warm(&z, q, &train, &y, None, &ones, wb, wl, false).or_else(|| {
                logistic_newton_warm(&z, q, &train, &y, None, &ones, None, None, false)
            })?;
        if warm.is_none() {
            warm = Some((beta.clone(), chol));
        }
        for &i in &test {
            let row = &z[i * q..(i + 1) * q];
            let mut dot = 0.0f64;
            for j in 0..q {
                dot += row[j] * beta[j];
            }
            prob[i] = expit(dot).clamp(0.05, 0.95);
        }
    }
    Some((sel, prob))
}

fn factorize_sorted_u32(keys: &[u32]) -> (usize, Vec<u32>) {
    let mut uniq: Vec<u32> = keys.to_vec();
    uniq.sort_unstable();
    uniq.dedup();
    let idx_map: HashMap<u32, u32> = uniq
        .iter()
        .enumerate()
        .map(|(i, &k)| (k, i as u32))
        .collect();
    let codes = keys.iter().map(|&k| idx_map[&k]).collect();
    (uniq.len(), codes)
}

fn factorize_unordered_u32(keys: &[u32]) -> (usize, Vec<u32>) {
    let mut map: HashMap<u32, u32> = HashMap::new();
    let mut out = Vec::with_capacity(keys.len());
    for &k in keys {
        let next = map.len() as u32;
        let code = *map.entry(k).or_insert(next);
        out.push(code);
    }
    (map.len(), out)
}

fn path_rank_group(mut rows: Vec<LegRow>, match_rank: &[u32]) -> Option<Value> {
    // Group by (match_code, player_code) in encounter order, sort each game's purchases by ts.
    let mut order: Vec<(u32, u32)> = Vec::new();
    let mut by_game: HashMap<(u32, u32), Vec<LegRow>> = HashMap::new();
    for r in rows.drain(..) {
        let key = (r.match_code, r.player_code);
        if !by_game.contains_key(&key) {
            order.push(key);
        }
        by_game.entry(key).or_default().push(r);
    }
    let mut paths: Vec<BuildPathObs> = Vec::with_capacity(order.len());
    for key in order {
        let mut game = by_game.remove(&key).unwrap();
        game.sort_by_key(|r| r.ts);
        let win = game[0].win as f64;
        let items = game.iter().map(|r| r.item).collect();
        let slot_z0 = game.iter().map(|r| r.z0).collect();
        let states = game.iter().map(|r| r.controls).collect();
        paths.push(BuildPathObs {
            match_code: key.0,
            player_code: key.1,
            items,
            win,
            slot_z0,
            states,
        });
    }

    let mut endings: HashMap<Vec<i64>, usize> = HashMap::new();
    let mut endings_order: Vec<Vec<i64>> = Vec::new();
    for r in &paths {
        let e = endings.entry(r.items.clone()).or_insert_with(|| {
            endings_order.push(r.items.clone());
            0
        });
        *e += 1;
    }
    let completed: Vec<Vec<i64>> = endings_order.into_iter().filter(|p| p.len() >= 2).collect();
    if completed.is_empty() {
        return None;
    }
    // Python max(completed, key=endings.get) returns first element with max count.
    let mut ref_path = completed[0].clone();
    let mut ref_cnt = endings[&ref_path];
    for p in &completed[1..] {
        let c = endings[p];
        if c > ref_cnt {
            ref_cnt = c;
            ref_path = p.clone();
        }
    }
    let distinct_players: HashSet<u32> = paths.iter().map(|r| r.player_code).collect();
    if distinct_players.len() < 40 {
        return Some(summary(&ref_path, &ref_path, 0.0, None, 0.0, "Descriptive"));
    }

    let mut prefix_counts: HashMap<Vec<i64>, usize> = HashMap::new();
    let mut prefix_players: HashMap<Vec<i64>, HashSet<u32>> = HashMap::new();
    for r in &paths {
        for k in 1..=r.items.len() {
            let pref = r.items[..k].to_vec();
            *prefix_counts.entry(pref.clone()).or_insert(0) += 1;
            prefix_players
                .entry(pref)
                .or_default()
                .insert(r.player_code);
        }
    }

    let mut candidates: Vec<Vec<i64>> = Vec::new();
    for p in &completed {
        if p == &ref_path {
            continue;
        }
        let fork = first_differing_slot(p, &ref_path);
        let fork_pref = if fork == p.len() {
            p.as_slice()
        } else {
            &p[..=fork]
        };
        if prefix_players.get(fork_pref).map_or(0, HashSet::len) >= 40
            && prefix_counts.get(p).copied().unwrap_or(0) >= 4
        {
            candidates.push(p.clone());
        }
    }

    // Group candidates by (path[:fork+1], ref[:fork+1]) in encounter order.
    type ForkKey = (Vec<i64>, Vec<i64>);
    let mut group_order: Vec<ForkKey> = Vec::new();
    let mut groups: HashMap<ForkKey, Vec<Vec<i64>>> = HashMap::new();
    for path in candidates {
        let fork = first_differing_slot(&path, &ref_path);
        if retained_bound(&path, fork, &endings, &prefix_counts) < 40
            || retained_bound(&ref_path, fork, &endings, &prefix_counts) < 40
        {
            continue;
        }
        let a_end = (fork + 1).min(path.len());
        let b_end = (fork + 1).min(ref_path.len());
        let fk = (path[..a_end].to_vec(), ref_path[..b_end].to_vec());
        if !groups.contains_key(&fk) {
            group_order.push(fk.clone());
        }
        groups.entry(fk).or_default().push(path);
    }

    let mut scores: Vec<(f64, Vec<i64>, f64, f64, &'static str)> = Vec::new();
    let mut toss_ups: Vec<(f64, f64, f64, f64)> = Vec::new();

    for fk in group_order {
        let group_paths = &groups[&fk];
        let a0 = &group_paths[0];
        let fork = first_differing_slot(a0, &ref_path);
        let prefix = fork == a0.len().min(ref_path.len());
        let cohort: Vec<&BuildPathObs> = paths
            .iter()
            .filter(|r| {
                r.items.len() > fork
                    && r.items[..fork] == a0[..fork]
                    && (prefix || r.items[fork] == a0[fork] || r.items[fork] == ref_path[fork])
            })
            .collect();
        if cohort.is_empty() {
            continue;
        }
        let m_ranks: Vec<u32> = cohort
            .iter()
            .map(|r| match_rank[r.match_code as usize])
            .collect();
        let p_raw: Vec<u32> = cohort.iter().map(|r| r.player_code).collect();
        let (n_m, m_codes) = factorize_sorted_u32(&m_ranks);
        let Some(folds) = grouped_folds_sorted_keys(n_m, &m_codes, 5) else {
            continue;
        };
        let (n_p, p_codes) = factorize_unordered_u32(&p_raw);
        let mut pair_map: HashMap<(u32, u32), u32> = HashMap::new();
        let mut pair_codes = Vec::with_capacity(cohort.len());
        for (&mc, &pc) in m_codes.iter().zip(p_codes.iter()) {
            let next = pair_map.len() as u32;
            pair_codes.push(*pair_map.entry((mc, pc)).or_insert(next));
        }
        let n_pairs = pair_map.len();

        let residual: Vec<f64> = cohort
            .iter()
            .map(|r| r.win - expit(r.slot_z0[fork]))
            .collect();
        let constrained = if a0.len() == fork { &ref_path } else { a0 };
        let Some((selected, p_vec)) = probabilities(&cohort, fork, constrained[fork], &folds)
        else {
            continue;
        };
        if !selected.iter().any(|&s| s) {
            continue;
        }
        let n = cohort.len();
        let (fw0, fw1): (Vec<f64>, Vec<f64>) = if prefix {
            (
                selected
                    .iter()
                    .zip(p_vec.iter())
                    .map(|(&s, &p)| if s { 1.0 / p } else { 0.0 })
                    .collect(),
                vec![1.0; n],
            )
        } else {
            (
                selected
                    .iter()
                    .zip(p_vec.iter())
                    .map(|(&s, &p)| if s { 1.0 - p } else { 0.0 })
                    .collect(),
                selected
                    .iter()
                    .zip(p_vec.iter())
                    .map(|(&s, &p)| if !s { p } else { 0.0 })
                    .collect(),
            )
        };
        if !fw0.iter().any(|&w| w != 0.0) || !fw1.iter().any(|&w| w != 0.0) {
            continue;
        }
        let p_dim = 1 + CTRL_LEN;
        let fw0_sum: f64 = fw0.iter().sum();
        let fw1_sum: f64 = fw1.iter().sum();
        let mut imbalance = 0.0f64;
        for col in 0..p_dim {
            let mut m0 = 0.0f64;
            let mut m1 = 0.0f64;
            let mut mean = 0.0f64;
            for i in 0..n {
                let v = if col == 0 {
                    cohort[i].slot_z0[fork]
                } else {
                    cohort[i].states[fork][col - 1]
                };
                m0 += fw0[i] * v;
                m1 += fw1[i] * v;
                mean += v;
            }
            m0 /= fw0_sum;
            m1 /= fw1_sum;
            mean /= n as f64;
            let mut var = 0.0f64;
            for row in &cohort {
                let v = if col == 0 {
                    row.slot_z0[fork]
                } else {
                    row.states[fork][col - 1]
                };
                let d = v - mean;
                var += d * d;
            }
            let sd = (var / n as f64).sqrt().max(1e-8);
            let smd = (m0 - m1).abs() / sd;
            if smd > imbalance {
                imbalance = smd;
            }
        }
        let sel_mean = selected.iter().filter(|&&s| s).count() as f64 / n as f64;
        let share = sel_mean.min(1.0 - sel_mean);
        let overlap = 4.0 * p_vec.iter().map(|&p| p * (1.0 - p)).sum::<f64>() / n as f64;
        if !supported_fork(share, overlap, imbalance) {
            continue;
        }

        let mut weights_by_prefix: HashMap<Vec<i64>, Vec<f64>> = HashMap::new();
        let mut eval_path = |path: &[i64]| -> Option<(f64, Vec<f64>, Vec<f64>)> {
            let mut w = if !prefix {
                if path == ref_path.as_slice() {
                    fw1.clone()
                } else {
                    fw0.clone()
                }
            } else {
                vec![1.0; n]
            };
            let start_j = if prefix { fork } else { fork + 1 };
            for j in start_j..path.len() {
                let pkey = path[..=j].to_vec();
                if let Some(cached) = weights_by_prefix.get(&pkey) {
                    w = cached.clone();
                    continue;
                }
                let risk: Vec<usize> = (0..n)
                    .filter(|&i| w[i] != 0.0 && cohort[i].items.len() > j)
                    .collect();
                if risk.is_empty() {
                    break;
                }
                let mass: f64 = risk.iter().map(|&i| w[i]).sum();
                let hits = risk
                    .iter()
                    .filter(|&&i| cohort[i].items[j] == path[j])
                    .count();
                if (hits as f64) * CAP < mass {
                    return None;
                }
                let (follow, prob_r) = if j == fork {
                    (selected.clone(), p_vec.clone())
                } else {
                    let at_risk: Vec<&BuildPathObs> = risk.iter().map(|&i| cohort[i]).collect();
                    let r_folds: Vec<i32> = risk.iter().map(|&i| folds[i]).collect();
                    probabilities(&at_risk, j, path[j], &r_folds)?
                };
                let mut raw = Vec::with_capacity(risk.len());
                let mut pos_raw = Vec::with_capacity(hits);
                let mut min_pos = f64::INFINITY;
                for (idx_k, &i) in risk.iter().enumerate() {
                    let r_val = if follow[idx_k] {
                        let v = w[i] / prob_r[idx_k];
                        if v < min_pos {
                            min_pos = v;
                        }
                        if v > 0.0 {
                            pos_raw.push(v);
                        }
                        v
                    } else {
                        0.0
                    };
                    raw.push(r_val);
                }
                if !min_pos.is_finite() || min_pos <= 0.0 {
                    return None;
                }
                let scale = brentq(
                    |s| pos_raw.iter().map(|&rv| (s * rv).min(CAP)).sum::<f64>() - mass,
                    0.0,
                    2.0 * CAP / min_pos,
                )?;
                let mut next_w = w.clone();
                for (&i, &rv) in risk.iter().zip(raw.iter()) {
                    next_w[i] = (scale * rv).min(CAP);
                }
                w = next_w;
                if weights_by_prefix.len() >= 4096 {
                    weights_by_prefix.clear();
                }
                weights_by_prefix.insert(pkey, w.clone());
            }
            let w_sum: f64 = w.iter().sum();
            if w_sum == 0.0 {
                return None;
            }
            let ev: f64 = w
                .iter()
                .zip(residual.iter())
                .map(|(&wi, &ri)| wi * ri)
                .sum::<f64>()
                / w_sum;
            let phi: Vec<f64> = w
                .iter()
                .zip(residual.iter())
                .map(|(&wi, &ri)| wi * (ri - ev) / w_sum)
                .collect();
            Some((ev, phi, w))
        };

        let mut right_cache: Option<(f64, Vec<f64>, Vec<f64>)> = None;
        for path in group_paths {
            let Some(left) = eval_path(path) else {
                continue;
            };
            if right_cache.is_none() {
                right_cache = eval_path(&ref_path);
            }
            let Some(ref right) = right_cache else {
                break;
            };
            let diff_phi: Vec<f64> = left
                .1
                .iter()
                .zip(right.1.iter())
                .map(|(&a, &b)| a - b)
                .collect();
            let va = variance_by_code(&diff_phi, &m_codes, n_m);
            let vb = variance_by_code(&diff_phi, &p_codes, n_p);
            let vc = variance_by_code(&diff_phi, &pair_codes, n_pairs);
            let v_tot = va + vb - vc;
            let se = (if v_tot < 0.0 { va.max(vb) } else { v_tot }).sqrt();
            let n_eff =
                effective_n(&left.2, &p_codes, n_p).min(effective_n(&right.2, &p_codes, n_p));
            let fit = PathEffect {
                delta: left.0 - right.0,
                se,
                n: n_eff,
                share,
                overlap,
                imbalance,
            };
            let conf = tier(
                fit.delta,
                fit.se,
                fit.n,
                fit.share,
                fit.overlap,
                fit.imbalance,
            );
            if conf == "Strong" || conf == "Lean" {
                scores.push((fit.delta, path.clone(), fit.se, fit.n, conf));
            } else if conf == "Toss-up" {
                toss_ups.push((fit.n, fit.delta, fit.se, fit.n));
            }
        }
    }

    let best = scores
        .into_iter()
        .max_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    match best {
        Some((delta, path, se, n, conf)) if delta > 0.0 => {
            Some(summary(&ref_path, &path, delta, Some(se), n, conf))
        }
        _ => {
            if let Some((_, delta, se, n)) = toss_ups
                .into_iter()
                .max_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)))
            {
                Some(summary(&ref_path, &ref_path, delta, Some(se), n, "Toss-up"))
            } else {
                Some(summary(&ref_path, &ref_path, 0.0, None, 0.0, "Descriptive"))
            }
        }
    }
}

#[derive(Default)]
struct StringInterner {
    map: HashMap<String, u32>,
    strings: Vec<String>,
}

impl StringInterner {
    fn intern(&mut self, s: &str) -> u32 {
        if let Some(&id) = self.map.get(s) {
            return id;
        }
        let id = self.strings.len() as u32;
        let owned = s.to_owned();
        self.strings.push(owned.clone());
        self.map.insert(owned, id);
        id
    }

    fn intern_owned(&mut self, s: String) -> u32 {
        if let Some(&id) = self.map.get(s.as_str()) {
            return id;
        }
        let id = self.strings.len() as u32;
        self.strings.push(s.clone());
        self.map.insert(s, id);
        id
    }
}

struct DecodedFile {
    matches: Vec<String>,
    players: Vec<String>,
    builds: HashMap<(String, String, i64), Vec<LegRow>>,
}

fn read_legendary_file(path: &Path) -> Result<DecodedFile> {
    let needed = [
        "match",
        "player",
        "champion",
        "role",
        "patch",
        "win",
        "kind",
        "action",
        "ts",
        "available_gold",
        "inventory_gold",
        "component_gold",
        "inventory",
        "kills",
        "plates",
        "monsters",
        "lead",
        "damage",
        "enemy",
        "ally",
        "z0",
        "skill",
    ];
    let mut match_interner = StringInterner::default();
    let mut player_interner = StringInterner::default();
    let mut builds: HashMap<(String, String, i64), Vec<LegRow>> = HashMap::new();

    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file)?;
    let arrow_schema = builder.schema().clone();
    let parquet_schema = builder.parquet_schema().clone();
    let indices: Vec<usize> = needed
        .iter()
        .map(|name| arrow_schema.index_of(name))
        .collect::<std::result::Result<_, _>>()?;
    let mask = ProjectionMask::roots(&parquet_schema, indices);
    let reader = builder
        .with_projection(mask)
        .with_batch_size(65536)
        .build()?;
    for batch in reader {
        let batch = batch?;
        let n = batch.num_rows();
        let col_str = |name: &str| -> Result<&arrow::array::StringArray> {
            batch
                .column_by_name(name)
                .with_context(|| format!("missing column '{name}'"))?
                .as_any()
                .downcast_ref::<arrow::array::StringArray>()
                .with_context(|| format!("column '{name}' is not Utf8"))
        };
        let col_i64 = |name: &str| -> Result<&arrow::array::Int64Array> {
            batch
                .column_by_name(name)
                .with_context(|| format!("missing column '{name}'"))?
                .as_any()
                .downcast_ref::<arrow::array::Int64Array>()
                .with_context(|| format!("column '{name}' is not Int64"))
        };
        let col_f64 = |name: &str| -> Result<&arrow::array::Float64Array> {
            batch
                .column_by_name(name)
                .with_context(|| format!("missing column '{name}'"))?
                .as_any()
                .downcast_ref::<arrow::array::Float64Array>()
                .with_context(|| format!("column '{name}' is not Float64"))
        };
        let col_list = |name: &str| -> Result<&ListArray> {
            batch
                .column_by_name(name)
                .with_context(|| format!("missing column '{name}'"))?
                .as_any()
                .downcast_ref::<ListArray>()
                .with_context(|| format!("column '{name}' is not List"))
        };
        let c_match = col_str("match")?;
        let c_player = col_str("player")?;
        let c_champ = col_i64("champion")?;
        let c_role = col_str("role")?;
        let c_patch = col_str("patch")?;
        let c_win = col_i64("win")?;
        let c_kind = col_str("kind")?;
        let c_action = col_list("action")?;
        let action_vals = c_action
            .values()
            .as_any()
            .downcast_ref::<arrow::array::Int64Array>()
            .context("column 'action' values are not Int64")?;
        let action_offs = c_action.value_offsets();
        let c_ts = col_i64("ts")?;
        let c_ag = col_i64("available_gold")?;
        let c_ig = col_i64("inventory_gold")?;
        let c_cg = col_i64("component_gold")?;
        let c_inv = col_list("inventory")?;
        let inv_offs = c_inv.value_offsets();
        let c_kills = col_i64("kills")?;
        let c_plates = col_i64("plates")?;
        let c_monsters = col_i64("monsters")?;
        let c_lead = col_i64("lead")?;
        let c_damage = col_str("damage")?;
        let c_enemy = col_list("enemy")?;
        let enemy_vals = c_enemy
            .values()
            .as_any()
            .downcast_ref::<arrow::array::Float64Array>()
            .context("column 'enemy' values are not Float64")?;
        let enemy_offs = c_enemy.value_offsets();
        let c_ally = col_list("ally")?;
        let ally_vals = c_ally
            .values()
            .as_any()
            .downcast_ref::<arrow::array::Float64Array>()
            .context("column 'ally' values are not Float64")?;
        let ally_offs = c_ally.value_offsets();
        let c_z0 = col_f64("z0")?;
        let c_skill = col_f64("skill")?;

        for i in 0..n {
            if c_kind.value(i) != "legendary" {
                continue;
            }
            let a0 = action_offs[i] as usize;
            let a1 = action_offs[i + 1] as usize;
            if a0 >= a1 {
                continue;
            }
            let item = action_vals.value(a0);
            let e0 = enemy_offs[i] as usize;
            let e1 = enemy_offs[i + 1] as usize;
            let al0 = ally_offs[i] as usize;
            let al1 = ally_offs[i + 1] as usize;
            if e1 - e0 < 3 || al1 - al0 < 3 {
                anyhow::bail!("row {i}: enemy/ally list length < 3");
            }
            let dmg = c_damage.value(i);
            let ts = c_ts.value(i);
            let z0 = c_z0.value(i);
            let controls = [
                ts as f64 / 60000.0,
                c_ag.value(i) as f64,
                c_ig.value(i) as f64,
                c_cg.value(i) as f64,
                c_lead.value(i) as f64,
                c_kills.value(i) as f64,
                c_plates.value(i) as f64,
                c_monsters.value(i) as f64,
                c_skill.value(i),
                z0,
                enemy_vals.value(e0),
                enemy_vals.value(e0 + 1),
                enemy_vals.value(e0 + 2),
                ally_vals.value(al0),
                ally_vals.value(al0 + 1),
                ally_vals.value(al0 + 2),
                if dmg == "magic" { 1.0 } else { 0.0 },
                if dmg == "physical" { 1.0 } else { 0.0 },
                (inv_offs[i + 1] - inv_offs[i]) as f64,
            ];
            let match_code = match_interner.intern(c_match.value(i));
            let player_code = player_interner.intern(c_player.value(i));
            let key = (
                c_patch.value(i).to_owned(),
                c_role.value(i).to_owned(),
                c_champ.value(i),
            );
            builds.entry(key).or_default().push(LegRow {
                match_code,
                player_code,
                item,
                ts,
                win: c_win.value(i),
                z0,
                controls,
            });
        }
    }
    Ok(DecodedFile {
        matches: match_interner.strings,
        players: player_interner.strings,
        builds,
    })
}

pub fn run_rank_paths(files: &[PathBuf], out: &PathBuf, threads: usize) -> Result<()> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()?;
    let decoded: Vec<DecodedFile> = pool.install(|| {
        files
            .par_iter()
            .map(|p| read_legendary_file(p))
            .collect::<Result<Vec<_>>>()
    })?;

    // Merge decoded files in exact input order so encounter order is identical to sequential reading.
    let mut global_matches = StringInterner::default();
    let mut global_players = StringInterner::default();
    let mut builds: HashMap<(String, String, i64), Vec<LegRow>> = HashMap::new();
    for file in decoded {
        let m_remap: Vec<u32> = file
            .matches
            .into_iter()
            .map(|s| global_matches.intern_owned(s))
            .collect();
        let p_remap: Vec<u32> = file
            .players
            .into_iter()
            .map(|s| global_players.intern_owned(s))
            .collect();
        for (key, mut rows) in file.builds {
            for r in &mut rows {
                r.match_code = m_remap[r.match_code as usize];
                r.player_code = p_remap[r.player_code as usize];
            }
            builds.entry(key).or_default().extend(rows);
        }
    }
    // Precompute global lexicographical rank for match_id so factorize_sorted_u32 is exact.
    let n_matches = global_matches.strings.len();
    let mut match_order: Vec<usize> = (0..n_matches).collect();
    match_order
        .sort_unstable_by(|&a, &b| global_matches.strings[a].cmp(&global_matches.strings[b]));
    let mut match_rank = vec![0u32; n_matches];
    for (rank, &orig) in match_order.iter().enumerate() {
        match_rank[orig] = rank as u32;
    }
    drop(global_matches);
    drop(global_players);

    let mut items: Vec<((String, String, i64), Vec<LegRow>)> = builds.into_iter().collect();
    items.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    let results: Vec<((String, String, i64), Option<Value>)> = pool.install(|| {
        items
            .into_par_iter()
            .map(|(k, rows)| (k, path_rank_group(rows, &match_rank)))
            .collect()
    });

    let mut cells: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for ((patch, role, champ), res) in results {
        if let Some(val) = res {
            let group_key = format!("{patch}/{role}/path/0");
            cells
                .entry(group_key)
                .or_default()
                .insert(champ.to_string(), val);
        }
    }
    let json_bytes = serde_json::to_vec(&cells)?;
    std::fs::write(out, json_bytes)?;
    Ok(())
}
