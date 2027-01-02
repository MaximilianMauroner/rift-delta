//! Native drop-in for `rift_ml.lake.soloq.build`: writes the SoloQ Parquet lake
//! (`matches`, `history`, `frames`, `events`) with schema and value parity.

pub mod checksum;
pub mod history;
pub mod out;
pub mod py;
pub mod review;
pub mod soloq;
pub mod timeline;

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::sync_channel;

use anyhow::{Result, anyhow};
use rayon::prelude::*;

use history::{HistoryStream, causal_ranks};
use soloq::{Catalogs, Parsed, index, load_ranks, parse_one};

/// Matches per row group for matches/history (shared with incremental review refresh).
pub const BATCH: usize = 128;

/// Matches accumulated per frames/events row group in full lake builds (8x fewer ZSTD flushes
/// and 8x fewer row groups for downstream readers).
const TIMELINE_FLUSH_BATCHES: usize = 8;

/// Row counts in `SCHEMAS` order: matches, frames, events, history.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Counts {
    pub matches: usize,
    pub frames: usize,
    pub events: usize,
    pub history: usize,
}

impl Counts {
    pub fn to_json(self) -> String {
        format!(
            "{{\"matches\": {}, \"frames\": {}, \"events\": {}, \"history\": {}}}",
            self.matches, self.frames, self.events, self.history
        )
    }
}

pub fn build(
    data_dir: &Path,
    out_dir: &Path,
    limit: Option<usize>,
    workers: usize,
) -> Result<Counts> {
    std::fs::create_dir_all(out_dir)?;
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers.max(1))
        .build()?;
    let clock = std::time::Instant::now();
    let paths = pool.install(|| index(data_dir, limit))?;
    eprintln!(
        "[soloq] indexed {} matches in {:.1}s",
        paths.len(),
        clock.elapsed().as_secs_f64()
    );
    let ranks = pool.install(|| load_ranks(data_dir))?;
    eprintln!(
        "[soloq] loaded ranks for {} players in {:.1}s",
        ranks.len(),
        clock.elapsed().as_secs_f64()
    );
    let catalogs = Catalogs::new(data_dir.join("raw/ddragon"));
    let mut writers = [
        out::writer(&out_dir.join("matches.parquet"), out::matches_schema())?,
        out::writer(&out_dir.join("frames.parquet"), out::frames_schema())?,
        out::writer(&out_dir.join("events.parquet"), out::events_schema())?,
        out::writer(&out_dir.join("history.parquet"), out::history_schema())?,
    ];
    let mut history = HistoryStream::new();
    let mut counts = Counts::default();
    let total = paths.len();
    std::thread::scope(|scope| -> Result<()> {
        // Parse two batches ahead of the sequential history and writer stage.
        let (tx, rx) = sync_channel::<Vec<Result<Parsed>>>(2);
        let (pool, paths, catalogs) = (&pool, &paths, &catalogs);
        scope.spawn(move || {
            for chunk in paths.chunks(BATCH) {
                let parsed =
                    pool.install(|| chunk.par_iter().map(|p| parse_one(p, catalogs)).collect());
                if tx.send(parsed).is_err() {
                    break;
                }
            }
        });
        let mut n = 0;
        let mut batch_idx = 0usize;
        let mut pending_frames = Vec::new();
        let mut pending_events = Vec::new();
        let flush_timelines = |writers: &mut [parquet::arrow::ArrowWriter<std::fs::File>; 4],
                               frames: &mut Vec<_>,
                               events: &mut Vec<_>|
         -> Result<()> {
            if frames.is_empty() && events.is_empty() {
                return Ok(());
            }
            let (f, e) = pool.install(|| {
                rayon::join(
                    || {
                        (!frames.is_empty())
                            .then(|| out::frames_batch(frames))
                            .transpose()
                    },
                    || {
                        (!events.is_empty())
                            .then(|| out::events_batch(events))
                            .transpose()
                    },
                )
            });
            let (f, e) = (f?, e?);
            let (_, tl_writers) = writers.split_at_mut(1);
            let (fw, rest) = tl_writers.split_at_mut(1);
            let (ew, _) = rest.split_at_mut(1);
            let (fr, er) = pool.install(|| {
                rayon::join(
                    || -> Result<()> {
                        if let Some(b) = f {
                            fw[0].write(&b)?;
                            fw[0].flush()?;
                        }
                        Ok(())
                    },
                    || -> Result<()> {
                        if let Some(b) = e {
                            ew[0].write(&b)?;
                            ew[0].flush()?;
                        }
                        Ok(())
                    },
                )
            });
            fr?;
            er?;
            frames.clear();
            events.clear();
            Ok(())
        };
        for batch in rx {
            let mut matches = Vec::with_capacity(BATCH);
            let mut hist = Vec::with_capacity(BATCH * 10);
            let mut batch_frames = 0usize;
            let mut batch_events = 0usize;
            for parsed in batch {
                let Parsed {
                    row,
                    players,
                    local,
                    frames: f,
                    events: e,
                } = parsed?;
                n += 1;
                let mid: Arc<str> = Arc::from(row.match_id.as_str());
                let ids = &row.puuids;
                let records =
                    local
                        .iter()
                        .map(|(p, o)| (p.as_deref(), o))
                        .chain(ids.iter().flat_map(|pid| {
                            ranks
                                .get(pid)
                                .into_iter()
                                .flatten()
                                .map(move |o| (Some(pid.as_str()), o))
                        }));
                let observations = causal_ranks(records, ids, row.creation_ms)?;
                let rows = history.observe(
                    &row.match_id,
                    row.creation_ms,
                    row.end_ms,
                    &players,
                    &observations,
                )?;
                hist.extend(rows.into_iter().map(|r| (mid.clone(), r)));
                batch_frames += f.len();
                batch_events += e.len();
                pending_frames.extend(f.into_iter().map(|r| (mid.clone(), r)));
                pending_events.extend(e.into_iter().map(|r| (mid.clone(), r)));
                matches.push(row);
            }
            let (m, h) = pool.install(|| {
                rayon::join(
                    || out::matches_batch(&matches),
                    || out::history_batch(&hist),
                )
            });
            let (m, h) = (m?, h?);
            let (mw, rest) = writers.split_at_mut(1);
            let (_, hw) = rest.split_at_mut(2);
            let (mr, hr) = pool.install(|| {
                rayon::join(
                    || -> Result<()> {
                        mw[0].write(&m)?;
                        mw[0].flush()?;
                        Ok(())
                    },
                    || -> Result<()> {
                        hw[0].write(&h)?;
                        hw[0].flush()?;
                        Ok(())
                    },
                )
            });
            mr?;
            hr?;
            batch_idx += 1;
            if batch_idx.is_multiple_of(TIMELINE_FLUSH_BATCHES) {
                flush_timelines(&mut writers, &mut pending_frames, &mut pending_events)?;
            }
            counts.matches += matches.len();
            counts.frames += batch_frames;
            counts.events += batch_events;
            counts.history += hist.len();
            if n % 5120 == 0 || n == total {
                eprintln!("[soloq] {n}/{total} matches -> {}", counts.to_json());
            }
        }
        flush_timelines(&mut writers, &mut pending_frames, &mut pending_events)?;
        Ok(())
    })?;
    for w in writers {
        w.close().map_err(|e| anyhow!("close parquet: {e}"))?;
    }
    Ok(counts)
}
