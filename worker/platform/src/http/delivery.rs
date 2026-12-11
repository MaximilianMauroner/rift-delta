use std::ffi::CString;
use std::fs::{File, Metadata};
use std::io;
use std::os::fd::OwnedFd;
use std::path::{Component, Path};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::task::{Context, Poll};
use std::time::{SystemTime, UNIX_EPOCH};

use async_compression::tokio::bufread::GzipEncoder;
use bytes::Bytes;
use futures_util::TryStreamExt;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::HeaderValue;
use hyper::{HeaderMap, Response, StatusCode};
use ranking_storage::serving::PublishedOrigin;
use regex::Regex;
use rustix::fs::{Mode, OFlags, open, openat};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, BufReader, ReadBuf};
use tokio::sync::Semaphore;
use tokio_util::io::ReaderStream;

use super::{Body, LocalDataOptions, json_response, origin};

const IMMUTABLE_CACHE: &str = "public, max-age=31536000, immutable";

pub(super) struct LocalData {
    root: Arc<LocalRoot>,
    metadata_slots: Arc<Semaphore>,
    data_cache: HeaderValue,
    manifest_cache: HeaderValue,
    origin: Option<PublishedOrigin>,
}

struct LocalRoot {
    directory: OwnedFd,
}

struct DataPath {
    segments: Vec<CString>,
    cache: CacheClass,
    media_type: &'static str,
}

enum CacheClass {
    Summary,
    ImmutableObject,
    Data,
}

struct OpenedFile {
    file: File,
    metadata: Metadata,
}

#[derive(Debug, PartialEq)]
pub(super) enum LocalReadiness {
    Ready,
    Missing,
    Unavailable,
}

pub(super) struct RequestTarget {
    raw_path: String,
    pub(super) path: String,
    pub(super) generation: Option<String>,
    pub(super) force_proxy: bool,
}

impl RequestTarget {
    pub(super) fn parse_raw(raw: &str) -> Option<Self> {
        if !raw.starts_with('/') && !raw.contains("://") {
            return None;
        }
        let base = url::Url::parse("http://local.invalid/").unwrap();
        let normalized = base.join(raw).ok()?;
        Some(Self {
            raw_path: raw.split('?').next().unwrap().to_owned(),
            path: normalized.path().to_owned(),
            generation: normalized
                .query_pairs()
                .find(|(key, value)| key == "v" && !value.is_empty())
                .map(|(_, value)| value.into_owned()),
            force_proxy: normalized
                .query_pairs()
                .any(|(key, value)| key == "delivery" && value == "proxy"),
        })
    }
}

impl LocalReadiness {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Ready => "local",
            Self::Missing => "missing",
            Self::Unavailable => "unavailable",
        }
    }
}

