//! Retained SoloQ lake access: `MatchIndex`, `load_match` and the OOF C2 probabilities.

use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::{
    Array, ArrayRef, AsArray, BinaryArray, BooleanArray, FixedSizeListArray, Float32Array,
    Float64Array, Int32Array, Int64Array, LargeBinaryArray, ListArray, RecordBatch, StringArray,
    StructArray,
};
use arrow::datatypes::{DataType, Float32Type, Float64Type, Int32Type, Int64Type};
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder, RowSelection,
    RowSelector,
};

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
pub const CHAMPION_STATS: [&str; 25] = [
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
pub const OBJECTIVES: [&str; 7] = [
    "baron", "elder", "dragon", "soul", "grub", "herald", "atakhan",
];
pub const ROLES: [&str; 5] = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
/// Index of `living`, `respawn_s`, `has_baron`, `has_elder` after the frame stats.
pub const LIVING: usize = 14;
pub const RESPAWN: usize = 15;
pub const HAS_BARON: usize = 16;
pub const HAS_ELDER: usize = 17;
pub const PLAYER_FIELDS: usize = 18;

#[derive(Debug, Clone)]
pub struct MatchRow {
    pub match_id: String,
    pub patch: String,
    pub creation_ms: i64,
    pub duration_s: f64,
    pub has_timeline: bool,
    pub champions: Vec<i64>,
    pub roles: Vec<String>,
}

/// A frame row or a replayed snapshot. Missing values are NaN, as `np.asarray(..., float32)` reads `None`.
#[derive(Debug, Clone)]
pub struct Frame {
    pub frame_idx: i64,
    pub timestamp_ms: i64,
    /// `FRAME_STATS`, then `living`, `respawn_s`, `has_baron`, `has_elder`; each holds ten players.
    pub players: [[f64; 10]; PLAYER_FIELDS],
    pub champion_stats: [Option<[f64; 25]>; 10],
    pub items: [[i64; 6]; 10],
    pub turrets: [[f64; 3]; 2],
    pub inhibitors: [[f64; 3]; 2],
    pub counts: [[f64; 2]; 7],
    pub baron_buff_s: [f64; 2],
    pub elder_buff_s: [f64; 2],
    /// `atakhan_last_ms`, `dragon_last_ms`, `herald_last_ms` per side (`RECENT` order).
    pub recent: [[Option<f64>; 2]; 3],
    /// `lake.timeline.structure_at` counters, attached from events when encoding.
    pub structure: Option<[f64; STRUCTURE_SIZE]>,
}

/// `RECENT`: objectives whose recency decays to zero three minutes after a take.
pub const RECENT: [&str; 3] = ["atakhan", "dragon", "herald"];
/// Plates lost `[team][lane]`, nexus turrets down `[team]`, elemental dragons `[team][type]`.
pub const STRUCTURE_SIZE: usize = 6 + 2 + 2 * DRAGON_TYPES.len();
pub const DRAGON_TYPES: [&str; 6] = [
    "FIRE_DRAGON",
    "WATER_DRAGON",
    "EARTH_DRAGON",
    "AIR_DRAGON",
    "HEXTECH_DRAGON",
    "CHEMTECH_DRAGON",
];
pub const LANES: [&str; 3] = ["TOP_LANE", "MID_LANE", "BOT_LANE"];
pub const NEXUS_RESPAWN_MS: i64 = 180000;

impl Frame {
    pub fn gold(&self, slot: usize) -> f64 {
        self.players[0][slot]
    }
}

#[derive(Debug, Clone)]
pub struct EventRow {
    pub timestamp_ms: i64,
    pub frame_idx: i64,
    pub event_idx: i64,
    pub event_type: String,
    pub participant_id: Option<i64>,
    pub team_id: Option<i64>,
    pub item_id: Option<i64>,
    pub killer_id: Option<i64>,
    pub victim_id: Option<i64>,
    pub assisting_ids: Option<Vec<i64>>,
    pub building_type: Option<String>,
    pub monster_type: Option<String>,
    pub monster_subtype: Option<String>,
    pub lane_type: Option<String>,
    pub pos_x: Option<i64>,
    pub pos_y: Option<i64>,
    pub gold_delta: Option<i64>,
    pub raw_json: Vec<u8>,
}

/// `lake.timeline.is_nexus_position`: nexus turrets sit in the base corners of mid lane.
fn is_nexus_position(
    team: Option<i64>,
    lane: Option<&str>,
    x: Option<i64>,
    y: Option<i64>,
) -> bool {
    let (Some(x), Some(y)) = (x, y) else {
        return false;
    };
    if lane != Some("MID_LANE") {
        return false;
    }
    if team == Some(100) {
        x + y < 5500
    } else {
        team == Some(200) && x + y > 24000
    }
}

impl EventRow {
    /// `lake.timeline.row_structure_code(row)`: the counter an event increments, if any.
    pub fn structure_code(&self) -> Option<usize> {
        let team = self.team_id.filter(|t| *t == 100 || *t == 200);
        let side = |t: i64| (t / 100 - 1) as usize;
        let lane = self.lane_type.as_deref();
        match self.event_type.as_str() {
            "TURRET_PLATE_DESTROYED" => {
                let l = LANES.iter().position(|x| Some(*x) == lane)?;
                Some(3 * side(team?) + l)
            }
            "BUILDING_KILL" => {
                let team = team?;
                (self.building_type.as_deref() == Some("TOWER_BUILDING")
                    && is_nexus_position(Some(team), lane, self.pos_x, self.pos_y))
                .then(|| 6 + side(team))
            }
            "ELITE_MONSTER_KILL" => {
                let kind = DRAGON_TYPES
                    .iter()
                    .position(|d| Some(*d) == self.monster_subtype.as_deref())?;
                let team = match team {
                    Some(t) => t,
                    None => {
                        let k = self.killer_id.filter(|k| *k != 0)?;
                        if k <= 5 { 100 } else { 200 }
                    }
                };
                Some(8 + DRAGON_TYPES.len() * side(team) + kind)
            }
            _ => None,
        }
    }
}

/// `structure_timeline(events)` then `structure_at` for each timestamp (`attach_structure`).
pub fn attach_structure(frames: &mut [Frame], events: &[EventRow]) {
    let mut pairs: Vec<(i64, usize)> = events
        .iter()
        .filter_map(|e| e.structure_code().map(|c| (e.timestamp_ms, c)))
        .collect();
    pairs.sort();
    for f in frames.iter_mut() {
        f.structure = Some(structure_at(&pairs, f.timestamp_ms));
    }
}

/// `structure_at(times, codes, timestamp_ms)`: nexus turrets respawn after three minutes.
pub fn structure_at(pairs: &[(i64, usize)], timestamp_ms: i64) -> [f64; STRUCTURE_SIZE] {
    let mut counts = [0f64; STRUCTURE_SIZE];
    for &(t, c) in pairs {
        if t > timestamp_ms {
            break;
        }
        if (6..8).contains(&c) && t <= timestamp_ms - NEXUS_RESPAWN_MS {
            continue;
        }
        counts[c] += 1.0;
    }
    for c in counts.iter_mut().take(8).skip(6) {
        *c = c.min(2.0);
    }
    counts
}

#[derive(Debug, Clone)]
pub struct HistoryRow {
    pub player_slot: i64,
    pub games: i64,
    pub wins: f64,
    pub champ_games: f64,
    pub champ_wins: f64,
    pub role_counts: Vec<f64>,
    pub recent_games: f64,
    pub recent_wins: f64,
    pub session_games: f64,
    pub skill: f64,
    pub skill_var: f64,
    pub residuals: [f64; 5],
    pub last_end_ms: Option<i64>,
    pub pregame_rank_mmr: Option<f64>,
    pub pregame_rank_observed: bool,
    pub rank_as_of_ms: Option<i64>,
    /// `FormStream` columns, when the lake carries every one of them.
    pub form: Option<FormRow>,
}

/// `lake.history.FORM` values; `None` is a null cell.
#[derive(Debug, Clone)]
pub struct FormRow {
    pub games_30d: Option<f64>,
    pub wins_30d: Option<f64>,
    pub champ_games_30d: Option<f64>,
    pub champ_wins_30d: Option<f64>,
    pub days_since_champ: Option<f64>,
    pub hours_since_last: Option<f64>,
    pub streak: Option<f64>,
    pub session_losses: Option<f64>,
    pub residual: Option<f64>,
    pub rating: Option<f64>,
    pub rated_games: Option<f64>,
    pub last_end_ms: Option<i64>,
}

pub const FORM: [&str; 12] = [
    "form_games_30d",
    "form_wins_30d",
    "form_champ_games_30d",
    "form_champ_wins_30d",
    "form_days_since_champ",
    "form_hours_since_last",
    "form_streak",
    "form_session_losses",
    "form_residual",
    "form_rating",
    "form_rated_games",
    "form_last_end_ms",
];

pub struct MatchRows {
    pub matches: MatchRow,
    pub frames: Vec<Frame>,
    pub events: Vec<EventRow>,
    pub history: Vec<HistoryRow>,
}

const TABLES: [&str; 4] = ["matches", "frames", "events", "history"];

struct Table {
    path: PathBuf,
    metadata: ArrowReaderMetadata,
    slices: HashMap<String, Vec<(usize, usize, usize)>>,
}

pub struct MatchIndex {
    tables: Vec<Table>,
    patches: Vec<String>,
}

fn column<'a>(batch: &'a RecordBatch, name: &str) -> Result<&'a ArrayRef> {
    batch
        .column_by_name(name)
        .ok_or_else(|| anyhow!("missing column {name}"))
}

