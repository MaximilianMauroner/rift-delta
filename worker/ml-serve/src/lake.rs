//! Retained SoloQ lake access: `MatchIndex`, `load_match` and the OOF C2 probabilities.
pub mod indexed;

use crate::generation::{Pinned, PinnedReader};
use parquet::file::reader::{ChunkReader, Length};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Context, Result, anyhow, bail, ensure};
use arrow::array::{
    Array, ArrayRef, AsArray, BinaryArray, BooleanArray, FixedSizeListArray, Float32Array,
    Float64Array, Int32Array, Int32DictionaryArray, Int64Array, LargeBinaryArray, ListArray,
    RecordBatch, StringArray, StructArray,
};
use arrow::datatypes::{DataType, Field, Float32Type, Float64Type, Int32Type, Int64Type, Schema};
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
#[cfg_attr(test, derive(Default))]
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
#[cfg_attr(test, derive(Default))]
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
    has_timestamp: bool,
    level: Option<i64>,
    before_id: Option<i64>,
    after_id: Option<i64>,
    ward_type: Option<String>,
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
    /// Match lake.timeline.event_json. A complete raw event retains information
    /// absent from slim columns, including a champion kill's shutdown bounty.
    pub fn event_json(&self) -> crate::error::ApiResult<serde_json::Value> {
        use crate::error::invalid;
        use serde_json::{Value, json};

        if !self.raw_json.is_empty() {
            let raw: Value = serde_json::from_slice(&self.raw_json)
                .map_err(|e| invalid(format!("JSONDecodeError: {e}")))?;
            if !raw.is_object() {
                return Err(invalid("Expected an event object"));
            }
            if raw.get("timestamp").is_some() && raw.get("type").is_some() {
                return Ok(raw);
            }
        }
        if !self.has_timestamp || self.event_type.is_empty() {
            return Err(invalid("Slim event needs timestamp_ms and event_type"));
        }
        let mut event = json!({
            "timestamp": self.timestamp_ms, "type": self.event_type,
            "participantId": self.participant_id, "itemId": self.item_id,
            "beforeId": self.before_id, "afterId": self.after_id,
            "killerId": self.killer_id, "victimId": self.victim_id,
            "buildingType": self.building_type, "laneType": self.lane_type,
            "monsterType": self.monster_type, "monsterSubType": self.monster_subtype,
            "wardType": self.ward_type, "level": self.level,
        });
        event.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        if let Some(ids) = self.assisting_ids.as_ref().filter(|v| !v.is_empty()) {
            event["assistingParticipantIds"] = json!(ids);
        }
        if let Some(team) = self.team_id {
            let key = if self.event_type == "ELITE_MONSTER_KILL" {
                "killerTeamId"
            } else {
                "teamId"
            };
            event[key] = json!(team);
        }
        if self.event_type == "ITEM_UNDO"
            && let Some(gold) = self.gold_delta
        {
            event["goldGain"] = json!(gold);
        }
        if let (Some(x), Some(y)) = (self.pos_x, self.pos_y) {
            event["position"] = json!({"x": x, "y": y});
        }
        if self.event_type == "BUILDING_KILL"
            && self.building_type.as_deref() == Some("TOWER_BUILDING")
        {
            let nexus = is_nexus_position(
                self.team_id,
                self.lane_type.as_deref(),
                self.pos_x,
                self.pos_y,
            );
            event["towerType"] = json!(if nexus { "NEXUS_TURRET" } else { "LANE_TURRET" });
        }
        Ok(event)
    }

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

/// Flat lakes use ordinary file opens. Generation tables use the same verified
/// descriptor for the index, projected reads and the full form replay.
enum Source {
    Flat(PathBuf),
    Verified(Arc<Pinned>),
}

enum Input {
    Flat(File),
    Verified(PinnedReader),
}

impl Source {
    fn open(&self) -> Result<Input> {
        Ok(match self {
            Self::Flat(path) => {
                Input::Flat(File::open(path).with_context(|| format!("open {}", path.display()))?)
            }
            Self::Verified(file) => {
                file.check()?;
                Input::Verified(PinnedReader(file.clone()))
            }
        })
    }

