//! Immutable review output and atomic publication to the builder's head.
//! The serving process keeps its own validated pointer.
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use tempfile::{NamedTempFile, TempDir};

use super::Fact;
use super::sources::{Dependencies, Source, Stamp};
use crate::Counts;
pub(super) use crate::checksum::sha256_hex as digest;
use crate::checksum::sha256_reader;

const FILES: [&str; 7] = [
    "matches.parquet",
    "history.parquet",
    "frames.parquet",
    "events.parquet",
    "facts.json",
    "sources.json",
    "history-hashes.json",
];

fn valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn hash_file(path: &Path) -> Result<String> {
    Ok(sha256_reader(File::open(path)?)?)
}

#[derive(Serialize, Deserialize)]
pub(super) struct Probes {
    pub new: Option<String>,
    pub changed: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Manifest {
    pub version: u8,
    pub parent: Option<String>,
    pub partitions: Vec<String>,
    pub counts: Counts,
    pub probes: Probes,
    pub dependencies: Dependencies,
    pub files: BTreeMap<String, String>,
    /// Local change detectors recorded in the same pass as the digests. A
    /// moved or modified file always takes the full verification path.
    #[serde(default)]
    pub stamps: BTreeMap<String, Stamp>,
}

#[derive(Serialize, Deserialize)]
pub struct Head {
    pub version: u8,
    pub generation: String,
}

pub(super) struct Parent {
    pub generation: String,
    pub manifest: Manifest,
    pub facts: Vec<Fact>,
    pub sources: Vec<Source>,
    pub history: BTreeMap<String, String>,
    pub verified: Vec<(PathBuf, Stamp)>,
}

pub(super) fn unchanged(verified: &[(PathBuf, Stamp)]) -> bool {
    verified.iter().all(|(path, stamp)| {
        regular(path).is_ok() && Stamp::read(path).is_ok_and(|current| current == *stamp)
    })
}

fn regular(path: &Path) -> Result<()> {
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "not a regular review file"
    );
    Ok(())
}

pub(super) fn head(root: &Path) -> Result<Option<String>> {
    let path = root.join("head.json");
    match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => ensure!(result?.is_file(), "invalid head.json"),
    }
    let head: Head = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(
        head.version == 1 && valid(&head.generation),
        "invalid review head"
    );
    Ok(Some(head.generation))
}

fn manifest(root: &Path, id: &str) -> Result<Manifest> {
    ensure!(valid(id), "invalid generation id");
    let dir = root.join("generations").join(id);
    ensure!(
        !dir.join("oof_c2.parquet").try_exists()?,
        "unexpected out-of-fold predictions"
    );
    ensure!(
        fs::symlink_metadata(&dir)?.is_dir(),
        "invalid generation directory"
    );
    let path = dir.join("manifest.json");
    regular(&path)?;
    let bytes = fs::read(&path)?;
    ensure!(digest(&bytes) == id, "generation manifest digest mismatch");
    let m: Manifest = serde_json::from_slice(&bytes)?;
    ensure!(
        m.version == 1 && m.partitions.last().is_some_and(|p| p == "self"),
        "invalid review manifest"
    );
    ensure!(
        m.files.len() == FILES.len() && FILES.iter().all(|&f| m.files.contains_key(f)),
        "invalid review file list"
    );
    ensure!(
        m.partitions.len() == 1 || m.parent.as_ref() == m.partitions.iter().rev().nth(1),
        "invalid parent"
    );
    Ok(m)
}

pub(super) fn load(root: &Path, id: &str) -> Result<Parent> {
    let m = manifest(root, id)?;
    let mut facts = Vec::new();
    let mut seen = HashSet::new();
    let mut previous = Vec::new();
    let mut verified = Vec::new();
    for part in &m.partitions {
        let part = if part == "self" { id } else { part };
        ensure!(seen.insert(part), "duplicate timeline partition");
        let p = manifest(root, part)?;
        ensure!(
            p.partitions[..p.partitions.len() - 1] == previous
                && p.dependencies.compatible(&m.dependencies),
            "incompatible timeline partition"
        );
        previous.push(part.to_string());
        let dir = root.join("generations").join(part);
        let descriptor = dir.join("manifest.json");
        verified.push((descriptor.clone(), Stamp::read(&descriptor)?));
        for name in FILES {
            if part != id && !matches!(name, "frames.parquet" | "events.parquet" | "facts.json") {
                continue;
            }
            let path = dir.join(name);
            regular(&path)?;
            let stamp = Stamp::read(&path)?;
            // The builder only references old Parquet. The serving reader
            // independently hashes all bytes when opening a partition, even
            // if the producer's local change detector still matches.
            if !cfg!(unix) || !name.ends_with(".parquet") || p.stamps.get(name) != Some(&stamp) {
                ensure!(
                    hash_file(&path)? == p.files[name],
                    "invalid generation file {name}"
                );
            }
            verified.push((path, stamp));
        }
        let group: Vec<Fact> = serde_json::from_slice(&fs::read(dir.join("facts.json"))?)?;
        facts.extend(group);
    }
    let dir = root.join("generations").join(id);
    let history: BTreeMap<String, String> =
        serde_json::from_slice(&fs::read(dir.join("history-hashes.json"))?)?;
    let sources = serde_json::from_slice(&fs::read(dir.join("sources.json"))?)?;
    ensure!(
        facts.len() == m.counts.matches && history.len() == facts.len(),
        "incomplete review facts"
    );
    Ok(Parent {
        generation: id.to_string(),
        manifest: m,
        facts,
        sources,
        history,
        verified,
    })
}

