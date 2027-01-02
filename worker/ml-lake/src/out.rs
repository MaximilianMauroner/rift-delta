//! Arrow schemas from `rift_ml.contracts.soloq_schema` and row-group writers.

use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use anyhow::Result;
use arrow::array::{
    ArrayRef, BinaryArray, BooleanArray, FixedSizeListArray, Float32Array, Int32Array, Int64Array,
    ListArray, RecordBatch, StringArray, StructArray,
};
use arrow::buffer::{NullBuffer, OffsetBuffer};
use arrow::datatypes::{DataType, Field, FieldRef, Fields, Schema, SchemaRef};
use parquet::arrow::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;

use crate::history::HistoryRow;
use crate::soloq::MatchRow;
use crate::timeline::{CHAMPION_STATS, EventRow, FrameRow, OBJECTIVES};

const I: DataType = DataType::Int32;
const L: DataType = DataType::Int64;
const F: DataType = DataType::Float32;
const S: DataType = DataType::Utf8;
const B: DataType = DataType::Boolean;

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

fn item(t: DataType) -> FieldRef {
    Arc::new(Field::new("item", t, true))
}

fn fixed(t: DataType, n: i32) -> DataType {
    DataType::FixedSizeList(item(t), n)
}

fn players(t: DataType) -> DataType {
    fixed(t, 10)
}

fn champion_fields() -> Fields {
    CHAMPION_STATS
        .iter()
        .map(|k| Field::new(*k, I, true))
        .collect()
}

fn schema(fields: Vec<(&str, DataType)>) -> SchemaRef {
    Arc::new(Schema::new(
        fields
            .into_iter()
            .map(|(n, t)| Field::new(n, t, true))
            .collect::<Vec<_>>(),
    ))
}

pub fn matches_schema() -> SchemaRef {
    schema(vec![
        ("match_id", S),
        ("region", S),
        ("patch", S),
        ("queue_id", I),
        ("creation_ms", L),
        ("end_ms", L),
        ("duration_s", I),
        ("blue_win", B),
        ("has_timeline", B),
        ("player_ids", players(I)),
        ("puuids", players(S)),
        ("champions", players(I)),
        ("roles", players(S)),
        ("runes", players(fixed(I, 6))),
        ("shards", players(fixed(I, 3))),
        ("spells", players(fixed(I, 2))),
        ("bans", players(I)),
    ])
}

pub fn frames_schema() -> SchemaRef {
    let mut f = vec![
        ("match_id", S),
        ("frame_idx", I),
        ("timestamp_ms", L),
        ("minute", I),
        ("is_terminal_partial", B),
        ("last_event_ms", L),
    ];
    f.extend(FRAME_STATS.iter().map(|k| (*k, players(I))));
    f.extend([
        ("living", players(B)),
        ("respawn_s", players(F)),
        ("has_baron", players(B)),
        ("has_elder", players(B)),
        (
            "champion_stats",
            players(DataType::Struct(champion_fields())),
        ),
        ("items", players(fixed(I, 6))),
        ("turrets_remaining", fixed(fixed(I, 3), 2)),
        ("inhibitor_respawn_s", fixed(fixed(F, 3), 2)),
    ]);
    let names: Vec<(String, DataType)> = OBJECTIVES
        .iter()
        .flat_map(|k| {
            [
                (format!("{k}_count"), fixed(I, 2)),
                (format!("{k}_last_ms"), fixed(L, 2)),
            ]
        })
        .collect();
    let mut fields: Vec<Field> = f.into_iter().map(|(n, t)| Field::new(n, t, true)).collect();
    fields.extend(names.into_iter().map(|(n, t)| Field::new(n, t, true)));
    fields.push(Field::new("baron_buff_s", fixed(F, 2), true));
    fields.push(Field::new("elder_buff_s", fixed(F, 2), true));
    Arc::new(Schema::new(fields))
}