    fn intact(&self) -> bool {
        match self {
            Self::Flat(_) => true,
            Self::Verified(file) => file.still_linked(),
        }
    }
}

impl Length for Input {
    fn len(&self) -> u64 {
        match self {
            Self::Flat(file) => file.len(),
            Self::Verified(file) => file.len(),
        }
    }
}

impl ChunkReader for Input {
    type T = Box<dyn std::io::Read + Send>;

    fn get_read(&self, start: u64) -> parquet::errors::Result<Self::T> {
        Ok(match self {
            Self::Flat(file) => Box::new(file.get_read(start)?),
            Self::Verified(file) => Box::new(file.get_read(start)?),
        })
    }

    fn get_bytes(&self, start: u64, length: usize) -> parquet::errors::Result<axum::body::Bytes> {
        match self {
            Self::Flat(file) => file.get_bytes(start, length),
            Self::Verified(file) => file.get_bytes(start, length),
        }
    }
}

struct Table {
    source: Source,
    metadata: ArrowReaderMetadata,
    slices: HashMap<String, Vec<(usize, usize, usize)>>,
}

#[derive(Default)]
struct Coverage {
    patches: BTreeSet<String>,
    reviewable: HashSet<String>,
}

pub(crate) struct Timeline {
    frames: Table,
    events: Table,
}

