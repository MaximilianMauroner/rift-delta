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
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::{
    Array, ArrayRef, BooleanArray, Int32Array, Int32Builder, Int64Array, ListBuilder, RecordBatch,
    StringArray,
};
use arrow::datatypes::{DataType, Field, Schema};
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowPredicateFn, ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder,
    RowFilter,
};
use parquet::arrow::arrow_writer::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use rayon::prelude::*;
use rift_ml_encode::derive::{HISTORY, IDX_LEGENDARIES, IDX_TOTAL_GOLD, IDX_TURRET0, ROLE0};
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
const IDX_DERIVED_TEAM: usize = 93; // FIELDS.index("alive_own")
const N_ROLES: usize = 5;
const N_HISTORY_COLS: usize = N_FIELDS - HISTORY;
const N_STATIC: usize = N_ROLES + N_HISTORY_COLS; // 43
const N_PLAYER_STATS: usize = IDX_TURRET0 - IDX_TOTAL_GOLD; // 43
const N_LEG_AND_DP: usize = IDX_DERIVED_TEAM - IDX_LEGENDARIES; // 7
const N_PLAYER_DYN: usize = 2 + N_PLAYER_STATS + N_LEG_AND_DP; // 52
const N_TEAM_EXTRA: usize = IDX_LEGENDARIES - IDX_TURRET0; // 29
const N_DERIVED_TEAM: usize = HISTORY - IDX_DERIVED_TEAM; // 39
const N_SIDE_DYN: usize = N_TEAM_EXTRA + N_DERIVED_TEAM; // 68
const AUX_HORIZON: usize = 5;

struct Args {
    lake: PathBuf,
    catalog: PathBuf,
    out: PathBuf,
    threads: usize,
    prior: Option<PathBuf>,
    packed: bool,
}

