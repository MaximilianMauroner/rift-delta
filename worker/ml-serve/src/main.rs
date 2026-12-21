//! `rift-ml-serve [--host HOST] [--port PORT]`: the native model inference sidecar.
//!
//! Environment: `RIFT_MODELS`, `RIFT_LAKE`, `RIFT_DDRAGON`, `RIFT_KIT_CATALOG`, `ORT_DYLIB_PATH`,
//! `HOST` (default `127.0.0.1`; `::` binds every IPv6 and, where the OS allows, IPv4 address),
//! `PORT` (default `4175`, the `MODEL_INFERENCE_ORIGIN` default), `RIFT_ML_MAX_CONCURRENCY`
//! (concurrent inference calls, default 4), `RIFT_ML_QUEUE_TIMEOUT_MS` (longest wait for a
//! free inference slot before a 503 `overloaded`, default 5000), `RIFT_ML_DRAIN_TIMEOUT_MS`
//! (shutdown drain deadline, default 10000) and `RIFT_ML_ORT_THREADS` (ONNX Runtime intra-op
//! threads, clamped to 1–2, default 1).
//!
//! SIGINT and SIGTERM stop accepting connections and drain in-flight requests for at most
//! `RIFT_ML_DRAIN_TIMEOUT_MS`; past the deadline the process exits with an error instead of
//! waiting on stuck requests.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use rift_ml_serve::app::{App, Config};
use rift_ml_serve::http::{Drain, drain_timeout_from_env, serve_with_drain};

fn main() -> Result<()> {
    let mut host = std::env::var("HOST")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "127.0.0.1".into());
    let mut port: u16 = match std::env::var("PORT").ok().filter(|v| !v.is_empty()) {
        Some(p) => p.parse().context("PORT")?,
        None => 4175,
    };
    let mut args = std::env::args().skip(1);
    let mut prepare = None;
    while let Some(arg) = args.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) => (f.to_string(), Some(v.to_string())),
            None => (arg.clone(), None),
        };
        let mut value = || {
            inline
                .clone()
                .or_else(|| args.next())
                .with_context(|| format!("{flag} needs a value"))
        };
        match flag.as_str() {
            "--port" => port = value()?.parse().context("--port")?,
            "--host" => host = value()?,
            "--prepare-review-index" => prepare = Some(PathBuf::from(value()?)),
            "-h" | "--help" => {
                println!(
                    "usage: rift-ml-serve [--host HOST] [--port PORT] | --prepare-review-index NEW_DIR"
                );
                return Ok(());
            }
            other => bail!("unknown argument {other}"),
        }
    }
    let root = std::env::var_os("RIFT_REVIEW_ROOT").map(PathBuf::from);
    let fixed = std::env::var_os("RIFT_REVIEW_INDEX").map(PathBuf::from);
    if fixed.is_some() || prepare.is_some() {
        if root.is_some() || (fixed.is_some() && prepare.is_some()) {
            bail!(
                "choose one of a fixed review index, index preparation or incremental generations"
            );
        }
        for key in ["RIFT_LAKE", "RIFT_MODELS", "RIFT_KIT_CATALOG"] {
            if std::env::var_os(key).is_none_or(|value| value.is_empty()) {
                bail!("a fixed review index requires {key}");
            }
        }
    }
    if let Some(output) = prepare {
        println!(
            "{}",
            App::prepare_review_index(Config::from_env(), &output)?
        );
        return Ok(());
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let drain_timeout = drain_timeout_from_env();
    let drain = runtime.block_on(async move {
        let source = root.clone();
        let app = Arc::new(
            tokio::task::spawn_blocking(move || {
                let config = Config::from_env();
                if let Some(root) = source {
                    return App::from_generation(config, &root);
                }
                if let Some(index) = fixed {
                    return App::from_review_index(config, &index);
                }
                Ok(App::new(config))
            })
            .await??,
        );
        let listener = tokio::net::TcpListener::bind((host.as_str(), port))
            .await
            .with_context(|| format!("bind {host}:{port}"))?;
        eprintln!(
            "rift-ml-serve: listening on http://{}",
            listener.local_addr()?
        );
        let router = match root {
            Some(root) => rift_ml_serve::control::router(root, app)?,
            None => rift_ml_serve::http::router(app),
        };
        anyhow::Ok(serve_with_drain(listener, router, shutdown_signal(), drain_timeout).await?)
    })?;
    // Dropping the runtime would wait indefinitely on blocking inference threads, including
    // ones whose client disconnected mid-request, so every exit path bounds that wait.
    match drain {
        Drain::Clean => {
            runtime.shutdown_timeout(drain_timeout);
            Ok(())
        }
        Drain::DeadlineExceeded => {
            runtime.shutdown_background();
            bail!(
                "drain deadline of {} ms passed with requests in flight",
                drain_timeout.as_millis()
            )
        }
    }
}

/// Resolve on SIGINT (Ctrl-C) or SIGTERM (container stop), whichever comes first.
async fn shutdown_signal() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut stream) => {
                stream.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => eprintln!("rift-ml-serve: SIGINT, draining"),
        () = terminate => eprintln!("rift-ml-serve: SIGTERM, draining"),
    }
}
