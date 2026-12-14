//! Decode SoloQ lake Arrow batches (`contracts/soloq_schema.py`) into encoder rows with
//! the null semantics of `batch.to_pylist()` followed by the NumPy conversions in
//! `_encode_fast`.

use arrow::array::{
    Array, ArrayRef, BooleanArray, FixedSizeListArray, Float32Array, Float64Array, Int32Array,
    Int64Array, LargeListArray, LargeStringArray, ListArray, RecordBatch, StringArray,
    StringViewArray, StructArray,
};

use crate::{
    CHAMPION_STATS, EncodeError, FrameRow, HistoryRow, MatchRow, N_CHAMPION_STATS, N_NON_STAT,
    NON_STAT_PLAYER, OBJECTIVES, PLAYERS, Result,
};

fn schema_error(message: impl Into<String>) -> EncodeError {
    EncodeError::value(message)
}

fn none_error() -> EncodeError {
    EncodeError::type_error("'NoneType' object is not iterable")
}

/// Typed view of a numeric or boolean Arrow array.
pub enum Num<'a> {
    I32(&'a Int32Array),
    I64(&'a Int64Array),
    F32(&'a Float32Array),
    F64(&'a Float64Array),
    Bool(&'a BooleanArray),
}

impl<'a> Num<'a> {
    pub fn new(a: &'a dyn Array) -> Result<Self> {
        let any = a.as_any();
        if let Some(v) = any.downcast_ref::<Int32Array>() {
            return Ok(Self::I32(v));
        }
        if let Some(v) = any.downcast_ref::<Int64Array>() {
            return Ok(Self::I64(v));
        }
        if let Some(v) = any.downcast_ref::<Float32Array>() {
            return Ok(Self::F32(v));
        }
        if let Some(v) = any.downcast_ref::<Float64Array>() {
            return Ok(Self::F64(v));
        }
        if let Some(v) = any.downcast_ref::<BooleanArray>() {
            return Ok(Self::Bool(v));
        }
        Err(schema_error(format!(
            "unsupported numeric type {}",
            a.data_type()
        )))
    }

    fn array(&self) -> &dyn Array {
        match self {
            Self::I32(a) => *a,
            Self::I64(a) => *a,
            Self::F32(a) => *a,
            Self::F64(a) => *a,
            Self::Bool(a) => *a,
        }
    }

    pub fn is_null(&self, i: usize) -> bool {
        self.array().is_null(i)
    }

    /// Value as f64 (exact for every source type), `None` for null.
    pub fn f64(&self, i: usize) -> Option<f64> {
        if self.is_null(i) {
            return None;
        }
        Some(match self {
            Self::I32(a) => a.value(i) as f64,
            Self::I64(a) => a.value(i) as f64,
            Self::F32(a) => a.value(i) as f64,
            Self::F64(a) => a.value(i),
            Self::Bool(a) => f64::from(u8::from(a.value(i))),
        })
    }

    /// Integer value; floats are rejected like `np.asarray(..., int64)` would not be.
    pub fn i64(&self, i: usize) -> Option<i64> {
        if self.is_null(i) {
            return None;
        }
        Some(match self {
            Self::I32(a) => a.value(i) as i64,
            Self::I64(a) => a.value(i),
            Self::F32(a) => a.value(i) as i64,
            Self::F64(a) => a.value(i) as i64,
            Self::Bool(a) => i64::from(a.value(i)),
        })
    }

    pub fn bool(&self, i: usize) -> Option<bool> {
        if self.is_null(i) {
            return None;
        }
        Some(match self {
            Self::Bool(a) => a.value(i),
            _ => self.f64(i)? != 0.0,
        })
    }
}

/// List-like array (fixed-size, 32-bit or 64-bit offsets).
pub enum Lists<'a> {
    Fixed(&'a FixedSizeListArray),
    List(&'a ListArray),
    Large(&'a LargeListArray),
}

impl<'a> Lists<'a> {
    pub fn new(a: &'a dyn Array) -> Result<Self> {
        let any = a.as_any();
        if let Some(v) = any.downcast_ref::<FixedSizeListArray>() {
            return Ok(Self::Fixed(v));
        }
        if let Some(v) = any.downcast_ref::<ListArray>() {
            return Ok(Self::List(v));
        }
        if let Some(v) = any.downcast_ref::<LargeListArray>() {
            return Ok(Self::Large(v));
        }
        Err(schema_error(format!(
            "expected a list column, found {}",
            a.data_type()
        )))
    }

    pub fn values(&self) -> &'a ArrayRef {
        match self {
            Self::Fixed(a) => a.values(),
            Self::List(a) => a.values(),
            Self::Large(a) => a.values(),
        }
    }

    /// `(start, len)` into [`Self::values`], `None` for a null list.
    pub fn slot(&self, i: usize) -> Option<(usize, usize)> {
        match self {
            Self::Fixed(a) => {
                (!a.is_null(i)).then(|| (a.value_offset(i) as usize, a.value_length() as usize))
            }
            Self::List(a) => (!a.is_null(i)).then(|| {
                let o = a.value_offsets();
                (o[i] as usize, (o[i + 1] - o[i]) as usize)
            }),
            Self::Large(a) => (!a.is_null(i)).then(|| {
                let o = a.value_offsets();
                (o[i] as usize, (o[i + 1] - o[i]) as usize)
            }),
        }
    }

    /// Slot that must be present with exactly `n` entries.
    pub fn exact(&self, i: usize, n: usize) -> Result<usize> {
        let (start, len) = self.slot(i).ok_or_else(none_error)?;
        if len != n {
            return Err(EncodeError::value(format!(
                "setting an array element with a sequence: expected {n} entries, found {len}"
            )));
        }
        Ok(start)
    }
}

/// String column of any Arrow string layout.
pub enum Strings<'a> {
    Utf8(&'a StringArray),
    Large(&'a LargeStringArray),
    View(&'a StringViewArray),
}

impl<'a> Strings<'a> {
    pub fn new(a: &'a dyn Array) -> Result<Self> {
        let any = a.as_any();
        if let Some(v) = any.downcast_ref::<StringArray>() {
            return Ok(Self::Utf8(v));
        }
        if let Some(v) = any.downcast_ref::<LargeStringArray>() {
            return Ok(Self::Large(v));
        }
        if let Some(v) = any.downcast_ref::<StringViewArray>() {
            return Ok(Self::View(v));
        }
        Err(schema_error(format!(
            "expected a string column, found {}",
            a.data_type()
        )))
    }

    pub fn get(&self, i: usize) -> Option<&'a str> {
        match self {
            Self::Utf8(a) => (!a.is_null(i)).then(|| a.value(i)),
            Self::Large(a) => (!a.is_null(i)).then(|| a.value(i)),
            Self::View(a) => (!a.is_null(i)).then(|| a.value(i)),
        }
    }
}

fn column<'a>(batch: &'a RecordBatch, name: &str) -> Result<&'a ArrayRef> {
    batch
        .column_by_name(name)
        .ok_or_else(|| schema_error(format!("missing column {name}")))
}

fn opt_column<'a>(batch: &'a RecordBatch, name: &str) -> Option<&'a ArrayRef> {
    batch.column_by_name(name)
}

/// Decode `matches.parquet` rows (`match_id, creation_ms, end_ms, patch, blue_win, champions`).
pub fn match_rows(batch: &RecordBatch) -> Result<Vec<MatchRow>> {
    let ids = Strings::new(column(batch, "match_id")?.as_ref())?;
    let creation = Num::new(column(batch, "creation_ms")?.as_ref())?;
    let end = Num::new(column(batch, "end_ms")?.as_ref())?;
    let patch = Strings::new(column(batch, "patch")?.as_ref())?;
    let blue = Num::new(column(batch, "blue_win")?.as_ref())?;
    let champs = Lists::new(column(batch, "champions")?.as_ref())?;
    let champ_values = Num::new(champs.values().as_ref())?;
    (0..batch.num_rows())
        .map(|i| {
            let match_id = ids
                .get(i)
                .ok_or_else(|| EncodeError::type_error("null match_id"))?;
            let (start, len) = champs.slot(i).ok_or_else(none_error)?;
            Ok(MatchRow {
                match_id: match_id.to_string(),
                creation_ms: creation
                    .i64(i)
                    .ok_or_else(|| EncodeError::type_error("null creation_ms"))?,
                end_ms: end.i64(i),
                patch: patch.get(i).map(str::to_string),
                blue_win: blue.bool(i),
                champions: (start..start + len).map(|j| champ_values.i64(j)).collect(),
            })
        })
        .collect()
}

/// Decode `history.parquet` rows together with their `match_id`.
pub fn history_rows(batch: &RecordBatch) -> Result<Vec<(Option<String>, HistoryRow)>> {
    let ids = Strings::new(column(batch, "match_id")?.as_ref())?;
    let n = |name: &str| -> Result<Num<'_>> { Num::new(column(batch, name)?.as_ref()) };
    let slot = n("player_slot")?;
    let games = n("games")?;
    let wins = n("wins")?;
    let champ_games = n("champ_games")?;
    let champ_wins = n("champ_wins")?;
    let roles = Lists::new(column(batch, "role_counts")?.as_ref())?;
    let role_values = Num::new(roles.values().as_ref())?;
    let recent_games = n("recent_games")?;
    let recent_wins = n("recent_wins")?;
    let session = n("session_games")?;
    let skill = n("skill")?;
    let skill_var = n("skill_var")?;
    let residuals = [
        n("gold_residual")?,
        n("xp_residual")?,
        n("dmg_residual")?,
        n("vision_residual")?,
        n("death_residual")?,
    ];
    let last_end = n("last_end_ms")?;
    let mmr = n("pregame_rank_mmr")?;
    let observed = n("pregame_rank_observed")?;
    let as_of = n("rank_as_of_ms")?;
    Ok((0..batch.num_rows())
        .map(|i| {
            let role_counts = roles
                .slot(i)
                .map(|(start, len)| (start..start + len).map(|j| role_values.i64(j)).collect());
            let row = HistoryRow {
                player_slot: slot.i64(i),
                games: games.i64(i),
                wins: wins.i64(i),
                champ_games: champ_games.i64(i),
                champ_wins: champ_wins.i64(i),
                role_counts,
                recent_games: recent_games.i64(i),
                recent_wins: recent_wins.i64(i),
                session_games: session.i64(i),
                skill: skill.f64(i),
                skill_var: skill_var.f64(i),
                residuals: std::array::from_fn(|k| residuals[k].f64(i)),
                last_end_ms: last_end.i64(i),
                pregame_rank_mmr: mmr.f64(i),
                pregame_rank_observed: observed.bool(i),
                rank_as_of_ms: as_of.i64(i),
            };
            (ids.get(i).map(str::to_string), row)
        })
        .collect())
}

/// Frame columns the encoder reads besides the `<objective>_count` columns.
pub const FRAME_COLUMNS: [&str; 28] = [
    "match_id",
    "frame_idx",
    "timestamp_ms",
    "is_terminal_partial",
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
    "champion_stats",
    "items",
    "turrets_remaining",
    "inhibitor_respawn_s",
    "baron_buff_s",
    "elder_buff_s",
];

/// `<objective>_count` column names in `OBJECTIVES` order.
pub fn objective_columns() -> [String; 7] {
    OBJECTIVES.map(|o| format!("{o}_count"))
}

/// Grouping keys of one frame row: `(match_id, frame_idx, is_terminal_partial)`.
pub struct FrameKeys<'a> {
    ids: Strings<'a>,
    idx: Num<'a>,
    partial: Option<Num<'a>>,
}

impl<'a> FrameKeys<'a> {
    pub fn new(batch: &'a RecordBatch) -> Result<Self> {
        Ok(Self {
            ids: Strings::new(column(batch, "match_id")?.as_ref())?,
            idx: Num::new(column(batch, "frame_idx")?.as_ref())?,
            partial: opt_column(batch, "is_terminal_partial")
                .map(|a| Num::new(a.as_ref()))
                .transpose()?,
        })
    }

    pub fn match_id(&self, i: usize) -> Option<&'a str> {
        self.ids.get(i)
    }

    /// `frame_idx`; a null cannot be compared in Python, so it is a TypeError here.
    pub fn frame_idx(&self, i: usize) -> Result<i32> {
        self.idx
            .i64(i)
            .map(|v| v as i32)
            .ok_or_else(|| EncodeError::type_error("null frame_idx"))
    }

    /// `if f["is_terminal_partial"]: continue` (null is falsy).
    pub fn is_partial(&self, i: usize) -> bool {
        self.partial
            .as_ref()
            .and_then(|p| p.bool(i))
            .unwrap_or(false)
    }
}

