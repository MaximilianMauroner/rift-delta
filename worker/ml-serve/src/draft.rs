//! C4 `draft.model.Value`, `draft.recommend.recommend` and the `draft` route with personalization
//! and the post-lock C3 setup. NumPy's PCG64 stream is reproduced draw for draw.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Map, json};

use crate::app::App;
use crate::catalog::Kit;
use crate::error::{ApiError, ApiResult, invalid};
use crate::lake::ROLES;
use crate::numeric::{Generator, choice_cdf, mean, pairwise};
use crate::py::{self, float};

const ORDER: [&str; 10] = [
    "blue", "red", "red", "blue", "blue", "red", "red", "blue", "blue", "red",
];
const WIDTH: usize = 17;
const SHRINKAGE_GAMES: f64 = 500.0;
const MIN_ROLE_GAMES: i64 = 50;
const MIN_ROLE_SHARE_DENOM: i64 = 200; // 0.5% of observed games in the role
const PERSONAL_PRIOR_GAMES: f64 = 20.0;
const PERSONAL_PERF_CAP_PP: f64 = 8.0;
const PERSONAL_COMFORT_MAX_PP: f64 = 2.0;
const PERSONAL_COMFORT_HALF: f64 = 10.0;
const PERSONAL_RECENCY_HALF_DAYS: f64 = 30.0;

pub struct Policy {
    pub ids: Vec<i64>,
    pub index: HashMap<i64, usize>,
    /// `searchsorted` hits for the champion ids `0..n_kits`, which every board stays within.
    slots: Vec<Option<u32>>,
    pub counts: Vec<[f64; 5]>,
    pub replies: Vec<Vec<f64>>,
}

pub struct Value {
    kind: Kind,
    kits: Vec<f32>,
    kit_width: usize,
    roles: Vec<usize>,
    pub n_kits: usize,
    pub policy: Policy,
}

enum Kind {
    /// v0.1 `LegacyValue`: `ids(c)[role] + project(kits[c]) * role_weights[role]` per champion
    /// and role.
    Legacy {
        embedding: Vec<[[f32; WIDTH]; 5]>,
        scale: f32,
    },
    /// v0.2 kit-factorized `Value` with the `_build_eval_tables()` lookups precomputed.
    Factorized(Box<Factorized>),
}

/// `Value._build_eval_tables()` evaluated once at load: `(n, 5, rank)` factor tables with the
/// unrevealed champion zeroed, the profile rows and the symmetrized and skewed forms.
struct Factorized {
    rank: usize,
    width: usize,
    table: Vec<f64>,
    ally: Vec<f64>,
    counter: Vec<f64>,
    lane: Vec<f64>,
    profile: Vec<f64>,
    ally_form: Vec<f64>,
    counter_form: Vec<f64>,
    lane_form: Vec<f64>,
    profile_team: Vec<f64>,
    profile_cross: Vec<f64>,
    scale: f64,
    mix: f64,
    ally_self: Vec<f64>,
    lane_applied: Vec<f64>,
    profile_self: Vec<f64>,
}

const FACTORIZED_KEYS: [&str; 17] = [
    "kits",
    "layout",
    "roles",
    "scale",
    "mix",
    "table",
    "ally_kit",
    "counter_kit",
    "lane_kit",
    "ally_free",
    "counter_free",
    "lane_free",
    "ally_form",
    "counter_form",
    "lane_form",
    "profile_team",
    "profile_cross",
];

fn shape2(v: &serde_json::Value, rows: usize, cols: usize) -> Result<Vec<Vec<f64>>> {
    let a = v
        .as_array()
        .filter(|a| a.len() == rows)
        .ok_or_else(|| anyhow!("Invalid draft policy"))?;
    a.iter()
        .map(|r| {
            let r = r
                .as_array()
                .filter(|r| r.len() == cols)
                .ok_or_else(|| anyhow!("Invalid draft policy"))?;
            r.iter()
                .map(|x| x.as_f64().ok_or_else(|| anyhow!("Invalid draft policy")))
                .collect()
        })
        .collect()
}

fn legacy_kind(
    arrays: &HashMap<String, crate::npz::Array>,
    kit_values: &[f32],
    n_kits: usize,
    kit_width: usize,
) -> Result<Kind> {
    let expected = [
        "kits",
        "scale",
        "roles",
        "ids.weight",
        "project.weight",
        "role_weights",
    ];
    if arrays.len() != expected.len() || expected.iter().any(|k| !arrays.contains_key(*k)) {
        bail!("Error(s) in loading state_dict for LegacyValue");
    }
    let ids = &arrays["ids.weight"];
    if ids.shape != [n_kits, 5 * WIDTH]
        || arrays["project.weight"].shape != [WIDTH, kit_width]
        || arrays["role_weights"].shape != [5, WIDTH]
    {
        bail!("size mismatch in LegacyValue state_dict");
    }
    let ids_weight = ids.f32()?;
    let project = arrays["project.weight"].f32()?;
    let role_weights = arrays["role_weights"].f32()?;
    let embedding = (0..n_kits)
        .map(|id| {
            let kit = &kit_values[id * kit_width..(id + 1) * kit_width];
            let mut table = [[0f32; WIDTH]; 5];
            for (r, row) in table.iter_mut().enumerate() {
                for (k, x) in row.iter_mut().enumerate() {
                    let w = &project[k * kit_width..(k + 1) * kit_width];
                    let mut proj = 0f32;
                    for (a, b) in kit.iter().zip(w) {
                        proj += a * b;
                    }
                    *x = ids_weight[id * 5 * WIDTH + r * WIDTH + k]
                        + proj * role_weights[r * WIDTH + k];
                }
            }
            table
        })
        .collect();
    Ok(Kind::Legacy {
        embedding,
        scale: arrays["scale"].f32()?[0],
    })
}

fn factorized_kind(
    arrays: &HashMap<String, crate::npz::Array>,
    kit_values: &[f32],
    n: usize,
    d: usize,
) -> Result<Kind> {
    if arrays.len() != FACTORIZED_KEYS.len()
        || FACTORIZED_KEYS.iter().any(|k| !arrays.contains_key(*k))
    {
        bail!("Error(s) in loading state_dict for Value");
    }
    let shape = |k: &str| arrays[k].shape.clone();
    let form = shape("ally_form");
    if form.len() != 2 || form[0] != form[1] {
        bail!("size mismatch for ally_form");
    }
    let rank = form[0];
    let layout = arrays["layout"].i64()?;
    if layout.len() != 2 || layout[0] < 0 || layout[1] < layout[0] || layout[1] as usize > d {
        bail!("Invalid profile layout");
    }
    let (start, stop) = (layout[0] as usize, layout[1] as usize);
    let width = stop - start;
    let checks: [(&str, Vec<usize>); 13] = [
        ("table", vec![n, 5]),
        ("ally_kit", vec![5, d, rank]),
        ("counter_kit", vec![5, d, rank]),
        ("lane_kit", vec![5, d, rank]),
        ("ally_free", vec![n, 5, rank]),
        ("counter_free", vec![n, 5, rank]),
        ("lane_free", vec![n, 5, rank]),
        ("counter_form", vec![rank, rank]),
        ("lane_form", vec![5, rank, rank]),
        ("profile_team", vec![width, width]),
        ("profile_cross", vec![width, width]),
        ("scale", vec![]),
        ("mix", vec![]),
    ];
    for (k, want) in checks {
        if shape(k) != want {
            bail!("size mismatch for {k}: {:?} != {:?}", shape(k), want);
        }
    }
    let f = |k: &str| -> Result<Vec<f64>> { arrays[k].f64() };
    // `einsum("nd,rdk->nrk", kits, kit) + free`, masked for the unrevealed champion 0.
    let factor = |kit: &str, free: &str| -> Result<Vec<f64>> {
        let (kit, free) = (f(kit)?, f(free)?);
        let mut out = vec![0f64; n * 5 * rank];
        for c in 1..n {
            let row = &kit_values[c * d..(c + 1) * d];
            for r in 0..5 {
                for k in 0..rank {
                    let mut v = 0f64;
                    for (j, &x) in row.iter().enumerate() {
                        v += f64::from(x) * kit[(r * d + j) * rank + k];
                    }
                    out[(c * 5 + r) * rank + k] = v + free[(c * 5 + r) * rank + k];
                }
            }
        }
        Ok(out)
    };
    let sym = |m: &[f64], k: usize| -> Vec<f64> {
        let mut out = vec![0f64; m.len()];
        for b in 0..m.len() / (k * k) {
            for i in 0..k {
                for j in 0..k {
                    out[b * k * k + i * k + j] =
                        (m[b * k * k + i * k + j] + m[b * k * k + j * k + i]) / 2.0;
                }
            }
        }
        out
    };
    let skew = |m: &[f64], k: usize| -> Vec<f64> {
        let mut out = vec![0f64; m.len()];
        for b in 0..m.len() / (k * k) {
            for i in 0..k {
                for j in 0..k {
                    out[b * k * k + i * k + j] =
                        m[b * k * k + i * k + j] - m[b * k * k + j * k + i];
                }
            }
        }
        out
    };
    let mut profile = vec![0f64; n * width];
    for c in 1..n {
        for j in 0..width {
            profile[c * width + j] = f64::from(kit_values[c * d + start + j]);
        }
    }
    if rank > MAX_RANK || width > MAX_WIDTH {
        bail!("C4 rank {rank} or profile width {width} exceeds the native limits");
    }
    let mut model = Factorized {
        rank,
        width,
        table: f("table")?,
        ally: factor("ally_kit", "ally_free")?,
        counter: factor("counter_kit", "counter_free")?,
        lane: factor("lane_kit", "lane_free")?,
        profile,
        ally_form: sym(&f("ally_form")?, rank),
        counter_form: skew(&f("counter_form")?, rank),
        lane_form: skew(&f("lane_form")?, rank),
        profile_team: sym(&f("profile_team")?, width),
        profile_cross: skew(&f("profile_cross")?, width),
        scale: f("scale")?[0],
        mix: f("mix")?[0],
        ally_self: Vec::new(),
        lane_applied: Vec::new(),
        profile_self: Vec::new(),
    };
    model.precompute();
    Ok(Kind::Factorized(Box::new(model)))
}