pub fn events_schema() -> SchemaRef {
    schema(vec![
        ("match_id", S),
        ("timestamp_ms", L),
        ("frame_idx", I),
        ("event_idx", I),
        ("event_type", S),
        ("participant_id", I),
        ("team_id", I),
        ("item_id", I),
        ("before_id", I),
        ("after_id", I),
        ("killer_id", I),
        ("victim_id", I),
        ("assisting_ids", DataType::List(item(I))),
        ("building_type", S),
        ("lane_type", S),
        ("monster_type", S),
        ("monster_subtype", S),
        ("ward_type", S),
        ("gold_delta", I),
        ("level", I),
        ("pos_x", I),
        ("pos_y", I),
        ("raw_json", DataType::Binary),
    ])
}

pub fn history_schema() -> SchemaRef {
    schema(vec![
        ("match_id", S),
        ("player_slot", I),
        ("puuid", S),
        ("games", I),
        ("wins", I),
        ("champ_games", I),
        ("champ_wins", I),
        ("role_counts", fixed(I, 5)),
        ("recent_games", I),
        ("recent_wins", I),
        ("session_games", I),
        ("skill", F),
        ("skill_var", F),
        ("gold_residual", F),
        ("xp_residual", F),
        ("dmg_residual", F),
        ("vision_residual", F),
        ("death_residual", F),
        ("last_end_ms", L),
        ("pregame_rank_mmr", F),
        ("pregame_rank_observed", B),
        ("rank_as_of_ms", L),
    ])
}

/// Wrap flat values into a non-null fixed-size list column.
fn fsl(values: ArrayRef, n: i32) -> ArrayRef {
    let field = item(values.data_type().clone());
    Arc::new(FixedSizeListArray::new(field, n, values, None))
}

fn i32s(v: Vec<Option<i32>>) -> ArrayRef {
    Arc::new(Int32Array::from(v))
}

fn i64s(v: Vec<Option<i64>>) -> ArrayRef {
    Arc::new(Int64Array::from(v))
}

fn f32s(v: Vec<f32>) -> ArrayRef {
    Arc::new(Float32Array::from(v))
}

fn bools(v: Vec<bool>) -> ArrayRef {
    Arc::new(BooleanArray::from(v))
}

fn strs<S: AsRef<str>>(v: Vec<Option<S>>) -> ArrayRef {
    Arc::new(
        v.iter()
            .map(|s| s.as_ref().map(AsRef::as_ref))
            .collect::<StringArray>(),
    )
}

fn ids(match_ids: impl Iterator<Item = String>) -> ArrayRef {
    strs(match_ids.map(Some).collect::<Vec<_>>())
}

pub fn matches_batch(rows: &[MatchRow]) -> Result<RecordBatch> {
    let flat_i =
        |f: &dyn Fn(&MatchRow) -> Vec<Option<i32>>| i32s(rows.iter().flat_map(f).collect());
    let cols: Vec<ArrayRef> = vec![
        ids(rows.iter().map(|r| r.match_id.clone())),
        strs(rows.iter().map(|r| Some(r.region.as_str())).collect()),
        strs(rows.iter().map(|r| Some(r.patch.as_str())).collect()),
        i32s(rows.iter().map(|r| r.queue_id).collect()),
        i64s(rows.iter().map(|r| Some(r.creation_ms)).collect()),
        i64s(rows.iter().map(|r| Some(r.end_ms)).collect()),
        i32s(rows.iter().map(|r| Some(r.duration_s as i32)).collect()),
        Arc::new(rows.iter().map(|r| r.blue_win).collect::<BooleanArray>()),
        bools(rows.iter().map(|r| r.has_timeline).collect()),
        fsl(flat_i(&|r| r.player_ids.clone()), 10),
        fsl(
            strs(
                rows.iter()
                    .flat_map(|r| r.puuids.iter().map(Some))
                    .collect(),
            ),
            10,
        ),
        fsl(flat_i(&|r| r.champions.clone()), 10),
        fsl(
            strs(
                rows.iter()
                    .flat_map(|r| r.roles.iter().map(Option::as_ref))
                    .collect(),
            ),
            10,
        ),
        fsl(fsl(flat_i(&|r| r.runes.concat()), 6), 10),
        fsl(fsl(flat_i(&|r| r.shards.concat()), 3), 10),
        fsl(fsl(flat_i(&|r| r.spells.concat()), 2), 10),
        fsl(flat_i(&|r| r.bans.clone()), 10),
    ];
    Ok(RecordBatch::try_new(matches_schema(), cols)?)
}

