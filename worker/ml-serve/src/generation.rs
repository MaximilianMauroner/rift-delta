//! Incremental review generations under `RIFT_REVIEW_ROOT`.
//!
//! A generation is the immutable directory `ROOT/generations/<digest>/` whose `manifest.json`
//! hashes to `<digest>`. It carries complete `matches.parquet` and `history.parquet` plus only its
//! own timeline partition (`frames.parquet`, `events.parquet`). `partitions` names the older
//! generations whose timeline partitions complete the set, oldest first, ending with `"self"`.
//!
//! Every file the reader uses is opened without following symbolic links, hashed through the
//! open descriptor and then pinned: later reads go through that descriptor and fail closed when
//! its inode metadata changes. Verified timeline partitions are shared between snapshots, so a hot
//! swap hashes and indexes only the new generation's files.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use anyhow::{Context, Result, anyhow, bail, ensure};
use rift_ml_lake::checksum::Sha256;
pub use rift_ml_lake::checksum::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::lake::{MatchIndex, Timeline};

/// The four tables the reader uses; each must be listed under `files`.
pub const TABLE_FILES: [&str; 4] = [
    "matches.parquet",
    "frames.parquet",
    "events.parquet",
    "history.parquet",
];
/// Out-of-fold probabilities: not permitted in the incremental format.
pub const OOF_FILE: &str = "oof_c2.parquet";
const MANIFEST_FILE: &str = "manifest.json";
const MANIFEST_LIMIT: u64 = 16 << 20;
const SELF: &str = "self";

/// 64 lowercase hexadecimal characters.
pub fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A plain file name inside one directory: no separators, traversal or control characters.
pub fn is_simple_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|c| c == '/' || c == '\\' || c.is_control())
}

/// Identity and change detector of one inode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

impl Stamp {
    #[cfg(unix)]
    fn of(meta: &Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Stamp {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime: (meta.mtime(), meta.mtime_nsec()),
            ctime: (meta.ctime(), meta.ctime_nsec()),
        }
    }

    #[cfg(not(unix))]
    fn of(meta: &Metadata) -> Self {
        let nanos = |t: std::io::Result<std::time::SystemTime>| {
            t.ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| (d.as_secs() as i64, i64::from(d.subsec_nanos())))
                .unwrap_or((0, 0))
        };
        Stamp {
            dev: 0,
            ino: 0,
            len: meta.len(),
            mtime: nanos(meta.modified()),
            ctime: nanos(meta.created()),
        }
    }

    fn same_inode(&self, other: &Stamp) -> bool {
        self.dev == other.dev && self.ino == other.ino
    }
}

fn lstat_dir(path: &Path) -> Result<()> {
    let meta = std::fs::symlink_metadata(path).with_context(|| format!("{}", path.display()))?;
    ensure!(
        !meta.file_type().is_symlink(),
        "{} is a symbolic link",
        path.display()
    );
    ensure!(meta.is_dir(), "{} is not a directory", path.display());
    Ok(())
}

fn lstat_file(path: &Path) -> Result<Metadata> {
    let meta = std::fs::symlink_metadata(path).with_context(|| format!("{}", path.display()))?;
    ensure!(
        !meta.file_type().is_symlink(),
        "{} is a symbolic link",
        path.display()
    );
    ensure!(meta.is_file(), "{} is not a regular file", path.display());
    Ok(meta)
}

/// Open a regular file that was not a symbolic link when looked up, and confirm the descriptor
/// refers to that same inode.
fn open_regular(path: &Path) -> Result<(File, Stamp)> {
    let before = Stamp::of(&lstat_file(path)?);
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let meta = file.metadata()?;
    let stamp = Stamp::of(&meta);
    ensure!(
        meta.is_file() && before.same_inode(&stamp),
        "{} changed while it was opened",
        path.display()
    );
    Ok((file, stamp))
}

#[cfg(unix)]
fn read_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(file, buf, offset)
}

#[cfg(windows)]
fn read_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(file, buf, offset)
}

fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        match read_at(file, buf, offset) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "pinned file ended early",
                ));
            }
            Ok(n) => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// A verified file held open. Reads use positional I/O on the pinned descriptor, so concurrent
/// requests never share a file offset and a renamed or replaced path cannot redirect them.
pub struct Pinned {
    path: PathBuf,
    file: File,
    len: u64,
    stamp: Stamp,
    blocks: Option<CheckedBlocks>,
}

// For fixed, indexed releases, authenticate just the pages a request reads.
// The trusted receipt covers every block digest. The local stamp is only an
// early change detector, never the source of the expected content.
const BLOCK: usize = 256 << 10;
/// Blocks one worker claims at a time. Claims go out in file order, so a cold
/// file is still read almost sequentially.
const CLAIM: u64 = 16;

/// The length and every block's digest, in order, identify the whole content.
#[derive(Serialize, Deserialize)]
pub(crate) struct FileProof {
    stamp: Stamp,
    blocks: Vec<String>,
}