/// `x^T m y` for a row-major `k x k` matrix.
#[inline]
fn bilinear(x: &[f64], m: &[f64], y: &[f64]) -> f64 {
    let k = x.len();
    let mut total = 0f64;
    for i in 0..k {
        let mut row = 0f64;
        for j in 0..k {
            row += m[i * k + j] * y[j];
        }
        total += x[i] * row;
    }
    total
}

impl Factorized {
    /// Per (champion, role) terms that do not depend on the rest of the board: the ally self
    /// term `z S z` and the lane form applied to the opposing row, `M[r] lane[c, r]`.
    fn precompute(&mut self) {
        let k = self.rank;
        let rows = self.ally.len() / k;
        self.ally_self = (0..rows)
            .map(|i| {
                let z = &self.ally[i * k..(i + 1) * k];
                bilinear(z, &self.ally_form, z)
            })
            .collect();
        self.lane_applied = vec![0f64; self.lane.len()];
        for i in 0..rows {
            let r = i % 5;
            let m = &self.lane_form[r * k * k..(r + 1) * k * k];
            let y = &self.lane[i * k..(i + 1) * k];
            for a in 0..k {
                let mut v = 0f64;
                for b in 0..k {
                    v += m[a * k + b] * y[b];
                }
                self.lane_applied[i * k + a] = v;
            }
        }
        let w = self.width;
        let n_champs = self.profile.len().checked_div(w).unwrap_or(0);
        self.profile_self = (0..n_champs)
            .map(|c| {
                let p = &self.profile[c * w..(c + 1) * w];
                bilinear(p, &self.profile_team, p)
            })
            .collect();
    }

    /// Incremental single-slot sweep: precompute the 9-player base sums and matrix-vector
    /// products once for `base` with `slot` zeroed, then score each candidate in `O(rank + width)`.
    fn predict_slot_sweep(&self, base: &[i64; 10], slot: usize, candidates: &[i64]) -> Vec<f64> {
        let mut b0 = *base;
        b0[slot] = 0;
        let s = slot / 5;
        let r = slot % 5;
        let sign = if s == 0 { 1.0 } else { -1.0 };
        let mut base_main = 0f64;
        for p in 0..10 {
            if b0[p] != 0 {
                let v = self.table[b0[p] as usize * 5 + p % 5];
                base_main += if p < 5 { v } else { -v };
            }
        }
        let mut out = Vec::with_capacity(candidates.len());
        if self.mix <= 0.0 {
            for &c in candidates {
                let main = base_main
                    + if c != 0 {
                        sign * self.table[c as usize * 5 + r]
                    } else {
                        0.0
                    };
                let z = (main * self.scale) as f32;
                out.push(f64::from(1.0f32 / (1.0f32 + (-z).exp())));
            }
            return out;
        }
        let (k, w) = (self.rank, self.width);
        let mut ally = [[0f64; MAX_RANK]; 2];
        let mut counter = [[0f64; MAX_RANK]; 2];
        let mut profile = [[0f64; MAX_WIDTH]; 2];
        let mut self_terms = [0f64; 2];
        let mut lane = 0f64;
        for p in 0..10 {
            let ps = p / 5;
            let i = b0[p] as usize * 5 + p % 5;
            let o = i * k;
            for (a, b) in ally[ps][..k].iter_mut().zip(&self.ally[o..o + k]) {
                *a += b;
            }
            for (a, b) in counter[ps][..k].iter_mut().zip(&self.counter[o..o + k]) {
                *a += b;
            }
            self_terms[ps] += self.ally_self[i];
            let po = b0[p] as usize * w;
            for (a, b) in profile[ps][..w].iter_mut().zip(&self.profile[po..po + w]) {
                *a += b;
            }
            if ps == 0 {
                let j = (b0[p + 5] as usize * 5 + p) * k;
                let x = &self.lane[i * k..(i + 1) * k];
                lane += x
                    .iter()
                    .zip(&self.lane_applied[j..j + k])
                    .map(|(a, b)| a * b)
                    .sum::<f64>();
            }
        }
        let (ad, at) = diff_rank(&ally, k);
        let (pd, pt) = diff_width(&profile, w);
        let allies =
            0.5 * (bilinear(&ad[..k], &self.ally_form, &at[..k]) - (self_terms[0] - self_terms[1]));
        let base_inter = allies
            + bilinear(&counter[0][..k], &self.counter_form, &counter[1][..k])
            + lane
            + bilinear(&pd[..w], &self.profile_team, &pt[..w])
            + bilinear(&profile[0][..w], &self.profile_cross, &profile[1][..w]);

        let mut ally_mv = [0f64; MAX_RANK];
        for a in 0..k {
            let mut v = 0f64;
            for b in 0..k {
                v += self.ally_form[a * k + b] * ally[s][b];
            }
            ally_mv[a] = sign * v;
        }
        let mut counter_mv = [0f64; MAX_RANK];
        if s == 0 {
            for a in 0..k {
                let mut v = 0f64;
                for b in 0..k {
                    v += self.counter_form[a * k + b] * counter[1][b];
                }
                counter_mv[a] = v;
            }
        } else {
            for b in 0..k {
                let mut v = 0f64;
                for a in 0..k {
                    v += counter[0][a] * self.counter_form[a * k + b];
                }
                counter_mv[b] = v;
            }
        }
        let mut profile_mv = [0f64; MAX_WIDTH];
        for a in 0..w {
            let mut pt_v = 0f64;
            for b in 0..w {
                pt_v += self.profile_team[a * w + b] * profile[s][b];
            }
            let mut pc_v = 0f64;
            if s == 0 {
                for b in 0..w {
                    pc_v += self.profile_cross[a * w + b] * profile[1][b];
                }
            } else {
                for b in 0..w {
                    pc_v += profile[0][b] * self.profile_cross[b * w + a];
                }
            }
            profile_mv[a] = 2.0 * sign * pt_v + pc_v;
        }
        let opp = b0[if s == 0 { r + 5 } else { r }] as usize;
        let lane_vec = if opp != 0 {
            let lo = (opp * 5 + r) * k;
            if s == 0 {
                &self.lane_applied[lo..lo + k]
            } else {
                &self.lane[lo..lo + k]
            }
        } else {
            &[][..]
        };

        #[inline]
        fn dot(a: &[f64], b: &[f64]) -> f64 {
            a.iter().zip(b).map(|(x, y)| x * y).sum()
        }

        for &c in candidates {
            let cu = c as usize;
            let i = cu * 5 + r;
            let main = base_main + if c != 0 { sign * self.table[i] } else { 0.0 };
            let mut inter = base_inter;
            if c != 0 {
                let o = i * k;
                inter += dot(&self.ally[o..o + k], &ally_mv[..k]);
                inter += dot(&self.counter[o..o + k], &counter_mv[..k]);
                if opp != 0 {
                    let lv = if s == 0 {
                        &self.lane[o..o + k]
                    } else {
                        &self.lane_applied[o..o + k]
                    };
                    inter += dot(lv, lane_vec);
                }
                if w > 0 {
                    let po = cu * w;
                    inter += dot(&self.profile[po..po + w], &profile_mv[..w])
                        + sign * self.profile_self[cu];
                }
            }
            let z = (main * self.scale + self.mix * inter) as f32;
            out.push(f64::from(1.0f32 / (1.0f32 + (-z).exp())));
        }
        out
    }

