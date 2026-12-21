//! Lake readers: matches, history skills, C2 out-of-fold rows, and frames/events
//! streamed as contiguous match groups (row groups decoded in parallel, in order).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::mpsc::{Receiver, sync_channel};

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::{Array, BooleanArray, RecordBatch};
use arrow::error::ArrowError;
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowPredicateFn, ArrowReaderMetadata, ParquetRecordBatchReaderBuilder, RowFilter,
};
use rayon::prelude::*;
use serde_json::Value;

use crate::cols::{self, need, opt_i64};

pub struct MatchMeta {
    pub id: Arc<str>,
    pub patch: Arc<str>,
    pub duration_s: Option<i64>,
    pub blue_win: Option<bool>,
    pub puuids: Vec<Arc<str>>,
    pub champions: Vec<i64>,
    pub roles: Vec<Arc<str>>,
    pub runes: Vec<Vec<Option<i64>>>,
    pub shards: Vec<Vec<Option<i64>>>,
    pub spells: Vec<Vec<Option<i64>>>,
}

#[derive(Clone, Debug, Default)]
pub struct Frame {
    pub frame_idx: i64,
    pub ts: i64,
    pub items: Vec<Vec<Option<i64>>>,
    pub current_gold: Vec<i64>,
    pub total_gold: Vec<i64>,
    pub pos_x: Vec<Option<i64>>,
    pub pos_y: Vec<Option<i64>>,
    pub living: Vec<Option<bool>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    ItemPurchased,
    ItemSold,
    ItemDestroyed,
    ItemUndo,
    ItemOther,
    ChampionKill,
    EliteMonsterKill,
    TurretPlateDestroyed,
    Other,
}

impl Kind {
    pub fn parse(s: &str) -> Kind {
        match s {
            "ITEM_PURCHASED" => Kind::ItemPurchased,
            "ITEM_SOLD" => Kind::ItemSold,
            "ITEM_DESTROYED" => Kind::ItemDestroyed,
            "ITEM_UNDO" => Kind::ItemUndo,
            "CHAMPION_KILL" => Kind::ChampionKill,
            "ELITE_MONSTER_KILL" => Kind::EliteMonsterKill,
            "TURRET_PLATE_DESTROYED" => Kind::TurretPlateDestroyed,
            s if s.starts_with("ITEM_") => Kind::ItemOther,
            _ => Kind::Other,
        }
    }

    pub fn is_item(self) -> bool {
        matches!(
            self,
            Kind::ItemPurchased
                | Kind::ItemSold
                | Kind::ItemDestroyed
                | Kind::ItemUndo
                | Kind::ItemOther
        )
    }
}

/// `extract.NEEDED_EVENT_TYPES`.
#[allow(dead_code)]
pub const NEEDED: [&str; 7] = [
    "ITEM_PURCHASED",
    "ITEM_SOLD",
    "ITEM_DESTROYED",
    "ITEM_UNDO",
    "CHAMPION_KILL",
    "ELITE_MONSTER_KILL",
    "TURRET_PLATE_DESTROYED",
];

#[derive(Clone, Debug)]
pub struct Event {
    pub ts: i64,
    pub idx: i64,
    pub kind: Kind,
    pub pid: Option<i64>,
    pub killer: Option<i64>,
    pub team: Option<i64>,
    pub gold: Option<i64>,
    pub item: Option<i64>,
    pub before: Option<i64>,
    pub after: Option<i64>,
    /// `orjson.loads(raw_json).get("shutdownBounty", 0)` for CHAMPION_KILL rows with truthy raw_json.
    pub bounty: Option<i64>,
}

impl Default for Event {
    fn default() -> Self {
        Event {
            ts: 0,
            idx: 0,
            kind: Kind::Other,
            pid: None,
            killer: None,
            team: None,
            gold: None,
            item: None,
            before: None,
            after: None,
            bounty: None,
        }
    }
}

#[derive(serde::Deserialize)]
struct KillJson {
    #[serde(rename = "shutdownBounty")]
    shutdown_bounty: Option<Value>,
}