impl LocalData {
    pub(super) fn open(options: &LocalDataOptions) -> io::Result<Self> {
        let header = |value: &str| {
            HeaderValue::from_str(value)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))
        };
        Ok(Self {
            root: Arc::new(LocalRoot::open(&options.data_root)?),
            metadata_slots: Arc::new(Semaphore::new(64)),
            data_cache: header(&options.data_cache_control)?,
            manifest_cache: header(&options.manifest_cache_control)?,
            origin: if options.ranking_origin {
                PublishedOrigin::from_env().map_err(io::Error::other)?
            } else {
                None
            },
        })
    }

    async fn open_file(&self, path: DataPath) -> io::Result<(DataPath, OpenedFile)> {
        let permit = self.metadata_slots.clone().acquire_owned().await.unwrap();
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let opened = root.open_file(&path)?;
            Ok((path, opened))
        })
        .await
        .map_err(io::Error::other)?
    }

    pub(super) async fn readiness(&self) -> LocalReadiness {
        match self.open_file(DataPath::summary()).await {
            Ok(_) => LocalReadiness::Ready,
            Err(error) if missing_entry(&error) => LocalReadiness::Missing,
            Err(_) => LocalReadiness::Unavailable,
        }
    }

    pub(super) async fn respond(
        &self,
        target: &RequestTarget,
        head: bool,
        headers: &HeaderMap,
    ) -> Response<Body> {
        let Some(path) = DataPath::parse(target) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"ok": false, "error": "Invalid data path"}),
                head,
            );
        };
        if let Some(origin) = &self.origin {
            let cache = match path.cache {
                CacheClass::Summary => self.manifest_cache.clone(),
                CacheClass::ImmutableObject => HeaderValue::from_static(IMMUTABLE_CACHE),
                CacheClass::Data => self.data_cache.clone(),
            };
            if let Some(response) = origin::respond(origin, target, head, headers, &cache).await {
                return response;
            }
        }
        let (path, opened) = match self.open_file(path).await {
            Ok(opened) => opened,
            Err(error) => {
                let (status, message) = if missing_entry(&error) {
                    (StatusCode::NOT_FOUND, "Not found")
                } else {
                    eprintln!("Data open failed: {error}");
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Data artifact unavailable",
                    )
                };
                return json_response(status, json!({"ok": false, "error": message}), head);
            }
        };
        let length = opened.metadata.len();
        // RFC 9110 section 13.2.1: preconditions apply only to a response that would be 2xx,
        // so the coding, and a 406 when none is acceptable, comes before the validators.
        let Some(coding) = negotiate(headers, compressible(path.media_type) && length >= 1024)
        else {
            return json_response(
                StatusCode::NOT_ACCEPTABLE,
                json!({"ok": false, "error": "No acceptable content encoding", "available": ["gzip", "identity"]}),
                head,
            );
        };
        let etag = local_etag(&opened.metadata);
        let modified = opened.metadata.modified().unwrap_or(UNIX_EPOCH);
        let fresh = is_fresh(headers, &etag, Some(modified));
        let gzip = !fresh && coding == Coding::Gzip;
        let cache = match path.cache {
            CacheClass::ImmutableObject => IMMUTABLE_CACHE,
            CacheClass::Summary | CacheClass::Data => "no-cache",
        };
        let mut response = Response::builder()
            .status(if fresh {
                StatusCode::NOT_MODIFIED
            } else {
                StatusCode::OK
            })
            .header("Content-Type", path.media_type)
            .header("Cache-Control", cache)
            .header("ETag", etag)
            .header(
                "Last-Modified",
                chrono::DateTime::<chrono::Utc>::from(modified)
                    .format("%a, %d %b %Y %H:%M:%S GMT")
                    .to_string(),
            )
            .header("Vary", "Accept-Encoding");
        if gzip {
            response = response.header("Content-Encoding", "gzip");
        } else if !fresh {
            response = response.header("Content-Length", length);
        }
        let body = if head || fresh {
            empty_body()
        } else {
            let file = ExactFile {
                file: tokio::fs::File::from_std(opened.file).take(length),
            };
            let reader: Box<dyn tokio::io::AsyncRead + Send + Unpin> = if gzip {
                Box::new(GzipEncoder::new(BufReader::with_capacity(64 * 1024, file)))
            } else {
                Box::new(file)
            };
            StreamBody::new(
                ReaderStream::with_capacity(reader, 64 * 1024)
                    .inspect_err(|error| eprintln!("Data stream failed: {error}"))
                    .map_ok(Frame::data),
            )
            .boxed_unsync()
        };
        response.body(body).unwrap()
    }
}

impl LocalRoot {
    fn open(path: &Path) -> io::Result<Self> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut directory = open(
            if path.is_absolute() { "/" } else { "." },
            flags,
            Mode::empty(),
        )?;
        for component in path.components() {
            let name = match component {
                Component::RootDir | Component::CurDir => continue,
                Component::ParentDir => std::ffi::OsStr::new(".."),
                Component::Normal(name) => name,
                Component::Prefix(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "unsupported root",
                    ));
                }
            };
            directory = openat(&directory, name, flags, Mode::empty())?;
        }
        Ok(Self { directory })
    }

    fn open_file(&self, path: &DataPath) -> io::Result<OpenedFile> {
        let (leaf, ancestors) = path.segments.split_last().unwrap();
        let mut current = None;
        for segment in ancestors {
            current = Some(openat(
                current.as_ref().unwrap_or(&self.directory),
                segment.as_c_str(),
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?);
        }
        let descriptor = openat(
            current.as_ref().unwrap_or(&self.directory),
            leaf.as_c_str(),
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )?;
        let file = File::from(descriptor);
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a regular file",
            ));
        }
        Ok(OpenedFile { file, metadata })
    }
}

