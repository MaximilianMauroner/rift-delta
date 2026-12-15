//! Bit-exact Rust port of `rift_ml.world_model.features` encoding.
//!
//! [`encode_match`] mirrors Python `encode()` / `_encode_fast()` for one match held in
//! memory, and [`assign_roles`] mirrors `assign_roles()` with an optional [`RolePrior`] in
//! the legacy per-pick layout (`{"<champion>": [[creation_ms, [5 counts]], ...]}`) or the
//! daily `role-prior-utc-day-v1` layout.
//! Every float follows the NumPy dtype path of the Python code: float64 Python arithmetic
//! rounded once to float32, float32 ufuncs for scaling, and NumPy's AVX2 float32 `log`
//! ([`numpy_log_f32`]) for the role permutation scores.

use std::collections::HashMap;
use std::fmt;

pub mod derive;
pub mod form;
pub mod rows;
pub mod structure;

pub use derive::{
    FIELDS, HISTORY, IDX_EXTRA, IDX_LEGENDARIES, IDX_STRUCTURE, IDX_TOTAL_GOLD, IDX_TURRET0,
    N_FIELDS, N_HISTORY, RECENT_MS, ROLE0, SHARES0, derive, set_off_role,
};
pub use form::{FormRow, form_vector};
pub use structure::{STRUCTURE_SIZE, Timeline};

/// Number of players per frame.
pub const PLAYERS: usize = 10;
/// `features.RECENT`: objectives whose `<name>_last_ms` feeds a recency column.
pub const RECENT: [&str; 3] = ["atakhan", "dragon", "herald"];
/// Width of the team block written per side: `IDX_TURRET0..IDX_LEGENDARIES`.
pub const TEAM_WIDTH: usize = IDX_LEGENDARIES - IDX_TURRET0;
/// `NON_STAT_PLAYER` length (14 frame stats, living, respawn_s, has_baron, has_elder).
pub const N_NON_STAT: usize = 18;
/// `CHAMPION_STATS` length.
pub const N_CHAMPION_STATS: usize = 25;
/// Number of `OBJECTIVES`.
pub const N_OBJECTIVES: usize = 7;
/// Floats per row of the `(rows, 10, N_FIELDS)` tensor.
pub const ROW: usize = PLAYERS * N_FIELDS;

pub const FRAME_STATS: [&str; 14] = [
    "total_gold",
    "current_gold",
    "xp",
    "level",
    "cs",
    "kills",
    "deaths",
    "assists",
    "pos_x",
    "pos_y",
    "physical_damage_to_champions",
    "magic_damage_to_champions",
    "true_damage_to_champions",
    "damage_taken",
];
pub const NON_STAT_PLAYER: [&str; N_NON_STAT] = [
    "total_gold",
    "current_gold",
    "xp",
    "level",
    "cs",
    "kills",
    "deaths",
    "assists",
    "pos_x",
    "pos_y",
    "physical_damage_to_champions",
    "magic_damage_to_champions",
    "true_damage_to_champions",
    "damage_taken",
    "living",
    "respawn_s",
    "has_baron",
    "has_elder",
];
pub const CHAMPION_STATS: [&str; N_CHAMPION_STATS] = [
    "abilityHaste",
    "abilityPower",
    "armor",
    "armorPen",
    "armorPenPercent",
    "attackDamage",
    "attackSpeed",
    "bonusArmorPenPercent",
    "bonusMagicPenPercent",
    "ccReduction",
    "cooldownReduction",
    "health",
    "healthMax",
    "healthRegen",
    "lifesteal",
    "magicPen",
    "magicPenPercent",
    "magicResist",
    "movementSpeed",
    "omnivamp",
    "physicalVamp",
    "power",
    "powerMax",
    "powerRegen",
    "spellVamp",
];
pub const OBJECTIVES: [&str; N_OBJECTIVES] = [
    "baron", "elder", "dragon", "soul", "grub", "herald", "atakhan",
];

/// `features.SCALE` (float32 values, all exactly representable).
pub const SCALE: [f32; N_NON_STAT + N_CHAMPION_STATS] = {
    let head: [f32; N_NON_STAT] = [
        10000.0, 2000.0, 10000.0, 18.0, 200.0, 10.0, 10.0, 15.0, 15000.0, 15000.0, 20000.0,
        20000.0, 5000.0, 30000.0, 1.0, 60.0, 1.0, 1.0,
    ];
    let mut out = [100.0f32; N_NON_STAT + N_CHAMPION_STATS];
    let mut i = 0;
    while i < N_NON_STAT {
        out[i] = head[i];
        i += 1;
    }
    // health, healthMax, power, powerMax
    out[N_NON_STAT + 11] = 3000.0;
    out[N_NON_STAT + 12] = 3000.0;
    out[N_NON_STAT + 21] = 3000.0;
    out[N_NON_STAT + 22] = 3000.0;
    out
};

/// `INV_SCALE = (1.0 / SCALE).astype(float32)`; NumPy 2 computes this in float32.
pub fn inv_scale() -> [f32; N_NON_STAT + N_CHAMPION_STATS] {
    SCALE.map(|s| 1.0f32 / s)
}

/// Python exception class plus message, so callers can re-raise the same error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodeError {
    pub kind: &'static str,
    pub message: String,
}

impl EncodeError {
    pub fn value(message: impl Into<String>) -> Self {
        Self {
            kind: "ValueError",
            message: message.into(),
        }
    }
    pub fn type_error(message: impl Into<String>) -> Self {
        Self {
            kind: "TypeError",
            message: message.into(),
        }
    }
    pub fn key(message: impl Into<String>) -> Self {
        Self {
            kind: "KeyError",
            message: message.into(),
        }
    }
    pub fn index(message: impl Into<String>) -> Self {
        Self {
            kind: "IndexError",
            message: message.into(),
        }
    }
}

