//! `rift-ml-encode --lake DIR --catalog FILE --out DIR [--threads N] [--prior FILE]`
//!
//! Materializes `features.read_games(lake, data)` as `games_x.f32` (row-major float32,
//! games in output order, each `(1 + n_frames, 10, n_fields)`), `games_index.parquet`
//! and `games_x.json`. Encode failures exit with status 3 and print
//! `<PythonErrorClass>: <message>` as the last stderr line.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::{
    ArrayRef, BooleanArray, Int32Array, Int32Builder, Int64Array, ListBuilder, RecordBatch,
    StringArray,
};
use arrow::datatypes::{DataType, Field, Schema};
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder,
};
use parquet::arrow::arrow_writer::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use rayon::prelude::*;
use rift_ml_encode::form::{FormRow, form_rows};
use rift_ml_encode::rows::{
    FrameColumns, FrameKeys, STRUCTURE_COLUMNS, form_matches, frame_projection, history_rows,
    match_rows, sidecar_rows, structure_events,
};
use rift_ml_encode::{
    Catalog, EncodeError, GameStatic, HistoryRow, MatchRow, N_FIELDS, PLAYERS, ROW, RolePrior,
    Timeline, encode_frame, inv_scale, prepare_game,
};

const FORMAT_VERSION: u32 = 2;

struct Args {
    lake: PathBuf,
    catalog: PathBuf,
    out: PathBuf,
    threads: usize,
    prior: Option<PathBuf>,
}

fn parse_args() -> Result<Args> {
    let mut lake = None;
    let mut catalog = None;
    let mut out = None;
    let mut threads = 0usize;
    let mut prior = None;
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or_else(|| anyhow!("{flag} needs a value"));
        match flag.as_str() {
            "--lake" => lake = Some(PathBuf::from(value()?)),
            "--catalog" => catalog = Some(PathBuf::from(value()?)),
            "--out" => out = Some(PathBuf::from(value()?)),
            "--threads" => threads = value()?.parse().context("--threads")?,
            "--prior" => prior = Some(PathBuf::from(value()?)),
            "-h" | "--help" => {
                println!(
                    "rift-ml-encode --lake DIR --catalog FILE --out DIR [--threads N] [--prior FILE]"
                );
                std::process::exit(0);
            }
            other => bail!("unknown argument {other}"),
        }
    }
    Ok(Args {
        lake: lake.context("--lake is required")?,
        catalog: catalog.context("--catalog is required")?,
        out: out.context("--out is required")?,
        threads,
        prior,
    })
}

/// Failure that maps back onto a Python exception.
#[derive(Debug)]
struct Encode(EncodeError);

impl std::fmt::Display for Encode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for Encode {}

fn encode_err(e: EncodeError) -> anyhow::Error {
    anyhow::Error::new(Encode(e))
}

fn open_meta(path: &Path) -> Result<(File, ArrowReaderMetadata)> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let meta = ArrowReaderMetadata::load(&file, ArrowReaderOptions::new())
        .with_context(|| format!("read metadata of {}", path.display()))?;
    Ok((file, meta))
}

