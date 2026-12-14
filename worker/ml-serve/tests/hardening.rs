//! Readiness, concurrency and thread-cap configuration over a real socket.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rift_ml_serve::app::{App, Config};
use rift_ml_serve::http::{DEFAULT_CONCURRENCY, parse_concurrency, router_with_limit};
use rift_ml_serve::onnx::parse_ort_threads;
use serde_json::Value;

fn get(addr: std::net::SocketAddr, path: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).unwrap();
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    let status = text[9..12].parse().unwrap();
    let body = text.split_once("\r\n\r\n").unwrap().1;
    (status, serde_json::from_str(body).unwrap())
}

/// Serve `config` on an ephemeral port and run `check` against it.
fn with_server(config: Config, check: impl FnOnce(std::net::SocketAddr) + Send + 'static) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async move {
        let app = Arc::new(
            tokio::task::spawn_blocking(|| App::new(config))
                .await
                .unwrap(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router_with_limit(app, 2))
                .await
                .unwrap();
        });
        tokio::task::spawn_blocking(move || check(addr))
            .await
            .unwrap();
        server.abort();
    });
}

#[test]
fn limits_parse_and_clamp() {
    assert_eq!(parse_concurrency(None), DEFAULT_CONCURRENCY);
    assert_eq!(parse_concurrency(Some(" 8 ")), 8);
    assert_eq!(parse_concurrency(Some("0")), 1);
    assert_eq!(parse_concurrency(Some("many")), DEFAULT_CONCURRENCY);
    assert_eq!(parse_ort_threads(None), 1);
    assert_eq!(parse_ort_threads(Some("2")), 2);
    assert_eq!(parse_ort_threads(Some("16")), 2);
    assert_eq!(parse_ort_threads(Some("0")), 1);
}

#[test]
fn ready_fails_closed_while_health_reports_slots() {
    let empty = tempfile::tempdir().unwrap();
    let path = empty.path().to_path_buf();
    let config = Config {
        root: path.clone(),
        lake: path.clone(),
        ddragon: path.clone(),
        catalog: path,
    };
    with_server(config, |addr| {
        let (status, body) = get(addr, "/api/models/ready");
        assert_eq!(status, 503);
        assert_eq!(body["ready"], false);
        assert_eq!(body["missingSlots"].as_array().unwrap().len(), 9);
        assert_eq!(body["catalogReady"], false);
        let (status, body) = get(addr, "/api/models/health");
        assert_eq!(status, 200);
        assert_eq!(body["slots"]["c1_entities"]["checkpoint"], false);
    });
}

fn worktree() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn ready_succeeds_on_the_retained_root() {
    let base = worktree().join(".agents/artifacts/rust-ml");
    let root = std::env::var_os("RIFT_TEST_MODELS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("models-root"));
    let catalog = base.join("kit-catalog");
    let lake = PathBuf::from("/home/codex/work/rift-delta/.agents/artifacts/models-v2/work/soloq");
    if std::env::var_os("ORT_DYLIB_PATH").is_none()
        || !root.join("c2_world/manifest.json").is_file()
        || !catalog.join("index.json").is_file()
        || !lake.join("matches.parquet").is_file()
    {
        eprintln!("skipped: retained models, catalog, lake or ORT_DYLIB_PATH unavailable");
        return;
    }
    let config = Config {
        root,
        lake,
        ddragon: PathBuf::from("/home/codex/work/rift-delta/data/raw/ddragon"),
        catalog,
    };
    with_server(config, |addr| {
        let (status, body) = get(addr, "/api/models/ready");
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["missingSlots"], serde_json::json!([]));
        assert!(!body["catalogPatches"].as_array().unwrap().is_empty());
    });
}