pub struct MatchIndex {
    matches: Table,
    history: Table,
    timelines: Vec<Arc<Timeline>>,
    by_match: HashMap<String, usize>,
    patches: Vec<String>,
    all_forms: OnceLock<HashMap<String, Vec<rift_ml_encode::form::FormRow>>>,
    form_init: Mutex<()>,
    fixed: Option<indexed::Fixed>,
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
    let file = table.source.open()?;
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

impl Table {
    fn scan(source: Source, name: &str, coverage: &mut Coverage) -> Result<Self> {
        let metadata = ArrowReaderMetadata::load(&source.open()?, ArrowReaderOptions::new())?;
        let schema = metadata.metadata().file_metadata().schema_descr_ptr();
        let fields = metadata.schema().fields();
        let strict = matches!(source, Source::Verified(_));
        if strict {
            use rift_ml_lake::out;
            let expected = match name {
                "matches" => out::matches_schema(),
                "history" => out::history_schema(),
                "events" => out::events_schema(),
                "frames" => out::frames_schema(),
                _ => bail!("unknown review table"),
            };
            ensure!(metadata.schema() == &expected, "incompatible {name} schema");
        }
        let mut projection = vec![metadata.schema().index_of("match_id")?];
        if name == "matches" {
            if let Some(p) = fields.iter().position(|f| f.name() == "patch") {
                projection.push(p);
            }
            if strict {
                projection.push(metadata.schema().index_of("has_timeline")?);
                projection.push(metadata.schema().index_of("creation_ms")?);
            }
        }
        let n_rg = metadata.metadata().num_row_groups();
        let mut last_match: Option<(i64, String)> = None;
        let mut slices: HashMap<String, Vec<(usize, usize, usize)>> = HashMap::new();
        if n_rg == 0 {
            ensure!(source.intact(), "review table changed while indexing");
            return Ok(Self {
                source,
                metadata,
                slices,
            });
        }
        let n_threads = if name != "matches" && n_rg >= 4 {
            let avail = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            // MatchIndex::build scans 3 large tables concurrently; cap per-table workers to avoid oversubscription.
            (avail / 3).clamp(1, 4).min(n_rg)
        } else {
            1
        };
        if name != "matches" {
            // Decode `match_id` as Int32Dictionary when stored as Utf8 so RLE_DICTIONARY pages
            // (e.g. 243M event rows in 2 MB compressed) never allocate 243M string copies.
            let mid_idx = projection[0];
            let dict_meta: Option<ArrowReaderMetadata> =
                if metadata.schema().field(mid_idx).data_type() == &DataType::Utf8 {
                    let dict_fields: Vec<Arc<Field>> = metadata
                        .schema()
                        .fields()
                        .iter()
                        .enumerate()
                        .map(|(idx, f)| {
                            if idx == mid_idx {
                                Arc::new(Field::new(
                                    f.name(),
                                    DataType::Dictionary(
                                        Box::new(DataType::Int32),
                                        Box::new(DataType::Utf8),
                                    ),
                                    f.is_nullable(),
                                ))
                            } else {
                                f.clone()
                            }
                        })
                        .collect();
                    let dict_schema = Arc::new(Schema::new(dict_fields));
                    ArrowReaderMetadata::load(
                        &source.open()?,
                        ArrowReaderOptions::new().with_schema(dict_schema),
                    )
                    .ok()
                } else {
                    None
                };
            let scan_meta = dict_meta.as_ref().unwrap_or(&metadata);
            let scan_schema = scan_meta.metadata().file_metadata().schema_descr_ptr();
            let scan_range = |start_rg: usize,
                              end_rg: usize|
             -> Result<HashMap<String, Vec<(usize, usize, usize)>>> {
                let mut local: HashMap<String, Vec<(usize, usize, usize)>> = HashMap::new();
                let rgs: Vec<usize> = (start_rg..end_rg).collect();
                let input = ParquetRecordBatchReaderBuilder::new_with_metadata(
                    source.open()?,
                    scan_meta.clone(),
                )
                .with_row_groups(rgs)
                .with_projection(ProjectionMask::roots(&scan_schema, projection.clone()))
                .with_batch_size(1 << 18)
                .build()?;
                let mut group = start_rg;
                let mut rg_len = scan_meta.metadata().row_group(group).num_rows() as usize;
                let mut offset = 0usize;
                let mut current: Option<(String, usize)> = None;
                let flush_group = |local: &mut HashMap<String, Vec<(usize, usize, usize)>>,
                                   current: &mut Option<(String, usize)>,
                                   group: usize,
                                   offset: usize| {
                    if let Some((id, start)) = current.take() {
                        local
                            .entry(id)
                            .or_default()
                            .push((group, start, offset - start));
                    }
                };
                for batch in input {
                    let batch = batch?;
                    let col = column(&batch, "match_id")?;
                    let mut bi = 0usize;
                    let b_len = batch.num_rows();
                    while bi < b_len {
                        while group < end_rg && offset >= rg_len {
                            flush_group(&mut local, &mut current, group, offset);
                            group += 1;
                            offset = 0;
                            if group < end_rg {
                                rg_len = scan_meta.metadata().row_group(group).num_rows() as usize;
                            }
                        }
                        let take = (b_len - bi).min(rg_len - offset);
                        let b_end = bi + take;
                        if let Some(dict) = col.as_any().downcast_ref::<Int32DictionaryArray>() {
                            let vals = dict
                                .values()
                                .as_any()
                                .downcast_ref::<StringArray>()
                                .context("expected string dictionary values")?;
                            let keys = dict.keys().values();
                            if dict.null_count() == 0 {
                                let mut pos = bi;
                                while pos < b_end {
                                    let k = keys[pos];
                                    let run_start = pos;
                                    pos += 1;
                                    while pos < b_end && keys[pos] == k {
                                        pos += 1;
                                    }
                                    let run_len = pos - run_start;
                                    let mid = vals.value(k as usize);
                                    ensure!(!strict || !mid.is_empty(), "empty match id in {name}");
                                    if current.as_ref().is_none_or(|(id, _)| id != mid) {
                                        flush_group(&mut local, &mut current, group, offset);
                                        current = Some((mid.to_owned(), offset));
                                    }
                                    offset += run_len;
                                }
                            } else {
                                for i in bi..b_end {
                                    let mid = if dict.is_valid(i) {
                                        vals.value(keys[i] as usize)
                                    } else {
                                        ""
                                    };
                                    ensure!(!strict || !mid.is_empty(), "empty match id in {name}");
                                    if current.as_ref().is_none_or(|(id, _)| id != mid) {
                                        flush_group(&mut local, &mut current, group, offset);
                                        current = Some((mid.to_owned(), offset));
                                    }
                                    offset += 1;
                                }
                            }
                        } else {
                            let ids = col
                                .as_any()
                                .downcast_ref::<StringArray>()
                                .context("expected string match ids")?;
                            for i in bi..b_end {
                                let mid = if ids.is_valid(i) { ids.value(i) } else { "" };
                                ensure!(!strict || !mid.is_empty(), "empty match id in {name}");
                                if current.as_ref().is_none_or(|(id, _)| id != mid) {
                                    flush_group(&mut local, &mut current, group, offset);
                                    current = Some((mid.to_owned(), offset));
                                }
                                offset += 1;
                            }
                        }
                        bi = b_end;
                        if offset >= rg_len {
                            flush_group(&mut local, &mut current, group, offset);
                            group += 1;
                            offset = 0;
                            if group < end_rg {
                                rg_len = scan_meta.metadata().row_group(group).num_rows() as usize;
                            }
                        }
                    }
                }
                if group < end_rg {
                    flush_group(&mut local, &mut current, group, offset);
                }
                Ok(local)
            };
            if n_threads == 1 {
                slices = scan_range(0, n_rg)?;
            } else {
                let chunk = n_rg.div_ceil(n_threads);
                let parts: Vec<HashMap<String, Vec<(usize, usize, usize)>>> =
                    std::thread::scope(|s| {
                        let mut handles = Vec::new();
                        for start_rg in (0..n_rg).step_by(chunk) {
                            let end_rg = (start_rg + chunk).min(n_rg);
                            let scan_ref = &scan_range;
                            handles.push(s.spawn(move || scan_ref(start_rg, end_rg)));
                        }
                        let mut out = Vec::with_capacity(handles.len());
                        for h in handles {
                            out.push(
                                h.join()
                                    .map_err(|_| anyhow!("table scan thread panicked"))??,
                            );
                        }
                        Ok::<_, anyhow::Error>(out)
                    })?;
                for part in parts {
                    for (id, spans) in part {
                        slices.entry(id).or_default().extend(spans);
                    }
                }
            }
            ensure!(source.intact(), "review table changed while indexing");
            return Ok(Self {
                source,
                metadata,
                slices,
            });
        }
        let rgs: Vec<usize> = (0..n_rg).collect();
        let input =
            ParquetRecordBatchReaderBuilder::new_with_metadata(source.open()?, metadata.clone())
                .with_row_groups(rgs)
                .with_projection(ProjectionMask::roots(&schema, projection.clone()))
                .with_batch_size(1 << 18)
                .build()?;
        let mut group = 0usize;
        let mut rg_len = metadata.metadata().row_group(0).num_rows() as usize;
        let mut offset = 0usize;
        let mut current: Option<(String, usize)> = None;
        for batch in input {
            let batch = batch?;
            let ids = column(&batch, "match_id")?
                .as_any()
                .downcast_ref::<StringArray>()
                .context("expected string match ids")?;
            if let Some(col) = batch.column_by_name("patch") {
                let patches = col
                    .as_any()
                    .downcast_ref::<StringArray>()
                    .context("expected patch strings")?;
                for patch in patches.iter().flatten() {
                    if !coverage.patches.contains(patch) {
                        coverage.patches.insert(patch.to_string());
                    }
                }
            }
            if strict {
                let timeline = column(&batch, "has_timeline")?.as_boolean();
                let created = column(&batch, "creation_ms")?.as_primitive::<Int64Type>();
                for i in 0..ids.len() {
                    ensure!(
                        timeline.is_valid(i) && created.is_valid(i),
                        "missing match metadata"
                    );
                    let key = (created.value(i), ids.value(i).to_owned());
                    ensure!(
                        last_match.as_ref().is_none_or(|old| old < &key),
                        "matches out of order"
                    );
                    last_match = Some(key);
                    if timeline.value(i) {
                        coverage.reviewable.insert(ids.value(i).to_owned());
                    }
                }
            }
            let mut bi = 0usize;
            let b_len = ids.len();
            while bi < b_len {
                while group < n_rg && offset >= rg_len {
                    if let Some((id, start)) = current.take() {
                        slices
                            .entry(id)
                            .or_default()
                            .push((group, start, offset - start));
                    }
                    group += 1;
                    offset = 0;
                    if group < n_rg {
                        rg_len = metadata.metadata().row_group(group).num_rows() as usize;
                    }
                }
                let take = (b_len - bi).min(rg_len - offset);
                let b_end = bi + take;
                for i in bi..b_end {
                    let mid = if ids.is_valid(i) { ids.value(i) } else { "" };
                    ensure!(!strict || !mid.is_empty(), "empty match id in {name}");
                    if current.as_ref().is_none_or(|(id, _)| id != mid) {
                        if let Some((id, start)) = current.take() {
                            slices
                                .entry(id)
                                .or_default()
                                .push((group, start, offset - start));
                        }
                        current = Some((mid.to_owned(), offset));
                    }
                    offset += 1;
                }
                bi = b_end;
                if offset >= rg_len {
                    if let Some((id, start)) = current.take() {
                        slices
                            .entry(id)
                            .or_default()
                            .push((group, start, offset - start));
                    }
                    group += 1;
                    offset = 0;
                    if group < n_rg {
                        rg_len = metadata.metadata().row_group(group).num_rows() as usize;
                    }
                }
            }
        }
        if group < n_rg
            && let Some((id, start)) = current
        {
            slices
                .entry(id)
                .or_default()
                .push((group, start, offset - start));
        }
        ensure!(source.intact(), "review table changed while indexing");
        Ok(Self {
            source,
            metadata,
            slices,
        })
    }

