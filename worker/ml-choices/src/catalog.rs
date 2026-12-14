//! Kit catalog exported by `rift_ml.lake.catalog_export` (one JSON per Data Dragon patch dir).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{Context, Result, anyhow};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Legendary,
    Boot,
    Component,
    Other,
}

#[derive(Clone, Debug)]
pub struct ItemInfo {
    pub item_id: i64,
    pub gold_total: i64,
    pub tier: Tier,
    pub purchasable: bool,
}

/// One raw `item.json` entry, reduced to what `lake.timeline.Inventory` reads.
#[derive(Clone, Debug, Default)]
pub struct StoreItem {
    /// `"total" in gold` and its value.
    pub total: Option<i64>,
    pub sell: Option<i64>,
    pub trinket: bool,
    pub stacks_gt1: bool,
}

pub type Store = HashMap<i64, StoreItem>;

#[derive(Debug, Default)]
pub struct Kit {
    /// magic_damage_share, physical_damage_share, tag_tank.
    pub champions: HashMap<i64, [f64; 3]>,
    pub items: HashMap<i64, ItemInfo>,
    pub rune_rows: Vec<Vec<Vec<i64>>>,
    pub store: Store,
}

pub const SHARDS: [[i64; 3]; 3] = [[5008, 5005, 5007], [5008, 5010, 5001], [5011, 5013, 5001]];

fn int(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
}

/// Parse a JSON object key the way Python's `str(int)` would produce it.
fn canonical_key(k: &str) -> Option<i64> {
    let v: i64 = k.parse().ok()?;
    (v.to_string() == k).then_some(v)
}

pub fn parse_store(data: &Value) -> Result<Store> {
    let obj = data
        .as_object()
        .ok_or_else(|| anyhow!("store is not an object"))?;
    let mut store = HashMap::with_capacity(obj.len());
    for (k, desc) in obj {
        let Some(id) = canonical_key(k) else { continue };
        let gold = desc.get("gold");
        let total = gold.and_then(|g| g.get("total")).and_then(int);
        let sell = gold.and_then(|g| g.get("sell")).and_then(int);
        let trinket = desc
            .get("tags")
            .and_then(Value::as_array)
            .is_some_and(|t| t.iter().any(|x| x.as_str() == Some("Trinket")));
        let stacks_gt1 = desc
            .get("stacks")
            .and_then(Value::as_f64)
            .is_some_and(|s| s > 1.0);
        store.insert(
            id,
            StoreItem {
                total,
                sell,
                trinket,
                stacks_gt1,
            },
        );
    }
    Ok(store)
}

pub fn parse_kit(dir: &str, doc: &Value) -> Result<Kit> {
    let mut kit = Kit::default();
    let champions = doc
        .get("champions")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("{dir}: champions missing"))?;
    for (k, prof) in champions {
        let id: i64 = k.parse().with_context(|| format!("champion id {k}"))?;
        let f = prof
            .get("features")
            .ok_or_else(|| anyhow!("{dir}: {k} features"))?;
        let mut out = [0.0; 3];
        for (slot, name) in ["magic_damage_share", "physical_damage_share", "tag_tank"]
            .iter()
            .enumerate()
        {
            out[slot] = f
                .get(*name)
                .and_then(Value::as_f64)
                .ok_or_else(|| anyhow!("{dir}: champion {k} lacks {name}"))?;
        }
        kit.champions.insert(id, out);
    }
    let items = doc
        .get("items")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("{dir}: items missing"))?;
    for (k, prof) in items {
        let id: i64 = k.parse().with_context(|| format!("item id {k}"))?;
        let tier = match prof.get("tier").and_then(Value::as_str) {
            Some("legendary") => Tier::Legendary,
            Some("boot") => Tier::Boot,
            Some("component") => Tier::Component,
            _ => Tier::Other,
        };
        kit.items.insert(
            id,
            ItemInfo {
                item_id: prof.get("item_id").and_then(int).unwrap_or(id),
                gold_total: prof
                    .get("gold_total")
                    .and_then(int)
                    .ok_or_else(|| anyhow!("{dir}: item {k} gold_total"))?,
                tier,
                purchasable: prof
                    .get("purchasable")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            },
        );
    }
    let rows = doc
        .get("rune_rows")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("{dir}: rune_rows missing"))?;
    for tree in rows.values() {
        let slots = tree.as_array().ok_or_else(|| anyhow!("{dir}: rune tree"))?;
        kit.rune_rows.push(
            slots
                .iter()
                .map(|s| {
                    s.as_array()
                        .map(|r| r.iter().filter_map(int).collect())
                        .unwrap_or_default()
                })
                .collect(),
        );
    }
    kit.store = parse_store(
        doc.get("store")
            .ok_or_else(|| anyhow!("{dir}: store missing"))?,
    )?;
    Ok(kit)
}

/// `resolve_ddragon_patch_dir` over the exported (complete) patch dirs, already sorted.
pub fn resolve<'a>(patches: &'a [String], patch: &str) -> Result<&'a str> {
    let norm = patch.trim();
    if norm.is_empty() {
        return patches
            .last()
            .map(String::as_str)
            .ok_or_else(|| anyhow!("empty catalog"));
    }
    let prefix = format!("{norm}.");
    patches
        .iter()
        .rev()
        .find(|c| c.as_str() == norm || c.starts_with(&prefix))
        .map(String::as_str)
        .ok_or_else(|| anyhow!("UnsupportedPatch: {patch}"))
}

