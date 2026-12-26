//! Streaming C3 decision extractor: a parity port of `rift_ml.choices.extract.extract`.
//!
//! `rift-ml-choices --lake DIR --catalog DIR [--out FILE] [--shards-dir DIR [--run-id ID]] [--oof FILE] [--threads N] [--chunk N]`
//!
//! `--catalog` is a `rift_ml.lake.catalog_export` directory. Frames and events are
//! streamed as contiguous match groups. Reading, extraction and shard encoding overlap
//! on one pool, and rows are written in `matches.parquet` order. `--out` writes one file
//! with every decision and `--shards-dir` one file per (role, kind, slot). Those files
//! carry `--run-id` and their group in their metadata, so files of different runs cannot be mixed.

mod c3_fit;
mod catalog;
mod cols;
mod lake;
mod output;
mod pages;
mod partition;
mod paths;
mod pcg;
mod ratings;
mod replay;
mod shards;
mod solve;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::mpsc::{Receiver, sync_channel};
use std::time::Instant;

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::RecordBatch;

use crate::catalog::Kit;
use crate::lake::Source;
use crate::replay::{Decision, MatchInput};
use crate::shards::{Key, ShardSet};

struct Args {
    lake: PathBuf,
    catalog: PathBuf,
    out: Option<PathBuf>,
    shards_dir: Option<PathBuf>,
    run_id: Option<String>,
    oof: Option<PathBuf>,
    threads: usize,
    chunk: usize,
}

fn usage() -> String {
    "usage: rift-ml-choices --lake DIR --catalog DIR [--out FILE] [--shards-dir DIR [--run-id ID]] [--oof FILE] [--threads N] [--chunk N]".to_string()
}