fn strings(array: &ArrayRef) -> Result<Vec<Option<String>>> {
    let a = array
        .as_any()
        .downcast_ref::<StringArray>()
        .ok_or_else(|| anyhow!("expected strings"))?;
    Ok((0..a.len())
        .map(|i| a.is_valid(i).then(|| a.value(i).to_string()))
        .collect())
}

fn ints(array: &ArrayRef) -> Result<Vec<Option<i64>>> {
    Ok(match array.data_type() {
        DataType::Int32 => {
            let a = array.as_primitive::<Int32Type>();
            (0..a.len())
                .map(|i| a.is_valid(i).then(|| i64::from(a.value(i))))
                .collect()
        }
        DataType::Int64 => {
            let a = array.as_primitive::<Int64Type>();
            (0..a.len())
                .map(|i| a.is_valid(i).then(|| a.value(i)))
                .collect()
        }
        other => bail!("expected integers, got {other}"),
    })
}

fn floats(array: &ArrayRef) -> Result<Vec<Option<f64>>> {
    Ok(match array.data_type() {
        DataType::Float32 => {
            let a = array.as_primitive::<Float32Type>();
            (0..a.len())
                .map(|i| a.is_valid(i).then(|| f64::from(a.value(i))))
                .collect()
        }
        DataType::Float64 => {
            let a = array.as_primitive::<Float64Type>();
            (0..a.len())
                .map(|i| a.is_valid(i).then(|| a.value(i)))
                .collect()
        }
        DataType::Int32 | DataType::Int64 => ints(array)?
            .into_iter()
            .map(|v| v.map(|x| x as f64))
            .collect(),
        other => bail!("expected floats, got {other}"),
    })
}