/// When a partition is damaged we can still rebuild from archives, but only
/// after establishing what coverage the last generation had independently.
pub(super) fn coverage(root: &Path, id: &str) -> Result<Vec<Source>> {
    let m = manifest(root, id)?;
    let path = root.join("generations").join(id).join("sources.json");
    regular(&path)?;
    let raw = fs::read(&path)?;
    ensure!(
        digest(&raw) == m.files["sources.json"],
        "invalid previous source inventory"
    );
    Ok(serde_json::from_slice(&raw)?)
}

pub(super) fn prepare(root: &Path) -> Result<()> {
    fs::create_dir_all(root.join("generations"))?;
    for dir in [root.to_path_buf(), root.join("generations")] {
        ensure!(
            fs::symlink_metadata(&dir)?.is_dir(),
            "invalid review store directory"
        );
        ensure!(
            !dir.join("oof_c2.parquet").try_exists()?,
            "incremental review cannot reuse out-of-fold predictions"
        );
    }
    Ok(())
}

pub(super) fn lock(root: &Path) -> Result<File> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join(".builder.lock"))?;
    #[cfg(unix)]
    rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
        .context("another review build is active")?;
    #[cfg(not(unix))]
    anyhow::bail!("incremental publication requires Unix file locking");
    Ok(file)
}

pub(super) fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut writer = BufWriter::with_capacity(256 * 1024, File::create_new(path)?);
    serde_json::to_writer(&mut writer, value)?;
    writer.flush()?;
    Ok(())
}

fn seal(staged: &Path, m: &mut Manifest) -> Result<()> {
    let sealed: Vec<_> = FILES
        .into_par_iter()
        .map(|file| -> Result<_> {
            let path = staged.join(file);
            let stamp = Stamp::read(&path)?;
            let hash = hash_file(&path)?;
            ensure!(
                Stamp::read(&path)? == stamp,
                "staged file changed during hashing"
            );
            Ok((file.to_owned(), hash, stamp))
        })
        .collect::<Result<_>>()?;
    for (name, hash, stamp) in sealed {
        m.files.insert(name.clone(), hash);
        m.stamps.insert(name, stamp);
    }
    Ok(())
}

/// Prepare the pointer and descriptor before the durability barrier so the
/// bounded pool can flush all independent files together. Never expose a head
/// until its complete generation and the directory entry are durable.
pub(super) fn publish(
    root: &Path,
    temp: TempDir,
    mut m: Manifest,
    check_inputs: impl FnOnce(&Dependencies) -> Result<()>,
) -> Result<Head> {
    let staged = temp.path();
    seal(staged, &mut m)?;
    let bytes = serde_json::to_vec(&m)?;
    let head = Head {
        version: 1,
        generation: digest(&bytes),
    };
    let mut pointer = NamedTempFile::new_in(root)?;
    serde_json::to_writer(&mut pointer, &head)?;
    let mut file = File::create_new(staged.join("manifest.json"))?;
    file.write_all(&bytes)?;
    let files = FILES
        .into_iter()
        .map(|name| File::open(staged.join(name)))
        .collect::<std::io::Result<Vec<_>>>()?;
    files
        .par_iter()
        .chain([&file, pointer.as_file()])
        .try_for_each(File::sync_all)?;
    File::open(staged)?.sync_all()?;
    check_inputs(&m.dependencies)?;
    ensure!(
        m.stamps.len() == FILES.len()
            && m.stamps
                .iter()
                .all(|(name, stamp)| Stamp::read(&staged.join(name)).is_ok_and(|s| s == *stamp)),
        "staged review file changed before publication"
    );
    let generations = root.join("generations");
    let final_dir = generations.join(&head.generation);
    if final_dir.try_exists()? {
        // The last run may have crashed after renaming the directory.
        load(root, &head.generation).context("invalid existing generation")?;
    } else {
        fs::rename(staged, final_dir)?;
        let _ = temp.keep();
        File::open(generations)?.sync_all()?;
    }
    pointer.persist(root.join("head.json"))?;
    File::open(root)?.sync_all()?;
    Ok(head)
}
