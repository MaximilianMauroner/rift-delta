//! Kit catalogs exported by `rift_ml.lake.catalog_export`, resolved like
//! `resolve_ddragon_patch_dir` (`UnsupportedPatch` versus an incomplete patch directory).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;

use crate::error::{ApiError, ApiResult, internal};

#[derive(Debug, Clone)]
pub struct Champion {
    pub name: String,
    pub physical: f64,
    pub magic: f64,
}

#[derive(Debug, Clone)]
pub struct StoreItem {
    pub trinket: bool,
    pub stacks: f64,
}

#[derive(Debug)]
pub struct Kit {
    pub patch: String,
    pub champions: HashMap<i64, Champion>,
    pub items: HashMap<i64, String>,
    /// `item.json` `data`, keyed by the string item id.
    pub store: HashMap<String, StoreItem>,
}

struct CachedIndex {
    stamp: (std::time::SystemTime, u64),
    patches: Vec<String>,
    directories: Option<Vec<String>>,
}

pub struct Catalog {
    dir: PathBuf,
    cache: Mutex<HashMap<String, Arc<Kit>>>,
    index_cache: Mutex<Option<CachedIndex>>,
    sealed: OnceLock<(Vec<String>, Option<Vec<String>>)>,
}

fn patch_key(name: &str) -> Vec<i64> {
    name.split('.')
        .map(|p| {
            if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) {
                p.parse().unwrap_or(0)
            } else {
                0
            }
        })
        .collect()
}

fn unavailable(message: &str) -> ApiError {
    ApiError::DataUnavailable(message.into())
}

impl Catalog {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Catalog {
            dir: dir.into(),
            cache: Mutex::new(HashMap::new()),
            index_cache: Mutex::new(None),
            sealed: OnceLock::new(),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn index(&self) -> ApiResult<(Vec<String>, Option<Vec<String>>)> {
        if let Some(index) = self.sealed.get() {
            return Ok(index.clone());
        }
        let index_path = self.dir.join("index.json");
        let meta = fs::metadata(&index_path)
            .map_err(|_| unavailable("No Data Dragon patch directories found"))?;
        let stamp = (meta.modified().unwrap_or(std::time::UNIX_EPOCH), meta.len());
        if let Some(cached) = self.index_cache.lock().unwrap().as_ref()
            && cached.stamp == stamp
        {
            return Ok((cached.patches.clone(), cached.directories.clone()));
        }
        let text = fs::read_to_string(&index_path)
            .map_err(|_| unavailable("No Data Dragon patch directories found"))?;
        let data: Value =
            serde_json::from_str(&text).map_err(|e| internal(format!("index.json: {e}")))?;
        let strings = |key: &str| -> Option<Vec<String>> {
            data.get(key)?.as_array().map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
        };
        let mut patches = strings("patches").unwrap_or_default();
        patches.sort_by_key(|p| patch_key(p));
        let directories = strings("directories");
        *self.index_cache.lock().unwrap() = Some(CachedIndex {
            stamp,
            patches: patches.clone(),
            directories: directories.clone(),
        });
        Ok((patches, directories))
    }

    /// An incremental release keeps its validated kits and patch resolution
    /// together across data switches. A new kit release needs a new worker.
    pub(crate) fn seal(&self) -> ApiResult<()> {
        if self.sealed.get().is_none() {
            let index = self.index()?;
            for name in &index.0 {
                self.kit(Some(&Value::String(name.clone())))?;
            }
            let _ = self.sealed.set(index);
        }
        Ok(())
    }

    /// `resolve_ddragon_patch_dir(root, patch).name`.
    pub fn resolve(&self, patch: Option<&Value>) -> ApiResult<String> {
        let (patches, directories) = self.index()?;
        if patches.is_empty() {
            return Err(unavailable("No Data Dragon patch directories found"));
        }
        let patch = match patch {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.is_empty() => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(v) if !crate::py::truthy(v) => None,
            // `patch.strip()` on a non-string.
            Some(_) => return Err(internal("AttributeError: strip")),
        };
        let Some(patch) = patch else {
            return Ok(patches[patches.len() - 1].clone());
        };
        let norm = patch.trim_matches(|c: char| c.is_whitespace());
        let matches = |name: &str| name == norm || name.starts_with(&format!("{norm}."));
        if let Some(found) = patches.iter().rev().find(|name| matches(name)) {
            return Ok(found.clone());
        }
        if directories
            .unwrap_or_default()
            .iter()
            .any(|name| matches(name))
        {
            return Err(unavailable("Incomplete patch data"));
        }
        Err(ApiError::UnsupportedPatch(patch.to_string()))
    }

