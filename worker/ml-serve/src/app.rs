//! `create_app` state: verified slots, remount checks, retained review data and caches.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};

use crate::catalog::{Catalog, Kit};
use crate::error::{ApiError, ApiResult};
use crate::generation::Generation;
use crate::lake::{MatchIndex, indexed};
use crate::manifest::{self, MODEL_SLOTS};
use crate::onnx::Onnx;
use crate::{choices, draft, entities, pro, ratings, world};

#[derive(Clone)]
pub enum Model {
    Entities(Arc<entities::Entities>),
    World(Arc<world::Runtime>),
    Choices(Arc<choices::ChoiceModel>),
    ChoicesOnnx(Arc<Onnx>),
    Draft(Arc<draft::Value>),
    Ratings(Arc<ratings::Ratings>),
    ProState(Arc<pro::StateSnapshot>),
    ProRapm(Arc<pro::Players>),
    ProDraft(Arc<pro::Draft>),
    ProStyle(Arc<pro::Style>),
}

struct Slot {
    model: Model,
    manifest: Value,
    stamp: Mutex<(BTreeMap<String, i128>, Instant)>,
}

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub lake: PathBuf,
    pub ddragon: PathBuf,
    pub catalog: PathBuf,
}

impl Config {
    /// `RIFT_MODELS`, `RIFT_LAKE`, `RIFT_DDRAGON` with the Python defaults, plus `RIFT_KIT_CATALOG`.
    pub fn from_env() -> Self {
        let var = |k: &str, d: &str| {
            PathBuf::from(
                std::env::var(k)
                    .ok()
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| d.into()),
            )
        };
        let ddragon = var("RIFT_DDRAGON", "data/raw/ddragon");
        Config {
            root: var("RIFT_MODELS", ".agents/artifacts/models"),
            lake: var("RIFT_LAKE", ".agents/artifacts/ml-lake"),
            catalog: var("RIFT_KIT_CATALOG", ".agents/artifacts/rust-ml/kit-catalog"),
            ddragon,
        }
    }
}

/// Slots a route requires (`require(slot)` in `serve/app.py`): every model slot.
pub const READY_SLOTS: [&str; 9] = MODEL_SLOTS;

pub struct App {
    pub review_generation: Option<String>,
    pub root: PathBuf,
    pub lake: PathBuf,
    pub ddragon: PathBuf,
    pub catalog: Arc<Catalog>,
    slots: HashMap<&'static str, Slot>,
    stamp_ttl: Duration,
    pub replays: Map<String, Value>,
    pub probabilities: HashMap<String, f64>,
    index: Mutex<Option<Arc<MatchIndex>>>,
    pub base_cache: Mutex<crate::lru::Lru<String, Arc<crate::review::Base>>>,
    pub products_cache: Mutex<crate::lru::Lru<String, Arc<Map<String, Value>>>>,
    pub form_cache: Mutex<crate::lru::Lru<String, Arc<Vec<crate::lake::FormRow>>>>,
}

fn load_slot(path: &Path, slot: &str, files: &Map<String, Value>) -> Result<Model> {
    Ok(match slot {
        "c1_entities" => Model::Entities(Arc::new(entities::Entities::load(path)?)),
        "c2_world" => Model::World(Arc::new(world::Runtime::load_verified(path)?)),
        "c3_choices" if files.contains_key("cells.json") => {
            Model::Choices(Arc::new(choices::ChoiceModel::load_verified(path)?))
        }
        "p1_state_space" => Model::ProState(Arc::new(pro::StateSnapshot::load_verified(path)?)),
        "p2_rapm" => Model::ProRapm(Arc::new(pro::Players::load(path)?)),
        "p3_pro_draft" => Model::ProDraft(Arc::new(pro::Draft::load(path)?)),
        "p4_style" => Model::ProStyle(Arc::new(pro::Style::load(path)?)),
        "c4_draft" => Model::Draft(Arc::new(draft::Value::load_verified(path)?)),
        "c5_ratings" => Model::Ratings(Arc::new(ratings::Ratings::load_verified(path)?)),
        _ => {
            let graphs: Vec<&String> = files.keys().filter(|n| n.ends_with(".onnx")).collect();
            if graphs.len() != 1 {
                bail!("Expected one ONNX graph");
            }
            Model::ChoicesOnnx(Arc::new(Onnx::load(&path.join(graphs[0]))?))
        }
    })
}