fn bools(array: &ArrayRef) -> Result<Vec<Option<bool>>> {
    let a = array
        .as_any()
        .downcast_ref::<BooleanArray>()
        .ok_or_else(|| anyhow!("expected bools"))?;
    Ok((0..a.len())
        .map(|i| a.is_valid(i).then(|| a.value(i)))
        .collect())
}

/// A (fixed or variable) list column as per-row child ranges.
fn list_ranges(array: &ArrayRef) -> Result<(ArrayRef, Vec<Option<(usize, usize)>>)> {
    if let Some(a) = array.as_any().downcast_ref::<FixedSizeListArray>() {
        let n = a.value_length() as usize;
        let ranges = (0..a.len())
            .map(|i| a.is_valid(i).then_some((a.value_offset(i) as usize, n)))
            .collect();
        return Ok((a.values().clone(), ranges));
    }
    if let Some(a) = array.as_any().downcast_ref::<ListArray>() {
        let offsets = a.value_offsets();
        let ranges = (0..a.len())
            .map(|i| {
                a.is_valid(i)
                    .then(|| (offsets[i] as usize, (offsets[i + 1] - offsets[i]) as usize))
            })
            .collect();
        return Ok((a.values().clone(), ranges));
    }
    bail!("expected a list column, got {}", array.data_type())
}