/// `orjson.loads(raw).get("shutdownBounty", 0)`; other fields are skipped without building values.
pub fn shutdown_bounty(raw: &[u8]) -> Result<i64> {
    const NEEDLE: &[u8] = b"\"shutdownBounty\"";
    if let Some(pos) = raw.windows(NEEDLE.len()).position(|w| w == NEEDLE) {
        let mut i = pos + NEEDLE.len();
        while i < raw.len() && raw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < raw.len() && raw[i] == b':' {
            i += 1;
            while i < raw.len() && raw[i].is_ascii_whitespace() {
                i += 1;
            }
            let start = i;
            if i < raw.len() && raw[i] == b'-' {
                i += 1;
            }
            let digits_start = i;
            while i < raw.len() && raw[i].is_ascii_digit() {
                i += 1;
            }
            if i > digits_start
                && (i == raw.len() || matches!(raw[i], b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n'))
                && let Ok(s) = std::str::from_utf8(&raw[start..i])
                && let Ok(v) = s.parse::<i64>()
            {
                return Ok(v);
            }
        }
    }
    let doc: KillJson = serde_json::from_slice(raw).context("parse raw_json")?;
    match doc.shutdown_bounty {
        None => Ok(0),
        Some(v) => v
            .as_i64()
            .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
            .ok_or_else(|| anyhow!("non-integer shutdownBounty {v}")),
    }
}

fn reader(path: &Path) -> Result<ParquetRecordBatchReaderBuilder<File>> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    ParquetRecordBatchReaderBuilder::try_new(file)
        .with_context(|| format!("read {}", path.display()))
}

fn roots(schema: &arrow::datatypes::Schema, names: &[&str]) -> Result<Vec<usize>> {
    names
        .iter()
        .map(|n| {
            schema
                .index_of(n)
                .map_err(|_| anyhow!("missing column {n}"))
        })
        .collect()
}

fn read_all(path: &Path, names: &[&str]) -> Result<Vec<RecordBatch>> {
    let builder = reader(path)?;
    let idx = roots(builder.schema(), names)?;
    let mask = ProjectionMask::roots(builder.parquet_schema(), idx);
    let reader = builder
        .with_projection(mask)
        .with_batch_size(65536)
        .build()?;
    reader.map(|b| b.map_err(Into::into)).collect()
}

pub fn read_matches(lake: &Path) -> Result<Vec<MatchMeta>> {
    let names = [
        "match_id",
        "patch",
        "duration_s",
        "blue_win",
        "puuids",
        "champions",
        "roles",
        "runes",
        "shards",
        "spells",
    ];
    let mut out = Vec::new();
    for batch in read_all(&lake.join("matches.parquet"), &names)? {
        let ids = cols::strings(&batch, "match_id")?;
        let patch = cols::strings(&batch, "patch")?;
        let duration = cols::ints(&batch, "duration_s")?;
        let win = cols::bools(&batch, "blue_win")?;
        let puuids = cols::lists(&batch, "puuids")?;
        let champions = cols::lists(&batch, "champions")?;
        let roles = cols::lists(&batch, "roles")?;
        let runes = cols::lists(&batch, "runes")?;
        let shards = cols::lists(&batch, "shards")?;
        let spells = cols::lists(&batch, "spells")?;
        for r in 0..batch.num_rows() {
            if ids.is_null(r) || patch.is_null(r) {
                bail!("null match_id/patch in matches.parquet");
            }
            let champs = cols::row_ints(&champions, r)?
                .into_iter()
                .map(|c| need(c, "champion"))
                .collect::<Result<Vec<_>>>()?;
            out.push(MatchMeta {
                id: ids.value(r).into(),
                patch: patch.value(r).into(),
                duration_s: opt_i64(&duration, r),
                blue_win: win.is_valid(r).then(|| win.value(r)),
                puuids: cols::row_strings(&puuids, r)?
                    .into_iter()
                    .map(Into::into)
                    .collect(),
                champions: champs,
                roles: cols::row_strings(&roles, r)?
                    .into_iter()
                    .map(Into::into)
                    .collect(),
                runes: cols::row_ints2(&runes, r)?,
                shards: cols::row_ints2(&shards, r)?,
                spells: cols::row_ints2(&spells, r)?,
            });
        }
    }
    Ok(out)
}

/// `(match_id, player_slot) -> skill`, later rows overwrite earlier ones.
pub fn read_skills(
    lake: &Path,
    wanted: &HashSet<Arc<str>>,
) -> Result<HashMap<Arc<str>, HashMap<i64, f64>>> {
    let mut out: HashMap<Arc<str>, HashMap<i64, f64>> = HashMap::new();
    for batch in read_all(
        &lake.join("history.parquet"),
        &["match_id", "player_slot", "skill"],
    )? {
        let ids = cols::strings(&batch, "match_id")?;
        let slot = cols::ints(&batch, "player_slot")?;
        let skill = cols::floats(&batch, "skill")?;
        for r in 0..batch.num_rows() {
            let Some(key) = wanted.get(ids.value(r)) else {
                continue;
            };
            if slot.is_null(r) || skill.is_null(r) {
                bail!("null player_slot/skill in history.parquet");
            }
            out.entry(key.clone())
                .or_default()
                .insert(slot.value(r), skill.value(r));
        }
    }
    Ok(out)
}

pub struct OofRow {
    pub frame_idx: i64,
    pub with_history: Option<f64>,
    pub probability: Option<f64>,
}

/// Rows grouped by match in file order, and the match order of first appearance.
pub fn read_oof(path: &Path) -> Result<HashMap<Arc<str>, Vec<OofRow>>> {
    let mut out: HashMap<Arc<str>, Vec<OofRow>> = HashMap::new();
    for batch in read_all(
        path,
        &["match_id", "frame_idx", "with_history", "probability"],
    )? {
        let ids = cols::strings(&batch, "match_id")?;
        let frame = cols::ints(&batch, "frame_idx")?;
        let with = cols::floats(&batch, "with_history")?;
        let prob = cols::floats(&batch, "probability")?;
        for r in 0..batch.num_rows() {
            if ids.is_null(r) || frame.is_null(r) {
                bail!("null match_id/frame_idx in oof");
            }
            let row = OofRow {
                frame_idx: frame.value(r),
                with_history: with.is_valid(r).then(|| with.value(r)),
                probability: prob.is_valid(r).then(|| prob.value(r)),
            };
            match out.get_mut(ids.value(r)) {
                Some(v) => v.push(row),
                None => {
                    out.insert(ids.value(r).into(), vec![row]);
                }
            }
        }
    }
    Ok(out)
}

pub const FRAME_COLUMNS: [&str; 9] = [
    "match_id",
    "frame_idx",
    "timestamp_ms",
    "items",
    "current_gold",
    "total_gold",
    "pos_x",
    "pos_y",
    "living",
];
pub const EVENT_COLUMNS: [&str; 12] = [
    "match_id",
    "timestamp_ms",
    "event_idx",
    "event_type",
    "participant_id",
    "killer_id",
    "team_id",
    "gold_delta",
    "item_id",
    "before_id",
    "after_id",
    "raw_json",
];

pub type Groups<T> = Vec<(String, Vec<T>)>;

fn runs<T>(ids: &arrow::array::StringArray, rows: Vec<T>, out: &mut Groups<T>) -> Result<()> {
    for (r, row) in rows.into_iter().enumerate() {
        if ids.is_null(r) {
            bail!("null match_id");
        }
        let mid = ids.value(r);
        match out.last_mut() {
            Some((last, group)) if last == mid => group.push(row),
            _ => out.push((mid.to_string(), vec![row])),
        }
    }
    Ok(())
}

pub fn decode_frames(batch: &RecordBatch, out: &mut Groups<Frame>) -> Result<()> {
    let ids = cols::strings(batch, "match_id")?;
    let idx = cols::ints(batch, "frame_idx")?;
    let ts = cols::ints(batch, "timestamp_ms")?;
    let items = cols::lists(batch, "items")?;
    let current = cols::lists(batch, "current_gold")?;
    let total = cols::lists(batch, "total_gold")?;
    let px = cols::lists(batch, "pos_x")?;
    let py = cols::lists(batch, "pos_y")?;
    let living = cols::lists(batch, "living")?;
    let ints = |list: &arrow::array::ListArray, r: usize, what: &str| -> Result<Vec<i64>> {
        cols::row_ints(list, r)?
            .into_iter()
            .map(|v| need(v, what))
            .collect()
    };
    let mut rows = Vec::with_capacity(batch.num_rows());
    for r in 0..batch.num_rows() {
        rows.push(Frame {
            frame_idx: need(opt_i64(&idx, r), "frame_idx")?,
            ts: need(opt_i64(&ts, r), "frame timestamp_ms")?,
            items: cols::row_ints2(&items, r)?,
            current_gold: ints(&current, r, "current_gold")?,
            total_gold: ints(&total, r, "total_gold")?,
            pos_x: cols::row_ints(&px, r)?,
            pos_y: cols::row_ints(&py, r)?,
            living: cols::row_bools(&living, r)?,
        });
    }
    runs(&ids, rows, out)
}

pub fn decode_events(batch: &RecordBatch, out: &mut Groups<Event>) -> Result<()> {
    let ids = cols::strings(batch, "match_id")?;
    let ts = cols::ints(batch, "timestamp_ms")?;
    let idx = cols::ints(batch, "event_idx")?;
    let kind = cols::strings(batch, "event_type")?;
    let pid = cols::ints(batch, "participant_id")?;
    let killer = cols::ints(batch, "killer_id")?;
    let team = cols::ints(batch, "team_id")?;
    let gold = cols::ints(batch, "gold_delta")?;
    let item = cols::ints(batch, "item_id")?;
    let before = cols::ints(batch, "before_id")?;
    let after = cols::ints(batch, "after_id")?;
    let raw = cols::binaries(batch, "raw_json")?;
    let mut rows = Vec::with_capacity(batch.num_rows());
    for r in 0..batch.num_rows() {
        if kind.is_null(r) {
            bail!("null event_type");
        }
        let k = Kind::parse(kind.value(r));
        let bounty = if k == Kind::ChampionKill && raw.is_valid(r) && !raw.value(r).is_empty() {
            Some(shutdown_bounty(raw.value(r))?)
        } else {
            None
        };
        rows.push(Event {
            ts: need(opt_i64(&ts, r), "event timestamp_ms")?,
            idx: need(opt_i64(&idx, r), "event_idx")?,
            kind: k,
            pid: opt_i64(&pid, r),
            killer: opt_i64(&killer, r),
            team: opt_i64(&team, r),
            gold: opt_i64(&gold, r),
            item: opt_i64(&item, r),
            before: opt_i64(&before, r),
            after: opt_i64(&after, r),
            bounty,
        });
    }
    runs(&ids, rows, out)
}

fn arrow_err(e: anyhow::Error) -> ArrowError {
    ArrowError::ComputeError(format!("{e:#}"))
}

/// Keep rows whose match is wanted and, for events, whose type is needed or gold delta nonzero.
fn row_filter(
    builder: &ParquetRecordBatchReaderBuilder<File>,
    wanted: Option<Arc<HashSet<Arc<str>>>>,
    events: bool,
) -> Result<Option<RowFilter>> {
    if wanted.is_none() && !events {
        return Ok(None);
    }
    let mut names = vec!["match_id"];
    if events {
        names.extend(["event_type", "gold_delta"]);
    }
    let mask = ProjectionMask::roots(builder.parquet_schema(), roots(builder.schema(), &names)?);
    let predicate = ArrowPredicateFn::new(mask, move |batch: RecordBatch| {
        let keep = (|| -> Result<BooleanArray> {
            let n = batch.num_rows();
            let ids = cols::strings(&batch, "match_id")?;
            let mut keep: Vec<bool> = match &wanted {
                Some(w) => {
                    let mut out = Vec::with_capacity(n);
                    let mut prev: Option<(&str, bool)> = None;
                    for r in 0..n {
                        if !ids.is_valid(r) {
                            out.push(false);
                            continue;
                        }
                        let s = ids.value(r);
                        let ok = match prev {
                            Some((p, v)) if p == s => v,
                            _ => {
                                let v = w.contains(s);
                                prev = Some((s, v));
                                v
                            }
                        };
                        out.push(ok);
                    }
                    out
                }
                None => vec![true; n],
            };
            if events {
                let kind = cols::strings(&batch, "event_type")?;
                let gold = cols::ints(&batch, "gold_delta")?;
                for (r, k) in keep.iter_mut().enumerate() {
                    if !*k {
                        continue;
                    }
                    let needed = (kind.is_valid(r)
                        && matches!(
                            kind.value(r),
                            "ITEM_PURCHASED"
                                | "ITEM_SOLD"
                                | "ITEM_DESTROYED"
                                | "ITEM_UNDO"
                                | "CHAMPION_KILL"
                                | "ELITE_MONSTER_KILL"
                                | "TURRET_PLATE_DESTROYED"
                        ))
                        || (gold.is_valid(r) && gold.value(r) != 0);
                    *k = needed;
                }
            }
            Ok(BooleanArray::from(keep))
        })();
        keep.map_err(arrow_err)
    });
    Ok(Some(RowFilter::new(vec![Box::new(predicate)])))
}

/// Nanoseconds: event parquet, frame parquet, event decode, frame decode, extract, write, arrow.
pub static TIMING: [AtomicU64; 7] = [const { AtomicU64::new(0) }; 7];

pub struct Source {
    pub path: PathBuf,
    pub columns: Vec<&'static str>,
    pub wanted: Option<Arc<HashSet<Arc<str>>>>,
    pub events: bool,
}

fn read_row_group<T>(
    src: &Source,
    meta: &ArrowReaderMetadata,
    rg: usize,
    decode: fn(&RecordBatch, &mut Groups<T>) -> Result<()>,
) -> Result<Groups<T>> {
    let file = File::open(&src.path)?;
    let builder = ParquetRecordBatchReaderBuilder::new_with_metadata(file, meta.clone());
    let mask = ProjectionMask::roots(
        builder.parquet_schema(),
        roots(builder.schema(), &src.columns)?,
    );
    let filter = row_filter(&builder, src.wanted.clone(), src.events)?;
    let mut builder = builder
        .with_row_groups(vec![rg])
        .with_projection(mask)
        .with_batch_size(65536);
    if let Some(f) = filter {
        builder = builder.with_row_filter(f);
    }
    let mut out = Groups::new();
    let t0 = std::time::Instant::now();
    let mut decode_ns = 0;
    for batch in builder.build()? {
        let batch = batch?;
        let t = std::time::Instant::now();
        let mut part = Groups::new();
        decode(&batch, &mut part)?;
        merge(&mut out, part);
        decode_ns += t.elapsed().as_nanos() as u64;
    }
    let total = t0.elapsed().as_nanos() as u64;
    let slot = if src.events { &TIMING[0] } else { &TIMING[1] };
    slot.fetch_add(total - decode_ns, Relaxed);
    let slot = if src.events { &TIMING[2] } else { &TIMING[3] };
    slot.fetch_add(decode_ns, Relaxed);
    Ok(out)
}

fn merge<T>(out: &mut Groups<T>, part: Groups<T>) {
    for (mid, rows) in part {
        match out.last_mut() {
            Some((last, group)) if *last == mid => group.extend(rows),
            _ => out.push((mid, rows)),
        }
    }
}

/// Spawn a reader thread that sends complete match groups in file order.
pub fn stream<T: Send + 'static>(
    src: Source,
    pool: Arc<rayon::ThreadPool>,
    window: usize,
    decode: fn(&RecordBatch, &mut Groups<T>) -> Result<()>,
) -> Result<GroupStream<T>> {
    let file = File::open(&src.path).with_context(|| format!("open {}", src.path.display()))?;
    let meta = ArrowReaderMetadata::load(&file, Default::default())?;
    let n = meta.metadata().num_row_groups();
    let (tx, rx) = sync_channel::<Result<Groups<T>>>(2);
    std::thread::spawn(move || {
        let mut pending: Option<(String, Vec<T>)> = None;
        let mut start = 0;
        while start < n {
            let end = (start + window.max(1)).min(n);
            let parts: Result<Vec<Groups<T>>> = pool.install(|| {
                (start..end)
                    .into_par_iter()
                    .map(|rg| {
                        read_row_group(&src, &meta, rg, decode)
                            .with_context(|| format!("{} row group {rg}", src.path.display()))
                    })
                    .collect()
            });
            let parts = match parts {
                Ok(p) => p,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            };
            let mut ready = Groups::new();
            if let Some(p) = pending.take() {
                ready.push(p);
            }
            for part in parts {
                merge(&mut ready, part);
            }
            pending = ready.pop();
            if !ready.is_empty() && tx.send(Ok(ready)).is_err() {
                return;
            }
            start = end;
        }
        if let Some(p) = pending {
            let _ = tx.send(Ok(vec![p]));
        }
    });
    Ok(GroupStream {
        rx,
        buf: VecDeque::new(),
        done: false,
    })
}