impl DataPath {
    fn summary() -> Self {
        Self::parse(&RequestTarget {
            raw_path: "/data/ranking-summary.json".into(),
            path: "/data/ranking-summary.json".into(),
            generation: None,
            force_proxy: false,
        })
        .unwrap()
    }

    fn parse(target: &RequestTarget) -> Option<Self> {
        let relative = target.path.strip_prefix("/data/")?;
        if immutable_path(&target.path) && !immutable_path(&target.raw_path) {
            return None;
        }
        // Object paths have one spelling. Refuse encoded aliases, including ones that a
        // proxy which decodes once more would turn into an object path.
        if target.raw_path.contains('%') {
            let once = decode_segment(&target.raw_path)?;
            let twice = decode_segment(&once).unwrap_or_default();
            if once.contains("/objects/sha256/") || twice.contains("/objects/sha256/") {
                return None;
            }
        }
        // Each logical segment is decoded exactly once; the decoded bytes name the file.
        let mut decoded = Vec::new();
        for segment in relative.split('/') {
            let name = decode_segment(segment)?;
            if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
                return None;
            }
            decoded.push(name);
        }
        let media_type = media_type(decoded.last()?);
        let segments = decoded
            .into_iter()
            .map(|name| CString::new(name).ok())
            .collect::<Option<_>>()?;
        let cache = if relative == "ranking-summary.json" {
            CacheClass::Summary
        } else if immutable_path(&target.path) {
            CacheClass::ImmutableObject
        } else {
            CacheClass::Data
        };
        Some(Self {
            segments,
            cache,
            media_type,
        })
    }
}

fn decode_segment(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut position = 0;
    while position < bytes.len() {
        if bytes[position] == b'%' {
            if position + 2 >= bytes.len()
                || !bytes[position + 1].is_ascii_hexdigit()
                || !bytes[position + 2].is_ascii_hexdigit()
            {
                return None;
            }
            position += 3;
        } else {
            position += 1;
        }
    }
    percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .ok()
        .map(|value| value.into_owned())
}

pub(super) fn immutable_path(path: &str) -> bool {
    path.strip_prefix("/data/objects/sha256/")
        .is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

fn missing_entry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound
            | io::ErrorKind::PermissionDenied
            | io::ErrorKind::InvalidInput
            | io::ErrorKind::NotADirectory
    ) || error.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error())
}

fn local_etag(metadata: &Metadata) -> String {
    let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
    let milliseconds = match modified.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as i128,
        Err(error) => {
            let nanos = error.duration().as_nanos();
            -((nanos.div_ceil(1_000_000)) as i128)
        }
    };
    let timestamp = if milliseconds < 0 {
        format!("-{:x}", -milliseconds)
    } else {
        format!("{milliseconds:x}")
    };
    format!("W/\"{:x}-{timestamp}\"", metadata.len())
}

pub(super) fn is_fresh(headers: &HeaderMap, etag: &str, modified: Option<SystemTime>) -> bool {
    let value = headers
        .get_all("if-none-match")
        .iter()
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(", ");
    if !value.is_empty() {
        let strip_weak = |value: &str| {
            value
                .strip_prefix("W/")
                .or_else(|| value.strip_prefix("w/"))
                .unwrap_or(value)
                .to_owned()
        };
        return value
            .split(',')
            .map(str::trim)
            .any(|tag| tag == "*" || strip_weak(tag) == strip_weak(etag));
    }
    headers
        .get("if-modified-since")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            httpdate::parse_http_date(value).ok().or_else(|| {
                chrono::NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S GMT")
                    .ok()
                    .filter(|date| date.and_utc().timestamp() < 0)
                    .map(|date| SystemTime::from(date.and_utc()))
            })
        })
        .is_some_and(|since| {
            let Some(modified) = modified else {
                return false;
            };
            let whole_seconds = match modified.duration_since(UNIX_EPOCH) {
                Ok(duration) => UNIX_EPOCH + std::time::Duration::from_secs(duration.as_secs()),
                Err(error) => {
                    UNIX_EPOCH
                        - std::time::Duration::from_secs(
                            error.duration().as_secs()
                                + u64::from(error.duration().subsec_nanos() != 0),
                        )
                }
            };
            whole_seconds <= since
        })
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Coding {
    Identity,
    Gzip,
}