fn parse_args() -> Result<Args> {
    let mut lake = None;
    let mut catalog = None;
    let mut out = None;
    let mut shards_dir = None;
    let mut run_id = None;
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
            "--shards-dir" => shards_dir = Some(PathBuf::from(value)),
            "--run-id" => run_id = Some(value),
            "--oof" => oof = Some(PathBuf::from(value)),
            "--threads" => threads = value.parse().context("--threads")?,
            "--chunk" => chunk = value.parse().context("--chunk")?,
            _ => bail!("unknown flag {flag}\n{}", usage()),
        }
    }
    if out.is_none() && shards_dir.is_none() {
        bail!("--out or --shards-dir is required\n{}", usage());
    }
    Ok(Args {
        lake: lake.ok_or_else(|| anyhow!("--lake is required\n{}", usage()))?,
        catalog: catalog.ok_or_else(|| anyhow!("--catalog is required\n{}", usage()))?,
        out,
        shards_dir,
        run_id,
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
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    match raw_args.first().map(String::as_str) {
        Some("--format-version") => {
            println!("{}", c3_fit::GPU_PROBS_VERSION);
            return Ok(());
        }
        Some("--solve-direct") => {
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut it = raw_args.into_iter().skip(1);
            while let Some(flag) = it.next() {
                match flag.as_str() {
                    "--threads" => {
                        let v = it
                            .next()
                            .ok_or_else(|| anyhow!("--threads needs a value"))?;
                        threads = v.parse().context("--threads")?;
                    }
                    other => bail!("unknown flag {other} for --solve-direct"),
                }
            }
            return solve::run_solve_direct(threads);
        }
        Some("--solve-placebo") => {
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut it = raw_args.into_iter().skip(1);
            while let Some(flag) = it.next() {
                match flag.as_str() {
                    "--threads" => {
                        let v = it
                            .next()
                            .ok_or_else(|| anyhow!("--threads needs a value"))?;
                        threads = v.parse().context("--threads")?;
                    }
                    other => bail!("unknown flag {other} for --solve-placebo"),
                }
            }
            return solve::run_solve_placebo(threads);
        }
        Some("--rank-paths") => {
            let mut out = None;
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut files = Vec::new();
            let mut it = raw_args.into_iter().skip(1);
            while let Some(arg) = it.next() {
                match arg.as_str() {
                    "--out" => {
                        out = Some(PathBuf::from(
                            it.next().ok_or_else(|| anyhow!("--out needs a value"))?,
                        ));
                    }
                    "--threads" => {
                        let v = it
                            .next()
                            .ok_or_else(|| anyhow!("--threads needs a value"))?;
                        threads = v.parse().context("--threads")?;
                    }
                    other if other.starts_with("--") => {
                        bail!("unknown flag {other} for --rank-paths");
                    }
                    file => files.push(PathBuf::from(file)),
                }
            }
            let out = out.ok_or_else(|| anyhow!("--out is required for --rank-paths"))?;
            return paths::run_rank_paths(&files, &out, threads);
        }
        Some("--partition") => {
            let mut input = None;
            let mut out_dir = None;
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut it = raw_args.into_iter().skip(1);
            while let Some(flag) = it.next() {
                let v = it
                    .next()
                    .ok_or_else(|| anyhow!("{flag} needs a value for --partition"))?;
                match flag.as_str() {
                    "--in" => input = Some(PathBuf::from(v)),
                    "--out-dir" => out_dir = Some(PathBuf::from(v)),
                    "--threads" => threads = v.parse().context("--threads")?,
                    other => bail!("unknown flag {other} for --partition"),
                }
            }
            return partition::run_partition(
                &input.ok_or_else(|| anyhow!("--in required for --partition"))?,
                &out_dir.ok_or_else(|| anyhow!("--out-dir required for --partition"))?,
                threads,
            );
        }
        Some("--rating-stats") => {
            let mut events = None;
            let mut ids = None;
            let mut replay = None;
            let mut out_bin = None;
            let mut out_rgs = None;
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut it = raw_args.into_iter().skip(1);
            while let Some(flag) = it.next() {
                let v = it
                    .next()
                    .ok_or_else(|| anyhow!("{flag} needs a value for --rating-stats"))?;
                match flag.as_str() {
                    "--events" => events = Some(PathBuf::from(v)),
                    "--ids" => ids = Some(PathBuf::from(v)),
                    "--replay" => replay = Some(PathBuf::from(v)),
                    "--out-bin" => out_bin = Some(PathBuf::from(v)),
                    "--out-rgs" => out_rgs = Some(PathBuf::from(v)),
                    "--threads" => threads = v.parse().context("--threads")?,
                    other => bail!("unknown flag {other} for --rating-stats"),
                }
            }
            return ratings::run_rating_stats(
                &events.ok_or_else(|| anyhow!("--events required"))?,
                &ids.ok_or_else(|| anyhow!("--ids required"))?,
                replay.as_deref(),
                &out_bin.ok_or_else(|| anyhow!("--out-bin required"))?,
                out_rgs.as_deref(),
                threads,
            );
        }
        Some("--fit-shard") => {
            let mut parquet = None;
            let mut meta = None;
            let mut role = None;
            let mut kind = None;
            let mut slot = None;
            let mut out_json = None;
            let mut out_bin = None;
            let mut probs_bin = None;
            let mut gpu_min_n = 256usize;
            let mut threads = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1);
            let mut gates = true;
            let mut it = raw_args.into_iter().skip(1);
            while let Some(flag) = it.next() {
                let v = it
                    .next()
                    .ok_or_else(|| anyhow!("{flag} needs a value for --fit-shard"))?;
                match flag.as_str() {
                    "--parquet" => parquet = Some(PathBuf::from(v)),
                    "--meta" => meta = Some(PathBuf::from(v)),
                    "--role" => role = Some(v),
                    "--kind" => kind = Some(v),
                    "--slot" => slot = Some(v.parse::<i64>().context("--slot")?),
                    "--out-json" => out_json = Some(PathBuf::from(v)),
                    "--out-bin" => out_bin = Some(PathBuf::from(v)),
                    "--probs-bin" => probs_bin = Some(PathBuf::from(v)),
                    "--gpu-min-n" => gpu_min_n = v.parse::<usize>().context("--gpu-min-n")?,
                    "--threads" => threads = v.parse().context("--threads")?,
                    "--gates" => gates = v != "0" && v != "false",
                    other => bail!("unknown flag {other} for --fit-shard"),
                }
            }
            return c3_fit::run_fit_shard(
                &parquet.ok_or_else(|| anyhow!("--parquet required"))?,
                &meta.ok_or_else(|| anyhow!("--meta required"))?,
                &role.ok_or_else(|| anyhow!("--role required"))?,
                &kind.ok_or_else(|| anyhow!("--kind required"))?,
                slot.ok_or_else(|| anyhow!("--slot required"))?,
                &out_json.ok_or_else(|| anyhow!("--out-json required"))?,
                &out_bin.ok_or_else(|| anyhow!("--out-bin required"))?,
                probs_bin.as_deref(),
                gpu_min_n,
                threads,
                gates,
            );
        }
        _ => {}
    }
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
    let window = 2 * args.threads;
    let mut frames = lake::stream(
        Source {
            path: args.lake.join("frames.parquet"),
            wanted: frames_filter,
        },
        pool.clone(),
        window,
        lake::read_frames,
    )?;
    let mut events = lake::stream(
        Source {
            path: args.lake.join("events.parquet"),
            wanted: Some(wanted.clone()),
        },
        pool.clone(),
        window,
        lake::read_events,
    )?;

    let (tx, writer) = match args.out.clone() {
        Some(path) => {
            let (tx, rx) = sync_channel::<Vec<RecordBatch>>(2);
            let writer = std::thread::spawn(move || -> Result<usize> {
                let mut w = output::Writer::create(&path, None)?;
                for batches in rx {
                    let t = Instant::now();
                    for b in &batches {
                        w.write(b)?;
                    }
                    lake::TIMING[5].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
                }
                w.finish()
            });
            (Some(tx), Some(writer))
        }
        None => (None, None),
    };
    let mut shards = match &args.shards_dir {
        Some(dir) => Some(ShardSet::create(dir, pool.clone(), args.run_id.clone())?),
        None => None,
    };

    // The combined file's batches are cut from whole chunks. Shards allow smaller units.
    let combined = tx.is_some();
    let sharded = shards.is_some();
    let unit_len = if combined {
        args.chunk
    } else {
        args.chunk.div_ceil(8)
    };
    let kits = Arc::new(kits);
    let threads = args.threads;
    let spawn = |inputs: Vec<MatchInput>, ends_chunk: bool| -> Pending {
        let matches = inputs.len();
        let kits = kits.clone();
        let (done, unit) = sync_channel(1);
        pool.spawn(move || {
            let _ = done.send(extract_unit(inputs, &kits, threads, combined, sharded));
        });
        Pending {
            unit,
            matches,
            ends_chunk,
        }
    };
    let mut done = 0usize;
    let mut written = 0usize;
    let mut settle = |matches: usize, ends_chunk: bool, unit: Unit| -> Result<()> {
        written += unit.rows;
        if let Some(tx) = &tx {
            tx.send(unit.batches)
                .map_err(|_| anyhow!("writer stopped"))?;
        }
        if let Some(shards) = &mut shards {
            shards.push(unit.routed)?;
            if ends_chunk {
                shards.end_chunk()?;
            }
        }
        done += matches;
        if done % (args.chunk * 40) < matches {
            eprintln!(
                "[c3] extracted {done} matches, {:.1}s",
                started.elapsed().as_secs_f64()
            );
        }
        Ok(())
    };
    let result = (|| -> Result<()> {
        let last = wanted_matches.len();
        let mut pending: VecDeque<Pending> = VecDeque::new();
        let mut unit: Vec<MatchInput> = Vec::with_capacity(unit_len);
        for (k, m) in wanted_matches.iter().enumerate() {
            let f = frames.take(&m.id, k, &position)?;
            let e = events.take(&m.id, k, &position)?;
            unit.push(MatchInput {
                meta: m.clone(),
                frames: f,
                events: e,
                skills: skills.remove(&m.id).unwrap_or_default(),
                oof: oof
                    .as_mut()
                    .and_then(|o| o.remove(&*m.id))
                    .unwrap_or_default(),
            });
            let ends_chunk = (k + 1) % args.chunk == 0 || k + 1 == last;
            if unit.len() < unit_len && !ends_chunk {
                continue;
            }
            pending.push_back(spawn(std::mem::take(&mut unit), ends_chunk));
            // Settle whatever is ready, and wait only when the window is full.
            while let Some(p) = pending.front() {
                let unit = if pending.len() >= window {
                    p.unit.recv().map_err(|_| anyhow!("extraction stopped"))?
                } else {
                    match p.unit.try_recv() {
                        Ok(unit) => unit,
                        Err(_) => break,
                    }
                };
                settle(p.matches, p.ends_chunk, unit?)?;
                pending.pop_front();
            }
        }
        for p in pending {
            let unit = p.unit.recv().map_err(|_| anyhow!("extraction stopped"))?;
            settle(p.matches, p.ends_chunk, unit?)?;
        }
        frames.take("", last, &position)?;
        events.take("", last, &position)?;
        Ok(())
    })();
    drop(tx);
    if let Some(writer) = writer {
        let rows = writer.join().map_err(|_| anyhow!("writer panicked"))??;
        if result.is_ok() && rows != written {
            bail!("combined file holds {rows} of {written} decisions");
        }
    }
    result?;
    if let Some(shards) = shards {
        shards.finish(written)?;
    }
    let secs: Vec<String> = lake::TIMING
        .iter()
        .map(|t| format!("{:.1}", t.load(Relaxed) as f64 / 1e9))
        .collect();
    eprintln!(
        "[c3] cpu seconds: events parquet {}, frames parquet {}, event decode {}, frame decode {}, extract {}, write {}, arrow {}, shard write {}",
        secs[0], secs[1], secs[2], secs[3], secs[4], secs[5], secs[6], secs[7]
    );
    eprintln!(
        "[c3] wrote {written} decisions from {} matches to {} in {:.1}s",
        wanted_matches.len(),
        args.out.or(args.shards_dir).unwrap_or_default().display(),
        started.elapsed().as_secs_f64()
    );
    Ok(())
}