    /// `Value.forward(board)` in float64 from the precomputed tables.
    fn logit(&self, board: &[i64; 10]) -> f64 {
        let mut main = 0f64;
        for p in 0..10 {
            if board[p] != 0 {
                let v = self.table[board[p] as usize * 5 + p % 5];
                main += if p < 5 { v } else { -v };
            }
        }
        let mut result = main * self.scale;
        if self.mix > 0.0 {
            result += self.mix * self.interaction(board);
        }
        result
    }

    /// `side(BLUE, RED) - side(RED, BLUE)`. The skew counter, lane and profile-cross forms
    /// make each halved cross term antisymmetric, so their difference is one full term, and
    /// the symmetric forms difference as `(a - b)^T S (a + b)`.
    fn interaction(&self, board: &[i64; 10]) -> f64 {
        let (k, w) = (self.rank, self.width);
        let mut ally = [[0f64; MAX_RANK]; 2];
        let mut counter = [[0f64; MAX_RANK]; 2];
        let mut profile = [[0f64; MAX_WIDTH]; 2];
        let mut self_terms = [0f64; 2];
        let mut lane = 0f64;
        for p in 0..10 {
            let s = p / 5;
            let i = board[p] as usize * 5 + p % 5;
            let o = i * k;
            for (a, b) in ally[s][..k].iter_mut().zip(&self.ally[o..o + k]) {
                *a += b;
            }
            for (a, b) in counter[s][..k].iter_mut().zip(&self.counter[o..o + k]) {
                *a += b;
            }
            self_terms[s] += self.ally_self[i];
            let o = board[p] as usize * w;
            for (a, b) in profile[s][..w].iter_mut().zip(&self.profile[o..o + w]) {
                *a += b;
            }
            if s == 0 {
                let j = (board[p + 5] as usize * 5 + p) * k;
                let x = &self.lane[i * k..(i + 1) * k];
                lane += x
                    .iter()
                    .zip(&self.lane_applied[j..j + k])
                    .map(|(a, b)| a * b)
                    .sum::<f64>();
            }
        }
        let (ad, at) = diff_rank(&ally, k);
        let (pd, pt) = diff_width(&profile, w);
        let allies =
            0.5 * (bilinear(&ad[..k], &self.ally_form, &at[..k]) - (self_terms[0] - self_terms[1]));
        allies
            + bilinear(&counter[0][..k], &self.counter_form, &counter[1][..k])
            + lane
            + bilinear(&pd[..w], &self.profile_team, &pt[..w])
            + bilinear(&profile[0][..w], &self.profile_cross, &profile[1][..w])
    }
}

const MAX_RANK: usize = 32;
const MAX_WIDTH: usize = 64;
fn diff_rank(v: &[[f64; MAX_RANK]; 2], n: usize) -> ([f64; MAX_RANK], [f64; MAX_RANK]) {
    let mut d = [0f64; MAX_RANK];
    let mut t = [0f64; MAX_RANK];
    for j in 0..n {
        d[j] = v[0][j] - v[1][j];
        t[j] = v[0][j] + v[1][j];
    }
    (d, t)
}

fn diff_width(v: &[[f64; MAX_WIDTH]; 2], n: usize) -> ([f64; MAX_WIDTH], [f64; MAX_WIDTH]) {
    let mut d = [0f64; MAX_WIDTH];
    let mut t = [0f64; MAX_WIDTH];
    for j in 0..n {
        d[j] = v[0][j] - v[1][j];
        t[j] = v[0][j] + v[1][j];
    }
    (d, t)
}

impl Value {
    pub fn load(root: &Path) -> Result<Self> {
        crate::manifest::verify(root, Some("c4_draft"))?;
        Self::load_verified(root)
    }

