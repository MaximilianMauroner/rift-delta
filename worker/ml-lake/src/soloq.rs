//! Port of `rift_ml.lake.soloq` reading, eligibility, indexing and match rows,
//! plus the `ddragon` helpers the builder uses.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow, bail};
use rayon::prelude::*;
use serde::de::{self, DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::history::{Obs, PlayerIn, ROLES, per_minute, rank_observation};
use crate::py::{Obj, Text, Value, boolean, get, int32, key, obj, req_int, string, truthy};
use crate::timeline::{Catalog, EventRow, FrameRow, parse_catalog, replay};

pub const SOURCES: [&str; 4] = [
    "derived/soloq/mirror/*/matches",
    "derived/soloq/tower-copy/*",
    "raw/riot-archive*/matches",
    "raw/champion-regions/*/matches",
];

fn wildcard(pat: &str, name: &str) -> bool {
    let parts: Vec<&str> = pat.split('*').collect();
    if parts.len() == 1 {
        return pat == name;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if !name.starts_with(first) || name.len() < first.len() + last.len() || !name.ends_with(last) {
        return false;
    }
    let mut rest = &name[first.len()..name.len() - last.len()];
    for mid in &parts[1..parts.len() - 1] {
        match rest.find(mid) {
            Some(i) => rest = &rest[i + mid.len()..],
            None => return false,
        }
    }
    true
}

/// `sorted(root.glob(pattern))` for `/`-separated patterns using `*` only.
pub fn glob(root: &Path, pattern: &str) -> Vec<PathBuf> {
    let segments: Vec<&str> = pattern.split('/').collect();
    let mut current = vec![root.to_path_buf()];
    for (i, seg) in segments.iter().enumerate() {
        let last = i + 1 == segments.len();
        let mut next = Vec::new();
        for base in &current {
            if seg.contains('*') {
                let Ok(entries) = fs::read_dir(base) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let Some(name) = name.to_str() else { continue };
                    let path = entry.path();
                    if wildcard(seg, name) && (last || path.is_dir()) {
                        next.push(path);
                    }
                }
            } else {
                let path = base.join(seg);
                if (last && path.exists()) || path.is_dir() {
                    next.push(path);
                }
            }
        }
        current = next;
    }
    current.sort();
    current
}

pub(crate) fn read_bytes(path: &Path) -> Result<Vec<u8>> {
    let body = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    if path.extension().is_some_and(|e| e == "gz") {
        let mut out = Vec::with_capacity(body.len() * 8);
        flate2::read::MultiGzDecoder::new(&body[..])
            .read_to_end(&mut out)
            .with_context(|| format!("gunzip {}", path.display()))?;
        Ok(out)
    } else {
        Ok(body)
    }
}

/// `record.get("match", record)`.
fn match_of<'a, 'j>(record: &'a Obj<'j>) -> Result<&'a Obj<'j>> {
    match record.get("match") {
        Some(m) => obj(m, "match"),
        None => Ok(record),
    }
}

fn match_id(m: &Obj) -> Result<String> {
    let meta = obj(key(m, "metadata")?, "metadata")?;
    string(Some(key(meta, "matchId")?), "matchId")?.ok_or_else(|| anyhow!("matchId is None"))
}

/// `(record.get("timeline") or {}).get("info", {}).get("frames", [])`.
fn frames_of<'a, 'j>(record: &'a Obj<'j>) -> Result<&'a [Value<'j>]> {
    let timeline = record.get("timeline");
    if !truthy(timeline) {
        return Ok(&[]);
    }
    let timeline = obj(timeline.expect("truthy"), "timeline")?;
    let Some(info) = timeline.get("info") else {
        return Ok(&[]);
    };
    let Some(frames) = obj(info, "timeline info")?.get("frames") else {
        return Ok(&[]);
    };
    frames
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| anyhow!("frames: expected list"))
}