    fn rows(&self) -> u64 {
        self.metadata.metadata().file_metadata().num_rows() as u64
    }

    fn count(&self, mid: &str) -> usize {
        self.slices
            .get(mid)
            .into_iter()
            .flatten()
            .map(|(_, _, n)| n)
            .sum()
    }

    fn batches(&self, mid: &str) -> Result<Vec<RecordBatch>> {
        let mut out = Vec::new();
        for &(group, start, length) in self.slices.get(mid).into_iter().flatten() {
            out.extend(reader(self, group, start, length)?);
        }
        if let Source::Verified(file) = &self.source {
            file.check()?;
        }
        Ok(out)
    }
}

impl Timeline {
    pub(crate) fn scan(frames: Arc<Pinned>, events: Arc<Pinned>) -> Result<Self> {
        let (frames, events) = std::thread::scope(|s| {
            let f_h = s.spawn(|| {
                let mut coverage = Coverage::default();
                Table::scan(Source::Verified(frames), "frames", &mut coverage)
            });
            let e_h = s.spawn(|| {
                let mut coverage = Coverage::default();
                Table::scan(Source::Verified(events), "events", &mut coverage)
            });
            let frames = f_h.join().map_err(|_| anyhow!("frames scan panicked"))??;
            let events = e_h.join().map_err(|_| anyhow!("events scan panicked"))??;
            Ok::<_, anyhow::Error>((frames, events))
        })?;
        ensure!(
            events
                .slices
                .keys()
                .all(|mid| frames.slices.contains_key(mid)),
            "events in wrong partition"
        );
        Ok(Self { frames, events })
    }