    pub(crate) fn load_verified(root: &Path) -> Result<Self> {
        let arrays = crate::npz::load(&root.join("value.npz")).context("value.npz")?;
        let kits = arrays
            .get("kits")
            .ok_or_else(|| anyhow!("value.npz lacks kits"))?;
        if kits.shape.len() != 2 {
            bail!("Invalid kits");
        }
        let (n_kits, kit_width) = (kits.shape[0], kits.shape[1]);
        let kit_values = kits.f32()?;
        let roles: Vec<usize> = arrays
            .get("roles")
            .ok_or_else(|| anyhow!("value.npz lacks roles"))?
            .i64()?
            .into_iter()
            .map(|r| r as usize)
            .collect();
        if roles.len() != 10 || roles.iter().any(|&r| r >= 5) {
            bail!("size mismatch for roles");
        }
        let kind = if arrays.contains_key("ids.weight") {
            legacy_kind(&arrays, &kit_values, n_kits, kit_width)?
        } else {
            // The precomputed lane terms index the form by role, which equals the in-team slot.
            if roles.iter().enumerate().any(|(p, &r)| r != p % 5) {
                bail!("C4 roles must be arange(5).repeat(2)");
            }
            factorized_kind(&arrays, &kit_values, n_kits, kit_width)?
        };
        let policy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(root.join("policy.json"))?)
                .context("policy.json")?;
        let ids_list: Vec<i64> = policy["ids"]
            .as_array()
            .ok_or_else(|| anyhow!("Invalid draft policy"))?
            .iter()
            .map(|v| v.as_i64().unwrap_or(-1))
            .collect();
        let mut sorted = ids_list.clone();
        sorted.sort_unstable();
        sorted.dedup();
        if ids_list.is_empty()
            || sorted != ids_list
            || ids_list[0] < 1
            || *ids_list.last().unwrap() >= n_kits as i64
        {
            bail!("Invalid draft policy");
        }
        let n = ids_list.len();
        let counts = shape2(&policy["counts"], n, 5)?
            .into_iter()
            .map(|r| [r[0], r[1], r[2], r[3], r[4]])
            .collect();
        // `replies[idx] * 0.2` as NumPy forms it before adding to the weights.
        let replies: Vec<Vec<f64>> = shape2(&policy["replies"], n, n)?
            .into_iter()
            .map(|r| r.into_iter().map(|x| x * 0.2).collect())
            .collect();
        let index = ids_list.iter().enumerate().map(|(i, &c)| (c, i)).collect();
        let slots = (0..n_kits as i64)
            .map(|c| ids_list.binary_search(&c).ok().map(|i| i as u32))
            .collect();
        Ok(Value {
            kind,
            kits: kit_values,
            kit_width,
            roles,
            n_kits,
            policy: Policy {
                ids: ids_list,
                index,
                slots,
                counts,
                replies,
            },
        })
    }

    fn row(
        embedding: &[[[f32; WIDTH]; 5]],
        roles: &[usize],
        board: &[i64; 10],
    ) -> [[f32; WIDTH]; 10] {
        let mut x = [[0f32; WIDTH]; 10];
        for p in 0..10 {
            if board[p] != 0 {
                x[p] = embedding[board[p] as usize][roles[p]];
            }
        }
        x
    }

    fn team(a: &[[f32; WIDTH]], b: &[[f32; WIDTH]]) -> f32 {
        let mut allies = 0f32;
        for k in 1..5 {
            let mut s = 0f32;
            let mut sq = 0f32;
            for p in a {
                s += p[k];
                sq += p[k] * p[k];
            }
            allies += (s * s - sq) / 2.0;
        }
        let mut cross = 0f32;
        for k in 0..3 {
            let (mut sa, mut sb, mut sab) = (0f32, 0f32, 0f32);
            for (p, q) in a.iter().zip(b) {
                sa += p[5 + k];
                sb += q[8 + k];
                sab += p[5 + k] * q[8 + k];
            }
            cross += sa * sb - sab;
        }
        let mut lane = 0f32;
        for (p, q) in a.iter().zip(b) {
            for k in 0..3 {
                lane += p[11 + k] * q[14 + k];
            }
        }
        allies + cross + lane
    }

    /// `Value.predict(boards)`: the float32 sigmoid of the draft logit.
    pub fn predict(&self, boards: &[[i64; 10]]) -> ApiResult<Vec<f64>> {
        let mut out = Vec::with_capacity(boards.len());
        for board in boards {
            if board.iter().any(|&c| c < 0 || c as usize >= self.n_kits) {
                return Err(invalid("IndexError: index out of range in self"));
            }
            let z = match &self.kind {
                Kind::Legacy { embedding, scale } => {
                    let x = Self::row(embedding, &self.roles, board);
                    let mut result = 0f32;
                    for p in 0..5 {
                        result += x[p][0] - x[p + 5][0];
                    }
                    result = result + Self::team(&x[..5], &x[5..]) - Self::team(&x[5..], &x[..5]);
                    result * scale
                }
                Kind::Factorized(model) => model.logit(board) as f32,
            };
            out.push(f64::from(1.0f32 / (1.0f32 + (-z).exp())));
        }
        Ok(out)
    }

    /// Score all `candidates` placed at `slot` on `base`, using the incremental `O(rank + width)`
    /// sweep for factorized models.
    pub fn predict_slot_sweep(
        &self,
        base: &[i64; 10],
        slot: usize,
        candidates: &[i64],
    ) -> ApiResult<Vec<f64>> {
        if slot >= 10
            || base
                .iter()
                .enumerate()
                .any(|(p, &c)| p != slot && (c < 0 || c as usize >= self.n_kits))
            || candidates
                .iter()
                .any(|&c| c < 0 || c as usize >= self.n_kits)
        {
            return Err(invalid("IndexError: index out of range in self"));
        }
        match &self.kind {
            Kind::Factorized(model) => Ok(model.predict_slot_sweep(base, slot, candidates)),
            Kind::Legacy { embedding, scale } => {
                let mut out = Vec::with_capacity(candidates.len());
                let mut board = *base;
                for &c in candidates {
                    board[slot] = c;
                    let x = Self::row(embedding, &self.roles, &board);
                    let mut result = 0f32;
                    for p in 0..5 {
                        result += x[p][0] - x[p + 5][0];
                    }
                    result = result + Self::team(&x[..5], &x[5..]) - Self::team(&x[5..], &x[..5]);
                    let z = result * scale;
                    out.push(f64::from(1.0f32 / (1.0f32 + (-z).exp())));
                }
                Ok(out)
            }
        }
    }

    fn damage_mix(&self, board: &[i64; 10]) -> f32 {
        // `kits[partial[:, :5], :2].sum(1)` then `abs(mix[:, 0] - mix[:, 1])` in float32.
        let (mut a, mut b) = (0f32, 0f32);
        for &c in &board[..5] {
            let kit = &self.kits[c as usize * self.kit_width..];
            a += kit[0];
            b += kit[1];
        }
        (a - b).abs()
    }
}

/// `itertools.permutations(range(5))`.
fn perms() -> &'static [[usize; 5]; 120] {
    crate::encode::assignments()
}

impl Policy {
    /// `RolePrior.posterior(team)`.
    fn posterior(&self, team: &[(i64, Option<usize>)]) -> ApiResult<Vec<f64>> {
        let mut scores = [0f64; 120];
        for (i, &(id, role)) in team.iter().enumerate() {
            if let Some(r) = role {
                for (k, perm) in perms().iter().enumerate() {
                    if perm[i] != r {
                        scores[k] = f64::NEG_INFINITY;
                    }
                }
            }
            if let Some(&j) = self.index.get(&id) {
                for (k, perm) in perms().iter().enumerate() {
                    scores[k] += (self.counts[j][perm[i]] + 0.5).ln();
                }
            }
        }
        if !scores.iter().any(|s| s.is_finite()) {
            return Err(invalid("Conflicting role overrides"));
        }
        let max = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let e: Vec<f64> = scores.iter().map(|s| (s - max).exp()).collect();
        let total = pairwise(&e);
        Ok(e.iter().map(|v| v / total).collect())
    }

    fn lookup(&self, c: i64) -> Option<usize> {
        if let Some(hit) = usize::try_from(c).ok().and_then(|c| self.slots.get(c)) {
            return hit.map(|i| i as usize);
        }
        let idx = self.ids.partition_point(|&v| v < c).min(self.ids.len() - 1);
        (self.ids[idx] == c).then_some(idx)
    }

    /// The unnormalized `RolePrior.policy` weights for one board and their NumPy row sum.
    fn weights_into(
        &self,
        board: &[i64; 10],
        slot: usize,
        banned: &[bool],
        w: &mut Vec<f64>,
    ) -> ApiResult<f64> {
        let side = slot >= 5;
        w.clear();
        w.extend(self.counts.iter().map(|c| c[slot % 5] + 0.1));
        for j in 0..5 {
            let opponent = board[if side { j } else { j + 5 }];
            if let Some(idx) = self.lookup(opponent) {
                for (v, r) in w.iter_mut().zip(&self.replies[idx]) {
                    *v += r;
                }
            }
        }
        if banned.iter().any(|&b| b) {
            for (v, &b) in w.iter_mut().zip(banned) {
                if b {
                    *v = 0.0;
                }
            }
        }
        for &c in board {
            if let Some(idx) = self.lookup(c) {
                w[idx] = 0.0;
            }
        }
        let total = pairwise(w);
        if total == 0.0 {
            return Err(invalid("No legal replies"));
        }
        Ok(total)
    }

    /// `RolePrior.policy(boards, slots, banned)` for one board.
    fn policy(&self, board: &[i64; 10], slot: usize, banned: &[bool]) -> ApiResult<Vec<f64>> {
        let mut w = Vec::with_capacity(self.ids.len());
        let total = self.weights_into(board, slot, banned, &mut w)?;
        Ok(w.iter().map(|v| v / total).collect())
    }

    /// `draw(policy(...), u)`: the count of cumulative probabilities below `u`.
    fn draw(
        &self,
        board: &[i64; 10],
        slot: usize,
        banned: &[bool],
        u: f64,
        w: &mut Vec<f64>,
    ) -> ApiResult<i64> {
        let total = self.weights_into(board, slot, banned, w)?;
        let mut acc = 0.0;
        let mut k = 0;
        for v in w.iter() {
            acc += v / total;
            if acc >= u {
                break;
            }
            k += 1;
        }
        self.ids
            .get(k)
            .copied()
            .ok_or_else(|| invalid("IndexError: index out of bounds"))
    }
}

fn ban_ev(prob: &[f64], values: &[f64]) -> Vec<f64> {
    let dot: f64 = prob.iter().zip(values).map(|(p, v)| p * v).sum();
    prob.iter()
        .zip(values)
        .map(|(&p, &v)| {
            if p < 1.0 {
                p * ((dot - v) / (1.0 - p))
            } else {
                0.0
            }
        })
        .collect()
}

fn choice(rng: &mut Generator, p: &[f64]) -> ApiResult<usize> {
    let cdf = choice_cdf(p).map_err(invalid)?;
    Ok(rng.choice_index(&cdf))
}

fn role_index(v: &serde_json::Value) -> ApiResult<usize> {
    let s = v.as_str().ok_or_else(|| invalid("ValueError: role"))?;
    ROLES
        .iter()
        .position(|r| *r == s)
        .ok_or_else(|| invalid("ValueError: role"))
}