/// A file opened for hashing. Its stamp predates every later read of the path,
/// so the final stamp check covers those reads too.
pub(crate) struct Unproven {
    path: PathBuf,
    file: File,
    stamp: Stamp,
}

impl Unproven {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let (file, stamp) = open_regular(path)?;
        Ok(Self {
            path: path.to_path_buf(),
            file,
            stamp,
        })
    }
}

struct CheckedBlocks {
    hashes: Vec<String>,
    cache: Mutex<crate::lru::Lru<usize, Arc<[u8]>>>,
}

impl FileProof {
    /// Hash the blocks of all `files` on up to `workers` threads. The files share one
    /// queue, so a single large file does not end up on a single thread.
    pub(crate) fn capture<const N: usize>(
        files: [Unproven; N],
        workers: usize,
    ) -> Result<[Self; N]> {
        let claims: Vec<(usize, u64)> = files
            .iter()
            .enumerate()
            .flat_map(|(i, f)| {
                (0..f.stamp.len.div_ceil(BLOCK as u64))
                    .step_by(CLAIM as usize)
                    .map(move |first| (i, first))
            })
            .collect();
        let next = AtomicUsize::new(0);
        let work = || -> Result<Vec<(usize, Vec<String>)>> {
            let mut done = Vec::new();
            let mut buf = vec![0; BLOCK];
            loop {
                let claim = next.fetch_add(1, Ordering::Relaxed);
                let Some(&(i, first)) = claims.get(claim) else {
                    return Ok(done);
                };
                let Unproven { path, file, stamp } = &files[i];
                let end = ((first + CLAIM) * BLOCK as u64).min(stamp.len);
                let mut hashes = Vec::with_capacity(CLAIM as usize);
                let mut at = first * BLOCK as u64;
                while at < end {
                    let n = (end - at).min(BLOCK as u64) as usize;
                    if let Err(e) = read_exact_at(file, &mut buf[..n], at) {
                        // Leave nothing for the other workers.
                        next.store(claims.len(), Ordering::Relaxed);
                        return Err(e).with_context(|| format!("read {}", path.display()));
                    }
                    hashes.push(sha256_hex(&buf[..n]));
                    at += n as u64;
                }
                done.push((claim, hashes));
            }
        };
        let mut parts = std::thread::scope(|s| {
            let handles: Vec<_> = (0..workers.clamp(1, claims.len().max(1)))
                .map(|_| s.spawn(work))
                .collect();
            let mut parts = Vec::with_capacity(claims.len());
            for handle in handles {
                parts.extend(
                    handle
                        .join()
                        .map_err(|_| anyhow!("hash thread panicked"))??,
                );
            }
            Ok::<_, anyhow::Error>(parts)
        })?;
        parts.sort_unstable_by_key(|(claim, _)| *claim);
        let mut blocks = [const { Vec::new() }; N];
        for (claim, hashes) in parts {
            blocks[claims[claim].0].extend(hashes);
        }
        for f in &files {
            ensure!(
                Stamp::of(&f.file.metadata()?) == f.stamp
                    && Stamp::of(&lstat_file(&f.path)?) == f.stamp,
                "review source changed during hashing"
            );
        }
        let mut blocks = blocks.into_iter();
        Ok(files.map(|f| Self {
            stamp: f.stamp,
            blocks: blocks.next().expect("one block list per file"),
        }))
    }

    pub(crate) fn pin(self, path: &Path) -> Result<Arc<Pinned>> {
        let (file, stamp) = open_regular(path)?;
        ensure!(
            stamp == self.stamp,
            "indexed source has changed: {}",
            path.display()
        );
        ensure!(
            self.blocks.len() as u64 == stamp.len.div_ceil(BLOCK as u64)
                && self.blocks.iter().all(|s| is_digest(s)),
            "incomplete review block table"
        );
        Ok(Arc::new(Pinned {
            path: path.to_path_buf(),
            file,
            len: stamp.len,
            stamp,
            blocks: Some(CheckedBlocks {
                hashes: self.blocks,
                cache: Mutex::new(crate::lru::Lru::new(16)),
            }),
        }))
    }
}

impl std::fmt::Debug for Pinned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pinned")
            .field("path", &self.path)
            .field("len", &self.len)
            .finish()
    }
}