/// Column views needed to decode [`FrameRow`]s from one batch.
pub struct FrameColumns<'a> {
    pub keys: FrameKeys<'a>,
    timestamp: Num<'a>,
    player: Vec<(Lists<'a>, Num<'a>)>,
    stats: Lists<'a>,
    stats_struct: &'a StructArray,
    stats_fields: Vec<Option<Num<'a>>>,
    items: Lists<'a>,
    items_inner: Lists<'a>,
    items_values: Num<'a>,
    turrets: (Lists<'a>, Lists<'a>, Num<'a>),
    inhibitors: (Lists<'a>, Lists<'a>, Num<'a>),
    objectives: Vec<(Lists<'a>, Num<'a>)>,
    baron: (Lists<'a>, Num<'a>),
    elder: (Lists<'a>, Num<'a>),
}

fn flat<'a>(batch: &'a RecordBatch, name: &str) -> Result<(Lists<'a>, Num<'a>)> {
    let lists = Lists::new(column(batch, name)?.as_ref())?;
    let values = Num::new(lists.values().as_ref())?;
    Ok((lists, values))
}

fn nested<'a>(batch: &'a RecordBatch, name: &str) -> Result<(Lists<'a>, Lists<'a>, Num<'a>)> {
    let outer = Lists::new(column(batch, name)?.as_ref())?;
    let inner = Lists::new(outer.values().as_ref())?;
    let values = Num::new(inner.values().as_ref())?;
    Ok((outer, inner, values))
}