fn id_of(v: Option<&serde_json::Value>) -> ApiResult<i64> {
    match v {
        Some(v) if py::truthy(v) => py::intlike(v),
        _ => Ok(0),
    }
}

/// `recommend(model, request, champions=kit.champions)` with `samples=32, seed=18`.
pub fn recommend(
    model: &Value,
    request: &serde_json::Value,
    kit: Option<&Kit>,
) -> ApiResult<Map<String, serde_json::Value>> {
    let samples = 32usize;
    let prior = &model.policy;
    let side = py::string(py::item(request, "userSide")?)?.to_lowercase();
    let other = if side == "blue" { "red" } else { "blue" };
    let own_slot = py::int(py::item(request, "userPickSlot")?)?;
    let role = role_index(py::item(request, "userRole")?)?;
    let mut picks: Vec<Map<String, serde_json::Value>> = Vec::new();
    for team in [side.as_str(), other] {
        for p in py::array(py::item(request, team)?)? {
            picks.push(
                py::object(p)
                    .map_err(|_| invalid("TypeError: dict()"))?
                    .clone(),
            );
        }
    }
    let own = usize::try_from(own_slot - 1)
        .ok()
        .filter(|&o| o < picks.len())
        .ok_or_else(|| invalid("IndexError"))?;
    picks[own].insert("roleOverride".into(), json!(ROLES[role]));
    let locked = picks[own].get("championId").is_some_and(py::truthy)
        && !picks[own].get("hover").is_some_and(py::truthy);
    if !locked {
        picks[own].insert("championId".into(), serde_json::Value::Null);
        picks[own].insert("hover".into(), json!(false));
    }
    let mut bans: Vec<i64> = Vec::new();
    if let Some(list) = py::get(request, "bans")? {
        for b in py::list(list)? {
            if !b.is_null() {
                bans.push(py::intlike(&b)?);
            }
        }
    }
    if let Some(kit) = kit {
        for p in &picks {
            let c = id_of(p.get("championId"))?;
            if c != 0 && !kit.champions.contains_key(&c) {
                return Err(invalid("Unknown champion"));
            }
        }
        bans.extend(prior.ids.iter().filter(|c| !kit.champions.contains_key(c)));
    }
    struct PoolStats {
        champion_id: i64,
        games: f64,
        wins: f64,
        days_since_played: Option<f64>,
    }
    let mut pool: Vec<PoolStats> = Vec::new();
    if let Some(list) = py::get(request, "pool")? {
        for p in py::list(list)? {
            let c = py::intlike(py::item(&p, "championId")?)?;
            let games = py::num(py::item(&p, "games")?)?.max(0.0);
            let wins = match py::get(&p, "wins")? {
                Some(v) if !v.is_null() => py::num(v)?.max(0.0).min(games),
                _ => 0.0,
            };
            let days_since_played = match py::get(&p, "daysSincePlayed")? {
                Some(v) if !v.is_null() => Some(py::num(v)?.max(0.0)),
                _ => None,
            };
            let stats = PoolStats {
                champion_id: c,
                games,
                wins,
                days_since_played,
            };
            match pool.iter_mut().find(|slot| slot.champion_id == c) {
                Some(slot) => *slot = stats,
                None => pool.push(stats),
            }
        }
    }
    let in_pool = |c: i64| pool.iter().any(|slot| slot.champion_id == c);
    let banned: Vec<bool> = prior.ids.iter().map(|c| bans.contains(c)).collect();
    let mut unavailable: Vec<i64> = bans.clone();
    for p in &picks {
        unavailable.push(id_of(p.get("championId"))?);
    }
    let mut candidates: Vec<i64> = prior
        .ids
        .iter()
        .copied()
        .filter(|&c| {
            !unavailable.contains(&c) && (prior.counts[prior.index[&c]][role] != 0.0 || in_pool(c))
        })
        .collect();
    if locked {
        candidates = vec![id_of(picks[own].get("championId"))?];
    }
    if candidates.is_empty() {
        return Err(invalid("No supported picks"));
    }
    if unavailable
        .iter()
        .any(|&c| c != 0 && (c < 1 || c >= model.n_kits as i64))
    {
        return Err(invalid("Unknown champion"));
    }
    let mut rng = Generator::new(18);
    // hover_scenarios
    let hovers: Vec<usize> = (0..picks.len())
        .filter(|&i| picks[i].get("hover").is_some_and(py::truthy))
        .collect();
    let base_ids: Vec<i64> = picks
        .iter()
        .map(|p| id_of(p.get("championId")))
        .collect::<ApiResult<_>>()?;
    let mass = 0.5f64.powi(hovers.len() as i32);
    let mut scenarios = Vec::new();
    for mask in 0..(1usize << hovers.len()) {
        let mut ids = base_ids.clone();
        for (k, &i) in hovers.iter().enumerate() {
            let held = (mask >> (hovers.len() - 1 - k)) & 1 == 1;
            if !held {
                ids[i] = 0;
            }
        }
        scenarios.push(ids);
    }
    let overrides: Vec<Option<usize>> = picks
        .iter()
        .map(|p| match p.get("roleOverride").filter(|v| py::truthy(v)) {
            Some(r) => role_index(r).map(Some),
            None => Ok(None),
        })
        .collect::<ApiResult<_>>()?;
    let scenario_cdf = choice_cdf(&vec![mass; scenarios.len()]).map_err(invalid)?;
    let scenario_ids: Vec<usize> = (0..samples)
        .map(|_| rng.choice_index(&scenario_cdf))
        .collect();
    let mut boards = vec![[0i64; 10]; samples];
    let mut turns = vec![[0usize; 10]; samples];
    let mut marginals = [[0f64; 5]; 10];
    for (index, ids) in scenarios.iter().enumerate() {
        let rows: Vec<usize> = (0..samples).filter(|&r| scenario_ids[r] == index).collect();
        for offset in [0usize, 5] {
            let team: Vec<(i64, Option<usize>)> = (offset..offset + 5)
                .map(|j| (ids[j], overrides[j]))
                .collect();
            let prob = prior.posterior(&team)?;
            for j in 0..5 {
                let mut bins = [0f64; 5];
                for (k, perm) in perms().iter().enumerate() {
                    bins[perm[j]] += prob[k];
                }
                for r in 0..5 {
                    marginals[offset + j][r] += mass * bins[r];
                }
            }
            if rows.is_empty() {
                continue;
            }
            let n = rows.len();
            let perm = rng.permutation(n);
            let noise: Vec<f64> = (0..n).map(|_| rng.random()).collect();
            let mut cumsum = Vec::with_capacity(120);
            let mut acc = 0.0;
            for p in &prob {
                acc += p;
                cumsum.push(acc);
            }
            for (k, &row) in rows.iter().enumerate() {
                let u = (perm[k] as f64 + noise[k]) / n as f64;
                let pick = cumsum.partition_point(|&c| c < u);
                let assigned = perms().get(pick).ok_or_else(|| invalid("IndexError"))?;
                for j in 0..5 {
                    turns[row][offset + j] = assigned[j] + offset;
                    boards[row][assigned[j] + offset] = ids[offset + j];
                }
            }
        }
    }
    let inference: Vec<serde_json::Value> = (0..10)
        .map(|j| {
            let probabilities: Map<String, serde_json::Value> = ROLES.iter().zip(marginals[j]).map(|(r, v)| ((*r).to_string(), float(v.clamp(0.0, 1.0)))).collect();
            json!({"side": if j < 5 { side.as_str() } else { other }, "slot": j % 5 + 1, "probabilities": probabilities})
        })
        .collect();
    let mut weights: Vec<f64> = candidates
        .iter()
        .map(|&c| {
            pool.iter()
                .find(|slot| slot.champion_id == c)
                .map_or(0.0, |slot| slot.games + 1.0)
        })
        .collect();
    if !weights.iter().any(|&w| w != 0.0) {
        weights = candidates
            .iter()
            .map(|c| {
                let i = prior
                    .index
                    .get(c)
                    .ok_or_else(|| invalid("KeyError: candidate"))?;
                Ok(prior.counts[*i][role] + 0.1)
            })
            .collect::<ApiResult<_>>()?;
    }
    let mastery = py::get(request, "mastery")?;
    for (k, &c) in candidates.iter().enumerate() {
        if let Some(m) = mastery
            .and_then(|m| m.as_object())
            .and_then(|m| m.get(&c.to_string()))
        {
            weights[k] *= (2.0 * py::num(m)?).max(0.01);
        }
    }
    let total = pairwise(&weights);
    for w in weights.iter_mut() {
        *w /= total;
    }
    let n_ids = prior.ids.len();
    let mut ev = [vec![0f64; n_ids], vec![0f64; n_ids]];
    let mut rate = [vec![0f64; n_ids], vec![0f64; n_ids]];
    for i in 0..samples {
        let mut board = boards[i];
        board[role] = candidates[choice(&mut rng, &weights)?];
        for &slot in &turns[i][5..] {
            if board[slot] != 0 {
                continue;
            }
            let prob = prior.policy(&board, slot, &banned)?;
            let delta = ban_ev(&prob, &model.predict_slot_sweep(&board, slot, &prior.ids)?);
            for group in 0..(1 + usize::from(slot == role + 5)) {
                for k in 0..n_ids {
                    ev[group][k] += delta[k] / samples as f64;
                    rate[group][k] += prob[k] / samples as f64;
                }
            }
            board[slot] = prior.ids[choice(&mut rng, &prob)?];
        }
    }
    let best = |group: usize| -> serde_json::Value {
        let legal: Vec<usize> = (0..n_ids)
            .filter(|&i| {
                let c = prior.ids[i];
                !in_pool(c) && !unavailable.contains(&c) && ev[group][i] > 0.0
            })
            .collect();
        let Some(&first) = legal.first() else {
            return serde_json::Value::Null;
        };
        let i = legal.iter().copied().fold(
            first,
            |b, k| if ev[group][k] > ev[group][b] { k } else { b },
        );
        json!({
            "championId": prior.ids[i],
            "threat": format!("Replacement gain {} pp", py::signed(100.0 * ev[group][i], 3)),
            "pickRate": float(rate[group][i].min(1.0)),
            "games": prior.counts[i].iter().sum::<f64>() as i64,
            "confidence": "Low",
        })
    };
    let order: Vec<serde_json::Value> = match py::get(request, "pickOrder")?.filter(|v| py::truthy(v)) {
        Some(v) => py::list(v)?,
        None => ORDER
            .iter()
            .enumerate()
            .map(|(i, s)| json!({"side": s, "slot": ORDER[..i].iter().filter(|t| *t == s).count() + 1}))
            .collect(),
    };
    let mut sequence = Vec::new();
    for p in &order {
        let slot = py::int(py::item(p, "slot")?)?;
        let s = py::string(py::item(p, "side")?)?.to_lowercase();
        sequence.push(slot - 1 + 5 * i64::from(s != side));
    }
    let mut sorted = sequence.clone();
    sorted.sort_unstable();
    if sorted != (0..10).collect::<Vec<i64>>() {
        return Err(invalid("Each slot must pick once"));
    }
    let sequence: Vec<usize> = sequence.into_iter().map(|s| s as usize).collect();
    let randoms: Vec<f64> = (0..10 * samples).map(|_| rng.random()).collect();
    let n = candidates.len();
    let banned_ref = &banned;
    // Each simulated row evolves independently, so sample ranges run on separate threads.
    let simulate = |sequence: &[usize],
                    samples_range: std::ops::Range<usize>|
     -> ApiResult<(Vec<f64>, Vec<bool>, Vec<f64>)> {
        let first = samples_range.start;
        let mut buffer = Vec::with_capacity(prior.ids.len());
        // Rows of one sample are identical until the own pick, so that prefix is drawn once.
        let split = sequence
            .iter()
            .position(|&j| j == own)
            .unwrap_or(sequence.len());
        let mut state: Vec<[i64; 10]> = Vec::with_capacity(samples_range.len() * n);
        for sample in samples_range.clone() {
            let mut row = boards[sample];
            for &j in &sequence[..split] {
                let slot = turns[sample][j];
                if row[slot] == 0 {
                    let u = randoms[j * samples + sample];
                    row[slot] = prior.draw(&row, slot, banned_ref, u, &mut buffer)?;
                }
            }
            state.extend(std::iter::repeat_n(row, n));
        }
        let mut valid = vec![true; state.len()];
        let mut at_pick = vec![0f64; state.len()];
        for &j in &sequence[split..] {
            if j == own {
                if !locked {
                    at_pick.clear();
                    for s_local in 0..samples_range.len() {
                        let base_row = state[s_local * n];
                        for (k, &c) in candidates.iter().enumerate() {
                            let r = s_local * n + k;
                            valid[r] = !state[r].contains(&c);
                            state[r][role] = c;
                        }
                        at_pick.extend(model.predict_slot_sweep(&base_row, role, &candidates)?);
                    }
                }
                continue;
            }
            for (r, row) in state.iter_mut().enumerate() {
                let sample = first + r / n;
                let slot = turns[sample][j];
                if row[slot] != 0 {
                    continue;
                }
                let u = randoms[j * samples + sample];
                row[slot] = prior.draw(row, slot, banned_ref, u, &mut buffer)?;
            }
        }
        Ok((model.predict(&state)?, valid, at_pick))
    };
    let threads = std::thread::available_parallelism()
        .map_or(1, |t| t.get())
        .clamp(1, 4);
    let rollout = |sequence: &[usize]| -> ApiResult<(Vec<f64>, Vec<bool>, Vec<f64>)> {
        let chunk = samples.div_ceil(threads);
        let parts: Vec<ApiResult<(Vec<f64>, Vec<bool>, Vec<f64>)>> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..samples)
                .step_by(chunk)
                .map(|start| {
                    let simulate = &simulate;
                    scope.spawn(move || simulate(sequence, start..(start + chunk).min(samples)))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err(ApiError::Internal("rollout panicked".into())))
                })
                .collect()
        });
        let (mut values, mut valid, mut at_pick) = (Vec::new(), Vec::new(), Vec::new());
        for part in parts {
            let (v, ok, a) = part?;
            values.extend(v);
            valid.extend(ok);
            at_pick.extend(a);
        }
        Ok((values, valid, at_pick))
    };
    let (values, valid, at_pick) = rollout(&sequence)?;
    let expected = |values: &[f64], valid: &[bool], observed: &[f64]| -> ApiResult<f64> {
        let mut per_sample = Vec::with_capacity(samples);
        for s in 0..samples {
            let row = s * n..(s + 1) * n;
            let mut mass: Vec<f64> = row
                .clone()
                .map(|r| if valid[r] { weights[r - s * n] } else { 0.0 })
                .collect();
            if pairwise(&mass) == 0.0 {
                mass = row.clone().map(|r| f64::from(u8::from(valid[r]))).collect();
            }
            if pairwise(&mass) == 0.0 {
                return Err(invalid("No legal remaining pick"));
            }
            let max = observed[row.clone()]
                .iter()
                .copied()
                .fold(f64::NEG_INFINITY, f64::max);
            for (m, r) in mass.iter_mut().zip(row.clone()) {
                *m *= (observed[r] - max).exp();
            }
            let weighted: Vec<f64> = mass
                .iter()
                .zip(row.clone())
                .map(|(m, r)| m * values[r])
                .collect();
            per_sample.push(pairwise(&weighted) / pairwise(&mass));
        }
        Ok(mean(&per_sample))
    };
    let mut swap = serde_json::Value::Null;
    let mut swap_delta = f64::NEG_INFINITY;
    if !locked {
        let base = expected(&values, &valid, &at_pick)?;
        let position = sequence.iter().position(|&s| s == own).unwrap();
        for &j in &sequence[position + 1..] {
            let fixed = id_of(picks[j].get("championId"))? != 0
                && !picks[j].get("hover").is_some_and(py::truthy);
            if j >= 5 || fixed {
                continue;
            }
            let changed: Vec<usize> = sequence
                .iter()
                .map(|&t| {
                    if t == own {
                        j
                    } else if t == j {
                        own
                    } else {
                        t
                    }
                })
                .collect();
            let (v2, ok2, at2) = rollout(&changed)?;
            let delta = 100.0 * (expected(&v2, &ok2, &at2)? - base);
            if swap.is_null() || delta > swap_delta {
                swap_delta = delta;
                swap = json!({"slot": j + 1, "deltaPp": float(delta), "recommended": delta > 0.0, "isSimulatedOrder": true});
            }
        }
    }
    struct RankedRow {
        champion_id: i64,
        score: f64,
        synergy: f64,
        counter: f64,
        damage_mix: f64,
        sim_count: usize,
        blind_cvar_pp: f64,
        games: i64,
    }
    let role_total: i64 = prior.counts.iter().map(|c| c[role] as i64).sum();
    let min_games = MIN_ROLE_GAMES.max(role_total / MIN_ROLE_SHARE_DENOM);
    let mut rows: Vec<RankedRow> = Vec::new();
    // Hoist the constant `allies` boards (boards with enemy side zeroed and user role zeroed)
    // once outside the candidate loop instead of recomputing them for every candidate.
    let allies_boards: Vec<[i64; 10]> = boards
        .iter()
        .map(|b| {
            let mut a = *b;
            for x in a.iter_mut().skip(5) {
                *x = 0;
            }
            a[role] = 0;
            a
        })
        .collect();
    let pl = if locked {
        Vec::new()
    } else {
        model.predict(&allies_boards)?
    };
    let (pa_all, ps_by_sample, pp_by_sample) = if locked {
        (Vec::new(), Vec::new(), Vec::new())
    } else {
        let pa = model.predict_slot_sweep(&[0i64; 10], role, &candidates)?;
        let mut ps = Vec::with_capacity(samples);
        let mut pp = Vec::with_capacity(samples);
        for s in 0..samples {
            ps.push(model.predict_slot_sweep(&allies_boards[s], role, &candidates)?);
            pp.push(model.predict_slot_sweep(&boards[s], role, &candidates)?);
        }
        (pa, ps, pp)
    };
    let mut partial = vec![[0i64; 10]; samples];
    for (k, &c) in candidates.iter().enumerate() {
        let v: Vec<f64> = (0..samples)
            .filter(|&s| valid[s * n + k])
            .map(|s| values[s * n + k])
            .collect();
        if locked || v.is_empty() {
            continue;
        }
        for s in 0..samples {
            let mut p = boards[s];
            p[role] = c;
            partial[s] = p;
        }
        let pa_one = pa_all[k];
        let synergy = mean(
            &(0..samples)
                .map(|s| ps_by_sample[s][k] - pa_one - pl[s] + 0.5)
                .collect::<Vec<_>>(),
        );
        let counter = mean(
            &(0..samples)
                .map(|s| pp_by_sample[s][k] - ps_by_sample[s][k])
                .collect::<Vec<_>>(),
        );
        let mix: Vec<f32> = partial.iter().map(|p| model.damage_mix(p)).collect();
        let damage = f64::from(pairwise(&mix) / mix.len() as f32);
        let mut sorted_v = v.clone();
        sorted_v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let tail = (v.len() / 5).max(1);
        let vm = mean(&v);
        rows.push(RankedRow {
            champion_id: c,
            score: vm * 100.0,
            synergy: 100.0 * synergy,
            counter: 100.0 * counter,
            damage_mix: damage,
            sim_count: v.len(),
            blind_cvar_pp: 100.0 * (vm - mean(&sorted_v[..tail])),
            games: prior.counts[prior.index[&c]][role] as i64,
        });
    }
    let total_games: i64 = rows.iter().map(|r| r.games).sum();
    let role_mean = if rows.is_empty() {
        0.0
    } else if total_games > 0 {
        rows.iter().map(|r| (r.games as f64) * r.score).sum::<f64>() / (total_games as f64)
    } else {
        rows.iter().map(|r| r.score).sum::<f64>() / (rows.len() as f64)
    };
    let has_supported = rows.iter().any(|r| r.games >= min_games);
    for row in &mut rows {
        let g = row.games as f64;
        row.score = (g * row.score + SHRINKAGE_GAMES * role_mean) / (g + SHRINKAGE_GAMES);
    }
    rows.sort_by(|a, b| {
        let a_sup = !has_supported || a.games >= min_games;
        let b_sup = !has_supported || b.games >= min_games;
        b_sup
            .cmp(&a_sup)
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| b.games.cmp(&a.games))
            .then_with(|| a.champion_id.cmp(&b.champion_id))
    });
    let mut best_pool_choice: Option<(f64, f64, usize, i64)> = None;
    for (idx, row) in rows.iter().enumerate() {
        let Some(stats) = pool.iter().find(|slot| slot.champion_id == row.champion_id) else {
            continue;
        };
        let perf_raw = if let Some(m) = mastery
            .and_then(|m| m.as_object())
            .and_then(|m| m.get(&row.champion_id.to_string()))
        {
            100.0 * (py::num(m)? - 0.5)
        } else {
            100.0 * (stats.wins - 0.5 * stats.games) / (stats.games + PERSONAL_PRIOR_GAMES)
        };
        let perf_pp = perf_raw.clamp(-PERSONAL_PERF_CAP_PP, PERSONAL_PERF_CAP_PP);
        let recency = match stats.days_since_played {
            None => 1.0,
            Some(days) => {
                0.5 + 0.5 * (PERSONAL_RECENCY_HALF_DAYS / (PERSONAL_RECENCY_HALF_DAYS + days))
            }
        };
        let comfort_pp = PERSONAL_COMFORT_MAX_PP
            * (stats.games / (stats.games + PERSONAL_COMFORT_HALF))
            * recency;
        let pscore = row.score + perf_pp + comfort_pp;
        let better = match best_pool_choice {
            None => true,
            Some((best_score, best_games, best_idx, _)) => pscore
                .total_cmp(&best_score)
                .then_with(|| stats.games.total_cmp(&best_games))
                .then_with(|| best_idx.cmp(&idx))
                .is_gt(),
        };
        if better {
            best_pool_choice = Some((pscore, stats.games, idx, row.champion_id));
        }
    }
    let ranking: Vec<serde_json::Value> = rows
        .into_iter()
        .map(|row| {
            let reason = if has_supported && row.games < min_games {
                format!(
                    "{} simulated drafts; sparse role sample ({} < {} games)",
                    row.sim_count, row.games, min_games
                )
            } else {
                format!(
                    "{} legal simulated drafts including uncertain roles and hovers",
                    row.sim_count
                )
            };
            json!({
                "championId": row.champion_id,
                "score": float(row.score),
                "synergy": float(row.synergy),
                "counter": float(row.counter),
                "damageMix": float(row.damage_mix),
                "reason": reason,
                "blindCvarPp": float(row.blind_cvar_pp),
                "games": row.games,
                "confidence": "Low",
            })
        })
        .collect();
    let best_overall = ranking
        .first()
        .map(|r| r["championId"].clone())
        .unwrap_or(serde_json::Value::Null);
    let best_pool = best_pool_choice
        .map(|(_, _, _, cid)| json!(cid))
        .unwrap_or(serde_json::Value::Null);
    let pool_sum: f64 = pool.iter().map(|slot| slot.games + 1.0).sum();
    let mut out = Map::new();
    out.insert("scope".into(), json!("C4 · simulated responses"));
    out.insert("roleInference".into(), json!(inference));
    out.insert("ranking".into(), json!(ranking));
    out.insert("swap".into(), swap);
    out.insert("bestOverallBan".into(), best(0));
    out.insert("bestLaneBan".into(), best(1));
    out.insert("postLock".into(), serde_json::Value::Null);
    out.insert("bestOverallPick".into(), best_overall);
    out.insert("bestPoolPick".into(), best_pool);
    out.insert(
        "sparseHistory".into(),
        json!(pool_sum - (pool.len() as f64) < 10.0),
    );
    Ok(out)
}