impl Pinned {
    /// Open `path` without following symbolic links, hash it through the descriptor and require
    /// `sha256` (and `size`, when given).
    pub fn open(path: &Path, sha256: &str, size: Option<u64>) -> Result<Arc<Pinned>> {
        let (file, stamp) = open_regular(path)?;
        if let Some(size) = size {
            ensure!(
                stamp.len == size,
                "{} has {} bytes, the manifest lists {size}",
                path.display(),
                stamp.len
            );
        }
        let mut hasher = Sha256::default();
        let mut buf = vec![0u8; 1 << 20];
        let mut offset = 0u64;
        while offset < stamp.len {
            let n = (stamp.len - offset).min(buf.len() as u64) as usize;
            read_exact_at(&file, &mut buf[..n], offset)
                .with_context(|| format!("read {}", path.display()))?;
            hasher.update(&buf[..n]);
            offset += n as u64;
        }
        let after = Stamp::of(&file.metadata()?);
        ensure!(
            after == stamp,
            "{} changed while it was verified",
            path.display()
        );
        let digest = hasher.finish_hex();
        ensure!(
            digest == sha256,
            "{} sha256 {digest} does not match the manifest",
            path.display()
        );
        Ok(Arc::new(Pinned {
            path: path.to_path_buf(),
            file,
            len: stamp.len,
            stamp,
            blocks: None,
        }))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Fail closed when the pinned inode was written, truncated or touched since verification.
    pub fn check(&self) -> Result<()> {
        let now = Stamp::of(&self.file.metadata()?);
        ensure!(
            now == self.stamp,
            "{} changed after verification",
            self.path.display()
        );
        Ok(())
    }

    /// Unchanged and still the file at its original path, so another snapshot may reuse it.
    pub fn still_linked(&self) -> bool {
        self.check().is_ok()
            && std::fs::symlink_metadata(&self.path)
                .is_ok_and(|m| !m.file_type().is_symlink() && Stamp::of(&m) == self.stamp)
    }

    pub fn read_exact_at(&self, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
        let end = offset.checked_add(buf.len() as u64);
        if end.is_none_or(|end| end > self.len) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "read past the verified length",
            ));
        }
        let Some(blocks) = &self.blocks else {
            return read_exact_at(&self.file, buf, offset);
        };
        let mut rest = buf;
        let mut pos = offset;
        while !rest.is_empty() {
            let index = (pos / BLOCK as u64) as usize;
            let start = (pos % BLOCK as u64) as usize;
            let hit = blocks.cache.lock().unwrap().get(&index);
            let block = if let Some(hit) = hit {
                hit
            } else {
                let at = pos - start as u64;
                let mut bytes = vec![0; (self.len - at).min(BLOCK as u64) as usize];
                read_exact_at(&self.file, &mut bytes, at)?;
                if sha256_hex(&bytes) != blocks.hashes[index] {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "indexed review block digest mismatch",
                    ));
                }
                let bytes: Arc<[u8]> = bytes.into();
                blocks.cache.lock().unwrap().put(index, bytes.clone());
                bytes
            };
            let n = rest.len().min(block.len() - start);
            rest[..n].copy_from_slice(&block[start..start + n]);
            pos += n as u64;
            rest = &mut rest[n..];
        }
        Ok(())
    }
}

/// `parquet` input over a pinned file.
#[derive(Clone)]
pub struct PinnedReader(pub Arc<Pinned>);

/// Sequential reader with its own position over a pinned file.
pub struct PinnedRead {
    pinned: Arc<Pinned>,
    position: u64,
}

impl Read for PinnedRead {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let remaining = self.pinned.len.saturating_sub(self.position);
        let n = (buf.len() as u64).min(remaining) as usize;
        if n == 0 {
            return Ok(0);
        }
        self.pinned.read_exact_at(&mut buf[..n], self.position)?;
        self.position += n as u64;
        Ok(n)
    }
}

impl parquet::file::reader::Length for PinnedReader {
    fn len(&self) -> u64 {
        self.0.len
    }
}

impl parquet::file::reader::ChunkReader for PinnedReader {
    type T = PinnedRead;

    fn get_read(&self, start: u64) -> parquet::errors::Result<PinnedRead> {
        Ok(PinnedRead {
            pinned: self.0.clone(),
            position: start,
        })
    }

    fn get_bytes(&self, start: u64, length: usize) -> parquet::errors::Result<axum::body::Bytes> {
        let mut buf = vec![0u8; length];
        self.0.read_exact_at(&mut buf, start)?;
        Ok(axum::body::Bytes::from(buf))
    }
}

/// Manifest row counts, for all partitions combined.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counts {
    pub matches: u64,
    pub frames: u64,
    pub events: u64,
    pub history: u64,
}

/// A parsed, digest-verified `manifest.json`.
#[derive(Debug, Clone)]
pub struct Manifest {
    pub digest: String,
    pub parent: Option<String>,
    /// Older partition digests, oldest first, without the trailing `"self"`.
    pub partitions: Vec<String>,
    pub files: BTreeMap<String, String>,
    /// Optional `sizes` (byte length per listed file).
    pub sizes: HashMap<String, u64>,
    pub probe_new: Option<String>,
    pub probe_changed: Option<String>,
    pub counts: Counts,
}

fn match_id(value: &Value, field: &str) -> Result<Option<String>> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) if !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control) => {
            Ok(Some(s.clone()))
        }
        _ => bail!("{field} must be null or a match id"),
    }
}