/// Extracted decisions for consecutive matches, ready to write.
struct Unit {
    rows: usize,
    batches: Vec<RecordBatch>,
    routed: Vec<(Key, Vec<Decision>)>,
}

struct Pending {
    unit: Receiver<Result<Unit>>,
    matches: usize,
    /// Shards may only be encoded at chunk ends, whatever the unit size.
    ends_chunk: bool,
}

fn extract_unit(
    inputs: Vec<MatchInput>,
    kits: &HashMap<Arc<str>, Arc<Kit>>,
    threads: usize,
    combined: bool,
    sharded: bool,
) -> Result<Unit> {
    let mut out = Vec::with_capacity(inputs.len());
    for input in inputs {
        let id = input.meta.id.clone();
        let kit = &kits[&input.meta.patch];
        let t = Instant::now();
        out.push(replay::extract_match(input, kit).with_context(|| format!("match {id}"))?);
        lake::TIMING[4].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
    }
    let rows = out.iter().map(Vec::len).sum();
    let mut batches = Vec::new();
    if combined {
        out = split(out, threads);
        let t = Instant::now();
        for piece in &out {
            batches.push(output::batch(&piece.iter().collect::<Vec<_>>())?);
        }
        lake::TIMING[6].fetch_add(t.elapsed().as_nanos() as u64, Relaxed);
    }
    Ok(Unit {
        rows,
        batches,
        routed: if sharded {
            shards::route(out)
        } else {
            Vec::new()
        },
    })
}