impl<'a> FrameColumns<'a> {
    pub fn new(batch: &'a RecordBatch) -> Result<Self> {
        let player = NON_STAT_PLAYER
            .iter()
            .map(|k| flat(batch, k))
            .collect::<Result<_>>()?;
        let stats = Lists::new(column(batch, "champion_stats")?.as_ref())?;
        let stats_struct = stats
            .values()
            .as_any()
            .downcast_ref::<StructArray>()
            .ok_or_else(|| schema_error("champion_stats must hold structs"))?;
        let stats_fields = CHAMPION_STATS
            .iter()
            .map(|k| {
                stats_struct
                    .column_by_name(k)
                    .map(|c| Num::new(c.as_ref()))
                    .transpose()
            })
            .collect::<Result<_>>()?;
        let items = Lists::new(column(batch, "items")?.as_ref())?;
        let items_inner = Lists::new(items.values().as_ref())?;
        let items_values = Num::new(items_inner.values().as_ref())?;
        let objectives = objective_columns()
            .iter()
            .map(|k| flat(batch, k))
            .collect::<Result<_>>()?;
        Ok(Self {
            keys: FrameKeys::new(batch)?,
            timestamp: Num::new(column(batch, "timestamp_ms")?.as_ref())?,
            player,
            stats,
            stats_struct,
            stats_fields,
            items,
            items_inner,
            items_values,
            turrets: nested(batch, "turrets_remaining")?,
            inhibitors: nested(batch, "inhibitor_respawn_s")?,
            objectives,
            baron: flat(batch, "baron_buff_s")?,
            elder: flat(batch, "elder_buff_s")?,
        })
    }