fn num(v: Option<&Value>, what: &str) -> Result<f64> {
    match v {
        Some(Value::Number(n)) => Ok(n.as_f64().expect("number")),
        Some(Value::Bool(b)) => Ok(f64::from(u8::from(*b))),
        _ => bail!("{what}: expected a number"),
    }
}

/// `info.get(k) or 0` as a number.
fn num_or_zero(info: &Obj, k: &str) -> Result<f64> {
    let v = info.get(k);
    if truthy(v) { num(v, k) } else { Ok(0.0) }
}

pub const DEFAULT_MAX_CREATION_MS: i64 = 1797070329045;

pub(crate) fn max_creation_ms() -> i64 {
    std::env::var("RIFT_ML_MAX_CREATION_MS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(DEFAULT_MAX_CREATION_MS)
}

pub fn eligible(mid: &str, info: &Obj) -> Result<bool> {
    let start = num(Some(key(info, "gameCreation")?), "gameCreation")?;
    let cutoff = max_creation_ms();
    // Preserve the frozen Coach evaluation cohort by default; 0 lifts the upper date cutoff
    // while keeping the EUW1 16.24 pre-registration embargo strictly enforced.
    if cutoff > 0 && start > cutoff as f64 {
        return Ok(false);
    }
    if mid.starts_with("EUW1_") {
        let version = key(info, "gameVersion")?
            .as_str()
            .ok_or_else(|| anyhow!("gameVersion"))?;
        if version.starts_with("16.24.") {
            return Ok(false);
        }
    } else if cutoff > 0 {
        for t in [start, num_or_zero(info, "gameStartTimestamp")?] {
            if (1797033600000.0..1797120000000.0).contains(&t) {
                return Ok(false);
            }
        }
    }
    let ps = key(info, "participants")?
        .as_array()
        .ok_or_else(|| anyhow!("participants"))?;
    let eq = |k: &str, want: f64| -> Result<bool> { Ok(key(info, k)?.as_f64() == Some(want)) };
    if !eq("queueId", 420.0)? || !eq("mapId", 11.0)? {
        return Ok(false);
    }
    if num_or_zero(info, "gameEndTimestamp")? <= start {
        return Ok(false);
    }
    if num(Some(key(info, "gameDuration")?), "gameDuration")? <= 0.0 || ps.len() != 10 {
        return Ok(false);
    }
    let mut players = Vec::with_capacity(10);
    for p in ps {
        let p = obj(p, "participant")?;
        if truthy(get(p, "gameEndedInEarlySurrender")) {
            return Ok(false);
        }
        players.push(p);
    }
    for team in [100.0, 200.0] {
        let mut seen = [false; 5];
        let mut other = false;
        for p in &players {
            if key(p, "teamId")?.as_f64() == Some(team) {
                match key(p, "teamPosition")?
                    .as_str()
                    .and_then(|r| ROLES.iter().position(|x| *x == r))
                {
                    Some(i) => seen[i] = true,
                    None => other = true,
                }
            }
        }
        if other || !seen.iter().all(|s| *s) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Frame count of a timeline without materializing its contents.
struct FrameCount(Result<usize, String>);

struct CountSeed<const DEPTH: u8>;

impl<'de, const DEPTH: u8> DeserializeSeed<'de> for CountSeed<DEPTH> {
    type Value = FrameCount;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<FrameCount, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de, const DEPTH: u8> Visitor<'de> for CountSeed<DEPTH> {
    type Value = FrameCount;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a timeline")
    }

    fn visit_unit<E>(self) -> Result<FrameCount, E> {
        Ok(FrameCount(if DEPTH == 0 {
            Ok(0)
        } else {
            Err("None has no len/get".into())
        }))
    }
    fn visit_bool<E>(self, v: bool) -> Result<FrameCount, E> {
        Ok(FrameCount(if DEPTH == 0 && !v {
            Ok(0)
        } else {
            Err("bool timeline".into())
        }))
    }
    fn visit_i64<E>(self, v: i64) -> Result<FrameCount, E> {
        Ok(FrameCount(if DEPTH == 0 && v == 0 {
            Ok(0)
        } else {
            Err("int timeline".into())
        }))
    }
    fn visit_u64<E>(self, v: u64) -> Result<FrameCount, E> {
        Ok(FrameCount(if DEPTH == 0 && v == 0 {
            Ok(0)
        } else {
            Err("int timeline".into())
        }))
    }
    fn visit_f64<E>(self, v: f64) -> Result<FrameCount, E> {
        Ok(FrameCount(if DEPTH == 0 && v == 0.0 {
            Ok(0)
        } else {
            Err("float timeline".into())
        }))
    }
    fn visit_str<E>(self, v: &str) -> Result<FrameCount, E> {
        Ok(FrameCount(match DEPTH {
            0 if v.is_empty() => Ok(0),
            2 => Ok(v.chars().count()),
            _ => Err("str timeline".into()),
        }))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<FrameCount, A::Error> {
        let mut n = 0;
        while seq.next_element::<IgnoredAny>()?.is_some() {
            n += 1;
        }
        Ok(FrameCount(match DEPTH {
            0 if n == 0 => Ok(0),
            2 => Ok(n),
            _ => Err("list has no get".into()),
        }))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<FrameCount, A::Error> {
        let want = if DEPTH == 0 { "info" } else { "frames" };
        let mut n = 0;
        let mut found = FrameCount(Ok(0));
        while let Some(k) = map.next_key::<String>()? {
            n += 1;
            if DEPTH < 2 && k == want {
                found = if DEPTH == 0 {
                    map.next_value_seed(CountSeed::<1>)?
                } else {
                    map.next_value_seed(CountSeed::<2>)?
                };
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(if DEPTH == 2 { FrameCount(Ok(n)) } else { found })
    }
}

/// A record parsed for indexing: everything but the timeline and lobby ranks.
struct Skim<'a> {
    record: Obj<'a>,
    frames: FrameCount,
}

impl<'de> serde::Deserialize<'de> for Skim<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Skim<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a match record object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Skim<'de>, A::Error> {
                let mut record = Obj::new();
                let mut frames = FrameCount(Ok(0));
                while let Some(k) = map.next_key_seed(Text)? {
                    match k.as_ref() {
                        "timeline" => frames = map.next_value_seed(CountSeed::<0>)?,
                        "lobbyRanks" => {
                            map.next_value::<IgnoredAny>()?;
                        }
                        _ => {
                            let v: Value = map.next_value()?;
                            record.insert(k, v);
                        }
                    }
                }
                Ok(Skim { record, frames })
            }
        }
        d.deserialize_map(V)
            .map_err(|e| de::Error::custom(e.to_string()))
    }
}

/// `(mid, creation, nframes)` of an eligible match.
pub(crate) type Hit = (String, i64, usize);
type Chosen = HashMap<String, (i64, PathBuf, Option<usize>)>;

#[derive(serde::Deserialize)]
struct FastMatch<'a> {
    #[serde(borrow)]
    metadata: FastMeta<'a>,
    #[serde(borrow)]
    info: FastInfo<'a>,
}