impl fmt::Display for EncodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for EncodeError {}

pub type Result<T> = std::result::Result<T, EncodeError>;

/// `write_native_catalog` payload version (2 adds the legendary item flags).
pub const CATALOG_VERSION: u32 = 2;

/// The C1 catalog subset `encode` reads: `patches`, `champions_ids`,
/// `champions_raw.any(-1)` and `items_ids`.
#[derive(Debug, Clone)]
pub struct Catalog {
    pub patches: Vec<String>,
    pub champion_ids: Vec<i64>,
    /// `[patch][champion]`, i.e. `champions_raw.any(-1)`.
    pub champion_available: Vec<Vec<bool>>,
    /// Sorted ascending (as `np.searchsorted` assumes).
    pub item_ids: Vec<i64>,
    /// `legendary_lookup(data)`: flat item feature -> completed legendary flag (0 or 1).
    pub legendary: Vec<f32>,
    patch_map: HashMap<String, usize>,
    champ_map: HashMap<i64, usize>,
}

impl Catalog {
    pub fn new(
        patches: Vec<String>,
        champion_ids: Vec<i64>,
        champion_available: Vec<Vec<bool>>,
        item_ids: Vec<i64>,
    ) -> Result<Self> {
        if champion_available.len() != patches.len()
            || champion_available
                .iter()
                .any(|r| r.len() != champion_ids.len())
        {
            return Err(EncodeError::value("champions_available shape mismatch"));
        }
        if item_ids.is_empty() {
            return Err(EncodeError::value("items_ids is empty"));
        }
        // Dict comprehensions keep the last duplicate.
        let patch_map = patches
            .iter()
            .enumerate()
            .map(|(i, p)| (p.clone(), i))
            .collect();
        let champ_map = champion_ids
            .iter()
            .enumerate()
            .map(|(i, &c)| (c, i))
            .collect();
        let legendary = vec![0.0; patches.len() * item_ids.len()];
        Ok(Self {
            patches,
            champion_ids,
            champion_available,
            item_ids,
            legendary,
            patch_map,
            champ_map,
        })
    }

    /// Set `legendary_lookup(data)` from `[patch][item]` flags; item 0 is never legendary.
    pub fn with_legendary(mut self, flags: &[Vec<bool>]) -> Result<Self> {
        let n = self.item_ids.len();
        if flags.len() != self.patches.len() || flags.iter().any(|r| r.len() != n) {
            return Err(EncodeError::value("legendary shape mismatch"));
        }
        for (p, row) in flags.iter().enumerate() {
            for (i, &flag) in row.iter().enumerate() {
                self.legendary[p * n + i] = if flag && i != 0 { 1.0 } else { 0.0 };
            }
        }
        Ok(self)
    }

    /// Parse the JSON written by `rift_ml.world_model.features.write_native_catalog`.
    pub fn from_json(text: &str) -> std::result::Result<Self, String> {
        #[derive(serde::Deserialize)]
        struct Raw {
            version: u32,
            n_fields: Option<usize>,
            patches: Vec<String>,
            champions_ids: Vec<i64>,
            champions_available: Vec<Vec<bool>>,
            items_ids: Vec<i64>,
            legendary: Vec<Vec<bool>>,
        }
        let raw: Raw = serde_json::from_str(text).map_err(|e| e.to_string())?;
        if raw.version != CATALOG_VERSION {
            return Err(format!("unsupported catalog version {}", raw.version));
        }
        if let Some(n) = raw.n_fields
            && n != N_FIELDS
        {
            return Err(format!(
                "catalog expects {n} fields, encoder has {N_FIELDS}"
            ));
        }
        Self::new(
            raw.patches,
            raw.champions_ids,
            raw.champions_available,
            raw.items_ids,
        )
        .and_then(|c| c.with_legendary(&raw.legendary))
        .map_err(|e| e.to_string())
    }

    pub fn patch_index(&self, patch: Option<&str>) -> Result<usize> {
        match patch {
            Some(p) => self
                .patch_map
                .get(p)
                .copied()
                .ok_or_else(|| EncodeError::key(format!("'{p}'"))),
            None => Err(EncodeError::key("None")),
        }
    }

    pub fn champion_index(&self, champion: i64) -> Option<usize> {
        self.champ_map.get(&champion).copied()
    }

    /// `legendary[int(feature)]` for an item feature column value.
    pub fn legendary_of(&self, feature: f32) -> f32 {
        self.legendary[feature as i64 as usize]
    }

    /// `np.searchsorted(items, raw).clip(max=len-1)` followed by the equality mask.
    pub fn item_feature(&self, patch: usize, raw: i64) -> f32 {
        let n = self.item_ids.len();
        let i = self.item_ids.partition_point(|&v| v < raw).min(n - 1);
        if self.item_ids[i] == raw && raw != 0 {
            (patch * n + i) as i64 as f32
        } else {
            0.0
        }
    }
}

/// `matches.parquet` columns that `read_games` keeps in `Game.match`.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchRow {
    pub match_id: String,
    pub creation_ms: i64,
    pub end_ms: Option<i64>,
    pub patch: Option<String>,
    pub blue_win: Option<bool>,
    pub champions: Vec<Option<i64>>,
}

