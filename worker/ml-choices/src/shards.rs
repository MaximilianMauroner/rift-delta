//! `(role, kind, slot)` shard files written beside extraction.
//!
//! Rows reach each file in match order. Different files are encoded concurrently on
//! the shared pool, and a row limit bounds how much waits to be encoded.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use anyhow::{Error, Result, anyhow, bail};
use rayon::prelude::*;

use crate::lake::TIMING;
use crate::output::{self, Writer};
use crate::replay::Decision;

pub type Key = (Arc<str>, &'static str, i64);

/// Names the run and group in a shard's Parquet metadata. `rift_ml.choices.extract` compares it.
const LABEL: &str = "rift.shard";

/// A shard is encoded once it holds this many rows at the end of a match chunk.
const FLUSH_ROWS: usize = 16384;
/// Rows that may wait for encoding before extraction pauses.
const QUEUED_ROWS: usize = 1 << 19;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Rows grouped by shard. Keys keep first-seen order and rows keep their order.
pub fn route(matches: Vec<Vec<Decision>>) -> Vec<(Key, Vec<Decision>)> {
    let mut at: HashMap<Key, usize> = HashMap::new();
    let mut out: Vec<(Key, Vec<Decision>)> = Vec::new();
    for d in matches.into_iter().flatten() {
        let key = (d.role.clone(), d.kind, d.slot);
        let k = *at.entry(key).or_insert_with_key(|key| {
            out.push((key.clone(), Vec::new()));
            out.len() - 1
        });
        out[k].1.push(d);
    }
    out
}

type Job = Vec<Vec<Decision>>;

#[derive(Default)]
struct Queue {
    jobs: VecDeque<Job>,
    running: bool,
}

/// One file. At most one task encodes it at a time, in submission order.
struct Lane {
    queue: Mutex<Queue>,
    writer: Mutex<Writer>,
}

#[derive(Default)]
struct Backlog {
    rows: usize,
    error: Option<Error>,
}

#[derive(Default)]
struct Gate {
    backlog: Mutex<Backlog>,
    changed: Condvar,
}

impl Gate {
    /// Wait until `ready` holds for the queued row count, or return the first encoding error.
    fn wait(&self, ready: impl Fn(usize) -> bool) -> Result<MutexGuard<'_, Backlog>> {
        let mut b = lock(&self.backlog);
        loop {
            if let Some(e) = b.error.take() {
                return Err(e);
            }
            if ready(b.rows) {
                return Ok(b);
            }
            b = self.changed.wait(b).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

fn encode(lane: &Lane, job: &Job) -> Result<()> {
    let t = Instant::now();
    let rows: Vec<&Decision> = job.iter().flatten().collect();
    let batch = output::batch(&rows)?;
    TIMING[6].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
    let t = Instant::now();
    lock(&lane.writer).write(&batch)?;
    TIMING[7].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
    Ok(())
}

fn drain(lane: &Lane, gate: &Gate) {
    loop {
        let job = {
            let mut q = lock(&lane.queue);
            match q.jobs.pop_front() {
                Some(job) => job,
                None => {
                    q.running = false;
                    return;
                }
            }
        };
        let rows: usize = job.iter().map(Vec::len).sum();
        let result = encode(lane, &job);
        drop(job);
        let mut b = lock(&gate.backlog);
        b.rows -= rows;
        if let Err(e) = result {
            b.error.get_or_insert(e);
        }
        gate.changed.notify_all();
    }
}

struct Shard {
    key: Key,
    file_name: String,
    buf: Job,
    buffered: usize,
    lane: Arc<Lane>,
}

pub struct ShardSet {
    dir: PathBuf,
    run_id: Option<String>,
    pool: Arc<rayon::ThreadPool>,
    index: HashMap<Key, usize>,
    shards: Vec<Shard>,
    gate: Arc<Gate>,
}

impl ShardSet {
    /// Every file carries `run_id` and its group, unless there is no `run_id`.
    pub fn create(
        dir: &Path,
        pool: Arc<rayon::ThreadPool>,
        run_id: Option<String>,
    ) -> Result<ShardSet> {
        if dir.exists() {
            std::fs::remove_dir_all(dir)?;
        }
        std::fs::create_dir_all(dir)?;
        Ok(ShardSet {
            dir: dir.to_path_buf(),
            run_id,
            pool,
            index: HashMap::new(),
            shards: Vec::new(),
            gate: Arc::default(),
        })
    }

    pub fn push(&mut self, routed: Vec<(Key, Vec<Decision>)>) -> Result<()> {
        for (key, rows) in routed {
            let k = match self.index.get(&key) {
                Some(&k) => k,
                None => {
                    let k = self.shards.len();
                    let file_name = format!("part-{k}.parquet");
                    let label = self
                        .run_id
                        .as_ref()
                        .map(|run| (LABEL, format!("{run}|{}|{}|{}", key.0, key.1, key.2)));
                    let writer = Writer::create(&self.dir.join(&file_name), label)?;
                    self.shards.push(Shard {
                        key: key.clone(),
                        file_name,
                        buf: Vec::new(),
                        buffered: 0,
                        lane: Arc::new(Lane {
                            queue: Mutex::default(),
                            writer: Mutex::new(writer),
                        }),
                    });
                    self.index.insert(key, k);
                    k
                }
            };
            self.shards[k].buffered += rows.len();
            self.shards[k].buf.push(rows);
        }
        Ok(())
    }

    /// Queue every shard holding at least `min` rows. Page boundaries follow these calls,
    /// so callers make them at fixed points in the match order.
    fn flush(&mut self, min: usize) -> Result<()> {
        for s in self.shards.iter_mut().filter(|s| s.buffered >= min) {
            let rows = std::mem::take(&mut s.buffered);
            let job = std::mem::take(&mut s.buf);
            let mut b = self
                .gate
                .wait(|queued| queued == 0 || queued + rows <= QUEUED_ROWS)?;
            b.rows += rows;
            drop(b);
            let mut q = lock(&s.lane.queue);
            q.jobs.push_back(job);
            if !q.running {
                q.running = true;
                let (lane, gate) = (s.lane.clone(), self.gate.clone());
                self.pool.spawn(move || drain(&lane, &gate));
            }
        }
        Ok(())
    }

    pub fn end_chunk(&mut self) -> Result<()> {
        self.flush(FLUSH_ROWS)
    }

    /// Encode what is left, close every file, then write `manifest.json` and `meta.json`.
    /// Readers require both, so an interrupted run never looks complete.
    pub fn finish(mut self, rows: usize) -> Result<()> {
        self.flush(1)?;
        drop(self.gate.wait(|queued| queued == 0)?);
        self.shards.sort_by(|a, b| a.key.cmp(&b.key));
        let shards = &self.shards;
        let counts: Vec<usize> = self.pool.install(|| {
            shards
                .par_iter()
                .map(|s| lock(&s.lane.writer).finish())
                .collect::<Result<_>>()
        })?;
        let total: usize = counts.iter().sum();
        if total != rows {
            bail!("shards hold {total} of {rows} decisions");
        }
        let entries: Vec<_> = shards
            .iter()
            .zip(&counts)
            .map(|(s, rows)| {
                serde_json::json!({
                    "role": s.key.0.as_ref(),
                    "kind": s.key.1,
                    "slot": s.key.2,
                    "file": s.file_name,
                    "rows": rows,
                })
            })
            .collect();
        let save = |name: &str, doc: &serde_json::Value| -> Result<()> {
            std::fs::write(self.dir.join(name), serde_json::to_vec(doc)?)
                .map_err(|e| anyhow!("write {name}: {e}"))
        };
        save("manifest.json", &entries.into())?;
        save("meta.json", &serde_json::json!({"sourceRows": rows}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::tests::row;
    use arrow::array::AsArray;
    use arrow::datatypes::Int64Type;
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

    fn pool() -> Arc<rayon::ThreadPool> {
        Arc::new(
            rayon::ThreadPoolBuilder::new()
                .num_threads(3)
                .build()
                .unwrap(),
        )
    }

    fn times(path: &Path) -> Vec<i64> {
        ParquetRecordBatchReaderBuilder::try_new(std::fs::File::open(path).unwrap())
            .unwrap()
            .build()
            .unwrap()
            .flat_map(|b| {
                let b = b.unwrap();
                let ts = b.column_by_name("ts").unwrap().as_primitive::<Int64Type>();
                ts.values().to_vec()
            })
            .collect()
    }

    fn label(path: &Path) -> String {
        let file = std::fs::File::open(path).unwrap();
        let reader = ParquetRecordBatchReaderBuilder::try_new(file).unwrap();
        let pairs = reader.metadata().file_metadata().key_value_metadata();
        let pair = pairs.unwrap().iter().find(|p| p.key == LABEL).unwrap();
        pair.value.clone().unwrap()
    }

    #[test]
    fn route_keeps_first_seen_keys_and_row_order() {
        let routed = route(vec![
            vec![row("shop", 1), row("boot", 2)],
            vec![row("shop", 3)],
        ]);
        let seen: Vec<_> = routed
            .iter()
            .map(|(k, rows)| (k.1, rows.iter().map(|r| r.ts).collect::<Vec<_>>()))
            .collect();
        assert_eq!(seen, vec![("shop", vec![1, 3]), ("boot", vec![2])]);
    }

    #[test]
    fn concurrent_lanes_keep_every_row_in_order() {
        let dir = std::env::temp_dir().join(format!("c3-shards-{}", std::process::id()));
        let mut set = ShardSet::create(&dir, pool(), Some("run1".into())).unwrap();
        let chunks = 5;
        let per = FLUSH_ROWS as i64 + 7;
        for c in 0..chunks {
            let shop: Vec<_> = (0..per).map(|t| row("shop", c * per + t)).collect();
            set.push(route(vec![shop, vec![row("boot", c)]])).unwrap();
            set.end_chunk().unwrap();
            assert!(!dir.join("meta.json").exists());
        }
        let total = (chunks * per + chunks) as usize;
        set.finish(total).unwrap();
        assert_eq!(
            times(&dir.join("part-0.parquet")),
            (0..chunks * per).collect::<Vec<_>>()
        );
        assert_eq!(
            times(&dir.join("part-1.parquet")),
            (0..chunks).collect::<Vec<_>>()
        );
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest[0]["kind"], "boot");
        assert_eq!(manifest[1]["rows"], chunks * per);
        assert_eq!(label(&dir.join("part-0.parquet")), "run1|TOP|shop|0");
        assert_eq!(label(&dir.join("part-1.parquet")), "run1|TOP|boot|0");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_shard_or_missing_rows_leave_no_metadata() {
        let dir = std::env::temp_dir().join(format!("c3-shards-bad-{}", std::process::id()));
        let mut nested = row("legendary", 1);
        nested.history = vec![row("component", 0)];
        nested.history[0].history = vec![row("component", 0)];
        let mut set = ShardSet::create(&dir, pool(), None).unwrap();
        set.push(route(vec![vec![nested]])).unwrap();
        assert!(set.finish(1).is_err());
        let mut set = ShardSet::create(&dir, pool(), None).unwrap();
        set.push(route(vec![vec![row("shop", 1)]])).unwrap();
        assert!(set.finish(2).is_err());
        assert!(!dir.join("meta.json").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
