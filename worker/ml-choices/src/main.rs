//! Streaming C3 decision extractor: a parity port of `rift_ml.choices.extract.extract`.
//!
//! `rift-ml-choices --lake DIR --catalog DIR --out FILE [--oof FILE] [--threads N] [--chunk N]`
//!
//! `--catalog` is a `rift_ml.lake.catalog_export` directory. Frames and events are
//! streamed as contiguous match groups; chunks of matches are extracted in parallel
//! and written in `matches.parquet` order.

mod catalog;
mod cols;
mod lake;
mod output;
mod replay;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::mpsc::sync_channel;
use std::time::Instant;

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::RecordBatch;
use rayon::prelude::*;

use crate::catalog::Kit;
use crate::lake::{EVENT_COLUMNS, FRAME_COLUMNS, Source};
use crate::replay::{Decision, MatchInput};

struct Args {
    lake: PathBuf,
    catalog: PathBuf,
    out: PathBuf,
    oof: Option<PathBuf>,
    threads: usize,
    chunk: usize,
}

fn usage() -> String {
    "usage: rift-ml-choices --lake DIR --catalog DIR --out FILE [--oof FILE] [--threads N] [--chunk N]".to_string()
}

fn parse_args() -> Result<Args> {
    let mut lake = None;
    let mut catalog = None;
    let mut out = None;
    let mut oof = None;
    let mut threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let mut chunk = 256;
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        if flag == "-h" || flag == "--help" {
            println!("{}", usage());
            std::process::exit(0);
        }
        let value = it
            .next()
            .ok_or_else(|| anyhow!("{flag} needs a value\n{}", usage()))?;
        match flag.as_str() {
            "--lake" => lake = Some(PathBuf::from(value)),
            "--catalog" => catalog = Some(PathBuf::from(value)),
            "--out" => out = Some(PathBuf::from(value)),
            "--oof" => oof = Some(PathBuf::from(value)),
            "--threads" => threads = value.parse().context("--threads")?,
            "--chunk" => chunk = value.parse().context("--chunk")?,
            _ => bail!("unknown flag {flag}\n{}", usage()),
        }
    }
    Ok(Args {
        lake: lake.ok_or_else(|| anyhow!("--lake is required\n{}", usage()))?,
        catalog: catalog.ok_or_else(|| anyhow!("--catalog is required\n{}", usage()))?,
        out: out.ok_or_else(|| anyhow!("--out is required\n{}", usage()))?,
        oof,
        threads: threads.max(1),
        chunk: chunk.max(1),
    })
}