/// One `history.parquet` row; `None` is a Parquet null.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HistoryRow {
    pub player_slot: Option<i64>,
    pub games: Option<i64>,
    pub wins: Option<i64>,
    pub champ_games: Option<i64>,
    pub champ_wins: Option<i64>,
    pub role_counts: Option<Vec<Option<i64>>>,
    pub recent_games: Option<i64>,
    pub recent_wins: Option<i64>,
    pub session_games: Option<i64>,
    pub skill: Option<f64>,
    pub skill_var: Option<f64>,
    /// gold, xp, dmg, vision, death.
    pub residuals: [Option<f64>; 5],
    pub last_end_ms: Option<i64>,
    pub pregame_rank_mmr: Option<f64>,
    pub pregame_rank_observed: Option<bool>,
    pub rank_as_of_ms: Option<i64>,
    /// FormStream row merged by `read_games`; `None` encodes `has_form = 0`.
    pub form: Option<FormRow>,
}

/// One non-partial `frames.parquet` row, already decoded with Python's null semantics:
/// NaN marks nulls that NumPy turns into NaN; `Option` marks nulls that raise in Python.
#[derive(Debug, Clone, PartialEq)]
pub struct FrameRow {
    pub frame_idx: i32,
    pub timestamp_ms: Option<i64>,
    /// `NON_STAT_PLAYER` values per player (bool as 0/1, null as NaN).
    pub player: [[f64; PLAYERS]; N_NON_STAT],
    /// `CHAMPION_STATS` per player (null struct or null field as 0).
    pub champion_stats: [[f64; N_CHAMPION_STATS]; PLAYERS],
    pub items: [[i64; 6]; PLAYERS],
    /// `turrets_remaining` (null element as NaN).
    pub turrets: [[f64; 3]; 2],
    pub inhibitor_respawn_s: [[Option<f64>; 3]; 2],
    /// `<objective>_count[side]` in `OBJECTIVES` order (null element as NaN).
    pub objectives: [[f64; 2]; N_OBJECTIVES],
    pub baron_buff_s: [Option<f64>; 2],
    pub elder_buff_s: [Option<f64>; 2],
    /// `<objective>_last_ms[side]` in `RECENT` order (missing column or null as `None`).
    pub recent: [[Option<i64>; 2]; 3],
}

impl Default for FrameRow {
    fn default() -> Self {
        Self {
            frame_idx: 0,
            timestamp_ms: Some(0),
            player: [[0.0; PLAYERS]; N_NON_STAT],
            champion_stats: [[0.0; N_CHAMPION_STATS]; PLAYERS],
            items: [[0; 6]; PLAYERS],
            turrets: [[0.0; 3]; 2],
            inhibitor_respawn_s: [[Some(0.0); 3]; 2],
            objectives: [[0.0; 2]; N_OBJECTIVES],
            baron_buff_s: [Some(0.0); 2],
            elder_buff_s: [Some(0.0); 2],
            recent: [[None; 2]; 3],
        }
    }
}

fn need<T>(v: Option<T>) -> Result<T> {
    v.ok_or_else(|| EncodeError::type_error("unsupported operand type: 'NoneType'"))
}

/// `features.history_vector(row, start)` rounded to float32.
pub fn history_vector(row: &HistoryRow, start: i64) -> Result<[f32; N_HISTORY]> {
    let games = row.games;
    let games_truthy = games.is_some_and(|g| g != 0);
    let ranked = row.pregame_rank_observed;
    if games_truthy && need(row.last_end_ms)? >= start {
        return Err(EncodeError::value("Future history"));
    }
    if ranked == Some(true) && need(row.rank_as_of_ms)? >= start {
        return Err(EncodeError::value("Future history"));
    }
    let games = need(games)?;
    let g = games as f64;
    let mut v = [0f64; N_HISTORY];
    v[0] = if games != 0 { 1.0 } else { 0.0 };
    v[1] = g.ln_1p();
    v[2] = (need(row.wins)? + 5) as f64 / (games + 10) as f64;
    let champ_games = need(row.champ_games)?;
    v[3] = (champ_games as f64).ln_1p();
    v[4] = (need(row.champ_wins)? + 5) as f64 / (10 + champ_games) as f64;
    let counts = need(row.role_counts.as_ref())?;
    if counts.len() != 5 {
        return Err(EncodeError::value("role_counts must have 5 entries"));
    }
    let denom = games.max(1) as f64;
    for (k, c) in counts.iter().enumerate() {
        v[5 + k] = need(*c)? as f64 / denom;
    }
    let recent = need(row.recent_games)?;
    v[10] = recent as f64 / 20.0;
    v[11] = (need(row.recent_wins)? + 5) as f64 / (10 + recent) as f64;
    v[12] = need(row.session_games)? as f64 / 10.0;
    v[13] = row.skill.unwrap_or(f64::NAN);
    v[14] = if games != 0 {
        row.skill_var.unwrap_or(f64::NAN)
    } else {
        0.0
    };
    for (k, r) in row.residuals.iter().enumerate() {
        v[15 + k] = r.unwrap_or(f64::NAN);
    }
    v[20] = match ranked {
        Some(true) => 1.0,
        Some(false) => 0.0,
        None => f64::NAN,
    };
    v[21] = if ranked == Some(true) {
        need(row.pregame_rank_mmr)? / 3000.0
    } else {
        0.0
    };
    if let Some(form) = &row.form {
        let form = form_vector(form, start, v[4])?;
        v[22..37].copy_from_slice(&form);
    }
    // v[37] is off_role, set by derive().
    Ok(v.map(|x| x as f32))
}

/// `fit_role_prior` output in either storage format read by `role_prior_counts`.
///
/// * Legacy (no `"format"` key): `{"<champion>": [[creation_ms, [5 counts]], ...]}`, a
///   lobby sees the last entry with `creation_ms` strictly earlier.
/// * `role-prior-utc-day-v1`: `{"format", "bucket_ms", "roles", "champions":
///   {"<champion>": {"days": [...], "counts": [[5 counts], ...]}}}`, a lobby on day
///   `creation_ms // bucket_ms` sees the last day strictly earlier.
#[derive(Debug, Clone, PartialEq)]
pub enum RolePrior {
    Legacy(HashMap<String, Vec<(f64, [f64; 5])>>),
    Daily {
        bucket_ms: i64,
        champions: HashMap<String, Vec<(i64, [f64; 5])>>,
    },
}