impl App {
    pub fn new(config: Config) -> Self {
        Self::load(config, true)
    }

    fn load(config: Config, flat: bool) -> Self {
        let Config {
            root,
            lake,
            ddragon,
            catalog,
        } = config;
        let stamp_ttl = std::env::var("RIFT_ML_STAMP_TTL_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(Duration::from_millis)
            .unwrap_or(Duration::ZERO);
        type LoadedSlot = (
            Model,
            Value,
            Option<Map<String, Value>>,
            BTreeMap<String, i128>,
        );
        let (slot_results, probabilities) = std::thread::scope(|scope| {
            let mut handles: Vec<(&'static str, _)> = Vec::with_capacity(MODEL_SLOTS.len());
            for slot in MODEL_SLOTS {
                let dir = root.join(slot);
                if !dir.join("manifest.json").is_file() {
                    continue;
                }
                handles.push((
                    slot,
                    scope.spawn(move || -> Result<LoadedSlot> {
                        let stamp = manifest::signature(&dir)?;
                        let target = dir.canonicalize()?;
                        let manifest = manifest::verify(&target, Some(slot))?;
                        let files = manifest["sha256"].as_object().cloned().unwrap_or_default();
                        let model = load_slot(&target, slot, &files)?;
                        let mut loaded_replays = None;
                        let replay_path = target.join("replays.json");
                        if slot == "c5_ratings" && replay_path.exists() {
                            let data: Value = serde_json::from_slice(&std::fs::read(&replay_path)?)
                                .context("replays.json")?;
                            match data {
                                Value::Object(map) => loaded_replays = Some(map),
                                _ => bail!("Invalid replay data"),
                            }
                        }
                        ensure!(
                            stamp == manifest::signature(&target)?
                                && stamp == manifest::signature(&dir)?,
                            "checkpoint changed during startup"
                        );
                        Ok((model, manifest, loaded_replays, stamp))
                    }),
                ));
            }
            let oof_handle = lake
                .parent()
                .filter(|parent| flat && parent.join("oof_c2.parquet").is_file())
                .map(|parent| {
                    let path = parent.join("oof_c2.parquet");
                    scope.spawn(move || {
                        crate::lake::read_probabilities(&path).unwrap_or_else(|e| {
                            eprintln!("rift-ml-serve: cannot read oof_c2.parquet: {e:#}");
                            HashMap::new()
                        })
                    })
                });
            let mut results: Vec<(&'static str, Result<LoadedSlot>)> =
                Vec::with_capacity(handles.len());
            for (slot, handle) in handles {
                let res = handle
                    .join()
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("slot load panicked")));
                results.push((slot, res));
            }
            let probabilities = oof_handle.and_then(|h| h.join().ok()).unwrap_or_default();
            (results, probabilities)
        });
        let mut slots: HashMap<&'static str, Slot> = HashMap::new();
        let mut replays = Map::new();
        for (slot, attempt) in slot_results {
            match attempt {
                Ok((model, manifest, loaded, stamp)) => {
                    if slot == "c2_world" {
                        let entities = match &model {
                            Model::World(runtime) => runtime.entities.clone(),
                            _ => Value::Null,
                        };
                        let mounted = slots
                            .get("c1_entities")
                            .map(|s| s.manifest.clone())
                            .unwrap_or(Value::Null);
                        if !crate::py::eq(&entities, &mounted) {
                            eprintln!(
                                "rift-ml-serve: Cannot load {slot}: Mismatched C1 and C2 checkpoints"
                            );
                            continue;
                        }
                    }
                    if let Some(map) = loaded {
                        replays = map;
                    }
                    slots.insert(
                        slot,
                        Slot {
                            model,
                            manifest,
                            stamp: Mutex::new((stamp, Instant::now())),
                        },
                    );
                }
                Err(error) => eprintln!("rift-ml-serve: Cannot load {slot}: {error:#}"),
            }
        }
        let app = App {
            review_generation: None,
            root,
            lake,
            ddragon,
            catalog: Arc::new(Catalog::new(catalog)),
            slots,
            stamp_ttl,
            replays,
            probabilities,
            index: Mutex::new(None),
            base_cache: Mutex::new(crate::lru::Lru::new(32)),
            products_cache: Mutex::new(crate::lru::Lru::new(64)),
            form_cache: Mutex::new(crate::lru::Lru::new(64)),
        };
        if flat && app.slots.contains_key("c5_ratings") {
            match MatchIndex::build(&app.lake) {
                Ok(index) => {
                    let patches = index.patches().to_vec();
                    *app.index.lock().unwrap() = Some(Arc::new(index));
                    for patch in patches {
                        if app.catalog.kit(Some(&Value::String(patch))).is_err() {
                            eprintln!("rift-ml-serve: Retained review data incomplete");
                            break;
                        }
                    }
                }
                Err(_) => eprintln!("rift-ml-serve: Retained review data incomplete"),
            }
        }
        app
    }

    pub fn from_generation(config: Config, root: &Path) -> Result<Self> {
        let id = crate::generation::digest_of_lake(root, &config.lake)?;
        // Verify the cold data and the independent model release concurrently.
        // The gateway's six-second budget includes both and the first review.
        std::thread::scope(|scope| {
            let data = scope.spawn(|| Generation::open(root, &id));
            let models = Self::load(config, false);
            models.install(
                data.join()
                    .map_err(|_| anyhow::anyhow!("review load failed"))??,
            )
        })
    }

    pub fn prepare_review_index(config: Config, output: &Path) -> Result<Value> {
        let binding = indexed::release(&config)?;
        let models = Self::load(config.clone(), false);
        models.check_review_release(&[])?;
        indexed::prepare(&config, output, binding, |patches| {
            models.check_review_release(patches)
        })
    }

    pub fn from_review_index(config: Config, receipt: &Path) -> Result<Self> {
        let binding = indexed::release(&config)?;
        std::thread::scope(|scope| {
            let data = scope.spawn(|| indexed::open(&config.lake, receipt, &binding));
            let mut app = Self::load(config.clone(), false);
            let (index, probabilities) = data
                .join()
                .map_err(|_| anyhow::anyhow!("review index load failed"))??;
            app.check_review_release(index.patches())?;
            ensure!(
                binding == indexed::release(&config)?,
                "review release changed during startup"
            );
            app.index = Mutex::new(Some(Arc::new(index)));
            app.probabilities = probabilities;
            Ok(app)
        })
    }

    fn check_review_release(&self, patches: &[String]) -> Result<()> {
        ensure!(
            self.probabilities.is_empty()
                && self.replays.is_empty()
                && !self.root.join("c5_ratings/replays.json").try_exists()?,
            "cannot reuse predictions with a different review generation"
        );
        ensure!(self.review_graph_ready(), "missing C2 branches graph");
        self.catalog.seal()?;
        ensure!(self.ready().0, "missing model slots or catalog");
        let entities = self.entities()?;
        for patch in patches {
            ensure!(
                entities.patch_index(patch).is_some(),
                "unsupported review patch {patch}"
            );
            self.kit(Some(&Value::String(patch.clone())))?;
        }
        Ok(())
    }

    fn install(mut self, generation: Generation) -> Result<Self> {
        self.check_review_release(generation.index.patches())?;
        self.review_generation = Some(generation.digest);
        self.lake = generation.dir;
        self.index = Mutex::new(Some(Arc::new(generation.index)));
        Ok(self)
    }

    /// Checkpoint runtimes are immutable. Review, form and product caches all
    /// depend on history and therefore belong to exactly one generation.
    pub(crate) fn stage(&self, generation: Generation) -> Result<Self> {
        ensure!(
            self.review_generation.is_some() && self.ready().0,
            "no verified source models"
        );
        let slots = self
            .slots
            .iter()
            .map(|(name, slot)| {
                (
                    *name,
                    Slot {
                        model: slot.model.clone(),
                        manifest: slot.manifest.clone(),
                        stamp: Mutex::new(slot.stamp.lock().unwrap().clone()),
                    },
                )
            })
            .collect();
        Self {
            review_generation: None,
            root: self.root.clone(),
            lake: generation.dir.clone(),
            ddragon: self.ddragon.clone(),
            catalog: self.catalog.clone(),
            slots,
            stamp_ttl: self.stamp_ttl,
            replays: Map::new(),
            probabilities: HashMap::new(),
            index: Mutex::new(None),
            base_cache: Mutex::new(crate::lru::Lru::new(32)),
            products_cache: Mutex::new(crate::lru::Lru::new(64)),
            form_cache: Mutex::new(crate::lru::Lru::new(64)),
        }
        .install(generation)
    }

    /// `mounted(slot)`: re-verify the manifest whenever the directory signature changes.
    pub fn mounted(&self, slot: &str) -> bool {
        let Some(entry) = self.slots.get(slot) else {
            return false;
        };
        if !self.stamp_ttl.is_zero() && entry.stamp.lock().unwrap().1.elapsed() < self.stamp_ttl {
            return true;
        }
        let dir = self.root.join(slot);
        let Ok(current) = manifest::signature(&dir) else {
            return false;
        };
        let mut stamp = entry.stamp.lock().unwrap();
        if current != stamp.0 {
            match manifest::verify(&dir, Some(slot)) {
                Ok(data) if crate::py::eq(&data, &entry.manifest) => stamp.0 = current,
                _ => return false,
            }
        }
        stamp.1 = Instant::now();
        true
    }

    fn require(&self, slot: &str) -> ApiResult<&Model> {
        if !self.mounted(slot) {
            return Err(ApiError::Untrained(slot.into()));
        }
        Ok(&self.slots[slot].model)
    }

    pub fn loaded(&self, slot: &str) -> Option<&Model> {
        self.slots.get(slot).map(|s| &s.model)
    }

    pub fn entities(&self) -> ApiResult<Arc<entities::Entities>> {
        match self.require("c1_entities")? {
            Model::Entities(m) => Ok(m.clone()),
            _ => Err(ApiError::Internal("slot type".into())),
        }
    }

    pub fn world(&self) -> ApiResult<Arc<world::Runtime>> {
        match self.require("c2_world")? {
            Model::World(m) => Ok(m.clone()),
            _ => Err(ApiError::Internal("slot type".into())),
        }
    }

    pub fn require_model(&self, slot: &str) -> ApiResult<&Model> {
        self.require(slot)
    }

    pub fn health(&self) -> Value {
        let mut slots = Map::new();
        for slot in MODEL_SLOTS {
            let ready = self.mounted(slot);
            let sha = if ready {
                self.slots[slot].manifest["sha256"].clone()
            } else {
                json!({})
            };
            slots.insert(slot.into(), json!({"checkpoint": ready, "sha256": sha}));
        }
        json!({"slots": slots})
    }

    fn review_graph_ready(&self) -> bool {
        matches!(self.loaded("c2_world"), Some(Model::World(runtime)) if runtime.branches.is_some())
    }

    /// Readiness: every slot a route requires is mounted and verified, and every catalog patch
    /// loads. Unlike `health`, this fails closed so a load balancer never routes to a partial
    /// server.
    pub fn ready(&self) -> (bool, Value) {
        let missing: Vec<&str> = READY_SLOTS
            .iter()
            .copied()
            .filter(|slot| !self.mounted(slot))
            .collect();
        let catalog = self.catalog.patches().and_then(|patches| {
            if patches.is_empty() {
                return Err(ApiError::DataUnavailable("empty catalog".into()));
            }
            for patch in &patches {
                self.catalog.kit(Some(&Value::String(patch.clone())))?;
            }
            Ok(patches)
        });
        let graph_ready = self.review_graph_ready();
        let ok = missing.is_empty()
            && catalog.is_ok()
            && self
                .index
                .lock()
                .unwrap()
                .as_ref()
                .is_none_or(|index| graph_ready && index.intact());
        let body = json!({
            "ready": ok,
            "reviewGraphReady": graph_ready,
            "missingSlots": missing,
            "catalogPatches": catalog.as_ref().map(|p| json!(p)).unwrap_or(json!([])),
            "catalogReady": catalog.is_ok(),
        });
        (ok, body)
    }

    /// `catalog(patch)`.
    pub fn kit(&self, patch: Option<&Value>) -> ApiResult<Arc<Kit>> {
        self.catalog.kit(patch)
    }

    pub fn match_index(&self) -> ApiResult<Arc<MatchIndex>> {
        let mut guard = self.index.lock().unwrap();
        if let Some(index) = guard.as_ref() {
            if !index.intact() {
                return Err(ApiError::DataUnavailable("review files changed".into()));
            }
            return Ok(index.clone());
        }
        // Without an index Python reads the lake on every request; a missing file is data_unavailable.
        let index = Arc::new(
            MatchIndex::build(&self.lake)
                .map_err(|e| ApiError::DataUnavailable(format!("{e:#}")))?,
        );
        *guard = Some(index.clone());
        Ok(index)
    }
}