/// Contiguous pieces of about equal row count, in order.
fn split(out: Vec<Vec<Decision>>, parts: usize) -> Vec<Vec<Decision>> {
    let total: usize = out.iter().map(Vec::len).sum();
    let target = total.div_ceil(parts.max(1)).max(1);
    let mut pieces = vec![Vec::new()];
    for rows in out {
        if pieces
            .last()
            .is_some_and(|p: &Vec<Decision>| p.len() >= target)
        {
            pieces.push(Vec::new());
        }
        pieces
            .last_mut()
            .unwrap_or_else(|| unreachable!())
            .extend(rows);
    }
    pieces.retain(|p| !p.is_empty());
    pieces
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let started = Instant::now();
    let pool = Arc::new(
        rayon::ThreadPoolBuilder::new()
            .num_threads(args.threads)
            .build()?,
    );

    let matches = lake::read_matches(&args.lake)?;
    let mut oof = match &args.oof {
        Some(path) => Some(lake::read_oof(path)?),
        None => None,
    };
    let wanted_matches: Vec<Arc<lake::MatchMeta>> = matches
        .into_iter()
        .filter(|m| oof.as_ref().is_none_or(|o| o.contains_key(&*m.id)))
        .map(Arc::new)
        .collect();
    let mut position: HashMap<Arc<str>, usize> = HashMap::with_capacity(wanted_matches.len());
    for (k, m) in wanted_matches.iter().enumerate() {
        if position.insert(m.id.clone(), k).is_some() {
            bail!("duplicate match {} in matches.parquet", m.id);
        }
    }
    let wanted: Arc<HashSet<Arc<str>>> = Arc::new(position.keys().cloned().collect());
    let mut skills = lake::read_skills(&args.lake, &wanted)?;

    let patch_dirs = catalog::load_index(&args.catalog)?;
    let mut kits_by_dir: HashMap<String, Arc<Kit>> = HashMap::new();
    let mut kits: HashMap<Arc<str>, Arc<Kit>> = HashMap::new();
    for m in &wanted_matches {
        if kits.contains_key(&m.patch) {
            continue;
        }
        let dir = catalog::resolve(&patch_dirs, &m.patch)?.to_string();
        let kit = match kits_by_dir.get(&dir) {
            Some(k) => k.clone(),
            None => {
                let k = Arc::new(catalog::load_kit(&args.catalog, &dir)?);
                kits_by_dir.insert(dir, k.clone());
                k
            }
        };
        kits.insert(m.patch.clone(), kit);
    }
    eprintln!(
        "[c3] {} wanted matches, {} patches, setup {:.1}s",
        wanted_matches.len(),
        kits_by_dir.len(),
        started.elapsed().as_secs_f64()
    );

    let frames_filter = args.oof.is_some().then(|| wanted.clone());
    let window = args.threads;
    let mut frames = lake::stream(
        Source {
            path: args.lake.join("frames.parquet"),
            columns: FRAME_COLUMNS.to_vec(),
            wanted: frames_filter,
            events: false,
        },
        pool.clone(),
        window,
        lake::decode_frames,
    )?;
    let mut events = lake::stream(
        Source {
            path: args.lake.join("events.parquet"),
            columns: EVENT_COLUMNS.to_vec(),
            wanted: Some(wanted.clone()),
            events: true,
        },
        pool.clone(),
        window,
        lake::decode_events,
    )?;

    let (tx, rx) = sync_channel::<Vec<RecordBatch>>(2);
    let out_path = args.out.clone();
    let writer = std::thread::spawn(move || -> Result<usize> {
        let mut w = output::Writer::create(&out_path)?;
        for batches in rx {
            let t = Instant::now();
            for b in &batches {
                w.write(b)?;
            }
            lake::TIMING[5].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
        }
        let n = w.rows;
        w.close()?;
        Ok(n)
    });

    let mut chunk: Vec<MatchInput> = Vec::with_capacity(args.chunk);
    let mut done = 0usize;
    let mut process = |chunk: Vec<MatchInput>| -> Result<()> {
        let n = chunk.len();
        let out: Vec<Vec<Decision>> = pool.install(|| {
            chunk
                .into_par_iter()
                .map(|input| {
                    let id = input.meta.id.clone();
                    let kit = kits[&input.meta.patch].clone();
                    let t = Instant::now();
                    let out =
                        replay::extract_match(input, &kit).with_context(|| format!("match {id}"));
                    lake::TIMING[4].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
                    out
                })
                .collect::<Result<_>>()
        })?;
        // Arrow conversion runs on the pool; the writer thread only encodes pages.
        let pieces = split(out, args.threads);
        let batches: Vec<RecordBatch> = pool.install(|| {
            pieces
                .par_iter()
                .map(|rows| {
                    let t = Instant::now();
                    let b = output::batch(rows);
                    lake::TIMING[6].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
                    b
                })
                .collect::<Result<_>>()
        })?;
        done += n;
        if done % (args.chunk * 40) < n {
            eprintln!(
                "[c3] extracted {done} matches, {:.1}s",
                started.elapsed().as_secs_f64()
            );
        }
        tx.send(batches).map_err(|_| anyhow!("writer stopped"))
    };
    let result = (|| -> Result<()> {
        for (k, m) in wanted_matches.iter().enumerate() {
            let f = frames.take(&m.id, k, &position)?;
            let e = events.take(&m.id, k, &position)?;
            chunk.push(MatchInput {
                meta: m.clone(),
                frames: f,
                events: e,
                skills: skills.remove(&m.id).unwrap_or_default(),
                oof: oof
                    .as_mut()
                    .and_then(|o| o.remove(&*m.id))
                    .unwrap_or_default(),
            });
            if chunk.len() >= args.chunk {
                process(std::mem::take(&mut chunk))?;
            }
        }
        if !chunk.is_empty() {
            process(std::mem::take(&mut chunk))?;
        }
        let last = wanted_matches.len();
        frames.take("", last, &position)?;
        events.take("", last, &position)?;
        Ok(())
    })();
    drop(tx);
    let written = writer.join().map_err(|_| anyhow!("writer panicked"))?;
    let written = written?;
    result?;
    let secs: Vec<String> = lake::TIMING
        .iter()
        .map(|t| format!("{:.1}", t.load(Relaxed) as f64 / 1e9))
        .collect();
    eprintln!(
        "[c3] cpu seconds: events parquet {}, frames parquet {}, event decode {}, frame decode {}, extract {}, write {}, arrow {}",
        secs[0], secs[1], secs[2], secs[3], secs[4], secs[5], secs[6]
    );
    eprintln!(
        "[c3] wrote {written} decisions from {} matches to {} in {:.1}s",
        wanted_matches.len(),
        args.out.display(),
        started.elapsed().as_secs_f64()
    );
    Ok(())
}