impl Default for RolePrior {
    fn default() -> Self {
        Self::Legacy(HashMap::new())
    }
}

/// Role order the daily format must declare (`soloq_schema.ROLES`).
pub const ROLES: [&str; 5] = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
pub const ROLE_PRIOR_FORMAT: &str = "role-prior-utc-day-v1";

fn counts5(value: &serde_json::Value) -> std::result::Result<[f64; 5], String> {
    let counts = value
        .as_array()
        .filter(|c| c.len() == 5)
        .ok_or("bad prior counts")?;
    let mut c = [0f64; 5];
    for (k, v) in counts.iter().enumerate() {
        c[k] = v.as_f64().ok_or("bad prior count")?;
    }
    Ok(c)
}

/// `bisect_left` over a key extracted from ascending entries.
fn bisect_left<T>(series: &[T], less: impl Fn(&T) -> bool) -> usize {
    let (mut lo, mut hi) = (0usize, series.len());
    while lo < hi {
        let mid = (lo + hi) / 2;
        if less(&series[mid]) {
            lo = mid + 1
        } else {
            hi = mid
        }
    }
    lo
}

impl RolePrior {
    pub fn from_value(value: &serde_json::Value) -> std::result::Result<Self, String> {
        let object = value
            .as_object()
            .ok_or("role prior must be a JSON object")?;
        if let Some(format) = object.get("format") {
            if format.as_str() != Some(ROLE_PRIOR_FORMAT) {
                return Err("Unsupported role prior format".into());
            }
            let roles: Vec<&str> = object
                .get("roles")
                .and_then(|r| r.as_array())
                .map(|r| r.iter().filter_map(|v| v.as_str()).collect())
                .unwrap_or_default();
            if roles != ROLES {
                return Err("Unsupported role prior format".into());
            }
            let bucket_ms = object
                .get("bucket_ms")
                .and_then(|b| b.as_i64())
                .filter(|&b| b > 0)
                .ok_or("bad bucket_ms")?;
            let entries = object
                .get("champions")
                .and_then(|c| c.as_object())
                .ok_or("role prior champions must be an object")?;
            let mut champions = HashMap::with_capacity(entries.len());
            for (champion, entry) in entries {
                let days = entry
                    .get("days")
                    .and_then(|d| d.as_array())
                    .ok_or("bad days")?;
                let counts = entry
                    .get("counts")
                    .and_then(|c| c.as_array())
                    .ok_or("bad counts")?;
                if days.len() != counts.len() {
                    return Err("days and counts differ in length".into());
                }
                let series = days
                    .iter()
                    .zip(counts)
                    .map(|(d, c)| Ok((d.as_i64().ok_or("bad day")?, counts5(c)?)))
                    .collect::<std::result::Result<Vec<_>, String>>()?;
                champions.insert(champion.clone(), series);
            }
            return Ok(Self::Daily {
                bucket_ms,
                champions,
            });
        }
        let mut series = HashMap::with_capacity(object.len());
        for (champion, entries) in object {
            let entries = entries
                .as_array()
                .ok_or("role prior series must be a list")?;
            let mut out = Vec::with_capacity(entries.len());
            for entry in entries {
                let pair = entry
                    .as_array()
                    .filter(|p| p.len() == 2)
                    .ok_or("bad prior entry")?;
                // Timestamps stay f64: Python compares ints and floats alike.
                let ts = pair[0].as_f64().ok_or("bad prior timestamp")?;
                out.push((ts, counts5(&pair[1])?));
            }
            series.insert(champion.clone(), out);
        }
        Ok(Self::Legacy(series))
    }

    pub fn from_json(text: &str) -> std::result::Result<Self, String> {
        let value: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        Self::from_value(&value)
    }

    /// `role_prior_counts(prior, champion, creation_ms)`; `champion` is `str(c)`.
    pub fn counts_before(&self, champion: &str, creation_ms: i64) -> Option<&[f64; 5]> {
        match self {
            Self::Legacy(map) => {
                let series = map.get(champion)?;
                let key = creation_ms as f64;
                // [ts, counts] < [key] iff ts < key.
                let j = bisect_left(series, |e| e.0 < key);
                (j > 0).then(|| &series[j - 1].1)
            }
            Self::Daily {
                bucket_ms,
                champions,
            } => {
                let series = champions.get(champion)?;
                let day = creation_ms.div_euclid(*bucket_ms);
                let j = bisect_left(series, |e| e.0 < day);
                (j > 0).then(|| &series[j - 1].1)
            }
        }
    }

    /// `role_prior_champions(prior)`.
    pub fn champions(&self) -> usize {
        match self {
            Self::Legacy(map) => map.len(),
            Self::Daily { champions, .. } => champions.len(),
        }
    }
}