/// Parse `bytes` as the manifest of generation `digest`. The bytes must hash to `digest`.
pub fn parse_manifest(digest: &str, bytes: &[u8]) -> Result<Manifest> {
    ensure!(
        is_digest(digest),
        "generation must be 64 lowercase hex characters"
    );
    ensure!(
        sha256_hex(bytes) == digest,
        "manifest of {digest} does not hash to its digest"
    );
    let value: Value = serde_json::from_slice(bytes).context("manifest.json")?;
    let root = value.as_object().context("manifest must be an object")?;
    ensure!(
        root.get("version").and_then(Value::as_u64) == Some(1)
            && root.get("version").is_some_and(Value::is_u64),
        "manifest version must be 1"
    );
    let parent = match root.get("parent") {
        Some(Value::Null) => None,
        Some(Value::String(p)) if is_digest(p) && p != digest => Some(p.clone()),
        _ => bail!("parent must be null or another generation digest"),
    };
    let listed = root
        .get("partitions")
        .and_then(Value::as_array)
        .context("partitions must be an array")?;
    ensure!(
        listed.last().and_then(Value::as_str) == Some(SELF),
        "partitions must end with \"self\""
    );
    ensure!(listed.len() <= 64, "too many timeline partitions");
    let mut partitions = Vec::with_capacity(listed.len() - 1);
    let mut seen = HashSet::new();
    for entry in &listed[..listed.len() - 1] {
        let p = entry
            .as_str()
            .filter(|p| is_digest(p))
            .context("partitions must list generation digests before \"self\"")?;
        ensure!(
            p != digest,
            "partitions must not list the generation itself"
        );
        ensure!(seen.insert(p), "partitions lists {p} twice");
        partitions.push(p.to_string());
    }
    ensure!(
        partitions.is_empty() || parent.as_deref() == partitions.last().map(String::as_str),
        "parent must be the newest older partition"
    );
    let mut files = BTreeMap::new();
    for (name, hash) in root
        .get("files")
        .and_then(Value::as_object)
        .context("files must be an object")?
    {
        ensure!(is_simple_name(name), "files lists an unsafe name {name:?}");
        ensure!(name != MANIFEST_FILE, "files must not list manifest.json");
        ensure!(
            name != OOF_FILE,
            "out-of-fold probabilities are not permitted in incremental generations"
        );
        let hash = hash
            .as_str()
            .filter(|h| is_digest(h))
            .with_context(|| format!("files.{name} must be a lowercase sha256"))?;
        files.insert(name.clone(), hash.to_string());
    }
    for name in TABLE_FILES {
        ensure!(files.contains_key(name), "files must list {name}");
    }
    let mut sizes = HashMap::new();
    match root.get("sizes") {
        None => {}
        Some(Value::Object(map)) => {
            for (name, size) in map {
                ensure!(
                    files.contains_key(name),
                    "sizes lists unknown file {name:?}"
                );
                let size = size
                    .as_u64()
                    .with_context(|| format!("sizes.{name} must be a byte count"))?;
                sizes.insert(name.clone(), size);
            }
        }
        Some(_) => bail!("sizes must be an object"),
    }
    let probes = root
        .get("probes")
        .and_then(Value::as_object)
        .context("probes must be an object")?;
    let probe = |key: &str| -> Result<Option<String>> {
        match probes.get(key) {
            Some(v) => match_id(v, &format!("probes.{key}")),
            None => bail!("probes.{key} is required"),
        }
    };
    let probe_new = probe("new")?;
    let probe_changed = probe("changed")?;
    let counts = root
        .get("counts")
        .and_then(Value::as_object)
        .context("counts must be an object")?;
    let count = |key: &str| -> Result<u64> {
        counts
            .get(key)
            .and_then(Value::as_u64)
            .with_context(|| format!("counts.{key} must be a non-negative integer"))
    };
    Ok(Manifest {
        digest: digest.to_string(),
        parent,
        partitions,
        files,
        sizes,
        probe_new,
        probe_changed,
        counts: Counts {
            matches: count("matches")?,
            frames: count("frames")?,
            events: count("events")?,
            history: count("history")?,
        },
    })
}

/// `ROOT/generations`, after checking `root` is absolute and the directory is not a link.
pub fn generations_dir(root: &Path) -> Result<PathBuf> {
    ensure!(
        root.is_absolute(),
        "RIFT_REVIEW_ROOT must be an absolute path"
    );
    ensure!(
        root.components().all(|c| !matches!(
            c,
            std::path::Component::ParentDir | std::path::Component::CurDir
        )),
        "RIFT_REVIEW_ROOT must not contain . or .. components"
    );
    lstat_dir(root)?;
    let dir = root.join("generations");
    lstat_dir(&dir)?;
    Ok(dir)
}

