//! Readiness, concurrency and thread-cap configuration over a real socket.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rift_ml_serve::app::{App, Config};
use std::time::{Duration, Instant};

use rift_ml_serve::http::{
    DEFAULT_CONCURRENCY, DEFAULT_DRAIN_TIMEOUT, DEFAULT_QUEUE_TIMEOUT, Drain, Shared,
    acquire_permit, parse_concurrency, parse_millis, router_with_limit, router_with_state,
    serve_with_drain,
};
use rift_ml_serve::onnx::parse_ort_threads;
use serde_json::Value;
use tokio::sync::Semaphore;

mod support;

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

fn post(addr: std::net::SocketAddr, path: &str, body: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).unwrap();
    write!(
        stream,
        "POST {path} HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    let status = text[9..12].parse().unwrap();
    let body = text.split_once("\r\n\r\n").unwrap().1;
    (status, serde_json::from_str(body).unwrap())
}

fn empty_config(path: &Path) -> Config {
    Config {
        root: path.to_path_buf(),
        lake: path.to_path_buf(),
        ddragon: path.to_path_buf(),
        catalog: path.to_path_buf(),
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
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
    assert_eq!(
        parse_millis(None, DEFAULT_QUEUE_TIMEOUT),
        Duration::from_secs(5)
    );
    assert_eq!(
        parse_millis(None, DEFAULT_DRAIN_TIMEOUT),
        Duration::from_secs(10)
    );
    assert_eq!(
        parse_millis(Some(" 250 "), DEFAULT_QUEUE_TIMEOUT),
        Duration::from_millis(250)
    );
    assert_eq!(
        parse_millis(Some("0"), DEFAULT_QUEUE_TIMEOUT),
        Duration::ZERO
    );
    assert_eq!(
        parse_millis(Some("-1"), DEFAULT_DRAIN_TIMEOUT),
        DEFAULT_DRAIN_TIMEOUT
    );
    assert_eq!(
        parse_millis(Some("soon"), DEFAULT_DRAIN_TIMEOUT),
        DEFAULT_DRAIN_TIMEOUT
    );
}

#[test]
fn permit_wait_is_bounded() {
    runtime().block_on(async {
        let permits = Arc::new(Semaphore::new(1));
        // A free permit is taken even with a zero timeout.
        let held = acquire_permit(&permits, Duration::ZERO).await.unwrap();
        let started = Instant::now();
        let refused = acquire_permit(&permits, Duration::from_millis(50)).await;
        assert!(matches!(
            refused,
            Err(rift_ml_serve::error::ApiError::Overloaded)
        ));
        assert!(started.elapsed() < Duration::from_secs(2));
        // A permit released while waiting is handed over.
        let waiter = tokio::spawn({
            let permits = permits.clone();
            async move {
                acquire_permit(&permits, Duration::from_secs(5))
                    .await
                    .is_ok()
            }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(held);
        assert!(waiter.await.unwrap());
    });
}

#[test]
fn saturated_inference_returns_503_overloaded() {
    let empty = tempfile::tempdir().unwrap();
    let config = empty_config(empty.path());
    let runtime = runtime();
    runtime.block_on(async move {
        let app = Arc::new(
            tokio::task::spawn_blocking(|| App::new(config))
                .await
                .unwrap(),
        );
        let permits = Arc::new(Semaphore::new(1));
        let state = Shared {
            app,
            permits: permits.clone(),
            queue_timeout: Duration::from_millis(50),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, router_with_state(state))
                .await
                .unwrap();
        });
        let held = permits.clone().acquire_owned().await.unwrap();
        let (status, body) =
            tokio::task::spawn_blocking(move || post(addr, "/api/coach/draft/recommend", "{}"))
                .await
                .unwrap();
        assert_eq!(status, 503, "{body}");
        assert_eq!(
            body,
            serde_json::json!({"ok": false, "error": {"code": "overloaded"}})
        );
        // Health does not take an inference permit.
        let (status, _) = tokio::task::spawn_blocking(move || get(addr, "/api/models/health"))
            .await
            .unwrap();
        assert_eq!(status, 200);
        drop(held);
        // With the permit back, the same request reaches the handler (no model mounted here).
        let (status, body) =
            tokio::task::spawn_blocking(move || post(addr, "/api/coach/draft/recommend", "{}"))
                .await
                .unwrap();
        assert_eq!(status, 503);
        assert_eq!(body["code"], "model_untrained", "{body}");
        server.abort();
    });
}

/// A router whose only route never finishes on its own and reports when it has started.
fn stuck_router(started: Arc<tokio::sync::Notify>) -> axum::Router {
    axum::Router::new().route(
        "/stuck",
        axum::routing::get(move || {
            let started = started.clone();
            async move {
                started.notify_one();
                tokio::time::sleep(Duration::from_secs(3600)).await;
                "unreachable"
            }
        }),
    )
}

#[test]
fn shutdown_drain_has_a_deadline() {
    runtime().block_on(async {
        let started = Arc::new(tokio::sync::Notify::new());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop, on_stop) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve_with_drain(
            listener,
            stuck_router(started.clone()),
            async move {
                let _ = on_stop.await;
            },
            Duration::from_millis(200),
        ));
        let _client = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(addr).unwrap();
            let _ = write!(stream, "GET /stuck HTTP/1.1\r\nHost: test\r\n\r\n");
            let mut sink = Vec::new();
            let _ = stream.read_to_end(&mut sink);
        });
        tokio::time::timeout(Duration::from_secs(5), started.notified())
            .await
            .expect("request reached the handler");
        let signalled = Instant::now();
        stop.send(()).unwrap();
        let drain = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("drain finished within its deadline")
            .unwrap()
            .unwrap();
        assert_eq!(drain, Drain::DeadlineExceeded);
        let waited = signalled.elapsed();
        assert!(waited >= Duration::from_millis(200), "{waited:?}");
        assert!(waited < Duration::from_secs(2), "{waited:?}");
    });
}