/// NumPy's AVX2/AVX512F float32 `log` (`simd_log_FLOAT`, numpy/_core/src/umath/
/// loops_exponent_log.dispatch.c.src). It is not correctly rounded, so role argmax ties
/// only match the Python path when this exact sequence of float32 operations is used.
/// The coefficients are NumPy's `NPY_COEFF_*_LOGf` literals, rounded to f32 by the compiler
/// exactly as the C `f` suffix does.
#[allow(clippy::excessive_precision)]
pub fn numpy_log_f32(x_in: f32) -> f32 {
    const P0: f32 = 0.0;
    const P1: f32 = 9.999999999999998702752e-01;
    const P2: f32 = 2.112677543073053063722e+00;
    const P3: f32 = 1.480000633576506585156e+00;
    const P4: f32 = 3.808837741388407920751e-01;
    const P5: f32 = 2.589979117907922693523e-02;
    const Q0: f32 = 1.0;
    const Q1: f32 = 2.612677543073109236779e+00;
    const Q2: f32 = 2.453006071784736363091e+00;
    const Q3: f32 = 9.864942958519418960339e-01;
    const Q4: f32 = 1.546476374983906719538e-01;
    const Q5: f32 = 5.875095403124574342950e-03;
    const LOGE2: f32 = std::f32::consts::LN_2;
    const SQRT1_2: f32 = std::f32::consts::FRAC_1_SQRT_2;
    if x_in.is_nan() {
        return f32::NAN;
    }
    if x_in < 0.0 {
        return -f32::NAN;
    }
    if x_in == 0.0 {
        return f32::NEG_INFINITY;
    }
    if x_in == f32::INFINITY {
        return f32::INFINITY;
    }
    let denormal = x_in < f32::MIN_POSITIVE;
    let x = if denormal {
        x_in * f32::from_bits(0x7180_0000)
    } else {
        x_in
    };
    let bits = x.to_bits();
    let mut exponent = ((bits >> 23) as i32 - 0x7E) as f32;
    if denormal {
        exponent -= 100.0;
    }
    let mut m = f32::from_bits((bits & 0x7f_ffff) | (126 << 23));
    if m <= SQRT1_2 {
        m = m + m;
        exponent -= 1.0;
    }
    let m = m - 1.0;
    let mut num = P5.mul_add(m, P4);
    num = num.mul_add(m, P3);
    num = num.mul_add(m, P2);
    num = num.mul_add(m, P1);
    num = num.mul_add(m, P0);
    let mut den = Q5.mul_add(m, Q4);
    den = den.mul_add(m, Q3);
    den = den.mul_add(m, Q2);
    den = den.mul_add(m, Q1);
    den = den.mul_add(m, Q0);
    exponent.mul_add(LOGE2, num / den)
}

/// The 120 permutations of `range(5)` in `itertools.permutations` order.
pub fn assignments() -> &'static [[usize; 5]; 120] {
    static TABLE: std::sync::OnceLock<[[usize; 5]; 120]> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let mut out = [[0usize; 5]; 120];
        let mut n = 0;
        // Lexicographic order equals itertools.permutations order for sorted input.
        for a in 0..5 {
            for b in 0..5 {
                for c in 0..5 {
                    for d in 0..5 {
                        for e in 0..5 {
                            let p = [a, b, c, d, e];
                            let mut seen = [false; 5];
                            if p.iter().all(|&v| !std::mem::replace(&mut seen[v], true)) {
                                out[n] = p;
                                n += 1;
                            }
                        }
                    }
                }
            }
        }
        out
    })
}

/// Role index per slot computed by `assign_roles` from the pregame role shares
/// (`x[0, :, SHARES]`) and the optional prior.
pub fn role_assignment(
    shares: &[[f32; 5]; PLAYERS],
    champions: &[Option<i64>],
    creation_ms: i64,
    prior: Option<&RolePrior>,
) -> [usize; PLAYERS] {
    let mut scores = [[0f32; 5]; PLAYERS];
    for (s, row) in scores.iter_mut().enumerate() {
        for k in 0..5 {
            row[k] = shares[s][k] * 5.0 + 0.5;
        }
    }
    if let Some(prior) = prior {
        for (i, c) in champions.iter().enumerate().take(PLAYERS) {
            let key = c.map_or_else(|| "None".to_string(), |c| c.to_string());
            if let Some(counts) = prior.counts_before(&key, creation_ms) {
                for k in 0..5 {
                    scores[i][k] = (scores[i][k] as f64 * (counts[k] + 0.5)) as f32;
                }
            }
        }
    }
    let mut roles = [0usize; PLAYERS];
    for start in [0, 5] {
        let mut logp = [[0f32; 5]; 5];
        for r in 0..5 {
            for k in 0..5 {
                logp[r][k] = numpy_log_f32(scores[start + r][k]);
            }
        }
        let mut best = 0usize;
        let mut best_v = f32::NEG_INFINITY;
        for (n, perm) in assignments().iter().enumerate() {
            let mut sum = 0f32;
            for (r, &k) in perm.iter().enumerate() {
                sum += logp[r][k];
            }
            // np.argmax: first maximum, and the first NaN wins outright.
            if sum.is_nan() {
                best = n;
                break;
            }
            if n == 0 || sum > best_v {
                best = n;
                best_v = sum;
            }
        }
        for (r, &k) in assignments()[best].iter().enumerate() {
            roles[start + r] = k;
        }
    }
    roles
}

/// In-place `assign_roles(game, prior)` on a `(n_rows, 10, N_FIELDS)` tensor.
pub fn assign_roles(
    x: &mut [f32],
    champions: &[Option<i64>],
    creation_ms: i64,
    prior: Option<&RolePrior>,
) {
    let mut shares = [[0f32; 5]; PLAYERS];
    for (s, row) in shares.iter_mut().enumerate() {
        row.copy_from_slice(&x[s * N_FIELDS + SHARES0..s * N_FIELDS + SHARES0 + 5]);
    }
    let roles = role_assignment(&shares, champions, creation_ms, prior);
    for row in x.as_chunks_mut::<ROW>().0 {
        for (s, &role) in roles.iter().enumerate() {
            let cell = &mut row[s * N_FIELDS + ROLE0..s * N_FIELDS + ROLE0 + 5];
            cell.fill(0.0);
            cell[role] = 1.0;
        }
    }
}