fn draft_model(app: &App) -> ApiResult<std::sync::Arc<Value>> {
    match app.require_model("c4_draft")? {
        crate::app::Model::Draft(m) => Ok(m.clone()),
        _ => Err(ApiError::Internal("slot type".into())),
    }
}

/// The `draft` route of `create_app`.
pub fn route(app: &App, body: &serde_json::Value) -> ApiResult<serde_json::Value> {
    let model = draft_model(app)?;
    for s in ["blue", "red"] {
        if py::len(py::item(body, s)?)? != 5 {
            return Err(invalid("Invalid board"));
        }
    }
    let slot = py::num(py::item(body, "userPickSlot")?)?;
    if !(1.0..=5.0).contains(&slot) {
        return Err(invalid("Invalid board"));
    }
    let patch = py::get(body, "patch")?;
    let kit = match patch.is_some_and(py::truthy) {
        true => Some(app.kit(patch)?),
        false => None,
    };
    let matches = match py::get(body, "personalMatches")? {
        Some(v) => crate::routes::history(app, v)?,
        None => vec![],
    };
    let mut request = py::object(body)?.clone();
    request.insert("personalMatches".into(), serde_json::Value::Array(matches));
    let request = serde_json::Value::Object(request);
    let catalog = if py::get(body, "personalMatches")?.is_some_and(py::truthy) {
        Some(app.kit(patch)?)
    } else {
        None
    };
    let (request, report) = crate::personalization::personalize(&request, catalog.as_deref())?;
    let mut result = recommend(&model, &request, kit.as_deref())?;
    result.insert("personalization".into(), report);
    let side = py::string(py::item(body, "userSide")?)?.to_lowercase();
    let own = py::int(py::item(body, "userPickSlot")?)? - 1;
    let picks_side = py::item(body, &side)?;
    let locked = py::index(picks_side, own)?;
    let champion = py::get(locked, "championId")?;
    if champion.is_some_and(py::truthy) && !py::get(locked, "hover")?.is_some_and(py::truthy) {
        let champion = champion.unwrap().clone();
        let picks = |team: &str| -> ApiResult<Vec<serde_json::Value>> {
            let mut out = Vec::new();
            for (i, p) in py::array(py::item(body, team)?)?.iter().enumerate() {
                let is_locked = team == side && i as i64 == own.rem_euclid(5);
                if py::get(p, "championId")?.is_some_and(py::truthy) && !is_locked {
                    out.push(py::item(p, "championId")?.clone());
                }
            }
            Ok(out)
        };
        let enemy = if side == "blue" { "red" } else { "blue" };
        let mut loadout = json!({
            "patch": py::item(body, "patch")?,
            "role": py::item(body, "userRole")?,
            "champion": champion,
            "allyTeam": picks(&side)?,
            "enemyTeam": picks(enemy)?,
        });
        let opponents: Vec<_> = py::array(py::item(body, enemy)?)?
            .iter()
            .filter(|pick| {
                pick.get("roleOverride") == body.get("userRole")
                    && !pick.get("hover").is_some_and(py::truthy)
            })
            .filter_map(|pick| pick.get("championId").filter(|id| py::truthy(id)))
            .collect();
        if let [opponent] = opponents.as_slice() {
            loadout["laneOpponent"] = (*opponent).clone();
        }
        let plan = post_lock(&champion, || crate::routes::builds(app, &loadout));
        result.insert("postLock".into(), plan.unwrap_or(serde_json::Value::Null));
    }
    Ok(serde_json::Value::Object(result))
}