fn parse_args() -> Result<Args> {
    let mut lake = None;
    let mut catalog = None;
    let mut out = None;
    let mut threads = 0usize;
    let mut prior = None;
    let mut packed = false;
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or_else(|| anyhow!("{flag} needs a value"));
        match flag.as_str() {
            "--lake" => lake = Some(PathBuf::from(value()?)),
            "--catalog" => catalog = Some(PathBuf::from(value()?)),
            "--out" => out = Some(PathBuf::from(value()?)),
            "--threads" => threads = value()?.parse().context("--threads")?,
            "--prior" => prior = Some(PathBuf::from(value()?)),
            "--packed" => packed = true,
            "-h" | "--help" => {
                println!(
                    "rift-ml-encode --lake DIR --catalog FILE --out DIR [--threads N] [--prior FILE] [--packed]"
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
        packed,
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
    pool: &rayon::ThreadPool,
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
    let mask = projection(&meta, &present)?;
    let et_mask = meta
        .schema()
        .index_of("event_type")
        .ok()
        .map(|idx| ProjectionMask::roots(meta.parquet_schema(), [idx]));
    let n_groups = meta.metadata().num_row_groups();
    let n_threads = pool.current_num_threads().max(1);
    let chunk_size = n_groups.div_ceil(n_threads).max(1);
    let rg_chunks: Vec<Vec<usize>> = (0..n_groups)
        .collect::<Vec<_>>()
        .chunks(chunk_size)
        .map(|s| s.to_vec())
        .collect();
    type EventMap = HashMap<String, Vec<(i64, i64, i8)>>;
    let per_rg: Vec<EventMap> = pool.install(|| {
        rg_chunks
            .into_par_iter()
            .map(|rgs| -> Result<EventMap> {
                let file = File::open(&path)?;
                let mut builder =
                    ParquetRecordBatchReaderBuilder::new_with_metadata(file, meta.clone())
                        .with_projection(mask.clone())
                        .with_row_groups(rgs)
                        .with_batch_size(65536);
                if let Some(ref em) = et_mask {
                    let pred = ArrowPredicateFn::new(em.clone(), |batch| {
                        let col = batch.column(0);
                        let flags = if let Some(a) = col.as_any().downcast_ref::<StringArray>() {
                            (0..a.len())
                                .map(|i| {
                                    !a.is_null(i)
                                        && matches!(
                                            a.value(i),
                                            "TURRET_PLATE_DESTROYED"
                                                | "BUILDING_KILL"
                                                | "ELITE_MONSTER_KILL"
                                        )
                                })
                                .collect::<Vec<bool>>()
                        } else if let Some(a) = col
                            .as_any()
                            .downcast_ref::<arrow::array::LargeStringArray>()
                        {
                            (0..a.len())
                                .map(|i| {
                                    !a.is_null(i)
                                        && matches!(
                                            a.value(i),
                                            "TURRET_PLATE_DESTROYED"
                                                | "BUILDING_KILL"
                                                | "ELITE_MONSTER_KILL"
                                        )
                                })
                                .collect::<Vec<bool>>()
                        } else {
                            vec![true; batch.num_rows()]
                        };
                        Ok(BooleanArray::from(flags))
                    });
                    builder = builder.with_row_filter(RowFilter::new(vec![Box::new(pred)]));
                }
                let reader = builder.build()?;
                let mut local: HashMap<String, Vec<(i64, i64, i8)>> = HashMap::new();
                for batch in reader {
                    let b = batch?;
                    for (id, t, idx, code) in
                        structure_events(&b, |id| wanted.contains(id)).map_err(encode_err)?
                    {
                        local
                            .entry(id.to_string())
                            .or_default()
                            .push((t, idx, code));
                    }
                }
                Ok(local)
            })
            .collect::<Result<Vec<_>>>()
    })?;
    let mut events: HashMap<String, Vec<(i64, i64, i8)>> = HashMap::new();
    for local in per_rg {
        for (id, mut evs) in local {
            events.entry(id).or_default().append(&mut evs);
        }
    }
    let timelines: Vec<(String, Timeline)> = pool.install(|| {
        events
            .into_par_iter()
            .map(|(id, e)| (id, Timeline::from_events(e)))
            .collect()
    });
    Ok(Some(timelines.into_iter().collect()))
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

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(args.threads)
        .build()?;

    // Parallel Pass 1 over frames.parquet: collect both `timeline_ids` (including partials)
    // and non-partial `(match_id, row, frame_idx)` runs per row group in one scan!
    let frames_path = lake.join("frames.parquet");
    let (_, frames_meta) = open_meta(&frames_path)?;
    let n_groups = frames_meta.metadata().num_row_groups();
    let group_rows = |rg: usize| (frames_meta.metadata().row_group(rg).num_rows() as usize).max(1);
    let key_mask = projection(
        &frames_meta,
        &names(&["match_id", "frame_idx", "is_terminal_partial"]),
    )
    .or_else(|_| projection(&frames_meta, &names(&["match_id", "frame_idx"])))?;

    struct RgKeyScan {
        all_ids: Vec<String>,
        rows: Vec<(Option<String>, usize, i32)>,
    }
    let n_threads = pool.current_num_threads().max(1);
    let rg_chunk = n_groups.div_ceil(n_threads).max(1);
    let rg_ranges: Vec<(usize, usize)> = (0..n_groups)
        .step_by(rg_chunk)
        .map(|s| (s, (s + rg_chunk).min(n_groups)))
        .collect();
    let scanned_chunks: Vec<Vec<RgKeyScan>> = pool.install(|| {
        rg_ranges
            .into_par_iter()
            .map(|(lo, hi)| -> Result<Vec<RgKeyScan>> {
                let file = File::open(&frames_path)?;
                let mut out = Vec::with_capacity(hi - lo);
                for rg in lo..hi {
                    let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
                        file.try_clone()?,
                        frames_meta.clone(),
                    )
                    .with_projection(key_mask.clone())
                    .with_row_groups(vec![rg])
                    .with_batch_size(group_rows(rg))
                    .build()?;
                    let mut all_ids = Vec::new();
                    let mut last_all: Option<String> = None;
                    let mut rows_rg = Vec::new();
                    let mut row_in_group = 0usize;
                    for batch in reader {
                        let batch = batch?;
                        let keys = FrameKeys::new(&batch).map_err(encode_err)?;
                        for i in 0..batch.num_rows() {
                            let row = row_in_group + i;
                            let mid = keys.match_id(i);
                            if let Some(id) = mid
                                && last_all.as_deref() != Some(id)
                            {
                                last_all = Some(id.to_string());
                                all_ids.push(id.to_string());
                            }
                            if keys.is_partial(i) {
                                continue;
                            }
                            let idx = keys.frame_idx(i).map_err(encode_err)?;
                            rows_rg.push((mid.map(|s| s.to_string()), row, idx));
                        }
                        row_in_group += batch.num_rows();
                    }
                    out.push(RgKeyScan {
                        all_ids,
                        rows: rows_rg,
                    });
                }
                Ok(out)
            })
            .collect::<Result<Vec<_>>>()
    })?;

    let mut timeline_ids: HashSet<String> = HashSet::new();
    let mut games: Vec<GameRec> = Vec::new();
    let mut segments: Vec<Vec<Segment>> = vec![Vec::new(); n_groups];
    let mut popped = vec![false; matches.len()];
    let mut current: Option<String> = None;
    let mut rg = 0usize;
    for chunk in scanned_chunks {
        for scan in chunk {
            for id in scan.all_ids {
                timeline_ids.insert(id);
            }
            let group_segments = &mut segments[rg];
            for (mid_opt, row, idx) in scan.rows {
                let mid = mid_opt.as_deref();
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
            rg += 1;
        }
    }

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

    let structures = read_structure(lake, &timeline_ids, &pool)?;

    // Static parts of every game (champions, history, roles).
    let empty: Vec<HistoryRow> = Vec::new();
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
    let mut game_pos = vec![0usize; games.len()];
    let mut row_offset = vec![0u64; games.len()];
    let mut total_rows = 0u64;
    for (pos, &g) in order.iter().enumerate() {
        game_pos[g] = pos;
        row_offset[g] = total_rows;
        total_rows += 1 + games[g].frame_idx.len() as u64;
    }

    std::fs::create_dir_all(&args.out)?;
    if args.packed {
        return run_packed(
            &args,
            &pool,
            &frames_path,
            &frames_meta,
            n_groups,
            &segments,
            &games,
            &matches,
            &statics,
            &order,
            &game_pos,
            &row_offset,
            total_rows,
            &popped,
            &catalog,
            &fields,
            structures.is_some(),
        );
    }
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

    // Keep a standalone lobby only for a game without a full frame. Otherwise
    // emit it with the first segment below. A separate pass over sparse lobby
    // pages would dirty the whole file before we even started on the frames.
    pool.install(|| {
        games
            .par_iter()
            .enumerate()
            .try_for_each(|(g, game)| -> Result<()> {
                if game.frame_idx.is_empty()
                    && let Ok(st) = &statics[g]
                {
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
                        let lobby = usize::from(seg.t0 == 0);
                        buf.resize((seg.len + lobby) * ROW, 0.0);
                        if lobby == 1 {
                            st.write_pregame(&mut buf[..ROW]);
                        }
                        let frames = &mut buf[lobby * ROW..];
                        let mut failed = None;
                        for (k, out) in frames.as_chunks_mut::<ROW>().0.iter_mut().enumerate() {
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
                                let start = row_offset[seg.game] + 1 + seg.t0 as u64;
                                write(&out_file, &buf, start - lobby as u64)?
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
    publish(&args.out, &["games_x.f32"], &header)?;
    eprintln!("rift-ml-encode: {} games, {} rows", games.len(), total_rows);
    Ok(())
}

/// Single-writer cache. Both readers require the header, so invalidate the
/// previous generation before replacing any file and publish the header last.
fn publish(out: &Path, tensors: &[&str], header: &serde_json::Value) -> Result<()> {
    let dir = File::open(out)?;
    let marker = out.join("games_x.json");
    let staged = out.join("games_x.json.tmp");
    std::fs::write(&staged, serde_json::to_vec_pretty(header)?)?;
    let files = tensors.iter().copied().chain(["games_index.parquet"]);
    for name in files.clone() {
        File::open(out.join(format!("{name}.tmp")))?.sync_all()?;
    }
    File::open(&staged)?.sync_all()?;
    match std::fs::remove_file(&marker) {
        Ok(()) => dir.sync_all()?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    for name in files {
        std::fs::rename(out.join(format!("{name}.tmp")), out.join(name))?;
    }
    dir.sync_all()?;
    std::fs::rename(staged, marker)?;
    dir.sync_all()?;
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

#[derive(Default)]
struct PackedScratch {
    items_bytes: Vec<u8>,
    pd_bytes: Vec<u8>,
    sd_bytes: Vec<u8>,
}

fn packed_id(value: f32, kind: &str) -> Result<i16> {
    let id = value as i16;
    if id < 0 || f32::from(id) != value {
        return Err(encode_err(EncodeError::value(format!(
            "packed {kind} ID {value} must be an integer in 0..=32767"
        ))));
    }
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
fn write_packed_rows(
    items_file: &File,
    pd_file: &File,
    sd_file: &File,
    rows: &[f32],
    first_row: u64,
    row_mins: &[AtomicU32],
    row_golds: &[AtomicU32],
    scratch: &mut PackedScratch,
) -> Result<()> {
    let n_rows = rows.len() / ROW;
    scratch.items_bytes.resize(n_rows * PLAYERS * 6 * 2, 0);
    scratch
        .pd_bytes
        .resize(n_rows * PLAYERS * N_PLAYER_DYN * 4, 0);
    scratch.sd_bytes.resize(n_rows * 2 * N_SIDE_DYN * 4, 0);
    let items_bytes = &mut scratch.items_bytes;
    let pd_bytes = &mut scratch.pd_bytes;
    let sd_bytes = &mut scratch.sd_bytes;

    for r in 0..n_rows {
        let base = r * ROW;
        let mut b_gold = 0f32;
        let mut r_gold = 0f32;
        for s in 0..PLAYERS {
            let p = base + s * N_FIELDS;
            let gv = rows[p + IDX_TOTAL_GOLD];
            if s < 5 {
                b_gold += gv;
            } else {
                r_gold += gv;
            }
            // items: cols 3..9 -> i16
            let ib = (r * PLAYERS + s) * 6 * 2;
            for k in 0..6 {
                let v = packed_id(rows[p + 3 + k], "item")?;
                items_bytes[ib + k * 2..ib + k * 2 + 2].copy_from_slice(&v.to_le_bytes());
            }
            // player_dyn: 0..2, IDX_TOTAL_GOLD..IDX_TURRET0, IDX_LEGENDARIES..IDX_DERIVED_TEAM
            let mut pb = (r * PLAYERS + s) * N_PLAYER_DYN * 4;
            for &v in &rows[p..p + 2] {
                pd_bytes[pb..pb + 4].copy_from_slice(&v.to_le_bytes());
                pb += 4;
            }
            for &v in &rows[p + IDX_TOTAL_GOLD..p + IDX_TURRET0] {
                pd_bytes[pb..pb + 4].copy_from_slice(&v.to_le_bytes());
                pb += 4;
            }
            for &v in &rows[p + IDX_LEGENDARIES..p + IDX_DERIVED_TEAM] {
                pd_bytes[pb..pb + 4].copy_from_slice(&v.to_le_bytes());
                pb += 4;
            }
        }
        let gr = first_row as usize + r;
        row_mins[gr].store(rows[base].to_bits(), Relaxed);
        row_golds[gr].store((b_gold - r_gold).to_bits(), Relaxed);
        // side_dyn: player 0 and player 5, cols IDX_TURRET0..IDX_LEGENDARIES + IDX_DERIVED_TEAM..HISTORY
        for (side_i, player_s) in [0usize, 5usize].into_iter().enumerate() {
            let p = base + player_s * N_FIELDS;
            let mut sb = (r * 2 + side_i) * N_SIDE_DYN * 4;
            for &v in &rows[p + IDX_TURRET0..p + IDX_LEGENDARIES] {
                sd_bytes[sb..sb + 4].copy_from_slice(&v.to_le_bytes());
                sb += 4;
            }
            for &v in &rows[p + IDX_DERIVED_TEAM..p + HISTORY] {
                sd_bytes[sb..sb + 4].copy_from_slice(&v.to_le_bytes());
                sb += 4;
            }
        }
    }
    items_file.write_all_at(items_bytes, first_row * (PLAYERS * 6 * 2) as u64)?;
    pd_file.write_all_at(pd_bytes, first_row * (PLAYERS * N_PLAYER_DYN * 4) as u64)?;
    sd_file.write_all_at(sd_bytes, first_row * (2 * N_SIDE_DYN * 4) as u64)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_packed(
    args: &Args,
    pool: &rayon::ThreadPool,
    frames_path: &Path,
    frames_meta: &ArrowReaderMetadata,
    n_groups: usize,
    segments: &[Vec<Segment>],
    games: &[GameRec],
    matches: &[MatchRow],
    statics: &[std::result::Result<GameStatic, EncodeError>],
    order: &[usize],
    game_pos: &[usize],
    row_offset: &[u64],
    total_rows: u64,
    popped: &[bool],
    catalog: &Catalog,
    fields: &Option<Vec<String>>,
    has_structure: bool,
) -> Result<()> {
    let n_games = games.len() as u64;
    let names = [
        "packed_champ.i16",
        "packed_static.f32",
        "packed_items.i16",
        "packed_player_dyn.f32",
        "packed_side_dyn.f32",
        "packed_aux.f32",
    ];
    let champ_tmp = args.out.join("packed_champ.i16.tmp");
    let static_tmp = args.out.join("packed_static.f32.tmp");
    let items_tmp = args.out.join("packed_items.i16.tmp");
    let pd_tmp = args.out.join("packed_player_dyn.f32.tmp");
    let sd_tmp = args.out.join("packed_side_dyn.f32.tmp");
    let aux_tmp = args.out.join("packed_aux.f32.tmp");

    struct TmpGuard<'a> {
        out: &'a Path,
        names: &'a [&'static str],
        armed: bool,
    }
    impl Drop for TmpGuard<'_> {
        fn drop(&mut self) {
            if self.armed {
                for name in self.names {
                    let _ = std::fs::remove_file(self.out.join(format!("{name}.tmp")));
                }
            }
        }
    }
    let mut tmp_guard = TmpGuard {
        out: &args.out,
        names: &names,
        armed: true,
    };

    let champ_file = File::create(&champ_tmp)?;
    champ_file.set_len(n_games * (PLAYERS * 2) as u64)?;
    let static_file = File::create(&static_tmp)?;
    static_file.set_len(n_games * (PLAYERS * N_STATIC * 4) as u64)?;
    let items_file = File::create(&items_tmp)?;
    items_file.set_len(total_rows * (PLAYERS * 6 * 2) as u64)?;
    let pd_file = File::create(&pd_tmp)?;
    pd_file.set_len(total_rows * (PLAYERS * N_PLAYER_DYN * 4) as u64)?;
    let sd_file = File::create(&sd_tmp)?;
    sd_file.set_len(total_rows * (2 * N_SIDE_DYN * 4) as u64)?;
    let aux_file = File::create(&aux_tmp)?;
    aux_file.set_len(total_rows * (2 * 4) as u64)?;

    // Record minute & blue-minus-red gold in RAM (52 MB at 6.4M rows) during Pass 2 so Pass 3
    // computes aux targets in ~0.1s without re-reading 13.3 GB of `packed_player_dyn.f32`.
    let row_mins: Vec<AtomicU32> = (0..total_rows as usize)
        .map(|_| AtomicU32::new(0))
        .collect();
    let row_golds: Vec<AtomicU32> = (0..total_rows as usize)
        .map(|_| AtomicU32::new(0))
        .collect();

    // Write per-game static arrays (`champ`, `static_cont`) and lobby rows for frameless games.
    pool.install(|| {
        games
            .par_iter()
            .enumerate()
            .try_for_each(|(g, game)| -> Result<()> {
                let Ok(st) = &statics[g] else {
                    return Ok(());
                };
                let mut row = vec![0f32; ROW];
                st.write_pregame(&mut row);
                let pos = game_pos[g] as u64;
                let mut c_bytes = [0u8; PLAYERS * 2];
                let mut s_bytes = vec![0u8; PLAYERS * N_STATIC * 4];
                for s in 0..PLAYERS {
                    let p = s * N_FIELDS;
                    let cid = packed_id(row[p + 2], "champion")?;
                    c_bytes[s * 2..s * 2 + 2].copy_from_slice(&cid.to_le_bytes());
                    let mut sb = s * N_STATIC * 4;
                    for &v in &row[p + ROLE0..p + ROLE0 + N_ROLES] {
                        s_bytes[sb..sb + 4].copy_from_slice(&v.to_le_bytes());
                        sb += 4;
                    }
                    for &v in &row[p + HISTORY..p + N_FIELDS] {
                        s_bytes[sb..sb + 4].copy_from_slice(&v.to_le_bytes());
                        sb += 4;
                    }
                }
                champ_file.write_all_at(&c_bytes, pos * (PLAYERS * 2) as u64)?;
                static_file.write_all_at(&s_bytes, pos * (PLAYERS * N_STATIC * 4) as u64)?;
                if game.frame_idx.is_empty() {
                    let mut scratch = PackedScratch::default();
                    write_packed_rows(
                        &items_file,
                        &pd_file,
                        &sd_file,
                        &row,
                        row_offset[g],
                        &row_mins,
                        &row_golds,
                        &mut scratch,
                    )?;
                }
                Ok(())
            })
    })?;

    // Pass 2: decode and encode frames per row group chunk in parallel into packed row files.
    let frame_schema = frames_meta.schema().clone();
    let mask = projection(
        frames_meta,
        &frame_projection(|k| frame_schema.index_of(k).is_ok()),
    )?;
    let inv = inv_scale();
    let group_rows = |rg: usize| frames_meta.metadata().row_group(rg).num_rows().max(1) as usize;
    let active_rgs: Vec<usize> = (0..n_groups)
        .filter(|&rg| segments[rg].iter().any(|s| statics[s.game].is_ok()))
        .collect();
    let n_workers = pool.current_num_threads().max(1);
    let rg_chunk = active_rgs.len().div_ceil(n_workers).max(1);
    let rg_chunks: Vec<Vec<usize>> = active_rgs.chunks(rg_chunk).map(|s| s.to_vec()).collect();
    let frame_errors: Vec<(usize, EncodeError)> = pool.install(|| {
        rg_chunks
            .into_par_iter()
            .map(|rgs| -> Result<Option<(usize, EncodeError)>> {
                let file = File::open(frames_path)?;
                let mut first_error: Option<(usize, EncodeError)> = None;
                let mut buf = Vec::new();
                let mut scratch = PackedScratch::default();
                for rg in rgs {
                    let reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
                        file.try_clone()?,
                        frames_meta.clone(),
                    )
                    .with_projection(mask.clone())
                    .with_row_groups(vec![rg])
                    .with_batch_size(group_rows(rg))
                    .build()?;
                    let mut offset = 0usize;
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
                            let lobby = usize::from(seg.t0 == 0);
                            buf.resize((seg.len + lobby) * ROW, 0.0);
                            if lobby == 1 {
                                st.write_pregame(&mut buf[..ROW]);
                            }
                            let frames = &mut buf[lobby * ROW..];
                            let mut failed = None;
                            for (k, out) in frames.as_chunks_mut::<ROW>().0.iter_mut().enumerate() {
                                let result = cols
                                    .row(seg.row - offset + k)
                                    .and_then(|f| encode_frame(st, &f, catalog, &inv, out));
                                if let Err(e) = result {
                                    failed = Some(e);
                                    break;
                                }
                            }
                            match failed {
                                Some(e) => first_error = Some((seg.game, e)),
                                None => {
                                    let start = row_offset[seg.game] + 1 + seg.t0 as u64;
                                    write_packed_rows(
                                        &items_file,
                                        &pd_file,
                                        &sd_file,
                                        &buf,
                                        start - lobby as u64,
                                        &row_mins,
                                        &row_golds,
                                        &mut scratch,
                                    )?;
                                }
                            }
                        }
                        if si < segs.len() && segs[si].row < end {
                            bail!("segment crosses a batch boundary in row group {rg}");
                        }
                        offset = end;
                    }
                }
                Ok(first_error)
            })
            .collect::<Result<Vec<_>>>()
            .map(|v| v.into_iter().flatten().collect())
    })?;

    let static_error = statics
        .iter()
        .enumerate()
        .find_map(|(g, s)| s.as_ref().err().map(|e| (g, e.clone())));
    let first = frame_errors
        .into_iter()
        .chain(static_error)
        .min_by_key(|(g, _)| *g);
    if let Some((_, e)) = first {
        return Err(encode_err(e));
    }
    if popped.iter().filter(|&&p| p).count() != games.len() {
        return Err(encode_err(EncodeError::value(
            "Expected contiguous matches",
        )));
    }

    // Pass 3: compute aux targets (5-frame gold delta, remaining minutes / 30) directly from RAM.
    let mut aux_all = vec![0u8; total_rows as usize * 8];
    for &g in order {
        let n = 1 + games[g].frame_idx.len();
        let off = row_offset[g] as usize;
        let last_min = f32::from_bits(row_mins[off + n - 1].load(Relaxed));
        for r in 0..n {
            let delta = if r + AUX_HORIZON < n {
                f32::from_bits(row_golds[off + r + AUX_HORIZON].load(Relaxed))
                    - f32::from_bits(row_golds[off + r].load(Relaxed))
            } else {
                f32::NAN
            };
            let rem = (last_min - f32::from_bits(row_mins[off + r].load(Relaxed))) / 30.0f32;
            let b = (off + r) * 8;
            aux_all[b..b + 4].copy_from_slice(&delta.to_le_bytes());
            aux_all[b + 4..b + 8].copy_from_slice(&rem.to_le_bytes());
        }
    }
    aux_file.write_all_at(&aux_all, 0)?;

    drop((
        champ_file,
        static_file,
        items_file,
        pd_file,
        sd_file,
        aux_file,
    ));

    write_index(
        &args.out.join("games_index.parquet.tmp"),
        order,
        games,
        matches,
        row_offset,
    )?;
    let header = serde_json::json!({
        "format": "rift-ml-encode/games_packed",
        "version": FORMAT_VERSION,
        "packed": true,
        "dtype": "<f4",
        "players": PLAYERS,
        "n_fields": N_FIELDS,
        "fields": fields,
        "n_games": games.len(),
        "n_rows": total_rows,
        "n_static": N_STATIC,
        "n_player_dyn": N_PLAYER_DYN,
        "n_side_dyn": N_SIDE_DYN,
        "lake": args.lake.display().to_string(),
        "prior": args.prior.is_some(),
        "structure": has_structure,
        "form": true,
    });
    publish(&args.out, &names, &header)?;
    tmp_guard.armed = false;
    eprintln!(
        "rift-ml-encode --packed: {} games, {} rows",
        games.len(),
        total_rows
    );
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