fn int_lists(array: &ArrayRef) -> Result<Vec<Option<Vec<Option<i64>>>>> {
    let (values, ranges) = list_ranges(array)?;
    let flat = ints(&values)?;
    Ok(ranges
        .into_iter()
        .map(|r| r.map(|(s, n)| flat[s..s + n].to_vec()))
        .collect())
}

fn float_lists(array: &ArrayRef) -> Result<Vec<Option<Vec<Option<f64>>>>> {
    let (values, ranges) = list_ranges(array)?;
    let flat = match values.data_type() {
        DataType::Boolean => bools(&values)?
            .into_iter()
            .map(|v| v.map(|b| f64::from(u8::from(b))))
            .collect(),
        _ => floats(&values)?,
    };
    Ok(ranges
        .into_iter()
        .map(|r| r.map(|(s, n)| flat[s..s + n].to_vec()))
        .collect())
}

fn nested_lists(array: &ArrayRef) -> Result<Vec<Option<Vec<Option<Vec<Option<f64>>>>>>> {
    let (values, ranges) = list_ranges(array)?;
    let inner = float_lists(&values)?;
    Ok(ranges
        .into_iter()
        .map(|r| r.map(|(s, n)| inner[s..s + n].to_vec()))
        .collect())
}

fn fixed<const N: usize>(row: &Option<Vec<Option<f64>>>) -> Result<[f64; N]> {
    let row = row.as_ref().ok_or_else(|| anyhow!("null list"))?;
    if row.len() != N {
        bail!("expected {N} values");
    }
    let mut out = [f64::NAN; N];
    for (o, v) in out.iter_mut().zip(row) {
        *o = v.unwrap_or(f64::NAN);
    }
    Ok(out)
}

fn reader(table: &Table, group: usize, start: usize, length: usize) -> Result<Vec<RecordBatch>> {
    let file = File::open(&table.path)?;
    let selection = RowSelection::from(vec![RowSelector::skip(start), RowSelector::select(length)]);
    let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(file, table.metadata.clone())
        .with_row_groups(vec![group])
        .with_row_selection(selection)
        .with_batch_size(length.max(1))
        .build()?;
    reader
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(Into::into)
}