#[derive(serde::Deserialize)]
struct FastMeta<'a> {
    #[serde(rename = "matchId")]
    match_id: &'a str,
}

#[derive(serde::Deserialize)]
struct FastInfo<'a> {
    #[serde(rename = "gameCreation")]
    game_creation: i64,
    #[serde(rename = "gameStartTimestamp", default)]
    game_start_timestamp: Option<i64>,
    #[serde(rename = "gameEndTimestamp", default)]
    game_end_timestamp: Option<i64>,
    #[serde(rename = "gameDuration")]
    game_duration: i64,
    #[serde(rename = "gameVersion")]
    game_version: &'a str,
    #[serde(rename = "queueId")]
    queue_id: i64,
    #[serde(rename = "mapId")]
    map_id: i64,
    #[serde(borrow)]
    participants: Vec<FastParticipant<'a>>,
}

#[derive(serde::Deserialize)]
struct FastParticipant<'a> {
    #[serde(rename = "teamId")]
    team_id: i64,
    #[serde(rename = "teamPosition")]
    team_position: &'a str,
    #[serde(rename = "gameEndedInEarlySurrender", default)]
    game_ended_in_early_surrender: bool,
}

fn fast_eligible(mid: &str, info: &FastInfo<'_>) -> bool {
    let start = info.game_creation;
    let cutoff = max_creation_ms();
    if cutoff > 0 && start > cutoff {
        return false;
    }
    if mid.starts_with("EUW1_") {
        if info.game_version.starts_with("16.24.") {
            return false;
        }
    } else if cutoff > 0 {
        for t in [start, info.game_start_timestamp.unwrap_or(0)] {
            if (1797033600000..1797120000000).contains(&t) {
                return false;
            }
        }
    }
    if info.queue_id != 420
        || info.map_id != 11
        || info.game_end_timestamp.unwrap_or(0) <= start
        || info.game_duration <= 0
        || info.participants.len() != 10
    {
        return false;
    }
    let mut seen = [[false; 5]; 2];
    for p in &info.participants {
        if p.game_ended_in_early_surrender {
            return false;
        }
        let team_idx = match p.team_id {
            100 => 0,
            200 => 1,
            _ => continue,
        };
        match ROLES.iter().position(|x| *x == p.team_position) {
            Some(i) => seen[team_idx][i] = true,
            None => return false,
        }
    }
    seen[0].iter().all(|s| *s) && seen[1].iter().all(|s| *s)
}

