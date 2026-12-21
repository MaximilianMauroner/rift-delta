//! Review-only refreshes. Timeline replay is local to a single game, but a
//! late arrival can change history in thousands of older games. Retain the
//! inputs to HistoryStream and replay them in the stock (creation, id) order.
mod merge;
mod sources;
mod store;

use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, mpsc};
use std::time::Instant;

use anyhow::{Context, Result, anyhow, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::history::{HistoryRow, HistoryStream, Obs, PlayerIn, causal_ranks};
use crate::soloq::{Catalogs, MatchRow, Parsed, parse_one};
use crate::timeline::{EventRow, FrameRow};
use crate::{BATCH, Counts, out};
use sources::{Dependencies, Source, winners};
use store::{Head, Manifest, Parent, Probes, digest, write_json};

/// Bound descriptors, cold startup work and the amount of metadata per chain.
pub const MAX_PARTITIONS: usize = 64;

#[derive(Serialize, Deserialize)]
struct Fact {
    row: MatchRow,
    players: Vec<PlayerIn>,
    local: Vec<(Option<String>, Obs)>,
}

#[derive(Default)]
struct TimelineBatch {
    frames: Vec<(Arc<str>, FrameRow)>,
    events: Vec<(Arc<str>, EventRow)>,
}

fn timelines(staged: &Path, batches: mpsc::Receiver<TimelineBatch>) -> Result<(usize, usize)> {
    let mut frames = out::writer(&staged.join("frames.parquet"), out::frames_schema())?;
    let mut events = out::writer(&staged.join("events.parquet"), out::events_schema())?;
    let (mut nframes, mut nevents) = (0, 0);
    for batch in batches {
        nframes += batch.frames.len();
        nevents += batch.events.len();
        if !batch.frames.is_empty() {
            frames.write(&out::frames_batch(&batch.frames)?)?;
            frames.flush()?;
        }
        if !batch.events.is_empty() {
            events.write(&out::events_batch(&batch.events)?)?;
            events.flush()?;
        }
    }
    frames.close()?;
    events.close()?;
    Ok((nframes, nevents))
}

fn write_matches(staged: &Path, facts: &[Fact]) -> Result<()> {
    let mut matches = out::writer(&staged.join("matches.parquet"), out::matches_schema())?;
    for chunk in facts.chunks(BATCH) {
        let rows: Vec<_> = chunk.iter().map(|f| f.row.clone()).collect();
        matches.write(&out::matches_batch(&rows)?)?;
        matches.flush()?;
    }
    matches.close()?;
    Ok(())
}

/// Only used to choose an older game whose history really changed. Avoid
/// formatting all 10 players' floats and repeated keys as JSON per game.
/// Destructuring without `..` makes adding a history field a compile error
/// until it is covered here too. The full Parquet file is hashed separately.
fn history_digest(rows: &[HistoryRow], bytes: &mut Vec<u8>) -> String {
    bytes.clear();
    for HistoryRow {
        player_slot,
        puuid,
        counts,
        role_counts,
        recent_games,
        recent_wins,
        session_games,
        skill,
        skill_var,
        residuals,
        last_end_ms,
        pregame_rank_mmr,
        pregame_rank_observed,
        rank_as_of_ms,
    } in rows
    {
        bytes.extend(player_slot.to_le_bytes());
        bytes.extend((puuid.len() as u64).to_le_bytes());
        bytes.extend(puuid.as_bytes());
        for value in
            counts
                .iter()
                .chain(role_counts)
                .chain([recent_games, recent_wins, session_games])
        {
            bytes.extend(value.to_le_bytes());
        }
        for value in [skill, skill_var].into_iter().chain(residuals) {
            bytes.extend(value.to_le_bytes());
        }
        for value in [last_end_ms, rank_as_of_ms] {
            bytes.push(u8::from(value.is_some()));
            bytes.extend(value.unwrap_or_default().to_le_bytes());
        }
        bytes.push(u8::from(pregame_rank_mmr.is_some()));
        bytes.extend(pregame_rank_mmr.unwrap_or_default().to_le_bytes());
        bytes.push(u8::from(*pregame_rank_observed));
    }
    digest(bytes)
}

fn chronology(
    staged: &Path,
    facts: &[Fact],
    ranks: &HashMap<String, Vec<Obs>>,
    old: &BTreeMap<String, String>,
) -> Result<Probes> {
    let mut history = out::writer(&staged.join("history.parquet"), out::history_schema())?;
    let mut stream = HistoryStream::new();
    let mut hashes = BTreeMap::new();
    let mut buffer = Vec::with_capacity(2048);
    let mut probes = Probes {
        new: None,
        changed: None,
    };
    for chunk in facts.chunks(BATCH) {
        let mut hist = Vec::with_capacity(chunk.len() * 10);
        for Fact {
            row,
            players,
            local,
        } in chunk
        {
            let ids = &row.puuids;
            let records = local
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
            let h = stream.observe(
                &row.match_id,
                row.creation_ms,
                row.end_ms,
                players,
                &observations,
            )?;
            ensure!(h.len() == 10, "incomplete review history");
            let hash = history_digest(&h, &mut buffer);
            if row.has_timeline {
                match old.get(&row.match_id) {
                    None => probes.new = Some(row.match_id.clone()),
                    Some(prior) if prior != &hash && probes.changed.is_none() => {
                        probes.changed = Some(row.match_id.clone());
                    }
                    _ => {}
                }
            }
            ensure!(
                hashes.insert(row.match_id.clone(), hash).is_none(),
                "duplicate history fact"
            );
            let mid: Arc<str> = Arc::from(row.match_id.as_str());
            hist.extend(h.into_iter().map(|item| (mid.clone(), item)));
        }
        history.write(&out::history_batch(&hist)?)?;
        history.flush()?;
    }
    history.close()?;
    write_json(&staged.join("history-hashes.json"), &hashes)?;
    Ok(probes)
}

fn prior(root: &Path, id: Option<&str>) -> Option<Parent> {
    let id = id?;
    match store::load(root, id) {
        Ok(parent) => Some(parent),
        Err(error) => {
            eprintln!(
                "[review] parent failed verification, rebuilding from retained archives: {error:#}"
            );
            None
        }
    }
}

fn collect_facts(
    data: &Path,
    jobs: &[&Source],
    incoming: &mut sources::Speculation,
    catalogs: &Catalogs,
    pool: &rayon::ThreadPool,
    tx: mpsc::SyncSender<TimelineBatch>,
) -> Result<Vec<Fact>> {
    let mut facts = Vec::with_capacity(jobs.len());
    for chunk in jobs.chunks(BATCH) {
        let mut batch = TimelineBatch::default();
        let todo: Vec<_> = chunk
            .iter()
            .map(|source| {
                let parsed = incoming
                    .games
                    .remove(&source.envelope_sha256)
                    .flatten()
                    .map(|(_, game)| game);
                (*source, parsed)
            })
            .collect();
        let games = pool.install(|| {
            todo.into_par_iter()
                .map(|(source, parsed)| {
                    let game = match parsed {
                        Some(parsed) => parsed,
                        None => parse_one(&data.join(&source.path), catalogs)?,
                    };
                    let (id, creation, _) = source.hit.as_ref().context("missing index entry")?;
                    ensure!(
                        *id == game.row.match_id && *creation == game.row.creation_ms,
                        "source changed during parsing"
                    );
                    Ok(game)
                })
                .collect::<Result<Vec<_>>>()
        })?;
        for Parsed {
            row,
            players,
            local,
            frames,
            events,
        } in games
        {
            let mid: Arc<str> = Arc::from(row.match_id.as_str());
            batch
                .frames
                .extend(frames.into_iter().map(|f| (mid.clone(), f)));
            batch
                .events
                .extend(events.into_iter().map(|e| (mid.clone(), e)));
            facts.push(Fact {
                row,
                players,
                local,
            });
        }
        tx.send(batch)
            .map_err(|_| anyhow!("timeline writer stopped"))?;
    }
    Ok(facts)
}

/// Read at most one bounded stream, then reconcile the complete durable input
/// tree. The producer's zero terminator is sent only after its checkpoint.
pub fn refresh(
    data: &Path,
    root: &Path,
    workers: usize,
    compact: bool,
    max_partitions: usize,
    input: Option<impl Read>,
) -> Result<Head> {
    let start = Instant::now();
    ensure!(
        (1..=MAX_PARTITIONS).contains(&max_partitions),
        "--max-partitions must be in 1..={MAX_PARTITIONS}"
    );
    ensure!(data.is_dir(), "missing review data directory");
    store::prepare(root)?;
    let parser = Dependencies::parser(data)?;
    let catalogs = Catalogs::new(data.join("raw/ddragon"));
    let initial = store::head(root)?;
    // The intake pipe can stay open for minutes while the provider is paced.
    // Avoid holding the publication lock or blocking another region's batch.
    let (mut incoming, mut parent) = std::thread::scope(|scope| -> Result<_> {
        let existing = scope.spawn(|| prior(root, initial.as_deref()));
        let parsed = match input {
            Some(pipe) => sources::receive(pipe, &catalogs)?,
            None => sources::Speculation::default(),
        };
        Ok((
            parsed,
            existing
                .join()
                .map_err(|_| anyhow!("parent verification failed"))?,
        ))
    })?;
    let _writer = store::lock(root)?;
    let current = store::head(root)?;
    if current != initial
        || parent
            .as_ref()
            .is_some_and(|p| !store::unchanged(&p.verified))
    {
        parent = prior(root, current.as_deref());
    }
    // Lobby ranks can arrive while a collector fills the stream. Freeze
    // their version only after the collector has checkpointed the batch.
    let mut dependencies = Dependencies::parser(data)?;
    let rank_inputs = sources::rank_inventory(data)?;
    ensure!(
        parser.compatible(&dependencies),
        "parser inputs changed during intake"
    );
    let intake = start.elapsed();
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers.max(1))
        .build()?;
    let inputs = sources::inventory(data)?;
    let reusable = parent
        .as_ref()
        .filter(|p| dependencies.compatible(&p.manifest.dependencies));
    let known = reusable.map_or(&[][..], |p| p.sources.as_slice());
    let sources = pool.install(|| sources::reconcile(data, &inputs, known, &incoming))?;
    if !compact
        && let Some(p) = reusable
        && p.manifest.partitions.len() <= max_partitions
        && p.sources == sources
        && p.manifest.dependencies.same_ranks(&rank_inputs)
    {
        ensure!(
            p.manifest.dependencies.unchanged(data)?
                && inputs == sources::inventory(data)?
                && store::unchanged(&p.verified),
            "inputs changed during reconciliation"
        );
        return Ok(Head {
            version: 1,
            generation: p.generation.clone(),
        });
    }

    let chosen = winners(&sources);
    ensure!(
        !chosen.is_empty(),
        "refusing to publish an empty review lake"
    );
    // Even when the parser or catalog changes, loss of a retained archive
    // must not masquerade as an eligibility change. On a damaged partition,
    // check the independently authenticated source list before rebuilding.
    let recovered;
    let previous = match (&parent, &current) {
        (Some(p), _) => p.sources.as_slice(),
        (None, Some(id)) => {
            recovered = store::coverage(root, id).context("cannot verify prior review coverage")?;
            &recovered
        }
        _ => &[],
    };
    let prior_winners = winners(previous);
    // Validate the most recently received new game where possible. If a
    // client is waiting on this arrival, it can reuse the very same review.
    // Never use a duplicate, a losing archive or an ineligible game as a probe.
    let latest = incoming.arrival_order.iter().rev().find_map(|key| {
        let ((id, _, _), _) = incoming.games.get(key)?.as_ref()?;
        (!prior_winners.contains_key(id.as_str())
            && chosen.get(id.as_str())?.envelope_sha256 == *key)
            .then(|| id.clone())
    });
    let excluded: std::collections::HashSet<_> = sources
        .iter()
        .filter(|s| s.hit.is_none())
        .map(|s| &s.envelope_sha256)
        .collect();
    ensure!(
        prior_winners
            .iter()
            .all(|(id, source)| chosen.contains_key(id)
                || (reusable.is_none() && excluded.contains(&source.envelope_sha256))),
        "previously eligible games are missing from the retained data"
    );
    let extend = !compact
        && reusable.is_some()
        && prior_winners.iter().all(|(id, old)| {
            chosen
                .get(id)
                .is_some_and(|new| old.envelope_sha256 == new.envelope_sha256)
        });
    let mut jobs: Vec<_> = chosen
        .iter()
        .filter(|(id, _)| !extend || !prior_winners.contains_key(**id))
        .map(|(_, &source)| source)
        .collect();
    jobs.sort_unstable_by(|a, b| {
        let (a_id, a_time, _) = a.hit.as_ref().unwrap();
        let (b_id, b_time, _) = b.hit.as_ref().unwrap();
        (a_time, a_id).cmp(&(b_time, b_id))
    });
    let latest_ms = chosen
        .values()
        .filter_map(|s| s.hit.as_ref().map(|(_, creation, _)| *creation))
        .max()
        .context("missing latest review game")?;
    let ranks = pool.install(|| {
        dependencies.load_ranks(
            data,
            rank_inputs,
            reusable
                .filter(|_| !compact)
                .map(|p| &p.manifest.dependencies),
            latest_ms,
        )
    })?;
    let mut partitions = Vec::new();
    let mut counts = Counts::default();
    let mut facts = Vec::new();
    let mut old = BTreeMap::new();
    let mut verified = Vec::new();
    if let Some(p) = parent {
        old = p.history;
        if extend {
            verified = p.verified;
            facts = p.facts;
            counts = p.manifest.counts;
            partitions = p.manifest.partitions;
            *partitions.last_mut().unwrap() = p.generation;
        }
    }
    partitions.push("self".into());
    let merge = partitions.len() > max_partitions;
    let temp = tempfile::Builder::new()
        .prefix(".staging-")
        .tempdir_in(root.join("generations"))?;
    let staged = temp.path();
    let indexed = start.elapsed();
    let (frames, events, mut probes) = std::thread::scope(|scope| -> Result<_> {
        let (tx, rx) = mpsc::sync_channel(1);
        let writer = scope.spawn(move || timelines(staged, rx));
        let new = collect_facts(data, &jobs, &mut incoming, &catalogs, &pool, tx)?;
        if !merge {
            write_json(&staged.join("facts.json"), &new)?;
        }
        facts.extend(new);
        ensure!(facts.len() == chosen.len(), "review fact coverage mismatch");
        facts.sort_unstable_by(|a, b| {
            (a.row.creation_ms, &a.row.match_id).cmp(&(b.row.creation_ms, &b.row.match_id))
        });
        // History depends on every earlier game. Its single, ordered pass can
        // run alongside independent match and inventory writes in the same pool.
        let (probes, tables) = pool.install(|| {
            rayon::join(
                || chronology(staged, &facts, &ranks, &old),
                || {
                    if merge {
                        write_json(&staged.join("facts.json"), &facts)?;
                    }
                    write_json(&staged.join("sources.json"), &sources)?;
                    write_matches(staged, &facts)
                },
            )
        });
        tables?;
        let (frames, events) = writer
            .join()
            .map_err(|_| anyhow!("timeline writer failed"))??;
        Ok((frames, events, probes?))
    })?;
    counts.matches = facts.len();
    counts.history = counts.matches * 10;
    counts.frames += frames;
    counts.events += events;
    if merge {
        pool.install(|| {
            [
                ("frames.parquet", counts.frames),
                ("events.parquet", counts.events),
            ]
            .into_par_iter()
            .try_for_each(|(name, rows)| merge::concatenate(root, staged, &partitions, name, rows))
        })?;
        partitions = vec!["self".into()];
    }
    if latest.is_some() {
        probes.new = latest;
    } else if probes.new.is_none() && (!extend || frames == 0) {
        probes.new = facts
            .iter()
            .rev()
            .find(|f| f.row.has_timeline)
            .map(|f| f.row.match_id.clone());
    }
    let written = start.elapsed();
    let manifest = Manifest {
        version: 1,
        parent: current,
        partitions,
        counts,
        probes,
        dependencies,
        files: BTreeMap::new(),
        stamps: BTreeMap::new(),
    };
    let head = pool.install(|| {
        store::publish(root, temp, manifest, |dependencies| {
            ensure!(
                dependencies.unchanged(data)?
                    && inputs == sources::inventory(data)?
                    && store::unchanged(&verified),
                "review inputs changed during build"
            );
            Ok(())
        })
    })?;
    eprintln!(
        "[review] {} matches ({} parsed), intake {:.3}s index {:.3}s write {:.3}s publish {:.3}s",
        counts.matches,
        jobs.len(),
        intake.as_secs_f64(),
        (indexed - intake).as_secs_f64(),
        (written - indexed).as_secs_f64(),
        (start.elapsed() - written).as_secs_f64()
    );
    Ok(head)
}