impl MatchIndex {
    pub fn build(lake: &Path) -> Result<Self> {
        let mut tables = Vec::new();
        let mut patches = BTreeSet::new();
        for name in TABLES {
            let path = lake.join(format!("{name}.parquet"));
            let file = File::open(&path).with_context(|| format!("open {}", path.display()))?;
            let metadata = ArrowReaderMetadata::load(&file, ArrowReaderOptions::new())?;
            let schema = metadata.metadata().file_metadata().schema_descr_ptr();
            let fields = metadata.schema().fields();
            let id = fields
                .iter()
                .position(|f| f.name() == "match_id")
                .ok_or_else(|| anyhow!("{name}: match_id"))?;
            let mut slices: HashMap<String, Vec<(usize, usize, usize)>> = HashMap::new();
            let groups = metadata.metadata().num_row_groups();
            let mut projection = vec![id];
            let patch_index = fields.iter().position(|f| f.name() == "patch");
            if name == "matches"
                && let Some(p) = patch_index
            {
                projection.push(p);
            }
            for group in 0..groups {
                let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
                    File::open(&path)?,
                    metadata.clone(),
                )
                .with_row_groups(vec![group])
                .with_projection(ProjectionMask::roots(&schema, projection.clone()))
                .with_batch_size(1 << 16)
                .build()?;
                let mut offset = 0usize;
                let mut current: Option<(String, usize)> = None;
                for batch in reader {
                    let batch = batch?;
                    let ids = strings(column(&batch, "match_id")?)?;
                    if name == "matches" && patch_index.is_some() {
                        for p in strings(column(&batch, "patch")?)?.into_iter().flatten() {
                            patches.insert(p);
                        }
                    }
                    for mid in ids {
                        let mid = mid.unwrap_or_default();
                        match &current {
                            Some((m, _)) if *m == mid => {}
                            _ => {
                                if let Some((m, s)) = current.take() {
                                    slices.entry(m).or_default().push((group, s, offset - s));
                                }
                                current = Some((mid, offset));
                            }
                        }
                        offset += 1;
                    }
                }
                if let Some((m, s)) = current.take() {
                    slices.entry(m).or_default().push((group, s, offset - s));
                }
            }
            tables.push(Table {
                path,
                metadata,
                slices,
            });
        }
        Ok(MatchIndex {
            tables,
            patches: patches.into_iter().collect(),
        })
    }

    pub fn patches(&self) -> &[String] {
        &self.patches
    }

    fn batches(&self, table: usize, mid: &str) -> Result<Vec<RecordBatch>> {
        let t = &self.tables[table];
        let mut out = Vec::new();
        for &(group, start, length) in t.slices.get(mid).map(Vec::as_slice).unwrap_or(&[]) {
            out.extend(reader(t, group, start, length)?);
        }
        Ok(out)
    }

    /// `load_match`: `None` when the match is unknown or has no timeline.
    pub fn load(&self, mid: &str) -> Result<Option<MatchRows>> {
        let matches = self
            .batches(0, mid)?
            .iter()
            .map(read_matches)
            .collect::<Result<Vec<_>>>()?
            .concat();
        let Some(first) = matches.into_iter().next() else {
            return Ok(None);
        };
        if !first.has_timeline {
            return Ok(None);
        }
        let mut frames = self
            .batches(1, mid)?
            .iter()
            .map(read_frames)
            .collect::<Result<Vec<_>>>()?
            .concat();
        frames.sort_by_key(|f| f.frame_idx);
        let mut events = self
            .batches(2, mid)?
            .iter()
            .map(read_events)
            .collect::<Result<Vec<_>>>()?
            .concat();
        events.sort_by_key(|e| e.event_idx);
        let mut history = self
            .batches(3, mid)?
            .iter()
            .map(read_history)
            .collect::<Result<Vec<_>>>()?
            .concat();
        history.sort_by_key(|h| h.player_slot);
        Ok(Some(MatchRows {
            matches: first,
            frames,
            events,
            history,
        }))
    }
}

fn read_matches(batch: &RecordBatch) -> Result<Vec<MatchRow>> {
    let ids = strings(column(batch, "match_id")?)?;
    let patch = strings(column(batch, "patch")?)?;
    let creation = ints(column(batch, "creation_ms")?)?;
    let duration = floats(column(batch, "duration_s")?)?;
    let timeline = bools(column(batch, "has_timeline")?)?;
    let champions = int_lists(column(batch, "champions")?)?;
    let roles_col = column(batch, "roles")?;
    let (role_values, role_ranges) = list_ranges(roles_col)?;
    let role_values = strings(&role_values)?;
    let mut out = Vec::new();
    for i in 0..batch.num_rows() {
        out.push(MatchRow {
            match_id: ids[i].clone().unwrap_or_default(),
            patch: patch[i].clone().unwrap_or_default(),
            creation_ms: creation[i].unwrap_or(0),
            duration_s: duration[i].unwrap_or(f64::NAN),
            has_timeline: timeline[i].unwrap_or(false),
            champions: champions[i]
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|c| c.unwrap_or(0))
                .collect(),
            roles: role_ranges[i]
                .map(|(s, n)| {
                    role_values[s..s + n]
                        .iter()
                        .map(|r| r.clone().unwrap_or_default())
                        .collect()
                })
                .unwrap_or_default(),
        });
    }
    Ok(out)
}

