//! Private supervisor protocol, available only on the inherited stdin/stdout
//! pipes. A candidate has its own router and no network listener.
use std::collections::HashSet;
use std::io::{BufRead, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use anyhow::{Context, Result, bail, ensure};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::Request;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tower::ServiceExt;

use crate::app::App;
use crate::generation::Generation;
use crate::http::{self, Live};

const READY: &str = "/api/models/ready";
const DRAFT: &str = "/api/coach/draft/recommend";
const BUILDS: &str = "/api/coach/builds/evaluate";
const REVIEW: &str = "/api/coach/review/match";

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Stage { generation: String },
    Request { path: String, body: Value },
    Reviews { matches: [String; 2] },
    Commit { generation: String },
    Abort,
}

struct Candidate {
    app: Arc<App>,
    router: Router,
    required: HashSet<String>,
    checked: HashSet<String>,
}

impl Candidate {
    async fn fetch(&self, path: &str, body: Value) -> Result<Value> {
        let request = match (path, &body) {
            (READY, Value::Null) => Request::get(path).body(Body::empty())?,
            (DRAFT | BUILDS | REVIEW, Value::Object(_)) => Request::post(path)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&body)?))?,
            _ => bail!("invalid candidate request"),
        };
        let response = self.router.clone().oneshot(request).await?;
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), 8 << 20).await?;
        let result: Value = serde_json::from_slice(&bytes)?;
        if status == 200 && path == REVIEW {
            let id = body["matchId"].as_str().context("missing probe id")?;
            ensure!(result["matchId"] == id, "review id mismatch");
        }
        Ok(json!({"ok": true, "status": status, "body": result}))
    }

    fn record(&mut self, path: &str, reply: &Value) {
        if reply["status"] == 200 {
            self.checked.insert(path.to_owned());
            if path == REVIEW
                && let Some(id) = reply["body"]["matchId"].as_str()
            {
                self.required.remove(id);
            }
        }
    }

    // Keep one command/ack on the pipe while exercising both real review
    // routes concurrently. With a small public inference limit, serialize.
    async fn reviews(&mut self, [first, second]: [String; 2], parallel: bool) -> Result<Value> {
        let a = self.fetch(REVIEW, json!({"matchId":first}));
        let b = self.fetch(REVIEW, json!({"matchId":second}));
        let (a, b) = if parallel {
            tokio::join!(a, b)
        } else {
            (a.await, b.await)
        };
        let replies = [a?, b?];
        for reply in &replies {
            self.record(REVIEW, reply);
        }
        Ok(json!({"ok":true, "reviews":replies}))
    }
}

struct Controller {
    root: PathBuf,
    live: Live,
    permits: Arc<Semaphore>,
    staged: Option<Candidate>,
}

impl Controller {
    fn run(&mut self, command: Command, runtime: &tokio::runtime::Handle) -> Result<Value> {
        match command {
            Command::Stage { generation } => {
                self.staged = None;
                let data = Generation::open(&self.root, &generation)?;
                let reused = data.reused;
                let required = [
                    data.manifest.probe_new.clone(),
                    data.manifest.probe_changed.clone(),
                ]
                .into_iter()
                .flatten()
                .collect();
                let previous = self.live.read().unwrap().clone();
                let app = Arc::new(previous.stage(data)?);
                self.staged = Some(Candidate {
                    router: http::router_with_state(http::Shared {
                        app: app.clone(),
                        permits: self.permits.clone(),
                        queue_timeout: http::queue_timeout_from_env(),
                    }),
                    app,
                    required,
                    checked: HashSet::new(),
                });
                Ok(json!({"ok":true, "generation":generation, "reused":reused}))
            }
            Command::Request { path, body } => {
                let staged = self.staged.as_mut().context("no staged generation")?;
                let reply = runtime.block_on(staged.fetch(&path, body))?;
                staged.record(&path, &reply);
                Ok(reply)
            }
            Command::Reviews { matches } => {
                let staged = self.staged.as_mut().context("no staged generation")?;
                let available = self.permits.available_permits();
                let parallel =
                    available > 2 || (available == 2 && !http::queue_timeout_from_env().is_zero());
                runtime.block_on(staged.reviews(matches, parallel))
            }
            Command::Commit { generation } => {
                let staged = self.staged.as_ref().context("no staged generation")?;
                ensure!(
                    staged.app.review_generation.as_ref() == Some(&generation),
                    "generation mismatch"
                );
                ensure!(
                    staged.required.is_empty()
                        && [READY, DRAFT, BUILDS, REVIEW]
                            .iter()
                            .all(|path| staged.checked.contains(*path)),
                    "candidate probes incomplete"
                );
                ensure!(
                    staged.app.ready().0 && staged.app.match_index()?.intact(),
                    "staged data changed"
                );
                let next = self.staged.take().unwrap().app;
                let old = std::mem::replace(&mut *self.live.write().unwrap(), next);
                drop(old);
                Ok(json!({"ok":true, "generation":generation}))
            }
            Command::Abort => {
                self.staged = None;
                Ok(json!({"ok":true}))
            }
        }
    }

    fn listen(&mut self, runtime: tokio::runtime::Handle) -> Result<()> {
        let mut input = std::io::stdin().lock();
        let mut output = std::io::stdout().lock();
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            if input.by_ref().take(1 << 20).read_until(b'\n', &mut bytes)? == 0 {
                return Ok(());
            }
            ensure!(bytes.last() == Some(&b'\n'), "truncated control command");
            let reply = serde_json::from_slice(&bytes)
                .map_err(Into::into)
                .and_then(|command| self.run(command, &runtime))
                .unwrap_or_else(|error| {
                    eprintln!("rift-ml-serve: review command failed: {error:#}");
                    json!({"ok":false, "error":"review command failed"})
                });
            serde_json::to_writer(&mut output, &reply)?;
            output.write_all(b"\n")?;
            output.flush()?;
        }
    }
}

pub fn router(root: PathBuf, app: Arc<App>) -> Result<Router> {
    let live = Arc::new(RwLock::new(app));
    let permits = Arc::new(Semaphore::new(http::concurrency_from_env()));
    let router = http::router_live(
        live.clone(),
        permits.clone(),
        http::queue_timeout_from_env(),
    );
    let mut controller = Controller {
        root,
        live,
        permits,
        staged: None,
    };
    let runtime = tokio::runtime::Handle::current();
    std::thread::Builder::new()
        .name("review-control".to_string())
        .spawn(move || {
            if let Err(error) = controller.listen(runtime) {
                eprintln!("rift-ml-serve: control pipe failed: {error:#}");
            }
        })?;
    Ok(router)
}