pub struct GroupStream<T> {
    rx: Receiver<Result<Groups<T>>>,
    buf: VecDeque<(String, Vec<T>)>,
    done: bool,
}

impl<T> GroupStream<T> {
    pub fn peek(&mut self) -> Result<Option<&str>> {
        while self.buf.is_empty() && !self.done {
            match self.rx.recv() {
                Ok(groups) => self.buf.extend(groups?),
                Err(_) => self.done = true,
            }
        }
        Ok(self.buf.front().map(|(m, _)| m.as_str()))
    }

    pub fn pop(&mut self) -> Option<(String, Vec<T>)> {
        self.buf.pop_front()
    }

    /// Rows for `mid` when it is the next group. Groups for unknown matches are skipped.
    /// A group for an earlier match (or a split match) means the lake is not ordered by match.
    pub fn take(
        &mut self,
        mid: &str,
        k: usize,
        position: &HashMap<Arc<str>, usize>,
    ) -> Result<Vec<T>> {
        loop {
            let Some(next) = self.peek()? else {
                return Ok(Vec::new());
            };
            match position.get(next) {
                None => {
                    self.pop();
                }
                Some(&p) if p < k => bail!(
                    "lake rows for match {next} are not contiguous or not in matches.parquet order; \
                     use the Python extractor"
                ),
                Some(_) if next == mid => {
                    return Ok(self.pop().map(|(_, rows)| rows).unwrap_or_default());
                }
                Some(_) => return Ok(Vec::new()),
            }
        }
    }
}