/// The digest named by `lake`, which must be exactly `ROOT/generations/<digest>`.
pub fn digest_of_lake(root: &Path, lake: &Path) -> Result<String> {
    ensure!(lake.is_absolute(), "RIFT_LAKE must be an absolute path");
    let digest = lake
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| is_digest(n))
        .context("RIFT_LAKE must name ROOT/generations/<digest>")?;
    ensure!(
        lake == root.join("generations").join(digest),
        "RIFT_LAKE must be RIFT_REVIEW_ROOT/generations/<digest>"
    );
    Ok(digest.to_string())
}

/// Read and verify `generations/<digest>/manifest.json`.
pub fn read_manifest(generations: &Path, digest: &str) -> Result<Manifest> {
    ensure!(
        is_digest(digest),
        "generation must be 64 lowercase hex characters"
    );
    let dir = generations.join(digest);
    lstat_dir(&dir)?;
    let path = dir.join(MANIFEST_FILE);
    let (file, stamp) = open_regular(&path)?;
    ensure!(
        stamp.len <= MANIFEST_LIMIT,
        "{} is larger than {MANIFEST_LIMIT} bytes",
        path.display()
    );
    let mut bytes = Vec::with_capacity(stamp.len as usize);
    file.take(MANIFEST_LIMIT + 1).read_to_end(&mut bytes)?;
    parse_manifest(digest, &bytes).with_context(|| format!("generation {digest}"))
}

fn reject_oof(dir: &Path) -> Result<()> {
    let path = dir.join(OOF_FILE);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
        Ok(_) => bail!(
            "{} exists; out-of-fold probabilities are not permitted with incremental generations",
            path.display()
        ),
    }
}

fn pin(dir: &Path, manifest: &Manifest, name: &str) -> Result<Arc<Pinned>> {
    let hash = manifest
        .files
        .get(name)
        .with_context(|| format!("files must list {name}"))?;
    Pinned::open(&dir.join(name), hash, manifest.sizes.get(name).copied())
}

/// A verified timeline partition and the older partitions its own manifest listed.
struct Cached {
    timeline: Weak<Timeline>,
    partitions: Vec<String>,
}

fn registry() -> &'static Mutex<HashMap<PathBuf, Cached>> {
    static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached(dir: &Path) -> Option<(Arc<Timeline>, Vec<String>)> {
    let map = registry().lock().unwrap();
    let entry = map.get(dir)?;
    let timeline = entry.timeline.upgrade()?;
    Some((timeline, entry.partitions.clone()))
}

fn remember(dir: &Path, timeline: &Arc<Timeline>, partitions: &[String]) {
    let mut map = registry().lock().unwrap();
    map.retain(|_, c| c.timeline.strong_count() > 0);
    map.insert(
        dir.to_path_buf(),
        Cached {
            timeline: Arc::downgrade(timeline),
            partitions: partitions.to_vec(),
        },
    );
}

/// Verified timeline partition of an older generation, reused while any snapshot holds it.
fn older_partition(
    generations: &Path,
    digest: &str,
    expected: &[String],
) -> Result<(Arc<Timeline>, bool)> {
    let dir = generations.join(digest);
    let manifest = read_manifest(generations, digest)?;
    if let Some((timeline, partitions)) = cached(&dir)
        && timeline.still_linked()
    {
        ensure!(
            partitions == expected,
            "partition {digest} lists partitions inconsistent with this generation"
        );
        reject_oof(&dir)?;
        return Ok((timeline, true));
    }
    ensure!(
        manifest.partitions == expected,
        "partition {digest} lists partitions inconsistent with this generation"
    );
    reject_oof(&dir)?;
    let (frames, events) = std::thread::scope(|scope| {
        let f_h = scope.spawn(|| pin(&dir, &manifest, "frames.parquet"));
        let e_h = scope.spawn(|| pin(&dir, &manifest, "events.parquet"));
        let frames = f_h
            .join()
            .map_err(|_| anyhow::anyhow!("frames pin panicked"))??;
        let events = e_h
            .join()
            .map_err(|_| anyhow::anyhow!("events pin panicked"))??;
        Ok::<_, anyhow::Error>((frames, events))
    })?;
    let timeline =
        Arc::new(Timeline::scan(frames, events).with_context(|| format!("partition {digest}"))?);
    remember(&dir, &timeline, &manifest.partitions);
    Ok((timeline, false))
}

/// A fully verified generation ready to back a snapshot.
pub struct Generation {
    pub digest: String,
    pub dir: PathBuf,
    pub manifest: Manifest,
    pub index: MatchIndex,
    /// Older partitions reused from live snapshots instead of hashed and indexed again.
    pub reused: usize,
}

impl std::fmt::Debug for Generation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Generation")
            .field("digest", &self.digest)
            .field("dir", &self.dir)
            .field("reused", &self.reused)
            .finish()
    }
}