    /// Decode row `i`.
    pub fn row(&self, i: usize) -> Result<FrameRow> {
        let mut f = FrameRow {
            frame_idx: self.keys.frame_idx(i)?,
            timestamp_ms: self.timestamp.i64(i),
            ..FrameRow::default()
        };
        for (k, (lists, values)) in self.player.iter().enumerate().take(N_NON_STAT) {
            let start = lists.exact(i, PLAYERS)?;
            for s in 0..PLAYERS {
                f.player[k][s] = values.f64(start + s).unwrap_or(f64::NAN);
            }
        }
        let start = self.stats.exact(i, PLAYERS)?;
        for s in 0..PLAYERS {
            let j = start + s;
            if self.stats_struct.is_null(j) {
                continue;
            }
            for (k, field) in self.stats_fields.iter().enumerate().take(N_CHAMPION_STATS) {
                // `(stats.get(k) or 0)`: missing, null and 0 are all 0.
                f.champion_stats[s][k] = field.as_ref().and_then(|v| v.f64(j)).unwrap_or(0.0);
            }
        }
        let start = self.items.exact(i, PLAYERS)?;
        for s in 0..PLAYERS {
            let inner = self.items_inner.exact(start + s, 6)?;
            for k in 0..6 {
                f.items[s][k] = self.items_values.i64(inner + k).ok_or_else(|| {
                    EncodeError::type_error("int() argument must be a number, not 'NoneType'")
                })?;
            }
        }
        let (outer, inner, values) = &self.turrets;
        let start = outer.exact(i, 2)?;
        for side in 0..2 {
            let j = inner.exact(start + side, 3)?;
            for k in 0..3 {
                f.turrets[side][k] = values.f64(j + k).unwrap_or(f64::NAN);
            }
        }
        let (outer, inner, values) = &self.inhibitors;
        let start = outer.exact(i, 2)?;
        for side in 0..2 {
            let j = inner.exact(start + side, 3)?;
            for k in 0..3 {
                f.inhibitor_respawn_s[side][k] = values.f64(j + k);
            }
        }
        for (k, (lists, values)) in self.objectives.iter().enumerate() {
            let start = lists.exact(i, 2)?;
            for side in 0..2 {
                f.objectives[k][side] = values.f64(start + side).unwrap_or(f64::NAN);
            }
        }
        for (target, (lists, values)) in [
            (&mut f.baron_buff_s, &self.baron),
            (&mut f.elder_buff_s, &self.elder),
        ] {
            let start = lists.exact(i, 2)?;
            for (side, slot) in target.iter_mut().enumerate() {
                *slot = values.f64(start + side);
            }
        }
        Ok(f)
    }
}

/// Root column names [`FrameColumns`] reads.
pub fn frame_projection() -> Vec<String> {
    let mut names: Vec<String> = FRAME_COLUMNS.iter().map(|s| s.to_string()).collect();
    names.extend(objective_columns());
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{Int32Builder, ListBuilder};
    use std::sync::Arc;

    #[test]
    fn lists_report_slots_and_nulls() {
        let mut b = ListBuilder::new(Int32Builder::new());
        b.append_value([Some(1), None, Some(3)]);
        b.append_null();
        let a = b.finish();
        let lists = Lists::new(&a).unwrap();
        assert_eq!(lists.slot(0), Some((0, 3)));
        assert_eq!(lists.slot(1), None);
        let values = Num::new(lists.values().as_ref()).unwrap();
        assert_eq!(values.f64(1), None);
        assert_eq!(lists.exact(0, 2).unwrap_err().kind, "ValueError");
        assert_eq!(lists.exact(1, 3).unwrap_err().kind, "TypeError");
        let batch = RecordBatch::try_from_iter([("x", Arc::new(a) as ArrayRef)]).unwrap();
        assert!(column(&batch, "y").is_err());
    }
}