fn read_frames(batch: &RecordBatch) -> Result<Vec<Frame>> {
    let n = batch.num_rows();
    let idx = ints(column(batch, "frame_idx")?)?;
    let ts = ints(column(batch, "timestamp_ms")?)?;
    let mut players = Vec::new();
    for name in FRAME_STATS
        .iter()
        .chain(["living", "respawn_s", "has_baron", "has_elder"].iter())
    {
        players.push(float_lists(column(batch, name)?)?);
    }
    let stats_col = column(batch, "champion_stats")?;
    let (stats_values, stats_ranges) = list_ranges(stats_col)?;
    let structs = stats_values
        .as_any()
        .downcast_ref::<StructArray>()
        .ok_or_else(|| anyhow!("champion_stats"))?;
    let stat_columns = CHAMPION_STATS
        .iter()
        .map(|k| {
            floats(
                structs
                    .column_by_name(k)
                    .ok_or_else(|| anyhow!("stat {k}"))?,
            )
        })
        .collect::<Result<Vec<_>>>()?;
    let items = column(batch, "items")?;
    let (item_values, item_ranges) = list_ranges(items)?;
    let item_inner = int_lists(&item_values)?;
    let turrets = nested_lists(column(batch, "turrets_remaining")?)?;
    let inhibitors = nested_lists(column(batch, "inhibitor_respawn_s")?)?;
    let counts = OBJECTIVES
        .iter()
        .map(|k| float_lists(column(batch, &format!("{k}_count"))?))
        .collect::<Result<Vec<_>>>()?;
    let baron = float_lists(column(batch, "baron_buff_s")?)?;
    let elder = float_lists(column(batch, "elder_buff_s")?)?;
    // `f.get(k + "_last_ms") or [None, None]`: older lakes lack the columns.
    let recent = RECENT
        .iter()
        .map(|k| match batch.column_by_name(&format!("{k}_last_ms")) {
            Some(c) => Ok(Some(float_lists(c)?)),
            None => Ok(None),
        })
        .collect::<Result<Vec<_>>>()?;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let mut p = [[f64::NAN; 10]; PLAYER_FIELDS];
        for (k, col) in players.iter().enumerate() {
            p[k] = fixed::<10>(&col[i])?;
        }
        let mut champion_stats = [None; 10];
        let (start, len) = stats_ranges[i].ok_or_else(|| anyhow!("null champion_stats"))?;
        for (s, slot) in champion_stats.iter_mut().enumerate().take(len.min(10)) {
            let j = start + s;
            if structs.is_valid(j) {
                let mut row = [f64::NAN; 25];
                for (k, col) in stat_columns.iter().enumerate() {
                    row[k] = col[j].unwrap_or(f64::NAN);
                }
                *slot = Some(row);
            }
        }
        let mut item_rows = [[0i64; 6]; 10];
        let (start, len) = item_ranges[i].ok_or_else(|| anyhow!("null items"))?;
        for s in 0..len.min(10) {
            let row = item_inner[start + s]
                .as_ref()
                .ok_or_else(|| anyhow!("null items"))?;
            for (k, v) in row.iter().enumerate().take(6) {
                item_rows[s][k] = v.ok_or_else(|| anyhow!("null item"))?;
            }
        }
        let pair = |rows: &Option<Vec<Option<Vec<Option<f64>>>>>| -> Result<[[f64; 3]; 2]> {
            let rows = rows.as_ref().ok_or_else(|| anyhow!("null"))?;
            Ok([fixed::<3>(&rows[0])?, fixed::<3>(&rows[1])?])
        };
        let mut c = [[0.0; 2]; 7];
        for (k, col) in counts.iter().enumerate() {
            c[k] = fixed::<2>(&col[i])?;
        }
        out.push(Frame {
            frame_idx: idx[i].unwrap_or(0),
            timestamp_ms: ts[i].unwrap_or(0),
            players: p,
            champion_stats,
            items: item_rows,
            turrets: pair(&turrets[i])?,
            inhibitors: pair(&inhibitors[i])?,
            counts: c,
            baron_buff_s: fixed::<2>(&baron[i])?,
            elder_buff_s: fixed::<2>(&elder[i])?,
            recent: [0, 1, 2].map(|k| {
                let row = recent[k].as_ref().and_then(|c| c[i].as_ref());
                match row {
                    Some(v) if !v.is_empty() => {
                        [v.first().copied().flatten(), v.get(1).copied().flatten()]
                    }
                    _ => [None, None],
                }
            }),
            structure: None,
        });
    }
    Ok(out)
}