    pub(crate) fn still_linked(&self) -> bool {
        self.frames.source.intact() && self.events.source.intact()
    }
}

impl MatchIndex {
    pub fn build(lake: &Path) -> Result<Self> {
        let (matches, coverage, history, frames, events) = std::thread::scope(|s| {
            let m_h = s.spawn(|| -> Result<(Table, Coverage)> {
                let mut cov = Coverage::default();
                let t = Table::scan(
                    Source::Flat(lake.join("matches.parquet")),
                    "matches",
                    &mut cov,
                )?;
                Ok((t, cov))
            });
            let h_h = s.spawn(|| {
                let mut cov = Coverage::default();
                Table::scan(
                    Source::Flat(lake.join("history.parquet")),
                    "history",
                    &mut cov,
                )
            });
            let f_h = s.spawn(|| {
                let mut cov = Coverage::default();
                Table::scan(
                    Source::Flat(lake.join("frames.parquet")),
                    "frames",
                    &mut cov,
                )
            });
            let e_h = s.spawn(|| {
                let mut cov = Coverage::default();
                Table::scan(
                    Source::Flat(lake.join("events.parquet")),
                    "events",
                    &mut cov,
                )
            });
            let (matches, coverage) =
                m_h.join().map_err(|_| anyhow!("matches scan panicked"))??;
            let history = h_h.join().map_err(|_| anyhow!("history scan panicked"))??;
            let frames = f_h.join().map_err(|_| anyhow!("frames scan panicked"))??;
            let events = e_h.join().map_err(|_| anyhow!("events scan panicked"))??;
            Ok::<_, anyhow::Error>((matches, coverage, history, frames, events))
        })?;
        let timeline = Timeline { frames, events };
        Ok(Self {
            matches,
            history,
            timelines: vec![Arc::new(timeline)],
            by_match: HashMap::new(),
            patches: coverage.patches.into_iter().collect(),
            all_forms: OnceLock::new(),
            form_init: Mutex::new(()),
            fixed: None,
        })
    }

