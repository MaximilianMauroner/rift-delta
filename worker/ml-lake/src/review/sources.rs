//! Reconcile the complete retained source set. A frame on stdin can save parsing
//! work, but only a byte-identical durable input is allowed to supply a row.
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use super::BATCH;
use super::store::digest;
use crate::checksum::Sha256;
use crate::history::Obs;
use crate::soloq::{self, Catalogs, Hit, Parsed};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Dependencies {
    pub code: String,
    cutoff_ms: i64,
    catalog: String,
    pub ranks: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    rank_files: BTreeMap<PathBuf, RankFile>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct RankFile {
    stamp: Stamp,
    sha256: [u8; 32],
    // None means no observations. An error is always relevant because the
    // newly arrived game could include the player for whom it was recorded.
    earliest_ms: Option<i64>,
}

fn fingerprint_entry(sha: &mut Sha256, path: &Path, hash: &[u8; 32]) -> Result<()> {
    let name = path.to_str().context("non-UTF8 dependency")?;
    sha.update((name.len() as u64).to_le_bytes());
    sha.update(name);
    sha.update(hash);
    Ok(())
}

fn fingerprint(root: &Path, paths: impl IntoIterator<Item = PathBuf>) -> Result<String> {
    let mut sha = Sha256::default();
    for path in paths {
        let hash = Sha256::digest(fs::read(&path)?);
        fingerprint_entry(&mut sha, path.strip_prefix(root)?, &hash)?;
    }
    Ok(sha.finish_hex())
}

impl Dependencies {
    pub fn parser(data: &Path) -> Result<Self> {
        // A parser, eligibility, schema, source priority or history change
        // requires a clean rebuild, even if nobody bumped a version number.
        let mut code = Sha256::default();
        for module in [
            include_str!("../../../Cargo.lock"),
            include_str!("../../Cargo.toml"),
            include_str!("../lib.rs"),
            include_str!("../checksum.rs"),
            include_str!("../soloq.rs"),
            include_str!("../py.rs"),
            include_str!("../timeline.rs"),
            include_str!("../out.rs"),
            include_str!("../history.rs"),
            include_str!("../review.rs"),
            include_str!("merge.rs"),
            include_str!("sources.rs"),
            include_str!("store.rs"),
        ] {
            code.update(Sha256::digest(module));
        }
        let catalog = [
            "raw/ddragon/item.json",
            "raw/ddragon/championFull.json",
            "raw/ddragon/*/item.json",
            "raw/ddragon/*/championFull.json",
        ]
        .into_iter()
        .flat_map(|pattern| soloq::glob(data, pattern));
        Ok(Self {
            code: code.finish_hex(),
            cutoff_ms: soloq::max_creation_ms(),
            catalog: fingerprint(data, catalog)?,
            ranks: String::new(),
            rank_files: BTreeMap::new(),
        })
    }

    pub fn compatible(&self, old: &Self) -> bool {
        self.code == old.code && self.cutoff_ms == old.cutoff_ms && self.catalog == old.catalog
    }

    pub fn same_ranks(&self, inputs: &[(PathBuf, Stamp)]) -> bool {
        cfg!(unix)
            && self.rank_files.len() == inputs.len()
            && inputs
                .iter()
                .all(|(path, stamp)| self.rank_files.get(path).is_some_and(|f| f.stamp == *stamp))
    }

    pub fn unchanged(&self, data: &Path) -> Result<bool> {
        Ok(self.compatible(&Self::parser(data)?) && self.same_ranks(&rank_inventory(data)?))
    }

    /// Only reuse proofs from a verified parent with the same parser. The
    /// latest creation comes from the entire new cohort, never the old one.
    /// Once a game crosses a file's lower bound, read that file in full again.
    pub fn load_ranks(
        &mut self,
        data: &Path,
        inputs: Vec<(PathBuf, Stamp)>,
        previous: Option<&Self>,
        latest_ms: i64,
    ) -> Result<HashMap<String, Vec<Obs>>> {
        let mut ranks: HashMap<String, Vec<Obs>> = HashMap::new();
        let mut sha = Sha256::default();
        for (path, stamp) in inputs {
            let prior = previous
                .and_then(|deps| deps.rank_files.get(&path))
                .filter(|f| cfg!(unix) && f.stamp == stamp);
            if let Some(old) = prior
                && old
                    .earliest_ms
                    .is_none_or(|t| t != i64::MIN && t >= latest_ms)
            {
                fingerprint_entry(&mut sha, &path, &old.sha256)?;
                self.rank_files.insert(path, old.clone());
                continue;
            }
            let file = data.join(&path);
            let body = fs::read(&file)?;
            let (sha256, lines) = rayon::join(
                || prior.map_or_else(|| Sha256::digest(&body), |f| f.sha256),
                || soloq::rank_lines(&file, &body),
            );
            let mut earliest_ms = None;
            for line in lines {
                let Some((pid, obs)) = line? else { continue };
                let at = match &obs {
                    Ok(Some((at, _))) => *at,
                    Ok(None) => continue,
                    Err(_) => i64::MIN,
                };
                earliest_ms = Some(earliest_ms.map_or(at, |t: i64| t.min(at)));
                if at < latest_ms || obs.is_err() {
                    ranks.entry(pid).or_default().push(obs);
                }
            }
            fingerprint_entry(&mut sha, &path, &sha256)?;
            self.rank_files.insert(
                path,
                RankFile {
                    stamp,
                    sha256,
                    earliest_ms,
                },
            );
        }
        self.ranks = sha.finish_hex();
        Ok(ranks)
    }
}

pub(super) fn rank_inventory(data: &Path) -> Result<Vec<(PathBuf, Stamp)>> {
    soloq::glob(data, "raw/*/lobby-ranks/*.jsonl")
        .into_iter()
        .map(|path| Ok((path.strip_prefix(data)?.to_owned(), Stamp::read(&path)?)))
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(super) struct Stamp {
    bytes: u64,
    #[cfg(unix)]
    identity: [u64; 2],
    #[cfg(unix)]
    times: [i64; 4],
}

impl Stamp {
    pub(super) fn read(path: &Path) -> Result<Self> {
        let meta = fs::metadata(path).with_context(|| format!("stat {}", path.display()))?;
        ensure!(meta.is_file(), "not a regular input");
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            bytes: meta.len(),
            #[cfg(unix)]
            identity: [meta.dev(), meta.ino()],
            #[cfg(unix)]
            times: [
                meta.mtime(),
                meta.mtime_nsec(),
                meta.ctime(),
                meta.ctime_nsec(),
            ],
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Source {
    pub path: PathBuf,
    stamp: Stamp,
    pub archive_sha256: String,
    pub envelope_sha256: String,
    pub hit: Option<Hit>,
}

#[derive(Default)]
pub(super) struct Speculation {
    pub games: HashMap<String, Option<(Hit, Parsed)>>,
    // Both digests come from the same bytes decoded here. Reconciling an
    // identical archive need only authenticate its compressed content.
    compressed: HashMap<String, String>,
    // Archive order differs from game creation order for late matches.
    pub arrival_order: Vec<String>,
}

pub(super) fn receive(mut pipe: impl Read, catalogs: &Catalogs) -> Result<Speculation> {
    const LIMIT: usize = 32 << 20;
    let mut incoming = Speculation::default();
    let mut buf = Vec::new();
    let mut expanded = Vec::new();
    let mut total = 0;
    for n in 0..=BATCH {
        let mut size = [0; 4];
        pipe.read_exact(&mut size)
            .context("interrupted review batch")?;
        let size = u32::from_le_bytes(size) as usize;
        if size == 0 {
            return Ok(incoming);
        }
        ensure!(
            n < BATCH && size <= LIMIT && total + size <= 256 << 20,
            "oversized review batch"
        );
        buf.resize(size, 0);
        pipe.read_exact(&mut buf)?;
        // Plain JSON remains valid for local producers. The collector pipes
        // its exact gzip member, saving a second inflate and most pipe I/O.
        let compressed = buf.starts_with(&[0x1f, 0x8b]);
        let body = if compressed {
            expanded.clear();
            flate2::read::MultiGzDecoder::new(buf.as_slice())
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut expanded)?;
            &expanded
        } else {
            &buf
        };
        total += size.max(body.len());
        ensure!(
            body.len() <= LIMIT && total <= 256 << 20,
            "oversized review batch"
        );
        let parsed = soloq::parse_eligible(body, catalogs)?;
        let key = digest(body);
        if compressed {
            incoming.compressed.insert(digest(&buf), key.clone());
        }
        if parsed.as_ref().is_some_and(|(_, p)| p.row.has_timeline) {
            incoming.arrival_order.push(key.clone());
        }
        incoming.games.insert(key, parsed);
    }
    unreachable!()
}

pub(super) fn inventory(data: &Path) -> Result<Vec<(PathBuf, Stamp)>> {
    soloq::source_groups(data)
        .into_iter()
        .flatten()
        .map(|path| {
            let stamp = Stamp::read(&path)?;
            Ok((path.strip_prefix(data)?.to_owned(), stamp))
        })
        .collect()
}

pub(super) fn reconcile(
    data: &Path,
    inputs: &[(PathBuf, Stamp)],
    previous: &[Source],
    incoming: &Speculation,
) -> Result<Vec<Source>> {
    let known: HashMap<_, _> = previous.iter().map(|s| (&s.path, s)).collect();
    let sources: Vec<Source> = inputs
        .par_iter()
        .map(|(path, stamp)| -> Result<Source> {
            #[cfg(unix)]
            if let Some(old) = known.get(path)
                && old.stamp == *stamp
            {
                return Ok((*old).clone());
            }
            let file = data.join(path);
            let bytes = fs::read(&file)?;
            let archive_sha256 = digest(&bytes);
            if let Some(old) = known.get(path)
                && old.archive_sha256 == archive_sha256
            {
                return Ok(Source {
                    stamp: stamp.clone(),
                    ..(*old).clone()
                });
            }
            let gzip = path.extension().is_some_and(|s| s == "gz");
            if gzip && let Some(key) = incoming.compressed.get(&archive_sha256) {
                return Ok(Source {
                    path: path.clone(),
                    stamp: stamp.clone(),
                    archive_sha256,
                    envelope_sha256: key.clone(),
                    hit: incoming.games[key].as_ref().map(|(hit, _)| hit.clone()),
                });
            }
            let body = if gzip {
                let mut raw = Vec::with_capacity(bytes.len() * 8);
                flate2::read::MultiGzDecoder::new(bytes.as_slice()).read_to_end(&mut raw)?;
                raw
            } else {
                bytes
            };
            let envelope_sha256 = digest(&body);
            let hit = match incoming.games.get(&envelope_sha256) {
                Some(result) => result.as_ref().map(|(hit, _)| hit.clone()),
                None => {
                    soloq::scan_bytes(&body).with_context(|| format!("scan {}", path.display()))?
                }
            };
            Ok(Source {
                path: path.clone(),
                stamp: stamp.clone(),
                archive_sha256,
                envelope_sha256,
                hit,
            })
        })
        .collect::<Result<_>>()?;
    if !incoming.games.is_empty() {
        let envelopes: std::collections::HashSet<_> =
            sources.iter().map(|s| &s.envelope_sha256).collect();
        ensure!(
            incoming.games.keys().all(|sha| envelopes.contains(sha)),
            "stream lacks a matching durable archive"
        );
    }
    Ok(sources)
}

/// The stock index groups by filename stem first, then compares actual match
/// IDs and frame counts. A tie keeps the earliest candidate in that order.
pub(super) fn winners(sources: &[Source]) -> BTreeMap<&str, &Source> {
    let mut chosen = BTreeMap::new();
    for source in sources {
        if let Some((id, _, frames)) = &source.hit {
            let current = chosen.entry(id.as_str()).or_insert(source);
            if *frames > current.hit.as_ref().unwrap().2 {
                *current = source;
            }
        }
    }
    chosen
}