fn read_events(batch: &RecordBatch) -> Result<Vec<EventRow>> {
    let opt_strings = |name: &str| -> Result<Vec<Option<String>>> { strings(column(batch, name)?) };
    let ts = ints(column(batch, "timestamp_ms")?)?;
    let frame = ints(column(batch, "frame_idx")?)?;
    let idx = ints(column(batch, "event_idx")?)?;
    let kind = opt_strings("event_type")?;
    let participant = ints(column(batch, "participant_id")?)?;
    let team = ints(column(batch, "team_id")?)?;
    let item = ints(column(batch, "item_id")?)?;
    let killer = ints(column(batch, "killer_id")?)?;
    let victim = ints(column(batch, "victim_id")?)?;
    let assisting = int_lists(column(batch, "assisting_ids")?)?;
    let building = opt_strings("building_type")?;
    let monster = opt_strings("monster_type")?;
    let subtype = opt_strings("monster_subtype")?;
    let optional_strings = |name: &str| -> Result<Vec<Option<String>>> {
        match batch.column_by_name(name) {
            Some(c) => strings(c),
            None => Ok(vec![None; batch.num_rows()]),
        }
    };
    let optional_ints = |name: &str| -> Result<Vec<Option<i64>>> {
        match batch.column_by_name(name) {
            Some(c) => ints(c),
            None => Ok(vec![None; batch.num_rows()]),
        }
    };
    let lane = optional_strings("lane_type")?;
    let pos_x = optional_ints("pos_x")?;
    let pos_y = optional_ints("pos_y")?;
    let gold = ints(column(batch, "gold_delta")?)?;
    let raw = column(batch, "raw_json")?;
    let raw_bytes: Vec<Vec<u8>> = if let Some(a) = raw.as_any().downcast_ref::<BinaryArray>() {
        (0..a.len()).map(|i| a.value(i).to_vec()).collect()
    } else if let Some(a) = raw.as_any().downcast_ref::<LargeBinaryArray>() {
        (0..a.len()).map(|i| a.value(i).to_vec()).collect()
    } else if let Some(a) = raw.as_any().downcast_ref::<StringArray>() {
        (0..a.len())
            .map(|i| a.value(i).as_bytes().to_vec())
            .collect()
    } else {
        bail!("raw_json type");
    };
    let mut out = Vec::with_capacity(batch.num_rows());
    for i in 0..batch.num_rows() {
        out.push(EventRow {
            timestamp_ms: ts[i].unwrap_or(0),
            frame_idx: frame[i].unwrap_or(0),
            event_idx: idx[i].unwrap_or(0),
            event_type: kind[i].clone().unwrap_or_default(),
            participant_id: participant[i],
            team_id: team[i],
            item_id: item[i],
            killer_id: killer[i],
            victim_id: victim[i],
            assisting_ids: assisting[i]
                .clone()
                .map(|v| v.into_iter().map(|x| x.unwrap_or(0)).collect()),
            building_type: building[i].clone(),
            monster_type: monster[i].clone(),
            monster_subtype: subtype[i].clone(),
            lane_type: lane[i].clone(),
            pos_x: pos_x[i],
            pos_y: pos_y[i],
            gold_delta: gold[i],
            raw_json: raw_bytes[i].clone(),
        });
    }
    Ok(out)
}