    pub(crate) fn assemble(
        matches: Arc<Pinned>,
        history: Arc<Pinned>,
        timelines: Vec<Arc<Timeline>>,
        counts: [u64; 4],
    ) -> Result<Self> {
        let (matches, mut coverage, history) = std::thread::scope(|s| {
            let m_h = s.spawn(|| -> Result<(Table, Coverage)> {
                let mut cov = Coverage::default();
                let t = Table::scan(Source::Verified(matches), "matches", &mut cov)?;
                Ok((t, cov))
            });
            let h_h = s.spawn(|| {
                let mut cov = Coverage::default();
                Table::scan(Source::Verified(history), "history", &mut cov)
            });
            let (matches, coverage) =
                m_h.join().map_err(|_| anyhow!("matches scan panicked"))??;
            let history = h_h.join().map_err(|_| anyhow!("history scan panicked"))??;
            Ok::<_, anyhow::Error>((matches, coverage, history))
        })?;
        let mut by_match = HashMap::with_capacity(coverage.reviewable.len());
        let mut actual = [matches.rows(), 0, 0, history.rows()];
        for (i, part) in timelines.iter().enumerate() {
            actual[1] += part.frames.rows();
            actual[2] += part.events.rows();
            for mid in part.frames.slices.keys() {
                ensure!(
                    coverage.reviewable.remove(mid),
                    "overlapping or unknown timeline"
                );
                by_match.insert(mid.clone(), i);
            }
        }
        ensure!(actual == counts, "review counts differ from the manifest");
        ensure!(coverage.reviewable.is_empty(), "missing timeline partition");
        ensure!(
            matches.slices.len() == history.slices.len() && !matches.slices.is_empty(),
            "missing matches or history"
        );
        for mid in matches.slices.keys() {
            ensure!(
                matches.count(mid) == 1 && history.count(mid) == 10,
                "duplicate match or incomplete history"
            );
        }
        Ok(Self {
            matches,
            history,
            timelines,
            by_match,
            patches: coverage.patches.into_iter().collect(),
            all_forms: OnceLock::new(),
            form_init: Mutex::new(()),
            fixed: None,
        })
    }

    pub(crate) fn intact(&self) -> bool {
        self.matches.source.intact()
            && self.history.source.intact()
            && self.timelines.iter().all(|part| part.still_linked())
            && self.fixed.as_ref().is_none_or(indexed::Fixed::intact)
    }

    pub(crate) fn partitions(&self) -> usize {
        self.timelines.len()
    }
    pub(crate) fn timeline_partition(&self, mid: &str) -> Option<usize> {
        self.by_match.get(mid).copied()
    }
    pub(crate) fn partition_has_timelines(&self, i: usize) -> bool {
        !self.timelines[i].frames.slices.is_empty()
    }

    pub fn patches(&self) -> &[String] {
        &self.patches
    }