// Collector envelopes put match metadata first. Decode a bounded prefix with a
// typed zero-allocation deserializer for indexing, leaving full timeline parsing
// and CRC validation to parse_one. Older envelopes and unusually large match
// objects fall back to the general scanner.
fn index_hit(path: &Path) -> Result<Option<(String, i64, Option<usize>)>> {
    const PREFIX: &[u8] = br#"{"schemaVersion":"riot-match-timeline-v1","match":"#;
    if path.extension().is_some_and(|e| e == "gz") {
        let file = std::io::BufReader::new(fs::File::open(path)?);
        let mut bytes = Vec::with_capacity(96 * 1024);
        flate2::read::MultiGzDecoder::new(file)
            .take(96 * 1024)
            .read_to_end(&mut bytes)?;
        if let Some(rest) = bytes.strip_prefix(PREFIX) {
            let mut stream =
                serde_json::Deserializer::from_slice(rest).into_iter::<FastMatch<'_>>();
            if let Some(Ok(m)) = stream.next()
                && rest[stream.byte_offset()..].starts_with(br#","timeline":"#)
            {
                let mid = m.metadata.match_id;
                if !fast_eligible(mid, &m.info) {
                    return Ok(None);
                }
                return Ok(Some((mid.to_owned(), m.info.game_creation, None)));
            }
        }
    }
    Ok(scan_one(path)?.map(|(mid, t, n)| (mid, t, Some(n))))
}
type Ids = Vec<Option<i32>>;

/// `_scan_one`: the hit for eligible matches.
pub fn scan_one(path: &Path) -> Result<Option<Hit>> {
    scan_bytes(&read_bytes(path)?).with_context(|| format!("parse {}", path.display()))
}

pub(crate) fn scan_bytes(body: &[u8]) -> Result<Option<Hit>> {
    let skim: Skim = serde_json::from_slice(body)?;
    let m = match_of(&skim.record)?;
    let mid = match_id(m)?;
    let info = obj(key(m, "info")?, "info")?;
    let frames = skim.frames.0.map_err(|e| anyhow!("{e}"))?;
    if !eligible(&mid, info)? {
        return Ok(None);
    }
    let creation = req_int(Some(key(info, "gameCreation")?), "gameCreation")?;
    Ok(Some((mid, creation, frames)))
}

/// Preserve the stock file-stem precedence, including aliases in other sources.
pub(crate) fn source_groups(root: &Path) -> Vec<Vec<PathBuf>> {
    let mut order: Vec<Vec<PathBuf>> = Vec::new();
    let mut slot: HashMap<String, usize> = HashMap::new();
    for pattern in SOURCES {
        for folder in glob(root, pattern) {
            let mut files = Vec::new();
            if let Ok(entries) = fs::read_dir(&folder) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    if name.to_str().is_some_and(|n| wildcard("*.json*", n)) {
                        files.push(entry.path());
                    }
                }
            }
            files.sort();
            for path in files {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .expect("utf-8 name")
                    .to_owned();
                if !(name.ends_with(".json") || name.ends_with(".json.gz")) {
                    continue;
                }
                let stem = name.split('.').next().expect("split").to_owned();
                let i = *slot.entry(stem).or_insert_with(|| {
                    order.push(Vec::new());
                    order.len() - 1
                });
                order[i].push(path);
            }
        }
    }

    order
}

