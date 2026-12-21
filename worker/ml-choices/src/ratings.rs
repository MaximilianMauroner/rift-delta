//! Fast parallel Parquet scanner for C5 rating event statistics (`--rating-stats`).
//!
//! Scans `events.parquet` with a Parquet `RowFilter` on `event_type` across Rayon threads,
//! accumulating exact per-(match, player) `wards` (`WARD_PLACED`) and deduplicated
//! `obj_part` (`TURRET_PLATE_DESTROYED`, `BUILDING_KILL`, `ELITE_MONSTER_KILL`) counts
//! while recording which row groups contain any requested replay match IDs.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result, anyhow};
use arrow::array::{Array, AsArray, BooleanArray};
use arrow::datatypes::Int64Type;
use arrow::error::ArrowError;
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowPredicateFn, ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder,
    RowFilter,
};
use rayon::prelude::*;

use crate::cols;

fn read_lines(path: &Path) -> Result<Vec<String>> {
    let f = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut out = Vec::new();
    for line in BufReader::new(f).lines() {
        let s = line?;
        if !s.is_empty() {
            out.push(s);
        }
    }
    Ok(out)
}

pub fn run_rating_stats(
    events_path: &Path,
    ids_path: &Path,
    replay_path: Option<&Path>,
    out_bin: &Path,
    out_rgs: Option<&Path>,
    threads: usize,
) -> Result<()> {
    let ids = read_lines(ids_path)?;
    let n = ids.len();
    let id_map: Arc<HashMap<String, usize>> =
        Arc::new(ids.into_iter().enumerate().map(|(i, s)| (s, i)).collect());
    let replay_set: Arc<HashSet<String>> = Arc::new(match replay_path {
        Some(p) => read_lines(p)?.into_iter().collect(),
        None => HashSet::new(),
    });

    let meta = ArrowReaderMetadata::load(
        &File::open(events_path).with_context(|| format!("open {}", events_path.display()))?,
        ArrowReaderOptions::new(),
    )?;
    let schema = meta.schema();
    let col_names = [
        "match_id",
        "event_type",
        "participant_id",
        "killer_id",
        "assisting_ids",
    ];
    let col_roots: Vec<usize> = col_names
        .iter()
        .map(|name| {
            schema
                .index_of(name)
                .map_err(|_| anyhow!("missing column {name}"))
        })
        .collect::<Result<_>>()?;
    let proj_mask = ProjectionMask::roots(meta.parquet_schema(), col_roots);

    let mid_root = schema
        .index_of("match_id")
        .map_err(|_| anyhow!("missing match_id"))?;
    let et_root = schema
        .index_of("event_type")
        .map_err(|_| anyhow!("missing event_type"))?;
    let pred_mask = ProjectionMask::roots(meta.parquet_schema(), [mid_root, et_root]);

    let n_rgs = meta.metadata().num_row_groups();
    let n_threads = threads.max(1);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(n_threads)
        .build()?;

    let chunk_size = n_rgs.div_ceil(n_threads).max(1);
    let chunks: Vec<Vec<usize>> = (0..n_rgs)
        .collect::<Vec<_>>()
        .chunks(chunk_size)
        .map(|s| s.to_vec())
        .collect();

    let per_chunk: Vec<(Vec<i32>, Vec<i32>, Vec<usize>)> = pool.install(|| {
        chunks
            .into_par_iter()
            .map(|rgs| -> Result<(Vec<i32>, Vec<i32>, Vec<usize>)> {
                let mut wards = vec![0i32; n * 10];
                let mut obj = vec![0i32; n * 10];
                let mut local_rep_rgs = Vec::new();
                let check_rep = !replay_set.is_empty();
                for rg in rgs {
                    let file = File::open(events_path)?;
                    let id_map_p = id_map.clone();
                    let rep_p = replay_set.clone();
                    let has_rep = Arc::new(AtomicBool::new(false));
                    let has_rep_c = has_rep.clone();

                    let pred = ArrowPredicateFn::new(pred_mask.clone(), move |batch| {
                        let res = (|| -> Result<BooleanArray> {
                            let mids = cols::strings(&batch, "match_id")?;
                            let ets = cols::strings(&batch, "event_type")?;
                            let mut keep = Vec::with_capacity(batch.num_rows());
                            let mut prev_mid: Option<&str> = None;
                            let mut prev_wanted = false;
                            for i in 0..batch.num_rows() {
                                let mid_opt = (!mids.is_null(i)).then(|| mids.value(i));
                                if mid_opt != prev_mid {
                                    prev_mid = mid_opt;
                                    if let Some(m) = mid_opt {
                                        if check_rep && rep_p.contains(m) {
                                            has_rep_c.store(true, Ordering::Relaxed);
                                        }
                                        prev_wanted = id_map_p.contains_key(m);
                                    } else {
                                        prev_wanted = false;
                                    }
                                }
                                let et_ok = prev_wanted
                                    && !ets.is_null(i)
                                    && matches!(
                                        ets.value(i),
                                        "WARD_PLACED"
                                            | "TURRET_PLATE_DESTROYED"
                                            | "BUILDING_KILL"
                                            | "ELITE_MONSTER_KILL"
                                    );
                                keep.push(et_ok);
                            }
                            Ok(BooleanArray::from(keep))
                        })();
                        res.map_err(|e| ArrowError::ExternalError(e.into()))
                    });

                    let reader =
                        ParquetRecordBatchReaderBuilder::new_with_metadata(file, meta.clone())
                            .with_projection(proj_mask.clone())
                            .with_row_groups(vec![rg])
                            .with_row_filter(RowFilter::new(vec![Box::new(pred)]))
                            .with_batch_size(65536)
                            .build()?;

                    for batch in reader {
                        let b = batch?;
                        if b.num_rows() == 0 {
                            continue;
                        }
                        let mids = cols::strings(&b, "match_id")?;
                        let ets = cols::strings(&b, "event_type")?;
                        let pids = cols::ints(&b, "participant_id")?;
                        let kids = cols::ints(&b, "killer_id")?;
                        let aids = cols::lists(&b, "assisting_ids")?;
                        let aids_vals = aids.values().as_primitive::<Int64Type>();
                        let aids_offs = aids.value_offsets();

                        let mut prev_m: Option<&str> = None;
                        let mut prev_mi: Option<usize> = None;
                        for i in 0..b.num_rows() {
                            if mids.is_null(i) || ets.is_null(i) {
                                continue;
                            }
                            let mv = mids.value(i);
                            if prev_m != Some(mv) {
                                prev_m = Some(mv);
                                prev_mi = id_map.get(mv).copied();
                            }
                            let Some(mi) = prev_mi else {
                                continue;
                            };
                            let base = mi * 10;
                            if ets.value(i) == "WARD_PLACED" {
                                if !pids.is_null(i) {
                                    let p = pids.value(i);
                                    if (1..=10).contains(&p) {
                                        wards[base + (p as usize - 1)] += 1;
                                    }
                                }
                            } else {
                                let mut bits = 0u16;
                                if !kids.is_null(i) {
                                    let k = kids.value(i);
                                    if (1..=10).contains(&k) {
                                        bits |= 1u16 << (k as usize - 1);
                                    }
                                }
                                if !aids.is_null(i) {
                                    let lo = aids_offs[i] as usize;
                                    let hi = aids_offs[i + 1] as usize;
                                    for pos in lo..hi {
                                        if !aids_vals.is_null(pos) {
                                            let a = aids_vals.value(pos);
                                            if (1..=10).contains(&a) {
                                                bits |= 1u16 << (a as usize - 1);
                                            }
                                        }
                                    }
                                }
                                let mut rem = bits;
                                while rem != 0 {
                                    let s = rem.trailing_zeros() as usize;
                                    obj[base + s] += 1;
                                    rem &= rem - 1;
                                }
                            }
                        }
                    }
                    if has_rep.load(Ordering::Relaxed) {
                        local_rep_rgs.push(rg);
                    }
                }
                Ok((wards, obj, local_rep_rgs))
            })
            .collect::<Result<Vec<_>>>()
    })?;

    let mut wards_tot = vec![0i32; n * 10];
    let mut obj_tot = vec![0i32; n * 10];
    let mut rep_rgs: Vec<usize> = Vec::new();
    for (w_loc, o_loc, rgs) in per_chunk {
        for (dst, src) in wards_tot.iter_mut().zip(w_loc.iter()) {
            *dst += *src;
        }
        for (dst, src) in obj_tot.iter_mut().zip(o_loc.iter()) {
            *dst += *src;
        }
        rep_rgs.extend(rgs);
    }
    rep_rgs.sort_unstable();

    let mut out = BufWriter::with_capacity(4 << 20, File::create(out_bin)?);
    let mut bytes = Vec::with_capacity(wards_tot.len() * 4);
    for &v in &wards_tot {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    out.write_all(&bytes)?;
    bytes.clear();
    for &v in &obj_tot {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    out.write_all(&bytes)?;
    out.flush()?;

    if let Some(rgs_path) = out_rgs {
        std::fs::write(rgs_path, serde_json::to_vec(&rep_rgs)?)?;
    }
    Ok(())
}