#[test]
fn idle_shutdown_drains_cleanly() {
    runtime().block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let drain = tokio::time::timeout(
            Duration::from_secs(5),
            serve_with_drain(
                listener,
                stuck_router(Arc::new(tokio::sync::Notify::new())),
                async {},
                Duration::from_secs(30),
            ),
        )
        .await
        .expect("idle server stops at once")
        .unwrap();
        assert_eq!(drain, Drain::Clean);
    });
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

#[test]
fn ready_succeeds_on_the_retained_root() {
    let root = support::models("rust-ml/models-root");
    let catalog = std::env::var_os("RIFT_KIT_CATALOG")
        .map(PathBuf::from)
        .unwrap_or_else(|| support::artifacts().join("rust-ml/kit-catalog"));
    let lake = std::env::var_os("RIFT_ML_LAKE")
        .map(PathBuf::from)
        .unwrap_or_else(|| support::artifacts().join("models-v2/work/soloq"));
    let data = std::env::var_os("RIFT_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| support::worktree().join("data"));
    if std::env::var_os("ORT_DYLIB_PATH").is_none()
        || !root.join("c2_world/manifest.json").is_file()
        || !catalog.join("index.json").is_file()
        || !lake.join("matches.parquet").is_file()
    {
        return support::skip("retained models, catalog, lake or ORT_DYLIB_PATH unavailable");
    }
    let config = Config {
        root,
        lake,
        ddragon: data.join("raw/ddragon"),
        catalog,
    };
    with_server(config, |addr| {
        let (status, body) = get(addr, "/api/models/ready");
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["missingSlots"], serde_json::json!([]));
        assert!(!body["catalogPatches"].as_array().unwrap().is_empty());
    });
}

#[test]
#[cfg(unix)]
fn startup_rejects_retargeting_while_verification_finishes() {
    use rift_ml_serve::manifest;
    use std::fs;
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().unwrap();
    let slot = "p2_rapm";
    let link = root.path().join(slot);
    let a = root.path().join("a");
    let b = root.path().join("b");
    for (path, score) in [(&a, 1), (&b, 2)] {
        fs::create_dir(path).unwrap();
        let data = serde_json::json!({"players": {"fixture": score}});
        fs::write(path.join("model.json"), data.to_string()).unwrap();
        fs::write(path.join("z.txt"), b"last").unwrap();
        let receipt = manifest::compute(path, slot).unwrap();
        fs::write(path.join("manifest.json"), receipt.to_string()).unwrap();
    }
    symlink(&a, &link).unwrap();
    // Block the final digest read after the worker has already hashed model.json.
    let pipe = a.join("z.txt");
    fs::remove_file(&pipe).unwrap();
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap()
            .success()
    );
    let config = empty_config(root.path());
    let worker = std::thread::spawn(move || App::new(config));
    let mut writer = fs::OpenOptions::new().write(true).open(pipe).unwrap();
    fs::remove_file(&link).unwrap();
    symlink(&b, &link).unwrap();
    writer.write_all(b"last").unwrap();
    drop(writer);
    let app = worker.join().unwrap();
    assert_eq!(app.health()["slots"][slot]["checkpoint"], false);
    assert!(app.require_model(slot).is_err());
}