/// Selects a content coding under RFC 9110 section 12.5.3. Weights are thousandths.
/// An identity coding that the header does not name stays acceptable but ranks below
/// every explicit weight. `prefer_gzip` breaks ties and is false for small or
/// incompressible files, which use gzip only when identity is refused.
fn negotiate(headers: &HeaderMap, prefer_gzip: bool) -> Option<Coding> {
    let (mut gzip, mut identity, mut any) = (None::<u16>, None::<u16>, None::<u16>);
    for value in headers.get_all("accept-encoding") {
        for element in String::from_utf8_lossy(value.as_bytes()).split(',') {
            let mut parts = element.split(';').map(str::trim);
            let coding = parts.next().unwrap_or("").to_ascii_lowercase();
            let weight = match (parts.next(), parts.next()) {
                (None, _) => Some(1000),
                (Some(weight), None) => weight
                    .strip_prefix("q=")
                    .or_else(|| weight.strip_prefix("Q="))
                    .and_then(qvalue),
                _ => None,
            };
            let Some(weight) = weight else { continue };
            let slot = match coding.as_str() {
                "gzip" | "x-gzip" => &mut gzip,
                "identity" => &mut identity,
                "*" => &mut any,
                _ => continue,
            };
            *slot = Some(slot.map_or(weight, |current| current.min(weight)));
        }
    }
    let gzip = gzip.or(any).unwrap_or(0);
    let identity = identity.or(any);
    let identity_acceptable = identity != Some(0);
    if gzip > 0 && (!identity_acceptable || (prefer_gzip && identity.is_none_or(|q| gzip >= q))) {
        Some(Coding::Gzip)
    } else if identity_acceptable {
        Some(Coding::Identity)
    } else {
        None
    }
}

fn qvalue(value: &str) -> Option<u16> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    if fraction.len() > 3 || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let thousandths = format!("{fraction:0<3}").parse::<u16>().ok()?;
    match whole {
        "0" => Some(thousandths),
        "1" if thousandths == 0 => Some(1000),
        _ => None,
    }
}

pub(super) fn accepts_gzip(headers: &HeaderMap) -> bool {
    static GZIP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)gzip(?-u:\b)").unwrap());
    static ZERO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)gzip\s*;\s*q=0(?:\.0+)?(?-u:\b)").unwrap());
    let values = headers
        .get_all("accept-encoding")
        .iter()
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(",");
    GZIP.is_match(&values) && !ZERO.is_match(&values)
}

struct ExactFile {
    file: tokio::io::Take<tokio::fs::File>,
}

impl AsyncRead for ExactFile {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buffer.filled().len();
        let expects_bytes = self.file.limit() > 0 && buffer.remaining() > 0;
        match Pin::new(&mut self.file).poll_read(context, buffer) {
            Poll::Ready(Ok(())) if expects_bytes && buffer.filled().len() == before => {
                Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "artifact shortened during read",
                )))
            }
            result => result,
        }
    }
}

pub(super) fn empty_body() -> Body {
    Full::new(Bytes::new())
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(super) fn compressible(media_type: &str) -> bool {
    media_type.starts_with("application/json")
        || media_type.starts_with("text/")
        || media_type.starts_with("image/svg+xml")
        || media_type.starts_with("application/javascript")
}

fn media_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "txt" => "text/plain; charset=utf-8",
        "webp" => "image/webp",
        "xml" => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests;