pub fn frames_batch(rows: &[(Arc<str>, FrameRow)]) -> Result<RecordBatch> {
    let mut cols: Vec<ArrayRef> = vec![
        strs(rows.iter().map(|(m, _)| Some(m.as_ref())).collect()),
        i32s(rows.iter().map(|(_, r)| Some(r.frame_idx)).collect()),
        i64s(rows.iter().map(|(_, r)| Some(r.timestamp_ms)).collect()),
        i32s(rows.iter().map(|(_, r)| Some(r.minute)).collect()),
        bools(rows.iter().map(|(_, r)| r.is_terminal_partial).collect()),
        i64s(rows.iter().map(|(_, r)| r.last_event_ms).collect()),
    ];
    for k in 0..FRAME_STATS.len() {
        cols.push(fsl(
            i32s(rows.iter().flat_map(|(_, r)| r.stats[k]).collect()),
            10,
        ));
    }
    cols.push(fsl(
        bools(rows.iter().flat_map(|(_, r)| r.living).collect()),
        10,
    ));
    cols.push(fsl(
        f32s(rows.iter().flat_map(|(_, r)| r.respawn_s).collect()),
        10,
    ));
    for b in 0..2 {
        cols.push(fsl(
            bools(rows.iter().flat_map(|(_, r)| r.has_buff[b]).collect()),
            10,
        ));
    }
    let stats: Vec<Option<[Option<i32>; 25]>> =
        rows.iter().flat_map(|(_, r)| r.champion_stats).collect();
    let children: Vec<ArrayRef> = (0..CHAMPION_STATS.len())
        .map(|k| i32s(stats.iter().map(|s| s.and_then(|s| s[k])).collect()))
        .collect();
    let nulls = NullBuffer::from(stats.iter().map(Option::is_some).collect::<Vec<_>>());
    let nulls = (nulls.null_count() > 0).then_some(nulls);
    cols.push(fsl(
        Arc::new(StructArray::try_new(champion_fields(), children, nulls)?),
        10,
    ));
    cols.push(fsl(
        fsl(
            i32s(
                rows.iter()
                    .flat_map(|(_, r)| r.items.iter().flatten().copied())
                    .collect(),
            ),
            6,
        ),
        10,
    ));
    cols.push(fsl(
        fsl(
            i32s(
                rows.iter()
                    .flat_map(|(_, r)| r.turrets.iter().flatten().copied())
                    .map(Some)
                    .collect(),
            ),
            3,
        ),
        2,
    ));
    cols.push(fsl(
        fsl(
            f32s(
                rows.iter()
                    .flat_map(|(_, r)| r.inhib.iter().flatten().copied())
                    .collect(),
            ),
            3,
        ),
        2,
    ));
    for k in 0..OBJECTIVES.len() {
        cols.push(fsl(
            i32s(
                rows.iter()
                    .flat_map(|(_, r)| r.count[k])
                    .map(Some)
                    .collect(),
            ),
            2,
        ));
        cols.push(fsl(
            i64s(rows.iter().flat_map(|(_, r)| r.last[k]).collect()),
            2,
        ));
    }
    for b in 0..2 {
        cols.push(fsl(
            f32s(rows.iter().flat_map(|(_, r)| r.buff_s[b]).collect()),
            2,
        ));
    }
    Ok(RecordBatch::try_new(frames_schema(), cols)?)
}