fn projection(meta: &ArrowReaderMetadata, names: &[String]) -> Result<ProjectionMask> {
    let schema = meta.schema();
    let roots = names
        .iter()
        .map(|n| {
            schema
                .index_of(n)
                .with_context(|| format!("missing column {n}"))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(ProjectionMask::roots(meta.parquet_schema(), roots))
}

fn read_batches(
    path: &Path,
    names: &[String],
    mut each: impl FnMut(&RecordBatch) -> Result<()>,
) -> Result<()> {
    let (file, meta) = open_meta(path)?;
    let mask = projection(&meta, names)?;
    let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(file, meta)
        .with_projection(mask)
        .with_batch_size(65536)
        .build()?;
    for batch in reader {
        each(&batch?)?;
    }
    Ok(())
}

/// `row.update(forms[mid][row["player_slot"]])` for every history row of a match with
/// FormStream rows, in `history` dict order; the first bad slot raises like Python indexing.
fn merge_forms(
    history: &mut HashMap<usize, Vec<HistoryRow>>,
    first_seen: &[usize],
    matches: &[MatchRow],
    forms: &HashMap<String, Vec<FormRow>>,
) -> std::result::Result<(), EncodeError> {
    for m in first_seen {
        let Some(rows) = forms.get(&matches[*m].match_id) else {
            continue;
        };
        for row in history.get_mut(m).into_iter().flatten() {
            let slot = row.player_slot.ok_or_else(|| {
                EncodeError::type_error("list indices must be integers or slices, not NoneType")
            })?;
            let n = rows.len() as i64;
            let i = if slot < 0 { slot + n } else { slot };
            if !(0..n).contains(&i) {
                return Err(EncodeError::index("list index out of range"));
            }
            row.form = Some(rows[i as usize].clone());
        }
    }
    Ok(())
}

/// `read_structure(lake, timeline_ids)`: the `structure.parquet` sidecar, else the structure
/// events of `events.parquet`, else `None` (no structure source).
fn read_structure(
    lake: &Path,
    wanted: &HashSet<String>,
) -> Result<Option<HashMap<String, Timeline>>> {
    let sidecar = lake.join("structure.parquet");
    if sidecar.exists() {
        // Consecutive runs per match id; a later run of the same id replaces an earlier one.
        let mut out: HashMap<String, Timeline> = HashMap::new();
        let mut current: Option<(String, Timeline)> = None;
        read_batches(
            &sidecar,
            &names(&["match_id", "timestamp_ms", "code"]),
            |b| {
                for (id, t, c) in sidecar_rows(b).map_err(encode_err)? {
                    let Some(id) = id.filter(|id| wanted.contains(*id)) else {
                        continue;
                    };
                    match &mut current {
                        Some((cur, timeline)) if cur == id => {
                            timeline.times.push(t);
                            timeline.codes.push(c);
                        }
                        _ => {
                            if let Some((cur, timeline)) = current.take() {
                                out.insert(cur, timeline);
                            }
                            current = Some((
                                id.to_string(),
                                Timeline {
                                    times: vec![t],
                                    codes: vec![c],
                                },
                            ));
                        }
                    }
                }
                Ok(())
            },
        )?;
        if let Some((cur, timeline)) = current {
            out.insert(cur, timeline);
        }
        return Ok(Some(out));
    }
    let path = lake.join("events.parquet");
    if !path.exists() {
        return Ok(None);
    }
    let (_, meta) = open_meta(&path)?;
    let present: Vec<String> = STRUCTURE_COLUMNS
        .iter()
        .filter(|c| meta.schema().index_of(c).is_ok())
        .map(|c| c.to_string())
        .collect();
    let mut events: HashMap<String, Vec<(i64, i64, i8)>> = HashMap::new();
    read_batches(&path, &present, |b| {
        for (id, t, idx, code) in
            structure_events(b, |id| wanted.contains(id)).map_err(encode_err)?
        {
            events
                .entry(id.to_string())
                .or_default()
                .push((t, idx, code));
        }
        Ok(())
    })?;
    Ok(Some(
        events
            .into_iter()
            .map(|(id, e)| (id, Timeline::from_events(e)))
            .collect(),
    ))
}

/// One `Game` in stream order.
struct GameRec {
    matched: usize,
    frame_idx: Vec<i32>,
    /// Whether this game received the match's history rows (`history.pop`).
    owns_history: bool,
}

/// Contiguous frame rows of one game inside one row group.
#[derive(Clone, Copy)]
struct Segment {
    game: usize,
    row: usize,
    len: usize,
    /// Index of the first frame within the game (0-based).
    t0: usize,
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn run(args: Args) -> Result<()> {
    let catalog_text = std::fs::read_to_string(&args.catalog)
        .with_context(|| format!("read {}", args.catalog.display()))?;
    let catalog = Catalog::from_json(&catalog_text).map_err(|e| anyhow!("catalog: {e}"))?;
    let fields: Option<Vec<String>> = serde_json::from_str::<serde_json::Value>(&catalog_text)?
        .get("fields")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?;
    if let Some(f) = &fields
        && f.len() != N_FIELDS
    {
        bail!("catalog lists {} fields, encoder has {N_FIELDS}", f.len());
    }
    let prior = match &args.prior {
        Some(p) => Some(
            RolePrior::from_json(&std::fs::read_to_string(p)?)
                .map_err(|e| anyhow!("prior: {e}"))?,
        ),
        None => None,
    };
    let lake = &args.lake;

    // Matches: dict comprehension keeps the last duplicate id.
    let mut matches: Vec<MatchRow> = Vec::new();
    read_batches(
        &lake.join("matches.parquet"),
        &names(&[
            "match_id",
            "creation_ms",
            "end_ms",
            "patch",
            "blue_win",
            "champions",
        ]),
        |b| {
            matches.extend(match_rows(b).map_err(encode_err)?);
            Ok(())
        },
    )?;
    let by_id: HashMap<String, usize> = matches
        .iter()
        .enumerate()
        .map(|(i, m)| (m.match_id.clone(), i))
        .collect();

    // History grouped per match id in file order; `first_seen` is the dict insertion order.
    let mut history: HashMap<usize, Vec<HistoryRow>> = HashMap::new();
    let mut first_seen: Vec<usize> = Vec::new();
    {
        let (_, meta) = open_meta(&lake.join("history.parquet"))?;
        let all: Vec<String> = meta
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        read_batches(&lake.join("history.parquet"), &all, |b| {
            for (mid, row) in history_rows(b).map_err(encode_err)? {
                if let Some(&m) = mid.as_ref().and_then(|id| by_id.get(id)) {
                    history
                        .entry(m)
                        .or_insert_with(|| {
                            first_seen.push(m);
                            Vec::new()
                        })
                        .push(row);
                }
            }
            Ok(())
        })?;
    }

    // Every match id with frames (partial frames included), as `timeline_ids`.
    let frames_path = lake.join("frames.parquet");
    let mut timeline_ids: HashSet<String> = HashSet::new();
    read_batches(&frames_path, &names(&["match_id"]), |b| {
        let keys = FrameKeys::ids(b).map_err(encode_err)?;
        for i in 0..b.num_rows() {
            if let Some(id) = keys.get(i) {
                timeline_ids.insert(id.to_string());
            }
        }
        Ok(())
    })?;

    // read_form: FormStream replayed over every match in stable creation order.
    let mut replay = Vec::new();
    read_batches(
        &lake.join("matches.parquet"),
        &names(&[
            "match_id",
            "creation_ms",
            "end_ms",
            "puuids",
            "champions",
            "blue_win",
        ]),
        |b| {
            replay.extend(form_matches(b).map_err(encode_err)?);
            Ok(())
        },
    )?;
    replay.sort_by_key(|m| m.creation_ms);
    let forms = form_rows(&replay, |id| timeline_ids.contains(id)).map_err(encode_err)?;
    drop(replay);
    merge_forms(&mut history, &first_seen, &matches, &forms).map_err(encode_err)?;
    drop(forms);

    let structures = read_structure(lake, &timeline_ids)?;

    // Pass 1: group non-partial frames into games exactly like read_games.iter_chunks.
    let (frames_file, frames_meta) = open_meta(&frames_path)?;
    let n_groups = frames_meta.metadata().num_row_groups();
    let group_rows = |rg: usize| (frames_meta.metadata().row_group(rg).num_rows() as usize).max(1);
    let key_mask = projection(
        &frames_meta,
        &names(&["match_id", "frame_idx", "is_terminal_partial"]),
    )
    .or_else(|_| projection(&frames_meta, &names(&["match_id", "frame_idx"])))?;
    let mut games: Vec<GameRec> = Vec::new();
    let mut segments: Vec<Vec<Segment>> = vec![Vec::new(); n_groups];
    let mut popped = vec![false; matches.len()];
    let mut current: Option<String> = None;
    for (rg, group_segments) in segments.iter_mut().enumerate() {
        let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
            frames_file.try_clone()?,
            frames_meta.clone(),
        )
        .with_projection(key_mask.clone())
        .with_row_groups(vec![rg])
        .with_batch_size(group_rows(rg))
        .build()?;
        let mut row_in_group = 0usize;
        for batch in reader {
            let batch = batch?;
            let keys = FrameKeys::new(&batch).map_err(encode_err)?;
            for i in 0..batch.num_rows() {
                let row = row_in_group + i;
                if keys.is_partial(i) {
                    continue;
                }
                let mid = keys.match_id(i);
                let idx = keys.frame_idx(i).map_err(encode_err)?;
                if current.is_some() && current.as_deref() != mid {
                    current = None;
                }
                if current.is_none() {
                    let id = mid.ok_or_else(|| encode_err(EncodeError::key("None")))?;
                    let &m = by_id
                        .get(id)
                        .ok_or_else(|| encode_err(EncodeError::key(format!("'{id}'"))))?;
                    let owns_history = !std::mem::replace(&mut popped[m], true);
                    games.push(GameRec {
                        matched: m,
                        frame_idx: Vec::new(),
                        owns_history,
                    });
                    current = Some(id.to_string());
                }
                let gi = games.len() - 1;
                let game = &mut games[gi];
                if game.frame_idx.last().is_some_and(|&last| idx <= last) {
                    return Err(encode_err(EncodeError::value("Unordered frames")));
                }
                let t = game.frame_idx.len();
                game.frame_idx.push(idx);
                match group_segments.last_mut() {
                    Some(s) if s.game == gi && s.row + s.len == row => s.len += 1,
                    _ => group_segments.push(Segment {
                        game: gi,
                        row,
                        len: 1,
                        t0: t,
                    }),
                }
            }
            row_in_group += batch.num_rows();
        }
    }

    // Static parts of every game (champions, history, roles).
    let empty: Vec<HistoryRow> = Vec::new();
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(args.threads)
        .build()?;
    let statics: Vec<std::result::Result<GameStatic, EncodeError>> = pool.install(|| {
        games
            .par_iter()
            .map(|g| {
                let rows = if g.owns_history {
                    history.get(&g.matched).unwrap_or(&empty)
                } else {
                    &empty
                };
                let m = &matches[g.matched];
                let structure = structures
                    .as_ref()
                    .map(|s| s.get(&m.match_id).cloned().unwrap_or_default());
                prepare_game(m, rows, &catalog, prior.as_ref(), structure)
            })
            .collect()
    });
    drop(history);

    // Final stable sort by creation_ms and row offsets in output order.
    let mut order: Vec<usize> = (0..games.len()).collect();
    order.sort_by_key(|&g| matches[games[g].matched].creation_ms);
    let mut row_offset = vec![0u64; games.len()];
    let mut total_rows = 0u64;
    for &g in &order {
        row_offset[g] = total_rows;
        total_rows += 1 + games[g].frame_idx.len() as u64;
    }

    std::fs::create_dir_all(&args.out)?;
    let x_tmp = args.out.join("games_x.f32.tmp");
    let out_file = File::create(&x_tmp)?;
    let row_bytes = (ROW * 4) as u64;
    out_file.set_len(total_rows * row_bytes)?;

    let write = |file: &File, rows: &[f32], first_row: u64| -> std::io::Result<()> {
        let mut bytes = vec![0u8; rows.len() * 4];
        for (dst, v) in bytes.as_chunks_mut::<4>().0.iter_mut().zip(rows) {
            dst.copy_from_slice(&v.to_le_bytes());
        }
        file.write_all_at(&bytes, first_row * row_bytes)
    };

    // Pregame rows.
    pool.install(|| {
        games
            .par_iter()
            .enumerate()
            .try_for_each(|(g, _)| -> Result<()> {
                if let Ok(st) = &statics[g] {
                    let mut row = vec![0f32; ROW];
                    st.write_pregame(&mut row);
                    write(&out_file, &row, row_offset[g])?;
                }
                Ok(())
            })
    })?;

    // Pass 2: decode and encode frames per row group in parallel.
    let frame_schema = frames_meta.schema().clone();
    let mask = projection(
        &frames_meta,
        &frame_projection(|k| frame_schema.index_of(k).is_ok()),
    )?;
    let inv = inv_scale();
    let frame_errors: Vec<(usize, EncodeError)> = pool.install(|| {
        (0..n_groups)
            .into_par_iter()
            .filter(|&rg| segments[rg].iter().any(|s| statics[s.game].is_ok()))
            .map(|rg| -> Result<Option<(usize, EncodeError)>> {
                let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
                    File::open(&frames_path)?,
                    frames_meta.clone(),
                )
                .with_projection(mask.clone())
                .with_row_groups(vec![rg])
                .with_batch_size(group_rows(rg))
                .build()?;
                let mut offset = 0usize;
                let mut first_error: Option<(usize, EncodeError)> = None;
                let mut buf = Vec::new();
                let segs = &segments[rg];
                let mut si = 0usize;
                for batch in reader {
                    let batch = batch?;
                    let cols = FrameColumns::new(&batch).map_err(encode_err)?;
                    let end = offset + batch.num_rows();
                    while si < segs.len() && segs[si].row + segs[si].len <= end {
                        let seg = segs[si];
                        si += 1;
                        let Ok(st) = &statics[seg.game] else { continue };
                        if first_error.as_ref().is_some_and(|(g, _)| *g <= seg.game) {
                            continue;
                        }
                        buf.resize(seg.len * ROW, 0.0);
                        let mut failed = None;
                        for (k, out) in buf.as_chunks_mut::<ROW>().0.iter_mut().enumerate() {
                            let result = cols
                                .row(seg.row - offset + k)
                                .and_then(|f| encode_frame(st, &f, &catalog, &inv, out));
                            if let Err(e) = result {
                                failed = Some(e);
                                break;
                            }
                        }
                        match failed {
                            Some(e) => first_error = Some((seg.game, e)),
                            None => {
                                write(&out_file, &buf, row_offset[seg.game] + 1 + seg.t0 as u64)?
                            }
                        }
                    }
                    if si < segs.len() && segs[si].row < end {
                        bail!("segment crosses a batch boundary in row group {rg}");
                    }
                    offset = end;
                }
                Ok(first_error)
            })
            .collect::<Result<Vec<_>>>()
            .map(|v| v.into_iter().flatten().collect())
    })?;

    // The earliest failing game in stream order wins, as in Python.
    let static_error = statics
        .iter()
        .enumerate()
        .find_map(|(g, s)| s.as_ref().err().map(|e| (g, e.clone())));
    let first = frame_errors
        .into_iter()
        .chain(static_error)
        .min_by_key(|(g, _)| *g);
    if let Some((_, e)) = first {
        drop(out_file);
        let _ = std::fs::remove_file(&x_tmp);
        return Err(encode_err(e));
    }
    if popped.iter().filter(|&&p| p).count() != games.len() {
        drop(out_file);
        let _ = std::fs::remove_file(&x_tmp);
        return Err(encode_err(EncodeError::value(
            "Expected contiguous matches",
        )));
    }
    out_file.sync_all()?;
    drop(out_file);

    write_index(
        &args.out.join("games_index.parquet.tmp"),
        &order,
        &games,
        &matches,
        &row_offset,
    )?;
    let header = serde_json::json!({
        "format": "rift-ml-encode/games_x",
        "version": FORMAT_VERSION,
        "dtype": "<f4",
        "players": PLAYERS,
        "n_fields": N_FIELDS,
        "fields": fields,
        "n_games": games.len(),
        "n_rows": total_rows,
        "lake": args.lake.display().to_string(),
        "prior": args.prior.is_some(),
        "structure": structures.is_some(),
        "form": true,
    });
    std::fs::write(
        args.out.join("games_x.json.tmp"),
        serde_json::to_vec_pretty(&header)?,
    )?;
    for name in ["games_x.f32", "games_index.parquet", "games_x.json"] {
        std::fs::rename(args.out.join(format!("{name}.tmp")), args.out.join(name))?;
    }
    eprintln!("rift-ml-encode: {} games, {} rows", games.len(), total_rows);
    Ok(())
}

fn write_index(
    path: &Path,
    order: &[usize],
    games: &[GameRec],
    matches: &[MatchRow],
    row_offset: &[u64],
) -> Result<()> {
    let ms = |g: &usize| &matches[games[*g].matched];
    let mut champions = ListBuilder::new(Int32Builder::new());
    let mut frame_idx = ListBuilder::new(Int32Builder::new());
    for g in order {
        champions.append_value(ms(g).champions.iter().map(|c| c.map(|v| v as i32)));
        frame_idx.append_value(games[*g].frame_idx.iter().map(|&v| Some(v)));
    }
    let columns: Vec<(&str, ArrayRef)> = vec![
        (
            "match_id",
            Arc::new(StringArray::from_iter_values(
                order.iter().map(|g| ms(g).match_id.as_str()),
            )),
        ),
        (
            "creation_ms",
            Arc::new(Int64Array::from_iter_values(
                order.iter().map(|g| ms(g).creation_ms),
            )),
        ),
        (
            "end_ms",
            Arc::new(Int64Array::from_iter(order.iter().map(|g| ms(g).end_ms))),
        ),
        (
            "patch",
            Arc::new(StringArray::from_iter(
                order.iter().map(|g| ms(g).patch.as_deref()),
            )),
        ),
        (
            "blue_win",
            Arc::new(BooleanArray::from_iter(
                order.iter().map(|g| ms(g).blue_win),
            )),
        ),
        ("champions", Arc::new(champions.finish())),
        ("frame_idx", Arc::new(frame_idx.finish())),
        (
            "row_offset",
            Arc::new(Int64Array::from_iter_values(
                order.iter().map(|&g| row_offset[g] as i64),
            )),
        ),
        (
            "n_rows",
            Arc::new(Int64Array::from_iter_values(
                order.iter().map(|&g| 1 + games[g].frame_idx.len() as i64),
            )),
        ),
        (
            "n_features",
            Arc::new(Int32Array::from_iter_values(
                order.iter().map(|_| N_FIELDS as i32),
            )),
        ),
    ];
    let list = |name: &str| {
        Field::new(
            name,
            DataType::List(Arc::new(Field::new("item", DataType::Int32, true))),
            true,
        )
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("match_id", DataType::Utf8, false),
        Field::new("creation_ms", DataType::Int64, false),
        Field::new("end_ms", DataType::Int64, true),
        Field::new("patch", DataType::Utf8, true),
        Field::new("blue_win", DataType::Boolean, true),
        list("champions"),
        list("frame_idx"),
        Field::new("row_offset", DataType::Int64, false),
        Field::new("n_rows", DataType::Int64, false),
        Field::new("n_features", DataType::Int32, false),
    ]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        columns.into_iter().map(|(_, a)| a).collect(),
    )?;
    let props = WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::try_new(3)?))
        .build();
    let mut writer = ArrowWriter::try_new(File::create(path)?, schema, Some(props))?;
    writer.write(&batch)?;
    writer.close()?;
    Ok(())
}

fn main() {
    let result = parse_args().and_then(run);
    if let Err(e) = result {
        if let Some(Encode(err)) = e.downcast_ref::<Encode>() {
            eprintln!("{err}");
            std::process::exit(3);
        }
        eprintln!("RuntimeError: {e:#}");
        std::process::exit(1);
    }
}
