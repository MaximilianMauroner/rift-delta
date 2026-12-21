//! HTTP layer: FastAPI's body parsing, error rendering and routing for `create_app`.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::{Value, json};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::app::App;
use crate::error::{ApiError, ApiResult};
use crate::{py, pyjson};

fn render(result: ApiResult<Value>) -> Response {
    let result = result.and_then(|v| py::check_finite(&v).map(|_| v));
    match result {
        Ok(value) => json_response(StatusCode::OK, &value),
        Err(error) => {
            if let ApiError::Internal(message) = &error {
                eprintln!("rift-ml-serve: internal error: {message}");
            }
            let status =
                StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            match error.body() {
                Some(body) => json_response(status, &body),
                None => (
                    status,
                    [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                    "Internal Server Error",
                )
                    .into_response(),
            }
        }
    }
}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_default();
    (status, [(header::CONTENT_TYPE, "application/json")], body).into_response()
}

fn is_json(headers: &HeaderMap) -> bool {
    let Some(ct) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let main = ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let Some((kind, subtype)) = main.split_once('/') else {
        return false;
    };
    kind == "application" && (subtype == "json" || subtype.ends_with("+json"))
}

/// `body: dict` as FastAPI parses it.
pub fn parse_body(headers: &HeaderMap, bytes: &[u8]) -> ApiResult<Value> {
    if bytes.is_empty() {
        return Err(ApiError::Validation(
            json!([{"type": "missing", "loc": ["body"], "msg": "Field required", "input": null}]),
        ));
    }
    let value = if is_json(headers) {
        let text = std::str::from_utf8(bytes).map_err(|_| bad_body())?;
        pyjson::loads(text).map_err(|(pos, msg)| {
            ApiError::Validation(json!([{"type": "json_invalid", "loc": ["body", pos], "msg": "JSON decode error", "input": {}, "ctx": {"error": msg}}]))
        })?
    } else {
        Value::String(String::from_utf8_lossy(bytes).into_owned())
    };
    if !value.is_object() {
        return Err(ApiError::Validation(
            json!([{"type": "dict_type", "loc": ["body"], "msg": "Input should be a valid dictionary", "input": value}]),
        ));
    }
    Ok(value)
}

fn bad_body() -> ApiError {
    ApiError::Validation(Value::String("There was an error parsing the body".into()))
}

type Handler = fn(&App, &Value) -> ApiResult<Value>;

/// Default for `RIFT_ML_MAX_CONCURRENCY`: inference calls running at once.
pub const DEFAULT_CONCURRENCY: usize = 4;

/// Default for `RIFT_ML_QUEUE_TIMEOUT_MS`: how long a request may wait for an inference permit
/// before it is refused with 503 `overloaded`. Well under the supervisor's 15 s request timeout,
/// so a burst sheds load instead of piling up requests that will time out anyway.
pub const DEFAULT_QUEUE_TIMEOUT: Duration = Duration::from_millis(5_000);

/// Default for `RIFT_ML_DRAIN_TIMEOUT_MS`: how long SIGINT/SIGTERM waits for in-flight requests.
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_millis(10_000);

/// Router state: the app plus a bound on concurrent blocking inference calls, so a burst
/// queues briefly instead of thrashing CPU and memory with unbounded blocking threads.
#[derive(Clone)]
pub struct Shared {
    pub app: Arc<App>,
    pub permits: Arc<Semaphore>,
    /// Longest wait for a permit before the request is refused as `overloaded`.
    pub queue_timeout: Duration,
}

pub(crate) type Live = Arc<RwLock<Arc<App>>>;

#[derive(Clone)]
struct Serving {
    live: Live,
    permits: Arc<Semaphore>,
    queue_timeout: Duration,
}

impl Serving {
    // Pin the App before queueing. The write lock is held for an Arc swap only.
    fn snapshot(&self) -> Shared {
        Shared {
            app: self.live.read().unwrap().clone(),
            permits: self.permits.clone(),
            queue_timeout: self.queue_timeout,
        }
    }
}

/// `RIFT_ML_MAX_CONCURRENCY`, clamped to at least one.
pub fn concurrency_from_env() -> usize {
    parse_concurrency(std::env::var("RIFT_ML_MAX_CONCURRENCY").ok().as_deref())
}

pub fn parse_concurrency(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_CONCURRENCY)
        .max(1)
}

/// `RIFT_ML_QUEUE_TIMEOUT_MS`. `0` refuses any request that cannot start at once.
pub fn queue_timeout_from_env() -> Duration {
    parse_millis(
        std::env::var("RIFT_ML_QUEUE_TIMEOUT_MS").ok().as_deref(),
        DEFAULT_QUEUE_TIMEOUT,
    )
}

/// `RIFT_ML_DRAIN_TIMEOUT_MS`. `0` exits as soon as the listener stops.
pub fn drain_timeout_from_env() -> Duration {
    parse_millis(
        std::env::var("RIFT_ML_DRAIN_TIMEOUT_MS").ok().as_deref(),
        DEFAULT_DRAIN_TIMEOUT,
    )
}

/// Whole milliseconds, or `default` when unset or not a non-negative integer.
pub fn parse_millis(value: Option<&str>, default: Duration) -> Duration {
    value
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(default)
}

/// Wait at most `timeout` for an inference permit. A permit that is free now is always taken,
/// even with a zero timeout.
pub async fn acquire_permit(
    permits: &Arc<Semaphore>,
    timeout: Duration,
) -> ApiResult<OwnedSemaphorePermit> {
    match tokio::time::timeout(timeout, permits.clone().acquire_owned()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(ApiError::Internal("inference limiter closed".into())),
        Err(_) => Err(ApiError::Overloaded),
    }
}