pub fn events_batch(rows: &[(Arc<str>, EventRow)]) -> Result<RecordBatch> {
    let mut cols: Vec<ArrayRef> = vec![
        strs(rows.iter().map(|(m, _)| Some(m.as_ref())).collect()),
        i64s(rows.iter().map(|(_, r)| Some(r.timestamp_ms)).collect()),
        i32s(rows.iter().map(|(_, r)| Some(r.frame_idx)).collect()),
        i32s(rows.iter().map(|(_, r)| Some(r.event_idx)).collect()),
        strs(
            rows.iter()
                .map(|(_, r)| Some(r.event_type.as_str()))
                .collect(),
        ),
    ];
    for k in 0..7 {
        cols.push(i32s(rows.iter().map(|(_, r)| r.ids[k]).collect()));
    }
    let mut offsets = Vec::with_capacity(rows.len() + 1);
    offsets.push(0i32);
    let mut values = Vec::new();
    let mut valid = Vec::with_capacity(rows.len());
    for (_, r) in rows {
        if let Some(a) = &r.assisting_ids {
            values.extend(a.iter().copied().map(Some));
        }
        valid.push(r.assisting_ids.is_some());
        offsets.push(i32::try_from(values.len())?);
    }
    let nulls = NullBuffer::from(valid);
    let nulls = (nulls.null_count() > 0).then_some(nulls);
    cols.push(Arc::new(ListArray::try_new(
        item(I),
        OffsetBuffer::new(offsets.into()),
        i32s(values),
        nulls,
    )?));
    for k in 0..5 {
        cols.push(strs(
            rows.iter().map(|(_, r)| r.strs[k].as_deref()).collect(),
        ));
    }
    cols.push(i32s(rows.iter().map(|(_, r)| r.gold_delta).collect()));
    cols.push(i32s(rows.iter().map(|(_, r)| r.level).collect()));
    cols.push(i32s(rows.iter().map(|(_, r)| r.pos_x).collect()));
    cols.push(i32s(rows.iter().map(|(_, r)| r.pos_y).collect()));
    cols.push(Arc::new(
        rows.iter()
            .map(|(_, r)| Some(r.raw_json.as_slice()))
            .collect::<BinaryArray>(),
    ));
    Ok(RecordBatch::try_new(events_schema(), cols)?)
}

pub fn history_batch(rows: &[(Arc<str>, HistoryRow)]) -> Result<RecordBatch> {
    let mut cols: Vec<ArrayRef> = vec![
        strs(rows.iter().map(|(m, _)| Some(m.as_ref())).collect()),
        i32s(rows.iter().map(|(_, r)| Some(r.player_slot)).collect()),
        strs(rows.iter().map(|(_, r)| Some(r.puuid.as_str())).collect()),
    ];
    for k in 0..4 {
        cols.push(i32s(rows.iter().map(|(_, r)| Some(r.counts[k])).collect()));
    }
    cols.push(fsl(
        i32s(
            rows.iter()
                .flat_map(|(_, r)| r.role_counts)
                .map(Some)
                .collect(),
        ),
        5,
    ));
    cols.push(i32s(
        rows.iter().map(|(_, r)| Some(r.recent_games)).collect(),
    ));
    cols.push(i32s(
        rows.iter().map(|(_, r)| Some(r.recent_wins)).collect(),
    ));
    cols.push(i32s(
        rows.iter().map(|(_, r)| Some(r.session_games)).collect(),
    ));
    cols.push(f32s(rows.iter().map(|(_, r)| r.skill).collect()));
    cols.push(f32s(rows.iter().map(|(_, r)| r.skill_var).collect()));
    for k in 0..5 {
        cols.push(f32s(rows.iter().map(|(_, r)| r.residuals[k]).collect()));
    }
    cols.push(i64s(rows.iter().map(|(_, r)| r.last_end_ms).collect()));
    cols.push(Arc::new(
        rows.iter()
            .map(|(_, r)| r.pregame_rank_mmr)
            .collect::<Float32Array>(),
    ));
    cols.push(bools(
        rows.iter().map(|(_, r)| r.pregame_rank_observed).collect(),
    ));
    cols.push(i64s(rows.iter().map(|(_, r)| r.rank_as_of_ms).collect()));
    Ok(RecordBatch::try_new(history_schema(), cols)?)
}

pub fn writer(path: &Path, schema: SchemaRef) -> Result<ArrowWriter<File>> {
    // Level 1 cuts ZSTD compression/decompression CPU ~3x with negligible size overhead.
    let level = ZstdLevel::try_new(1).unwrap_or_default();
    let props = WriterProperties::builder()
        .set_compression(Compression::ZSTD(level))
        .set_max_row_group_size(usize::MAX)
        .build();
    Ok(ArrowWriter::try_new(
        File::create(path)?,
        schema,
        Some(props),
    )?)
}