/// `index(root, limit)`: chronological `(creation, mid)` order of deduplicated files.
pub fn index(root: &Path, limit: Option<usize>) -> Result<Vec<PathBuf>> {
    let order = source_groups(root);
    let mut chosen: Chosen = HashMap::new();
    // File stems need not match IDs. Resolve ties by actual ID, preserving
    // first-file order for equal frame counts even across different stems.
    let fold = |chosen: &mut Chosen,
                hit: Option<(String, i64, Option<usize>)>,
                path: &Path|
     -> Result<()> {
        let Some((mid, creation, mut frames)) = hit else {
            return Ok(());
        };
        if let Some((_, previous, count)) = chosen.get_mut(&mid) {
            let full = |p: &Path| -> Result<usize> {
                Ok(scan_one(p)?.context("match changed during indexing")?.2)
            };
            if count.is_none() {
                *count = Some(full(previous)?);
            }
            if frames.is_none() {
                frames = Some(full(path)?);
            }
            if frames <= *count {
                return Ok(());
            }
        }
        chosen.insert(mid, (creation, path.to_path_buf(), frames));
        Ok(())
    };
    match limit {
        Some(limit) if limit > 0 => {
            let chunk = 256.max(rayon::current_num_threads() * 32);
            'outer: for keys in order.chunks(chunk) {
                let scans: Vec<Vec<_>> = keys
                    .par_iter()
                    .map(|copies| copies.iter().map(|p| index_hit(p)).collect())
                    .collect();
                for (copies, hits) in keys.iter().zip(scans) {
                    for (path, hit) in copies.iter().zip(hits) {
                        fold(&mut chosen, hit?, path)?;
                    }
                    if chosen.len() >= limit {
                        break 'outer;
                    }
                }
            }
        }
        _ => {
            let all: Vec<&PathBuf> = order.iter().flatten().collect();
            let hits: Vec<_> = all.par_iter().map(|p| index_hit(p)).collect();
            for (path, hit) in all.into_iter().zip(hits) {
                fold(&mut chosen, hit?, path)?;
            }
        }
    }
    let mut rows: Vec<(i64, String, PathBuf)> = chosen
        .into_iter()
        .map(|(mid, (t, p, _))| (t, mid, p))
        .collect();
    rows.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    Ok(rows.into_iter().map(|(_, _, p)| p).collect())
}