    /// `load_match`: `None` when the match is unknown or has no timeline.
    pub fn load(&self, mid: &str) -> Result<Option<MatchRows>> {
        let matches = self
            .matches
            .batches(mid)?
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
        let part = &self.timelines[self.timeline_partition(mid).unwrap_or(0)];
        let mut frames = part
            .frames
            .batches(mid)?
            .iter()
            .map(read_frames)
            .collect::<Result<Vec<_>>>()?
            .concat();
        frames.sort_by_key(|f| f.frame_idx);
        let mut events = part
            .events
            .batches(mid)?
            .iter()
            .map(read_events)
            .collect::<Result<Vec<_>>>()?
            .concat();
        events.sort_by_key(|e| e.event_idx);
        let mut history = self
            .history
            .batches(mid)?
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

    /// `features.match_form(lake, mid)`: replay `FormStream` over `matches.parquet` sorted
    /// stably by `creation_ms`, caching all matches after the first pass so subsequent cold
    /// match reviews are O(1) instead of rescanning the full lake.
    pub fn match_form(&self, mid: &str) -> Result<Vec<FormRow>> {
        if let Some(fixed) = &self.fixed {
            return Ok(Self::form_rows(&fixed.form(mid)?));
        }
        // A pair of validation probes (or concurrent cold requests) must
        // replay the cohort only once. Leave the cache empty on errors.
        if self.all_forms.get().is_none() {
            let _guard = self
                .form_init
                .lock()
                .map_err(|_| anyhow!("form replay failed"))?;
            if self.all_forms.get().is_none() {
                let computed = self.compute_all_forms()?;
                let _ = self.all_forms.set(computed);
            }
        }
        let rows = self
            .all_forms
            .get()
            .and_then(|forms| forms.get(mid))
            .ok_or_else(|| anyhow!("KeyError: {mid}"))?;
        Ok(Self::form_rows(rows))
    }

    fn form_rows(rows: &[rift_ml_encode::form::FormRow]) -> Vec<FormRow> {
        // Keep the compact, non-nullable representation in the cohort cache.
        rows.iter()
            .map(|f| FormRow {
                games_30d: Some(f.games_30d as f64),
                wins_30d: Some(f.wins_30d as f64),
                champ_games_30d: Some(f.champ_games_30d as f64),
                champ_wins_30d: Some(f.champ_wins_30d as f64),
                days_since_champ: Some(f.days_since_champ),
                hours_since_last: Some(f.hours_since_last),
                streak: Some(f.streak as f64),
                session_losses: Some(f.session_losses as f64),
                residual: Some(f.residual),
                rating: Some(f.rating),
                rated_games: Some(f.rated_games as f64),
                last_end_ms: f.last_end_ms,
            })
            .collect()
    }

    fn compute_all_forms(&self) -> Result<HashMap<String, Vec<rift_ml_encode::form::FormRow>>> {
        let t = &self.matches;
        let schema = t.metadata.metadata().file_metadata().schema_descr_ptr();
        let fields = t.metadata.schema().fields();
        let cols = [
            "match_id",
            "creation_ms",
            "end_ms",
            "puuids",
            "champions",
            "blue_win",
        ];
        let indices: Vec<usize> = cols
            .iter()
            .map(|name| {
                fields
                    .iter()
                    .position(|f| f.name() == name)
                    .ok_or_else(|| anyhow!("matches: missing column {name}"))
            })
            .collect::<Result<_>>()?;
        let mask = ProjectionMask::roots(&schema, indices);
        let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
            t.source.open()?,
            t.metadata.clone(),
        )
        .with_projection(mask)
        .with_batch_size(1 << 16)
        .build()?;
        if matches!(t.source, Source::Verified(_)) {
            // Table::scan has already established strict chronological order.
            // Retain results, not every player's input string a second time.
            let mut stream = rift_ml_encode::form::FormStream::new();
            let mut forms = HashMap::with_capacity(t.slices.len());
            for batch in reader {
                for game in
                    rift_ml_encode::rows::form_matches(&batch?).map_err(|e| anyhow!("{e}"))?
                {
                    let rows = stream.observe(&game).map_err(|e| anyhow!("{e}"))?;
                    forms.insert(game.match_id, rows);
                }
            }
            ensure!(
                t.source.intact(),
                "review matches changed during form replay"
            );
            return Ok(forms);
        }
        let mut replay = Vec::new();
        for batch in reader {
            let batch = batch?;
            replay.extend(rift_ml_encode::rows::form_matches(&batch).map_err(|e| anyhow!("{e}"))?);
        }
        replay.sort_by_key(|m| m.creation_ms);
        rift_ml_encode::form::form_rows(&replay, |_| true).map_err(|e| anyhow!("{e}"))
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
    let level = optional_ints("level")?;
    let before = optional_ints("before_id")?;
    let after = optional_ints("after_id")?;
    let ward = optional_strings("ward_type")?;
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
            raw_json: if raw.is_null(i) {
                Vec::new()
            } else {
                raw_bytes[i].clone()
            },
            has_timestamp: ts[i].is_some(),
            level: level[i],
            before_id: before[i],
            after_id: after[i],
            ward_type: ward[i].clone(),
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

#[cfg(test)]
mod slim_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slim_events_replay_like_full_events() {
        let numbers = |v: [Option<i64>; 3]| Arc::new(Int64Array::from(v.to_vec())) as ArrayRef;
        let strings = |v: [Option<&str>; 3]| Arc::new(StringArray::from(v.to_vec())) as ArrayRef;
        let batch = RecordBatch::try_from_iter([
            ("timestamp_ms", numbers([Some(100), Some(200), Some(300)])),
            ("frame_idx", numbers([Some(1); 3])),
            ("event_idx", numbers([Some(0), Some(1), Some(2)])),
            (
                "event_type",
                strings([
                    Some("LEVEL_UP"),
                    Some("ITEM_PURCHASED"),
                    Some("CHAMPION_KILL"),
                ]),
            ),
            ("participant_id", numbers([Some(6), Some(1), None])),
            ("team_id", numbers([None; 3])),
            ("item_id", numbers([None, Some(1001), None])),
            ("level", numbers([Some(9), None, None])),
            ("killer_id", numbers([None, None, Some(1)])),
            ("victim_id", numbers([None, None, Some(6)])),
            (
                "assisting_ids",
                Arc::new(ListArray::from_iter_primitive::<Int64Type, _, _>([
                    None,
                    None,
                    Some(vec![Some(2)]),
                ])) as ArrayRef,
            ),
            ("building_type", strings([None; 3])),
            ("monster_type", strings([None; 3])),
            ("monster_subtype", strings([None; 3])),
            ("gold_delta", numbers([None; 3])),
            (
                "raw_json",
                Arc::new(BinaryArray::from(vec![
                    Some(b"".as_slice()),
                    None,
                    Some(b"{}"),
                ])) as ArrayRef,
            ),
        ])
        .unwrap();
        let mut events = read_events(&batch).unwrap();
        let store = HashMap::new();
        let mut state = crate::timeline::LiveState::new(&store);
        for (row, expected) in events.iter().zip([
            json!({"timestamp":100,"type":"LEVEL_UP","participantId":6,"level":9}),
            json!({"timestamp":200,"type":"ITEM_PURCHASED","participantId":1,"itemId":1001}),
            json!({"timestamp":300,"type":"CHAMPION_KILL","killerId":1,"victimId":6,"assistingParticipantIds":[2]}),
        ]) {
            let event = row.event_json().unwrap();
            assert_eq!(event, expected);
            state.apply(&event).unwrap();
        }
        let snapshot = state.snapshot_onto(&Frame::default(), 300.0, &[0.0; 10], &[0.0; 10]);
        assert_eq!(snapshot.players[RESPAWN][5], 28.0);
        assert_eq!(snapshot.players[7][1], 1.0);
        let kill = &mut events[2];
        let full = json!({"timestamp":300,"type":"CHAMPION_KILL","shutdownBounty":500});
        kill.raw_json = serde_json::to_vec(&full).unwrap();
        assert_eq!(kill.event_json().unwrap(), full);
        kill.raw_json = b"{".to_vec();
        assert!(kill.event_json().is_err());
        kill.raw_json.clear();
        kill.has_timestamp = false;
        assert!(kill.event_json().is_err());
    }
}