impl Generation {
    /// Verify `ROOT/generations/<digest>` and every partition it names.
    pub fn open(root: &Path, digest: &str) -> Result<Generation> {
        ensure!(
            is_digest(digest),
            "generation must be 64 lowercase hex characters"
        );
        let generations = generations_dir(root)?;
        reject_oof(root)?;
        reject_oof(&generations)?;
        let manifest = read_manifest(&generations, digest)?;
        let dir = generations.join(digest);
        reject_oof(&dir)?;
        if let Some(parent) = &manifest.parent {
            reject_oof(&generations.join(parent))?;
        }
        for name in manifest.files.keys() {
            lstat_file(&dir.join(name))?;
        }
        let (mut timelines, reused, own, matches, history) = std::thread::scope(|scope| {
            let older_handles: Vec<_> = manifest
                .partitions
                .iter()
                .enumerate()
                .map(|(i, older)| {
                    let generations_ref = &generations;
                    let expected = &manifest.partitions[..i];
                    scope.spawn(move || older_partition(generations_ref, older, expected))
                })
                .collect();
            let own_handle = scope.spawn(|| -> Result<(Arc<Timeline>, bool)> {
                match cached(&dir) {
                    Some((timeline, partitions))
                        if timeline.still_linked() && partitions == manifest.partitions =>
                    {
                        Ok((timeline, true))
                    }
                    _ => {
                        let (frames, events) = std::thread::scope(|inner| {
                            let f_h = inner.spawn(|| pin(&dir, &manifest, "frames.parquet"));
                            let e_h = inner.spawn(|| pin(&dir, &manifest, "events.parquet"));
                            let frames = f_h
                                .join()
                                .map_err(|_| anyhow::anyhow!("frames pin panicked"))??;
                            let events = e_h
                                .join()
                                .map_err(|_| anyhow::anyhow!("events pin panicked"))??;
                            Ok::<_, anyhow::Error>((frames, events))
                        })?;
                        let timeline = Arc::new(Timeline::scan(frames, events)?);
                        remember(&dir, &timeline, &manifest.partitions);
                        Ok((timeline, false))
                    }
                }
            });
            let matches_handle = scope.spawn(|| pin(&dir, &manifest, "matches.parquet"));
            let history_handle = scope.spawn(|| pin(&dir, &manifest, "history.parquet"));

            let mut timelines = Vec::with_capacity(manifest.partitions.len() + 1);
            let mut reused = 0usize;
            for h in older_handles {
                let (timeline, hit) = h
                    .join()
                    .map_err(|_| anyhow::anyhow!("partition scan panicked"))??;
                reused += usize::from(hit);
                timelines.push(timeline);
            }
            let (own, own_hit) = own_handle
                .join()
                .map_err(|_| anyhow::anyhow!("own partition scan panicked"))??;
            reused += usize::from(own_hit);
            let matches = matches_handle
                .join()
                .map_err(|_| anyhow::anyhow!("matches pin panicked"))??;
            let history = history_handle
                .join()
                .map_err(|_| anyhow::anyhow!("history pin panicked"))??;
            Ok::<_, anyhow::Error>((timelines, reused, own, matches, history))
        })?;
        timelines.push(own);
        let counts = &manifest.counts;
        let index = MatchIndex::assemble(
            matches,
            history,
            timelines,
            [counts.matches, counts.frames, counts.events, counts.history],
        )
        .with_context(|| format!("generation {digest}"))?;
        let own = index.partitions() - 1;
        for (name, probe) in [
            ("new", &manifest.probe_new),
            ("changed", &manifest.probe_changed),
        ] {
            let Some(mid) = probe else { continue };
            let part = index
                .timeline_partition(mid)
                .ok_or_else(|| anyhow!("probes.{name} {mid} has no reviewable timeline"))?;
            if own > 0 && name == "changed" {
                ensure!(
                    part < own,
                    "probes.changed {mid} is not a prior game from an older partition"
                );
            }
            if own > 0 && name == "new" && index.partition_has_timelines(own) {
                ensure!(
                    part == own,
                    "probes.new {mid} is not an incoming game of this generation"
                );
            }
        }
        Ok(Generation {
            digest: digest.to_string(),
            dir,
            manifest,
            index,
            reused,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest(value: &Value) -> (String, Vec<u8>) {
        let bytes = serde_json::to_vec(value).unwrap();
        (sha256_hex(&bytes), bytes)
    }

    fn base() -> Value {
        let h = "a".repeat(64);
        json!({
            "version": 1, "parent": null, "partitions": ["self"],
            "files": {"matches.parquet": h, "history.parquet": h, "frames.parquet": h, "events.parquet": h, "facts.bin": h},
            "probes": {"new": "NA1_1", "changed": null},
            "counts": {"matches": 1, "frames": 2, "events": 3, "history": 10},
            "extra": {"builder": "ok"}
        })
    }

    #[test]
    fn digest_and_names() {
        assert!(is_digest(&"0123456789abcdef".repeat(4)));
        assert!(!is_digest(&"0123456789ABCDEF".repeat(4)));
        assert!(!is_digest("abc"));
        assert!(is_simple_name("matches.parquet"));
        for bad in ["", ".", "..", "a/b", "..\\x", "a\nb"] {
            assert!(!is_simple_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn indexed_blocks_verify_boundaries_and_detect_bad_bytes_even_with_matching_stamps() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source");
        let bytes = (0..BLOCK + 7).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        std::fs::write(&path, &bytes).unwrap();
        let capture = || {
            let [proof] = FileProof::capture([Unproven::open(&path).unwrap()], 2).unwrap();
            proof
        };
        let file = capture().pin(&path).unwrap();
        let mut buf = [0; 9];
        file.read_exact_at(&mut buf, (BLOCK - 2) as u64).unwrap();
        assert_eq!(&buf, &bytes[BLOCK - 2..]);
        assert!(file.read_exact_at(&mut buf, (BLOCK - 1) as u64).is_err());
        let mut invalid = capture();
        invalid.blocks[1] = "0".repeat(64);
        let bad = invalid.pin(&path).unwrap();
        bad.read_exact_at(&mut buf, 0).unwrap();
        assert!(bad.read_exact_at(&mut buf, (BLOCK - 2) as u64).is_err());
        let prior = capture();
        std::fs::write(&path, b"changed").unwrap();
        assert!(prior.pin(&path).is_err());
        assert!(!file.still_linked());
    }

    #[test]
    fn shared_hash_queue_matches_a_serial_pass_for_any_size_and_worker_count() {
        let dir = tempfile::tempdir().unwrap();
        let claim = CLAIM as usize * BLOCK;
        let sizes = [2 * claim + BLOCK + 3, 0, claim, 5];
        let paths = [0, 1, 2, 3].map(|i| dir.path().join(format!("table{i}")));
        let contents = [0, 1, 2, 3].map(|i| {
            (0..sizes[i])
                .map(|b| ((b / BLOCK * 7 + b + i) % 251) as u8)
                .collect::<Vec<_>>()
        });
        for (path, bytes) in paths.iter().zip(&contents) {
            std::fs::write(path, bytes).unwrap();
        }
        for workers in [0, 1, 3, 64] {
            let files = paths.each_ref().map(|p| Unproven::open(p).unwrap());
            let proofs = FileProof::capture(files, workers).unwrap();
            for ((proof, path), bytes) in proofs.into_iter().zip(&paths).zip(&contents) {
                let serial: Vec<_> = bytes.chunks(BLOCK).map(sha256_hex).collect();
                assert_eq!(proof.blocks, serial);
                let pinned = proof.pin(path).unwrap();
                let mut read = vec![0; bytes.len()];
                pinned.read_exact_at(&mut read, 0).unwrap();
                assert_eq!(&read, bytes);
            }
        }
    }

    #[test]
    fn capture_rejects_files_changed_after_they_were_opened() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("table");
        let open = |bytes: &[u8]| {
            std::fs::write(&path, bytes).unwrap();
            Unproven::open(&path).unwrap()
        };
        let old = vec![1; BLOCK + 1];
        let truncated = open(&old);
        std::fs::write(&path, b"short").unwrap();
        assert!(FileProof::capture([truncated], 2).is_err());
        let grown = open(&old);
        std::fs::write(&path, vec![1; BLOCK + 2]).unwrap();
        assert!(FileProof::capture([grown], 2).is_err());
        let replaced = open(&old);
        let other = dir.path().join("other");
        std::fs::write(&other, &old).unwrap();
        std::fs::rename(&other, &path).unwrap();
        assert!(FileProof::capture([replaced], 2).is_err());
    }

    #[test]
    fn verified_reads_have_independent_offsets_and_detect_modifications() {
        use parquet::file::reader::ChunkReader;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        let bytes = b"abcdefgh";
        std::fs::write(&path, bytes).unwrap();
        assert!(Pinned::open(&path, &"a".repeat(64), None).is_err());
        assert!(Pinned::open(&path, &sha256_hex(bytes), Some(7)).is_err());
        let file = Pinned::open(&path, &sha256_hex(bytes), Some(8)).unwrap();
        let reader = PinnedReader(file.clone());
        let mut a = reader.get_read(0).unwrap();
        let mut b = reader.get_read(3).unwrap();
        let mut buf = [0; 2];
        a.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"ab");
        b.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"de");
        a.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"cd");
        assert!(reader.get_bytes(7, 2).is_err());
        assert!(reader.get_bytes(u64::MAX, 1).is_err());
        assert!(file.still_linked());
        std::fs::write(&path, b"modified!").unwrap();
        assert!(file.check().is_err());
        assert!(!file.still_linked());
    }

    #[cfg(unix)]
    #[test]
    fn descriptor_cannot_be_redirected_by_replacing_a_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        let replacement = dir.path().join("replacement");
        std::fs::write(&path, b"before").unwrap();
        let pinned = Pinned::open(&path, &sha256_hex(b"before"), None).unwrap();
        std::fs::write(&replacement, b"after!").unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        assert!(!pinned.still_linked());
        let mut buf = [0; 6];
        pinned.read_exact_at(&mut buf, 0).unwrap();
        assert_eq!(&buf, b"before");
        std::os::unix::fs::symlink(&path, &replacement).unwrap();
        assert!(Pinned::open(&replacement, &sha256_hex(b"after!"), None).is_err());
    }