/// `resolve_ddragon_patch_dir`, with `None` where Python raises FileNotFoundError.
pub fn resolve_ddragon_patch_dir(root: &Path, patch: &str) -> Option<PathBuf> {
    let complete = |p: &Path| p.join("championFull.json").exists() && p.join("item.json").exists();
    let matches = |name: &str, norm: &str| name == norm || name.starts_with(&format!("{norm}."));
    if complete(root) {
        let name = root.file_name().and_then(|n| n.to_str()).unwrap_or("");
        return (patch.is_empty() || matches(name, patch)).then(|| root.to_path_buf());
    }
    let mut candidates: Vec<(Vec<i64>, PathBuf)> = fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && complete(p))
        .map(|p| {
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_owned();
            let key = name
                .split('.')
                .map(|part| {
                    if !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()) {
                        part.parse().unwrap_or(i64::MAX)
                    } else {
                        0
                    }
                })
                .collect();
            (key, p)
        })
        .collect();
    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    if candidates.is_empty() {
        return None;
    }
    if patch.is_empty() {
        return candidates.pop().map(|c| c.1);
    }
    let norm = patch.trim();
    candidates
        .into_iter()
        .rev()
        .find(|(_, p)| matches(p.file_name().and_then(|n| n.to_str()).unwrap_or(""), norm))
        .map(|c| c.1)
}

/// Per-patch item catalogs, loaded once.
pub struct Catalogs {
    root: PathBuf,
    cache: Mutex<HashMap<String, Arc<Catalog>>>,
}

impl Catalogs {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self, patch: &str) -> Result<Arc<Catalog>> {
        let mut cache = self.cache.lock().expect("catalog lock");
        if let Some(c) = cache.get(patch) {
            return Ok(c.clone());
        }
        let catalog = match resolve_ddragon_patch_dir(&self.root, patch) {
            None => Catalog::new(),
            Some(folder) => {
                let body = fs::read(folder.join("item.json"))?;
                let v: Value = serde_json::from_slice(&body)?;
                parse_catalog(obj(key(obj(&v, "item.json")?, "data")?, "data")?)?
            }
        };
        let catalog = Arc::new(catalog);
        cache.insert(patch.to_owned(), catalog.clone());
        Ok(catalog)
    }
}

/// One `matches.parquet` row.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct MatchRow {
    pub match_id: String,
    pub region: String,
    pub patch: String,
    pub queue_id: Option<i32>,
    pub creation_ms: i64,
    pub end_ms: i64,
    pub duration_s: i64,
    pub blue_win: Option<bool>,
    pub has_timeline: bool,
    pub player_ids: Vec<Option<i32>>,
    pub puuids: Vec<String>,
    pub champions: Vec<Option<i32>>,
    pub roles: Vec<Option<String>>,
    pub runes: Vec<Vec<Option<i32>>>,
    pub shards: Vec<Vec<Option<i32>>>,
    pub spells: Vec<[Option<i32>; 2]>,
    pub bans: Vec<Option<i32>>,
}

/// Everything `_parse_one` returns, in typed form.
pub struct Parsed {
    pub row: MatchRow,
    pub players: Vec<PlayerIn>,
    pub local: Vec<(Option<String>, Obs)>,
    pub frames: Vec<FrameRow>,
    pub events: Vec<EventRow>,
}

fn list<'a, 'j>(v: &'a Value<'j>, what: &str) -> Result<&'a Vec<Value<'j>>> {
    v.as_array().ok_or_else(|| anyhow!("{what}: expected list"))
}

fn rune_page(perks: &Obj) -> Result<(Ids, Ids)> {
    let mut runes = Vec::with_capacity(6);
    for style in list(key(perks, "styles")?, "styles")? {
        for r in list(key(obj(style, "style")?, "selections")?, "selections")? {
            runes.push(int32(Some(key(obj(r, "selection")?, "perk")?), "perk")?);
        }
    }
    let stat = obj(key(perks, "statPerks")?, "statPerks")?;
    let mut shards = Vec::with_capacity(3);
    for k in ["offense", "flex", "defense"] {
        shards.push(int32(Some(key(stat, k)?), k)?);
    }
    Ok((runes, shards))
}