pub fn load_index(dir: &Path) -> Result<Vec<String>> {
    let doc: Value = serde_json::from_slice(
        &std::fs::read(dir.join("index.json"))
            .with_context(|| format!("{}/index.json", dir.display()))?,
    )?;
    let patches = doc
        .get("patches")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("index.json lacks patches"))?;
    patches
        .iter()
        .map(|p| {
            p.as_str()
                .map(str::to_string)
                .ok_or_else(|| anyhow!("bad patch name"))
        })
        .collect()
}

pub fn load_kit(dir: &Path, name: &str) -> Result<Kit> {
    let path = dir.join(format!("{name}.json"));
    let doc: Value = serde_json::from_slice(
        &std::fs::read(&path).with_context(|| format!("read {}", path.display()))?,
    )?;
    parse_kit(name, &doc)
}

/// `validate_rune_page(runes, shards)` for six ordered runes and three shards.
pub fn validate_rune_page(
    trees: &[Vec<Vec<i64>>],
    runes: &[Option<i64>],
    shards: &[Option<i64>],
) -> bool {
    if runes.len() != 6 || shards.len() != 3 {
        return false;
    }
    if runes.iter().collect::<HashSet<_>>().len() != 6 {
        return false;
    }
    let inside = |v: &Option<i64>, row: &[i64]| v.is_some_and(|v| row.contains(&v));
    if shards
        .iter()
        .zip(SHARDS.iter())
        .any(|(v, row)| !inside(v, row))
    {
        return false;
    }
    for (p, rows) in trees.iter().enumerate() {
        if rows.len() != 4 || runes[..4].iter().zip(rows).any(|(v, row)| !inside(v, row)) {
            continue;
        }
        for (s, other) in trees.iter().enumerate() {
            if s == p {
                continue;
            }
            let hit = other
                .iter()
                .skip(1)
                .filter(|row| runes[4..].iter().any(|v| inside(v, row)))
                .count();
            if hit == 2 {
                return true;
            }
        }
    }
    false
}

/// `choices.runes.page`: `(*runes[:4], *sorted(runes[4:]), *shards)` or `None` when illegal.
pub fn page(
    trees: &[Vec<Vec<i64>>],
    runes: &[Option<i64>],
    shards: &[Option<i64>],
) -> Option<Vec<i64>> {
    if !validate_rune_page(trees, runes, shards) {
        return None;
    }
    let mut tail: Vec<i64> = runes[4..].iter().map(|v| v.unwrap_or(0)).collect();
    tail.sort_unstable();
    let mut out: Vec<i64> = runes[..4].iter().map(|v| v.unwrap_or(0)).collect();
    out.extend(tail);
    out.extend(shards.iter().map(|v| v.unwrap_or(0)));
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trees() -> Vec<Vec<Vec<i64>>> {
        vec![
            vec![
                vec![8005, 8008, 8021, 8010],
                vec![9101, 9111, 8009],
                vec![9104, 9105, 9103],
                vec![8014, 8017, 8299],
            ],
            vec![
                vec![8214, 8229, 8230, 8992],
                vec![8224, 8226, 8275],
                vec![8210, 8234, 8233],
                vec![8237, 8232, 8236],
            ],
        ]
    }

    fn s(v: &[i64]) -> Vec<Option<i64>> {
        v.iter().copied().map(Some).collect()
    }

    #[test]
    fn rune_pages_match_python_rules() {
        let runes = s(&[8005, 9101, 9104, 8014, 8224, 8210]);
        let page = page(&trees(), &runes, &s(&[5008, 5008, 5001])).unwrap();
        assert_eq!(
            page,
            vec![8005, 9101, 9104, 8014, 8210, 8224, 5008, 5008, 5001]
        );
        assert!(!validate_rune_page(
            &trees(),
            &runes,
            &s(&[5008, 5008, 5005])
        ));
        assert!(!validate_rune_page(&trees(), &runes, &s(&[5008])));
        let mut same_row = runes.clone();
        same_row[5] = Some(8226);
        assert!(!validate_rune_page(
            &trees(),
            &same_row,
            &s(&[5008, 5008, 5001])
        ));
    }

    #[test]
    fn resolves_latest_matching_patch_dir() {
        let dirs: Vec<String> = ["16.2.1", "16.20.1", "16.20.3"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(resolve(&dirs, "16.20").unwrap(), "16.20.3");
        assert_eq!(resolve(&dirs, "16.2").unwrap(), "16.2.1");
        assert_eq!(resolve(&dirs, "16.20.1").unwrap(), "16.20.1");
        assert!(resolve(&dirs, "16.3").is_err());
    }

    #[test]
    fn store_keys_follow_python_str() {
        let store = parse_store(&serde_json::json!({
            "1001": {"gold": {"total": 300, "sell": 210}, "tags": ["Boots"]},
            "01002": {"gold": {"total": 1}},
            "3340": {"gold": {"sell": 0}, "tags": ["Trinket"], "stacks": 2}
        }))
        .unwrap();
        assert_eq!(store.len(), 2);
        assert_eq!(store[&1001].total, Some(300));
        assert!(store[&3340].trinket && store[&3340].stacks_gt1 && store[&3340].total.is_none());
    }
}