/// The C3 setup for a locked champion, or `None` when C3 cannot produce one: the slot is not
/// mounted, the champion, role or setup cell is missing, or the evaluation lacks a full page.
/// The post-lock plan is an add-on, so its failure leaves `postLock` null instead of failing the
/// draft recommendation the user asked for.
fn post_lock(
    champion: &serde_json::Value,
    evaluate: impl FnOnce() -> ApiResult<serde_json::Value>,
) -> Option<serde_json::Value> {
    match evaluate().and_then(|built| crate::choices::setup(&built, champion)) {
        Ok(plan) => Some(plan),
        Err(error) => {
            eprintln!("rift-ml-serve: postLock omitted for champion {champion}: {error}");
            None
        }
    }
}

#[cfg(test)]
mod post_lock_tests {
    use super::*;

    #[test]
    fn locked_champion_missing_from_c3_omits_post_lock() {
        let champion = json!(266);
        for failure in [
            ApiError::Untrained("c3_choices".into()),
            ApiError::Invalid("KeyError: 266".into()),
            ApiError::DataUnavailable("cells.json".into()),
            ApiError::Internal("slot type".into()),
        ] {
            assert!(post_lock(&champion, || Err(failure.clone())).is_none());
        }
        // An evaluation without a setup page (no `modelBest`, or one missing `shards`).
        assert!(post_lock(&champion, || Ok(json!({"ok": true}))).is_none());
        let partial = json!({"modelBest": {"runes": ["8005"], "spells": ["4"], "core1": []}});
        assert!(post_lock(&champion, || Ok(partial.clone())).is_none());
    }