fn match_row(mid: &str, info: &Obj, players: &[&Obj], timeline: bool) -> Result<MatchRow> {
    let mut teams: Vec<(i64, &Obj)> = Vec::new();
    for t in list(key(info, "teams")?, "teams")? {
        let t = obj(t, "team")?;
        teams.push((req_int(Some(key(t, "teamId")?), "teamId")?, t));
    }
    teams.sort_by_key(|t| t.0);
    let mut bans = Vec::new();
    for (_, team) in &teams {
        if let Some(b) = team.get("bans") {
            for b in list(b, "bans")? {
                bans.push(int32(
                    Some(key(obj(b, "ban")?, "championId")?),
                    "championId",
                )?);
            }
        }
    }
    bans.resize(bans.len().max(10), Some(-1));
    bans.truncate(10);
    let version = string(Some(key(info, "gameVersion")?), "gameVersion")?.unwrap_or_default();
    let mut row = MatchRow {
        match_id: mid.to_owned(),
        region: mid.split('_').next().expect("split").to_owned(),
        patch: version.split('.').take(2).collect::<Vec<_>>().join("."),
        queue_id: int32(Some(key(info, "queueId")?), "queueId")?,
        creation_ms: req_int(Some(key(info, "gameCreation")?), "gameCreation")?,
        end_ms: req_int(Some(key(info, "gameEndTimestamp")?), "gameEndTimestamp")?,
        duration_s: req_int(Some(key(info, "gameDuration")?), "gameDuration")?,
        blue_win: boolean(Some(key(players[0], "win")?), "win")?,
        has_timeline: timeline,
        player_ids: Vec::with_capacity(10),
        puuids: Vec::with_capacity(10),
        champions: Vec::with_capacity(10),
        roles: Vec::with_capacity(10),
        runes: Vec::with_capacity(10),
        shards: Vec::with_capacity(10),
        spells: Vec::with_capacity(10),
        bans,
    };
    i32::try_from(row.duration_s)?;
    for p in players {
        let (runes, shards) = rune_page(obj(key(p, "perks")?, "perks")?)?;
        if runes.len() != 6 || shards.len() != 3 {
            bail!("{mid}: rune page has {} runes", runes.len());
        }
        row.player_ids
            .push(int32(Some(key(p, "participantId")?), "participantId")?);
        row.puuids.push(
            string(Some(key(p, "puuid")?), "puuid")?.ok_or_else(|| anyhow!("puuid is None"))?,
        );
        row.champions
            .push(int32(Some(key(p, "championId")?), "championId")?);
        row.roles
            .push(string(Some(key(p, "teamPosition")?), "teamPosition")?);
        row.runes.push(runes);
        row.shards.push(shards);
        row.spells.push([
            int32(Some(key(p, "summoner1Id")?), "summoner1Id")?,
            int32(Some(key(p, "summoner2Id")?), "summoner2Id")?,
        ]);
    }
    Ok(row)
}

/// `_parse_one(path)`.
pub fn parse_one(path: &Path, catalogs: &Catalogs) -> Result<Parsed> {
    parse_bytes(&read_bytes(path)?, catalogs).with_context(|| format!("parse {}", path.display()))
}

pub(crate) fn parse_bytes(body: &[u8], catalogs: &Catalogs) -> Result<Parsed> {
    let record: Value = serde_json::from_slice(body)?;
    parse_record(obj(&record, "record")?, catalogs)
}

pub(crate) fn parse_eligible(body: &[u8], catalogs: &Catalogs) -> Result<Option<(Hit, Parsed)>> {
    let record: Value = serde_json::from_slice(body)?;
    let record = obj(&record, "record")?;
    let m = match_of(record)?;
    let mid = match_id(m)?;
    let info = obj(key(m, "info")?, "info")?;
    if !eligible(&mid, info)? {
        return Ok(None);
    }
    let parsed = parse_record(record, catalogs)?;
    Ok(Some((
        (mid, parsed.row.creation_ms, frames_of(record)?.len()),
        parsed,
    )))
}