    #[test]
    fn valid_manifest_parses() {
        let (digest, bytes) = manifest(&base());
        let m = parse_manifest(&digest, &bytes).unwrap();
        assert!(m.partitions.is_empty());
        assert_eq!(m.probe_new.as_deref(), Some("NA1_1"));
        assert_eq!(m.counts.history, 10);
        assert_eq!(m.files.len(), 5);
    }

    #[test]
    fn invalid_manifests_are_rejected() {
        let older = "b".repeat(64);
        let cases: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            ("version", Box::new(|v| v["version"] = json!(2))),
            ("version", Box::new(|v| v["version"] = json!("1"))),
            ("partitions", Box::new(|v| v["partitions"] = json!([]))),
            (
                "partitions",
                Box::new(|v| v["partitions"] = json!(["self", "self"])),
            ),
            (
                "partitions",
                Box::new(|v| v["partitions"] = json!(["../x", "self"])),
            ),
            (
                "partitions",
                Box::new(|v| v["partitions"] = json!(["self", older])),
            ),
            ("parent", {
                let older = older.clone();
                Box::new(move |v| v["partitions"] = json!([older, "self"]))
            }),
            ("partitions", {
                let older = older.clone();
                Box::new(move |v| {
                    v["parent"] = json!(older);
                    v["partitions"] = json!([older, older, "self"]);
                })
            }),
            (
                "files",
                Box::new(|v| v["files"]["../matches.parquet"] = json!("a".repeat(64))),
            ),
            (
                "files",
                Box::new(|v| v["files"]["sub/x"] = json!("a".repeat(64))),
            ),
            (
                "files",
                Box::new(|v| v["files"]["manifest.json"] = json!("a".repeat(64))),
            ),
            (
                "out-of-fold",
                Box::new(|v| v["files"]["oof_c2.parquet"] = json!("a".repeat(64))),
            ),
            (
                "files",
                Box::new(|v| v["files"]["matches.parquet"] = json!("A".repeat(64))),
            ),
            (
                "history.parquet",
                Box::new(|v| {
                    v["files"]
                        .as_object_mut()
                        .unwrap()
                        .remove("history.parquet");
                }),
            ),
            (
                "probes",
                Box::new(|v| {
                    v.as_object_mut().unwrap().remove("probes");
                }),
            ),
            (
                "probes.changed",
                Box::new(|v| {
                    v["probes"].as_object_mut().unwrap().remove("changed");
                }),
            ),
            ("probes.new", Box::new(|v| v["probes"]["new"] = json!(7))),
            ("counts", Box::new(|v| v["counts"]["frames"] = json!(-1))),
            (
                "counts",
                Box::new(|v| {
                    v["counts"].as_object_mut().unwrap().remove("events");
                }),
            ),
            ("sizes", Box::new(|v| v["sizes"] = json!({"other.bin": 3}))),
            ("parent", Box::new(|v| v["parent"] = json!("not-a-digest"))),
        ];
        for (needle, mutate) in cases {
            let mut value = base();
            mutate(&mut value);
            let (digest, bytes) = manifest(&value);
            let error = format!("{:#}", parse_manifest(&digest, &bytes).unwrap_err());
            assert!(error.contains(needle), "{needle}: {error}");
        }
        let (digest, bytes) = manifest(&base());
        let mut tampered = bytes.clone();
        tampered.push(b' ');
        assert!(parse_manifest(&digest, &tampered).is_err());
        assert!(parse_manifest(&digest.to_uppercase(), &bytes).is_err());
        let self_parent = {
            let mut v = base();
            v["parent"] = json!("c".repeat(64));
            v
        };
        let (digest, bytes) = manifest(&self_parent);
        assert!(parse_manifest(&digest, &bytes).is_ok());
    }

    #[test]
    fn lake_path_must_name_a_generation() {
        let root = Path::new("/srv/review");
        let d = "d".repeat(64);
        assert_eq!(
            digest_of_lake(root, &root.join("generations").join(&d)).unwrap(),
            d
        );
        assert!(digest_of_lake(root, Path::new("generations").join(&d).as_path()).is_err());
        assert!(digest_of_lake(root, &root.join("other").join(&d)).is_err());
        assert!(digest_of_lake(root, &root.join("generations/x/..").join(&d)).is_err());
        assert!(digest_of_lake(root, &root.join("generations").join("D".repeat(64))).is_err());
        assert!(generations_dir(Path::new("relative")).is_err());
    }
}