fn read_history(batch: &RecordBatch) -> Result<Vec<HistoryRow>> {
    let i64s = |name: &str| ints(column(batch, name)?);
    let f64s = |name: &str| floats(column(batch, name)?);
    let slot = i64s("player_slot")?;
    let games = i64s("games")?;
    let wins = f64s("wins")?;
    let champ_games = f64s("champ_games")?;
    let champ_wins = f64s("champ_wins")?;
    let roles = float_lists(column(batch, "role_counts")?)?;
    let recent_games = f64s("recent_games")?;
    let recent_wins = f64s("recent_wins")?;
    let session = f64s("session_games")?;
    let skill = f64s("skill")?;
    let skill_var = f64s("skill_var")?;
    let residuals = ["gold", "xp", "dmg", "vision", "death"]
        .iter()
        .map(|k| f64s(&format!("{k}_residual")))
        .collect::<Result<Vec<_>>>()?;
    let last = i64s("last_end_ms")?;
    let mmr = f64s("pregame_rank_mmr")?;
    let observed = bools(column(batch, "pregame_rank_observed")?)?;
    let as_of = i64s("rank_as_of_ms")?;
    let has_form = FORM.iter().all(|k| batch.column_by_name(k).is_some());
    let form = if has_form {
        let values = FORM[..11]
            .iter()
            .map(|k| f64s(k))
            .collect::<Result<Vec<_>>>()?;
        Some((values, i64s("form_last_end_ms")?))
    } else {
        None
    };
    let nan = f64::NAN;
    let mut out = Vec::new();
    for i in 0..batch.num_rows() {
        out.push(HistoryRow {
            player_slot: slot[i].unwrap_or(0),
            games: games[i].unwrap_or(0),
            wins: wins[i].unwrap_or(nan),
            champ_games: champ_games[i].unwrap_or(nan),
            champ_wins: champ_wins[i].unwrap_or(nan),
            role_counts: roles[i]
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|v| v.unwrap_or(nan))
                .collect(),
            recent_games: recent_games[i].unwrap_or(nan),
            recent_wins: recent_wins[i].unwrap_or(nan),
            session_games: session[i].unwrap_or(nan),
            skill: skill[i].unwrap_or(nan),
            skill_var: skill_var[i].unwrap_or(nan),
            residuals: [0, 1, 2, 3, 4].map(|k| residuals[k][i].unwrap_or(nan)),
            last_end_ms: last[i],
            pregame_rank_mmr: mmr[i],
            pregame_rank_observed: observed[i].unwrap_or(false),
            rank_as_of_ms: as_of[i],
            form: form.as_ref().map(|(v, last)| FormRow {
                games_30d: v[0][i],
                wins_30d: v[1][i],
                champ_games_30d: v[2][i],
                champ_wins_30d: v[3][i],
                days_since_champ: v[4][i],
                hours_since_last: v[5][i],
                streak: v[6][i],
                session_losses: v[7][i],
                residual: v[8][i],
                rating: v[9][i],
                rated_games: v[10][i],
                last_end_ms: last[i],
            }),
        });
    }
    Ok(out)
}

/// `dict(zip(match_id, with_history))` from `oof_c2.parquet` (the last row per match wins).
pub fn read_probabilities(path: &Path) -> Result<HashMap<String, f64>> {
    let file = File::open(path)?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file)?;
    let schema = builder.parquet_schema().clone();
    let fields = builder.schema().fields().clone();
    let pick = |name: &str| {
        fields
            .iter()
            .position(|f| f.name() == name)
            .ok_or_else(|| anyhow!("missing {name}"))
    };
    let mask = ProjectionMask::roots(&schema, [pick("match_id")?, pick("with_history")?]);
    let mut out = HashMap::new();
    for batch in builder
        .with_projection(mask)
        .with_batch_size(1 << 16)
        .build()?
    {
        let batch = batch?;
        let ids = strings(column(&batch, "match_id")?)?;
        let probs = floats(column(&batch, "with_history")?)?;
        for (id, p) in ids.into_iter().zip(probs) {
            if let (Some(id), Some(p)) = (id, p) {
                out.insert(id, p);
            }
        }
    }
    Ok(out)
}

#[allow(dead_code)]
fn _types(_: &Float32Array, _: &Float64Array, _: &Int32Array, _: &Int64Array) {}