/// Everything in a game's tensor that does not depend on the frame: the pregame row.
#[derive(Debug, Clone, PartialEq)]
pub struct GameStatic {
    pub patch: usize,
    pub champion: [f32; PLAYERS],
    pub history: [[f32; N_HISTORY]; PLAYERS],
    pub roles: [usize; PLAYERS],
    /// Structure events of the match when the lake has a structure source
    /// (`structure.parquet` or `events.parquet`); `None` encodes `has_structure = 0`.
    pub structure: Option<Timeline>,
}

impl GameStatic {
    /// Write row 0 (`x[0]`) into `out` (length [`ROW`]).
    pub fn write_pregame(&self, out: &mut [f32]) {
        out.fill(0.0);
        self.write_static(out);
        derive(out);
    }

    fn write_static(&self, out: &mut [f32]) {
        for s in 0..PLAYERS {
            let a = &mut out[s * N_FIELDS..(s + 1) * N_FIELDS];
            a[2] = self.champion[s];
            a[ROLE0..ROLE0 + 5].fill(0.0);
            a[ROLE0 + self.roles[s]] = 1.0;
            a[HISTORY..].copy_from_slice(&self.history[s]);
        }
    }
}

/// Champion columns, history columns and role assignment for one match.
pub fn prepare_game(
    m: &MatchRow,
    history: &[HistoryRow],
    catalog: &Catalog,
    prior: Option<&RolePrior>,
    structure: Option<Timeline>,
) -> Result<GameStatic> {
    let p = catalog.patch_index(m.patch.as_deref())?;
    let n_champs = catalog.champion_ids.len();
    let mut champion = [0f32; PLAYERS];
    if m.champions.len() > PLAYERS {
        return Err(EncodeError::index("champions has more than 10 entries"));
    }
    for (s, c) in m.champions.iter().enumerate() {
        let i = c.and_then(|c| catalog.champion_index(c));
        match i {
            Some(i) if catalog.champion_available[p][i] => {
                champion[s] = (p * n_champs + i) as i64 as f32;
            }
            _ => return Err(EncodeError::value("Champion absent on patch")),
        }
    }
    let mut hist = [[0f32; N_HISTORY]; PLAYERS];
    for row in history {
        let slot = need(row.player_slot)?;
        let s = if slot < 0 {
            slot + PLAYERS as i64
        } else {
            slot
        };
        if !(0..PLAYERS as i64).contains(&s) {
            return Err(EncodeError::index(format!(
                "index {slot} is out of bounds for axis 1 with size 10"
            )));
        }
        hist[s as usize] = history_vector(row, m.creation_ms)?;
    }
    let mut shares = [[0f32; 5]; PLAYERS];
    for s in 0..PLAYERS {
        shares[s].copy_from_slice(&hist[s][5..10]);
    }
    let roles = role_assignment(&shares, &m.champions, m.creation_ms, prior);
    Ok(GameStatic {
        patch: p,
        champion,
        history: hist,
        roles,
        structure,
    })
}

/// Write the full row `x[t]` for one frame into `out` (length [`ROW`]).
pub fn encode_frame(
    game: &GameStatic,
    f: &FrameRow,
    catalog: &Catalog,
    inv_scale: &[f32; N_NON_STAT + N_CHAMPION_STATS],
    out: &mut [f32],
) -> Result<()> {
    out.fill(0.0);
    game.write_static(out);
    let stamp = need(f.timestamp_ms)?;
    let minute = (stamp as f64 / 60000.0) as f32;
    let counts = game.structure.as_ref().map(|t| t.counts_at(stamp));
    let mut team = [[0f32; TEAM_WIDTH]; 2];
    for (side, t) in team.iter_mut().enumerate() {
        for k in 0..3 {
            t[k] = f.turrets[side][k] as f32;
            t[3 + k] = (need(f.inhibitor_respawn_s[side][k])? / 300.0) as f32;
        }
        for k in 0..N_OBJECTIVES {
            t[6 + k] = f.objectives[k][side] as f32;
        }
        t[13] = (need(f.baron_buff_s[side])? / 180.0) as f32;
        t[14] = (need(f.elder_buff_s[side])? / 150.0) as f32;
        for (k, last) in f.recent.iter().enumerate() {
            t[15 + k] = match last[side] {
                Some(last) if last <= stamp => {
                    (1.0 - (stamp - last) as f64 / RECENT_MS).max(0.0) as f32
                }
                _ => 0.0,
            };
        }
        let s = &mut t[IDX_STRUCTURE - IDX_TURRET0..];
        if let Some(c) = &counts {
            let n = structure::DRAGON_TYPES.len();
            s[0] = 1.0;
            for lane in 0..3 {
                s[1 + lane] = (f64::from(c[3 * side + lane]) / 10.0) as f32;
            }
            s[4] = (f64::from(c[6 + side]) / 2.0) as f32;
            for k in 0..n {
                s[5 + k] = c[8 + n * side + k] as f32;
            }
        }
    }
    for s in 0..PLAYERS {
        let a = &mut out[s * N_FIELDS..(s + 1) * N_FIELDS];
        a[0] = minute;
        a[1] = 1.0;
        for k in 0..6 {
            a[3 + k] = catalog.item_feature(game.patch, f.items[s][k]);
        }
        for k in 0..N_NON_STAT + N_CHAMPION_STATS {
            let v = if k < N_NON_STAT {
                f.player[k][s] as f32
            } else {
                f.champion_stats[s][k - N_NON_STAT] as f32
            };
            a[IDX_TOTAL_GOLD + k] = nan_to_num(v) * inv_scale[k];
        }
        a[IDX_TURRET0..IDX_LEGENDARIES].copy_from_slice(&team[s / 5]);
        let mut legendaries = catalog.legendary_of(a[3]);
        for &item in &a[4..9] {
            legendaries += catalog.legendary_of(item);
        }
        a[IDX_LEGENDARIES] = legendaries;
    }
    derive(out);
    Ok(())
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

/// One encoded game, as `features.Game` minus the match metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct EncodedGame {
    /// Row-major `(n_rows, 10, N_FIELDS)` float32.
    pub x: Vec<f32>,
    pub n_rows: usize,
    pub frame_idx: Vec<i32>,
}