fn parse_record(record: &Obj, catalogs: &Catalogs) -> Result<Parsed> {
    let m = match_of(record)?;
    let mid = match_id(m)?;
    let info = obj(key(m, "info")?, "info")?;
    let frames = frames_of(record)?;
    let local_value = record.get("lobbyRanks");
    let mut local = Vec::new();
    if truthy(local_value) {
        for rec in list(local_value.expect("truthy"), "lobbyRanks")? {
            let rec = obj(rec, "lobby rank")?;
            let pid = key(rec, "puuid")?.as_str().map(str::to_owned);
            local.push((pid, rank_observation(rec)));
        }
    }
    let mut players: Vec<(i64, &Obj)> = Vec::with_capacity(10);
    for p in list(key(info, "participants")?, "participants")? {
        let p = obj(p, "participant")?;
        players.push((req_int(Some(key(p, "participantId")?), "participantId")?, p));
    }
    players.sort_by_key(|p| p.0);
    let players: Vec<&Obj> = players.into_iter().map(|p| p.1).collect();
    let row = match_row(&mid, info, &players, frames.len() > 1)?;
    let mut history = Vec::with_capacity(10);
    for p in &players {
        history.push(PlayerIn {
            puuid: string(Some(key(p, "puuid")?), "puuid")?.ok_or_else(|| anyhow!("puuid"))?,
            champion: req_int(Some(key(p, "championId")?), "championId")?,
            role: string(Some(key(p, "teamPosition")?), "teamPosition")?
                .ok_or_else(|| anyhow!("role"))?,
            win: boolean(Some(key(p, "win")?), "win")?.ok_or_else(|| anyhow!("win is None"))?,
            x: per_minute(p, row.duration_s)?,
        });
    }
    let (frames, events) = if row.has_timeline {
        let catalog = catalogs.get(&row.patch)?;
        replay(&mid, frames, &catalog)?
    } else {
        (Vec::new(), Vec::new())
    };

    Ok(Parsed {
        row,
        players: history,
        local,
        frames,
        events,
    })
}

type RankLine = Result<Option<(String, Obs)>>;

/// Keep file order even when parsing in parallel. Equal timestamps use the
/// first observation, and observation errors are specific to their player.
pub(crate) fn rank_lines(path: &Path, body: &[u8]) -> Vec<RankLine> {
    let mut lines: Vec<&[u8]> = body.split(|b| *b == b'\n').collect();
    if lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines
        .par_iter()
        .map(|line| {
            let rec: Value = serde_json::from_slice(line)
                .with_context(|| format!("parse {}", path.display()))?;
            let rec = obj(&rec, "lobby rank")?;
            let Some(pid) = key(rec, "puuid")?.as_str() else {
                return Ok(None);
            };
            let obs = rank_observation(rec);
            Ok((!matches!(obs, Ok(None))).then(|| (pid.to_owned(), obs)))
        })
        .collect()
}

/// Global lobby ranks: valid or failing observations per puuid, in file order.
pub fn load_ranks(root: &Path) -> Result<HashMap<String, Vec<Obs>>> {
    let mut ranks: HashMap<String, Vec<Obs>> = HashMap::new();
    for path in glob(root, "raw/*/lobby-ranks/*.jsonl") {
        for item in rank_lines(&path, &fs::read(&path)?) {
            if let Some((pid, obs)) = item? {
                ranks.entry(pid).or_default().push(obs);
            }
        }
    }
    Ok(ranks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcards() {
        assert!(wildcard("riot-archive*", "riot-archive"));
        assert!(wildcard("riot-archive*", "riot-archive-kr"));
        assert!(!wildcard("riot-archive*", "riot-archiv"));
        assert!(wildcard("*.json*", "a.json.gz"));
        assert!(wildcard("*.json*", ".json"));
        assert!(!wildcard("*.json*", "a.jso"));
        assert!(wildcard("*", ""));
    }
}
