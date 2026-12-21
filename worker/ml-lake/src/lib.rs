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

/// Matches per row group, as in the Python builder.
pub const BATCH: usize = 128;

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
        // Parse one batch ahead of the sequential history and writer stage.
        let (tx, rx) = sync_channel::<Vec<Result<Parsed>>>(1);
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
        for batch in rx {
            let mut matches = Vec::with_capacity(BATCH);
            let mut frames = Vec::new();
            let mut events = Vec::new();
            let mut hist = Vec::with_capacity(BATCH * 10);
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
                frames.extend(f.into_iter().map(|r| (mid.clone(), r)));
                events.extend(e.into_iter().map(|r| (mid.clone(), r)));
                matches.push(row);
            }
            let (m, (f, (e, h))) = pool.install(|| {
                rayon::join(
                    || out::matches_batch(&matches),
                    || {
                        rayon::join(
                            || {
                                (!frames.is_empty())
                                    .then(|| out::frames_batch(&frames))
                                    .transpose()
                            },
                            || {
                                rayon::join(
                                    || {
                                        (!events.is_empty())
                                            .then(|| out::events_batch(&events))
                                            .transpose()
                                    },
                                    || out::history_batch(&hist),
                                )
                            },
                        )
                    },
                )
            });
            let batches = [Some(m?), f?, e?, Some(h?)];
            pool.install(|| {
                writers
                    .par_iter_mut()
                    .zip(batches)
                    .try_for_each(|(w, b)| -> Result<()> {
                        if let Some(b) = b {
                            w.write(&b)?;
                            w.flush()?;
                        }
                        Ok(())
                    })
            })?;
            counts.matches += matches.len();
            counts.frames += frames.len();
            counts.events += events.len();
            counts.history += hist.len();
            if n % 5120 == 0 || n == total {
                eprintln!("[soloq] {n}/{total} matches -> {}", counts.to_json());
            }
        }
        Ok(())
    })?;
    for w in writers {
        w.close().map_err(|e| anyhow!("close parquet: {e}"))?;
    }
    Ok(counts)
}