    /// Every champion plays every role. Champion 9, released later, is by far the strongest.
    fn small_value() -> Value {
        let ids: Vec<i64> = (1..=30).collect();
        let strength = |c: usize| if c == 9 { 2.0 } else { c as f32 * 0.001 };
        let mut embedding = vec![[[0f32; WIDTH]; 5]; 31];
        for (c, roles) in embedding.iter_mut().enumerate() {
            roles.iter_mut().for_each(|role| role[0] = strength(c));
        }
        Value {
            kind: Kind::Legacy {
                embedding,
                scale: 1.0,
            },
            kits: vec![0.0; 31 * 8],
            kit_width: 8,
            roles: (0..10).map(|p| p % 5).collect(),
            n_kits: 31,
            policy: Policy {
                index: ids.iter().enumerate().map(|(i, &c)| (c, i)).collect(),
                slots: (0..31u32).map(|c| c.checked_sub(1)).collect(),
                counts: vec![[1000.0; 5]; 30],
                replies: vec![vec![0.0; 30]; 30],
                ids,
            },
        }
    }

    fn kit_without(missing: Option<i64>) -> Kit {
        let champion = crate::catalog::Champion {
            name: String::new(),
            physical: 0.0,
            magic: 0.0,
        };
        Kit {
            patch: String::new(),
            champions: (1..=30)
                .filter(|&c| Some(c) != missing)
                .map(|c| (c, champion.clone()))
                .collect(),
            items: HashMap::new(),
            store: HashMap::new(),
        }
    }

    #[test]
    fn a_champion_released_later_is_not_used_on_an_earlier_patch() {
        let model = small_value();
        let mut body = json!({
            "userSide": "blue", "userPickSlot": 1, "userRole": "TOP",
            "blue": [{}, {}, {}, {}, {}], "red": [{}, {}, {}, {}, {}],
        });
        let run = |body: &serde_json::Value, kit: Option<&Kit>| recommend(&model, body, kit);
        let current = run(&body, Some(&kit_without(None))).unwrap();
        assert_eq!(current["bestOverallPick"], 9);
        assert_eq!(current, run(&body, None).unwrap());

        // The same as a ban, which already covers picks, simulated replies and ban suggestions.
        body["pool"] = json!([{"championId": 9, "games": 50, "wins": 40}]);
        let earlier = kit_without(Some(9));
        let result = run(&body, Some(&earlier)).unwrap();
        body["bans"] = json!([9]);
        assert_eq!(result, run(&body, None).unwrap());
        assert_ne!(result["bestOverallPick"], 9);

        body["bans"] = json!([]);
        for pick in [
            json!({"championId": 9}),
            json!({"championId": 9, "hover": true}),
        ] {
            body["red"][1] = pick;
            assert!(
                matches!(run(&body, Some(&earlier)), Err(ApiError::Invalid(m)) if m == "Unknown champion")
            );
        }
    }

    #[test]
    fn locked_champion_in_c3_returns_setup() {
        let built = json!({"modelBest": {
            "runes": ["8005", "9111", "9104", "8014", "8139", "8135"],
            "shards": ["5005", "5008", "5011"],
            "spells": ["4", "14"],
            "builds": [],
            "core1": ["3031", "3006"],
        }});
        let plan = post_lock(&json!(266), || Ok(built.clone())).unwrap();
        assert_eq!(plan["championId"], 266);
        assert_eq!(plan["primary"], json!(["8005", "9111", "9104", "8014"]));
        assert_eq!(plan["secondary"], json!(["8139", "8135"]));
        assert_eq!(plan["shards"].as_array().unwrap().len(), 3);
        assert_eq!(plan["build"], json!(["3031", "3006"]));
    }
}