/// `features.encode(match, frames, history, data, prior)` for in-memory rows; `structure`
/// is the match's structure timeline (`attach_structure`), `None` without events.
/// Like Python `encode`, frames are used as given (no partial filter, no ordering check).
pub fn encode_match(
    m: &MatchRow,
    frames: &[FrameRow],
    history: &[HistoryRow],
    catalog: &Catalog,
    prior: Option<&RolePrior>,
    structure: Option<Timeline>,
) -> Result<EncodedGame> {
    let game = prepare_game(m, history, catalog, prior, structure)?;
    let inv = inv_scale();
    let n_rows = 1 + frames.len();
    let mut x = vec![0f32; n_rows * ROW];
    game.write_pregame(&mut x[..ROW]);
    for (f, out) in frames.iter().zip(x[ROW..].as_chunks_mut::<ROW>().0) {
        encode_frame(&game, f, catalog, &inv, out)?;
    }
    Ok(EncodedGame {
        x,
        n_rows,
        frame_idx: frames.iter().map(|f| f.frame_idx).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Catalog {
        Catalog::new(
            vec!["16.20".into(), "16.21".into()],
            vec![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
            vec![
                vec![true; 11],
                vec![
                    false, true, true, true, true, true, true, true, true, true, true,
                ],
            ],
            vec![0, 1001, 1004, 3006],
        )
        .unwrap()
    }

    fn match_row() -> MatchRow {
        MatchRow {
            match_id: "M1".into(),
            creation_ms: 1_000_000,
            end_ms: Some(2_000_000),
            patch: Some("16.21".into()),
            blue_win: Some(true),
            champions: (1..=10).map(|c| Some(c as i64 % 10 + 1)).collect(),
        }
    }

    #[test]
    fn log_matches_known_numpy_values() {
        // np.log(np.float32([0.5, 1, 2, 3, 5.5])) on AVX2 hardware.
        assert_eq!(numpy_log_f32(1.0), 0.0);
        assert_eq!(numpy_log_f32(0.0), f32::NEG_INFINITY);
        assert!(numpy_log_f32(-1.0).is_nan());
        for v in [0.5f32, 2.0, 3.0, 5.5, 1e-40, 7.3e12] {
            let exact = (v as f64).ln();
            assert!((numpy_log_f32(v) as f64 - exact).abs() <= 4e-7 * exact.abs().max(1.0));
        }
    }

    /// Compare against a NumPy dump: little-endian u32 pairs (input bits, np.log bits).
    #[test]
    fn log_matches_numpy_dump() {
        let Ok(path) = std::env::var("RIFT_NUMPY_LOG_REF") else {
            return;
        };
        let bytes = std::fs::read(path).unwrap();
        let mut mismatches = 0usize;
        for pair in bytes.as_chunks::<8>().0 {
            let x = f32::from_bits(u32::from_le_bytes(pair[..4].try_into().unwrap()));
            let y = u32::from_le_bytes(pair[4..].try_into().unwrap());
            mismatches += usize::from(numpy_log_f32(x).to_bits() != y);
        }
        assert_eq!(mismatches, 0, "of {}", bytes.len() / 8);
    }

    #[test]
    fn permutations_follow_itertools_order() {
        let a = assignments();
        assert_eq!(a[0], [0, 1, 2, 3, 4]);
        assert_eq!(a[1], [0, 1, 2, 4, 3]);
        assert_eq!(a[119], [4, 3, 2, 1, 0]);
    }

    #[test]
    fn no_history_keeps_identity_roles() {
        let shares = [[0f32; 5]; PLAYERS];
        let roles = role_assignment(&shares, &[None; 10], 0, None);
        assert_eq!(roles, [0, 1, 2, 3, 4, 0, 1, 2, 3, 4]);
    }

    #[test]
    fn prior_uses_last_entry_strictly_before() {
        let prior =
            RolePrior::from_json(r#"{"7": [[10, [0, 0, 0, 0, 9.0]], [20, [9.0, 0, 0, 0, 0]]]}"#)
                .unwrap();
        assert_eq!(prior.counts_before("7", 10), None);
        assert_eq!(prior.counts_before("7", 11).unwrap()[4], 9.0);
        assert_eq!(prior.counts_before("7", 20).unwrap()[4], 9.0);
        assert_eq!(prior.counts_before("7", 21).unwrap()[0], 9.0);
        let shares = [[0f32; 5]; PLAYERS];
        let mut champions = [None; 10];
        champions[0] = Some(7);
        let roles = role_assignment(&shares, &champions, 15, Some(&prior));
        assert_eq!(roles[0], 4);
    }

    #[test]
    fn daily_prior_reads_strictly_earlier_days() {
        let prior = RolePrior::from_json(
            r#"{"format": "role-prior-utc-day-v1", "bucket_ms": 86400000,
                "roles": ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"],
                "champions": {"7": {"days": [3, 5], "counts": [[1, 0, 0, 0, 0], [1, 2, 0, 0, 0]]}}}"#,
        )
        .unwrap();
        let day = 86_400_000i64;
        assert_eq!(prior.counts_before("7", 3 * day + 5), None);
        assert_eq!(prior.counts_before("7", 4 * day).unwrap()[0], 1.0);
        assert_eq!(prior.counts_before("7", 5 * day + 1).unwrap()[1], 0.0);
        assert_eq!(prior.counts_before("7", 6 * day).unwrap()[1], 2.0);
        assert_eq!(prior.champions(), 1);
        assert!(RolePrior::from_json(r#"{"format": "other"}"#).is_err());
    }

    #[test]
    fn history_vector_semantics() {
        let row = HistoryRow {
            form: None,
            player_slot: Some(3),
            games: Some(4),
            wins: Some(3),
            champ_games: Some(2),
            champ_wins: Some(1),
            role_counts: Some(vec![Some(1), Some(0), Some(3), Some(0), Some(0)]),
            recent_games: Some(4),
            recent_wins: Some(2),
            session_games: Some(1),
            skill: Some(0.25),
            skill_var: Some(0.5),
            residuals: [Some(0.1), None, Some(0.0), Some(0.0), Some(0.0)],
            last_end_ms: Some(10),
            pregame_rank_mmr: None,
            pregame_rank_observed: Some(false),
            rank_as_of_ms: None,
        };
        let v = history_vector(&row, 11).unwrap();
        assert_eq!(v[0], 1.0);
        assert_eq!(v[1], (5f64).ln() as f32);
        assert_eq!(v[2], (8.0f64 / 14.0) as f32);
        assert_eq!(v[7], 0.75);
        assert!(v[16].is_nan());
        assert_eq!(
            history_vector(&row, 10).unwrap_err().message,
            "Future history"
        );
        let fresh = HistoryRow {
            games: Some(0),
            last_end_ms: None,
            ..row.clone()
        };
        assert_eq!(history_vector(&fresh, 0).unwrap()[14], 0.0);
        let missing = HistoryRow { wins: None, ..row };
        assert_eq!(history_vector(&missing, 11).unwrap_err().kind, "TypeError");
    }

    #[test]
    fn items_use_searchsorted_mapping() {
        let c = catalog();
        assert_eq!(c.item_feature(1, 1004), (4 + 2) as f32);
        assert_eq!(c.item_feature(1, 1005), 0.0);
        assert_eq!(c.item_feature(1, 0), 0.0);
        assert_eq!(c.item_feature(0, 9999), 0.0);
        assert_eq!(c.item_feature(0, 3006), 3.0);
    }

    #[test]
    fn encode_match_layout_and_errors() {
        let c = catalog();
        let m = match_row();
        let mut f = FrameRow {
            frame_idx: 1,
            timestamp_ms: Some(90_000),
            ..FrameRow::default()
        };
        f.player[0][2] = 5000.0;
        f.player[15][2] = f64::NAN;
        f.champion_stats[2][11] = 1500.0;
        f.items[2][0] = 1001;
        f.turrets[1] = [1.0, 2.0, 3.0];
        f.objectives[2] = [1.0, 2.0];
        f.baron_buff_s = [Some(90.0), Some(0.0)];
        let g = encode_match(&m, &[f.clone()], &[], &c, None, None).unwrap();
        assert_eq!(g.n_rows, 2);
        let x = |t: usize, s: usize, k: usize| g.x[t * ROW + s * N_FIELDS + k];
        assert_eq!(x(0, 0, 2), (11 + 2) as f32);
        assert_eq!(x(1, 0, 2), (11 + 2) as f32);
        assert_eq!(x(0, 0, 0), 0.0);
        assert_eq!(x(1, 0, 0), 1.5);
        assert_eq!(x(1, 0, 1), 1.0);
        assert_eq!(x(1, 2, 3), 5.0);
        assert_eq!(x(1, 2, IDX_TOTAL_GOLD), 5000.0f32 * (1.0f32 / 10000.0));
        assert_eq!(x(1, 2, IDX_TOTAL_GOLD + 15), 0.0);
        assert_eq!(
            x(1, 2, IDX_TOTAL_GOLD + 18 + 11),
            1500.0f32 * (1.0f32 / 3000.0)
        );
        assert_eq!(x(1, 7, IDX_TURRET0 + 1), 2.0);
        assert_eq!(x(1, 1, IDX_TURRET0 + 1), 0.0);
        assert_eq!(x(1, 4, IDX_TURRET0 + 8), 1.0);
        assert_eq!(x(1, 9, IDX_TURRET0 + 8), 2.0);
        assert_eq!(x(1, 0, IDX_TURRET0 + 13), 0.5);
        assert_eq!(x(0, 3, ROLE0 + 3), 1.0);
        assert_eq!(g.frame_idx, vec![1]);

        let absent = MatchRow {
            champions: vec![Some(0); 10],
            ..m.clone()
        };
        assert_eq!(
            encode_match(&absent, &[], &[], &c, None, None)
                .unwrap_err()
                .message,
            "Champion absent on patch"
        );
        let unknown = MatchRow {
            patch: Some("9.9".into()),
            ..m.clone()
        };
        assert_eq!(
            encode_match(&unknown, &[], &[], &c, None, None)
                .unwrap_err()
                .kind,
            "KeyError"
        );
        let bad = FrameRow {
            baron_buff_s: [None, Some(0.0)],
            ..f
        };
        assert_eq!(
            encode_match(&m, &[bad], &[], &c, None, None)
                .unwrap_err()
                .kind,
            "TypeError"
        );
    }

    #[test]
    fn assign_roles_rewrites_every_row() {
        let c = catalog();
        let m = match_row();
        let mut g = encode_match(&m, &[FrameRow::default()], &[], &c, None, None).unwrap();
        g.x[SHARES0 + 4] = 1.0;
        assign_roles(&mut g.x, &m.champions, m.creation_ms, None);
        assert_eq!(g.x[ROLE0 + 4], 1.0);
        assert_eq!(g.x[ROW + ROLE0 + 4], 1.0);
        assert_eq!(g.x[ROW + ROLE0], 0.0);
    }
}