    /// Patch directory names listed in `index.json`, oldest first.
    pub fn patches(&self) -> ApiResult<Vec<String>> {
        Ok(self.index()?.0)
    }

    pub fn kit(&self, patch: Option<&Value>) -> ApiResult<Arc<Kit>> {
        let name = self.resolve(patch)?;
        if let Some(kit) = self.cache.lock().unwrap().get(&name) {
            return Ok(kit.clone());
        }
        let kit = Arc::new(load_kit(&self.dir.join(format!("{name}.json")))?);
        self.cache.lock().unwrap().insert(name, kit.clone());
        Ok(kit)
    }
}

fn load_kit(path: &Path) -> ApiResult<Kit> {
    let text = fs::read_to_string(path).map_err(|_| unavailable("missing catalog patch"))?;
    let data: Value = serde_json::from_str(&text).map_err(|e| internal(format!("catalog: {e}")))?;
    let mut champions = HashMap::new();
    for (id, row) in data["champions"].as_object().into_iter().flatten() {
        let feature = |k: &str| row["features"][k].as_f64().unwrap_or(0.0);
        champions.insert(
            id.parse::<i64>().map_err(|_| internal("champion id"))?,
            Champion {
                name: row["name"].as_str().unwrap_or_default().to_string(),
                physical: feature("physical_damage_share"),
                magic: feature("magic_damage_share"),
            },
        );
    }
    let mut items = HashMap::new();
    for (id, row) in data["items"].as_object().into_iter().flatten() {
        items.insert(
            id.parse::<i64>().map_err(|_| internal("item id"))?,
            row["name"].as_str().unwrap_or_default().to_string(),
        );
    }
    let mut store = HashMap::new();
    for (id, row) in data["store"].as_object().into_iter().flatten() {
        let trinket = row
            .get("tags")
            .and_then(Value::as_array)
            .is_some_and(|tags| tags.iter().any(|t| t.as_str() == Some("Trinket")));
        let stacks = row.get("stacks").and_then(Value::as_f64).unwrap_or(1.0);
        store.insert(id.clone(), StoreItem { trinket, stacks });
    }
    Ok(Kit {
        patch: data["patch"].as_str().unwrap_or_default().to_string(),
        champions,
        items,
        store,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn catalog(directories: Option<Vec<&str>>) -> (tempfile::TempDir, Catalog) {
        let dir = tempfile::tempdir().unwrap();
        let mut index = json!({"version": 1, "patches": ["16.9.1", "16.10.1", "16.24.1"]});
        if let Some(d) = directories {
            index["directories"] = json!(d);
        }
        fs::write(dir.path().join("index.json"), index.to_string()).unwrap();
        for p in ["16.9.1", "16.10.1", "16.24.1"] {
            let body = json!({"patch": p, "champions": {"1": {"name": "Annie", "features": {"physical_damage_share": 0.1, "magic_damage_share": 0.9}}}, "items": {"1001": {"name": "Boots"}}, "store": {"3340": {"tags": ["Trinket"]}}});
            fs::write(dir.path().join(format!("{p}.json")), body.to_string()).unwrap();
        }
        let c = Catalog::new(dir.path());
        (dir, c)
    }

    #[test]
    fn resolves_like_ddragon() {
        let (_dir, c) = catalog(Some(vec!["16.10.1", "16.24.1", "16.25.1", "16.9.1"]));
        assert_eq!(c.resolve(None).unwrap(), "16.24.1");
        assert_eq!(c.resolve(Some(&json!("16.10"))).unwrap(), "16.10.1");
        assert_eq!(c.resolve(Some(&json!(" 16.9 "))).unwrap(), "16.9.1");
        assert_eq!(c.resolve(Some(&json!(""))).unwrap(), "16.24.1");
        assert!(matches!(
            c.resolve(Some(&json!("16.25"))),
            Err(ApiError::DataUnavailable(_))
        ));
        assert!(
            matches!(c.resolve(Some(&json!("15.1"))), Err(ApiError::UnsupportedPatch(p)) if p == "15.1")
        );
        assert!(matches!(
            c.resolve(Some(&json!(16))),
            Err(ApiError::Internal(_))
        ));
        let kit = c.kit(Some(&json!("16.24"))).unwrap();
        assert_eq!(kit.champions[&1].name, "Annie");
        assert!(kit.store["3340"].trinket);
    }

    #[test]
    fn missing_catalog_is_unavailable() {
        let c = Catalog::new("/nonexistent/catalog");
        assert!(matches!(c.resolve(None), Err(ApiError::DataUnavailable(_))));
    }
}