/// How a drained server stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Drain {
    /// Every in-flight request finished before the deadline.
    Clean,
    /// The drain deadline passed with requests still running; the caller should exit anyway.
    DeadlineExceeded,
}

/// Serve `router` until `shutdown` resolves, then let in-flight requests finish for at most
/// `drain_timeout`. Without the bound a stuck inference call would keep the process alive
/// until the supervisor or container runtime kills it.
pub async fn serve_with_drain(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
    drain_timeout: Duration,
) -> std::io::Result<Drain> {
    let (signalled, on_signal) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown.await;
            let _ = signalled.send(());
        })
        .into_future();
    let deadline = async move {
        if on_signal.await.is_err() {
            // The server finished without a shutdown signal; let it win the select.
            std::future::pending::<()>().await;
        }
        tokio::time::sleep(drain_timeout).await;
    };
    tokio::select! {
        result = server => result.map(|()| Drain::Clean),
        () = deadline => Ok(Drain::DeadlineExceeded),
    }
}

async fn dispatch(state: Shared, headers: HeaderMap, bytes: Bytes, handler: Handler) -> Response {
    let _permit = match acquire_permit(&state.permits, state.queue_timeout).await {
        Ok(permit) => permit,
        Err(error) => return render(Err(error)),
    };
    let app = state.app;
    let result = tokio::task::spawn_blocking(move || {
        let body = match parse_body(&headers, &bytes) {
            Ok(body) => body,
            Err(ApiError::Validation(Value::String(message))) => {
                return Err(ApiError::Validation(Value::String(message)));
            }
            Err(e) => return Err(e),
        };
        handler(&app, &body)
    })
    .await
    .unwrap_or_else(|e| Err(ApiError::Internal(format!("handler panicked: {e}"))));
    if let Err(ApiError::Validation(Value::String(message))) = &result {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({"detail": message}).to_string(),
        )
            .into_response();
    }
    render(result)
}

macro_rules! route {
    ($name:ident, $handler:path) => {
        async fn $name(State(state): State<Serving>, headers: HeaderMap, bytes: Bytes) -> Response {
            dispatch(state.snapshot(), headers, bytes, $handler).await
        }
    };
}

route!(draft_route, crate::routes::draft);
route!(builds_route, crate::routes::builds);
route!(grade_route, crate::routes::grade);
route!(analyze_route, crate::routes::analyze);
async fn match_route(State(state): State<Serving>, headers: HeaderMap, bytes: Bytes) -> Response {
    let snapshot = state.snapshot();
    let generation = snapshot.app.review_generation.clone();
    let mut response = dispatch(snapshot, headers, bytes, crate::routes::review).await;
    if let Some(id) = generation {
        response.headers_mut().insert(
            "x-rift-review-generation",
            id.parse().expect("verified digest"),
        );
    }
    response
}

async fn health_route(State(state): State<Serving>) -> Response {
    let app = state.snapshot().app;
    let result = tokio::task::spawn_blocking(move || Ok(app.health()))
        .await
        .unwrap_or_else(|e| Err(ApiError::Internal(e.to_string())));
    render(result)
}

/// `200` only when every required slot and catalog patch is loaded and verified, else `503`.
async fn ready_route(State(state): State<Serving>) -> Response {
    let app = state.snapshot().app;
    match tokio::task::spawn_blocking(move || app.ready()).await {
        Ok((true, body)) => json_response(StatusCode::OK, &body),
        Ok((false, body)) => json_response(StatusCode::SERVICE_UNAVAILABLE, &body),
        Err(e) => render(Err(ApiError::Internal(e.to_string()))),
    }
}

async fn not_found() -> Response {
    json_response(StatusCode::NOT_FOUND, &json!({"detail": "Not Found"}))
}

async fn method_not_allowed() -> Response {
    json_response(
        StatusCode::METHOD_NOT_ALLOWED,
        &json!({"detail": "Method Not Allowed"}),
    )
}

pub fn router(app: Arc<App>) -> Router {
    router_with_limits(app, concurrency_from_env(), queue_timeout_from_env())
}

pub fn router_with_limit(app: Arc<App>, limit: usize) -> Router {
    router_with_limits(app, limit, DEFAULT_QUEUE_TIMEOUT)
}

pub fn router_with_limits(app: Arc<App>, limit: usize, queue_timeout: Duration) -> Router {
    router_with_state(Shared {
        app,
        permits: Arc::new(Semaphore::new(limit.max(1))),
        queue_timeout,
    })
}

/// The router over caller-built state, so tests can hold permits themselves.
pub fn router_with_state(state: Shared) -> Router {
    router_live(
        Arc::new(RwLock::new(state.app)),
        state.permits,
        state.queue_timeout,
    )
}

pub(crate) fn router_live(live: Live, permits: Arc<Semaphore>, queue_timeout: Duration) -> Router {
    let state = Serving {
        live,
        permits,
        queue_timeout,
    };
    Router::new()
        .route(
            "/api/models/health",
            get(health_route).fallback(method_not_allowed),
        )
        .route(
            "/api/models/ready",
            get(ready_route).fallback(method_not_allowed),
        )
        .route(
            "/api/coach/draft/recommend",
            post(draft_route).fallback(method_not_allowed),
        )
        .route(
            "/api/coach/builds/evaluate",
            post(builds_route).fallback(method_not_allowed),
        )
        .route(
            "/api/coach/review/match",
            post(match_route).fallback(method_not_allowed),
        )
        .route(
            "/api/coach/profile/analyze",
            post(analyze_route).fallback(method_not_allowed),
        )
        .route(
            "/api/pro/draft/grade",
            post(grade_route).fallback(method_not_allowed),
        )
        .fallback(not_found)
        .with_state(state)
}
