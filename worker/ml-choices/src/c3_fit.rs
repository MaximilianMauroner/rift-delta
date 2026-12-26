//! Native Rust C3 shard fitter (`--fit-shard`).
//!
//! Reads a single `(role, kind, slot)` Parquet shard, runs exact `pooled_rows`,
//! item affordability / `decision_point` / `common_support` (using dense item-ID arrays),
//! parallel direct overlap-AIPW solves + rune adjustment direct solves via Rayon,
//! and writes compact binary `TransferRow` pools + `u32` fold index arrays so Python
//! runs `transfer_gates` and `transfer_fit` with zero `Decision` objects.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::hash::{BuildHasherDefault, Hasher};
use std::io::{BufWriter, Write};
use std::path::Path;

use anyhow::{Context, Result, anyhow};
use arrow::array::{Array, AsArray, BooleanArray, ListArray, StructArray};
use arrow::datatypes::{Float64Type, Int64Type};
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::pcg::grouped_folds_sorted_keys;
use crate::solve::{Problem, SolveResult, solve_one};

const CTRL_LEN: usize = 19;

/// Cheap hasher for maps keyed by small integer codes, where SipHash dominated the grouping.
/// Nothing may depend on these maps' iteration order.
#[derive(Default)]
struct IdHasher(u64);

impl Hasher for IdHasher {
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.write_u64(u64::from(b));
        }
    }
    fn write_u32(&mut self, v: u32) {
        self.write_u64(u64::from(v));
    }
    fn write_u64(&mut self, v: u64) {
        self.0 = (self.0.rotate_left(5) ^ v).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
    fn write_i64(&mut self, v: i64) {
        self.write_u64(v as u64);
    }
    fn write_usize(&mut self, v: usize) {
        self.write_u64(v as u64);
    }
    fn finish(&self) -> u64 {
        self.0.rotate_left(26)
    }
}

type IdMap<K, V> = HashMap<K, V, BuildHasherDefault<IdHasher>>;

#[derive(Deserialize)]
struct MetaInput {
    patches: Vec<String>,
    decay: f64,
    max_lag: usize,
    changes: Vec<PatchChangeInput>,
    kits: HashMap<String, KitMetaInput>,
}

#[derive(Deserialize)]
struct PatchChangeInput {
    src: String,
    dst: String,
    champions: Vec<i64>,
    items: Vec<i64>,
}

#[derive(Deserialize)]
struct KitMetaInput {
    items: HashMap<String, ItemMetaInput>,
}

#[derive(Deserialize)]
struct ItemMetaInput {
    gold: i64,
    build: Vec<i64>,
    purchasable: bool,
}

struct PatchPool {
    order: HashMap<String, usize>,
    names: Vec<String>,
    changes: HashMap<(usize, usize), (HashSet<i64>, HashSet<i64>)>,
    decay: f64,
    max_lag: usize,
}

impl PatchPool {
    fn from_meta(meta: &MetaInput) -> Self {
        let mut order = HashMap::with_capacity(meta.patches.len());
        for (i, p) in meta.patches.iter().enumerate() {
            order.insert(p.clone(), i);
        }
        let mut changes = HashMap::with_capacity(meta.changes.len());
        for ch in &meta.changes {
            if let (Some(&i), Some(&j)) = (order.get(&ch.src), order.get(&ch.dst)) {
                changes.insert(
                    (i, j),
                    (
                        ch.champions.iter().copied().collect(),
                        ch.items.iter().copied().collect(),
                    ),
                );
            }
        }
        Self {
            order,
            names: meta.patches.clone(),
            changes,
            decay: meta.decay,
            max_lag: meta.max_lag,
        }
    }

    fn sources(&self, target: &str) -> Vec<&str> {
        let Some(&j) = self.order.get(target) else {
            return Vec::new();
        };
        let lo = j.saturating_sub(self.max_lag);
        self.names[lo..j].iter().map(String::as_str).collect()
    }

    fn weight(&self, src: &str, dst: &str, champion: i64, items: &[i64]) -> f64 {
        if src == dst {
            return 1.0;
        }
        let (Some(&i), Some(&j)) = (self.order.get(src), self.order.get(dst)) else {
            return 0.0;
        };
        if j <= i || j - i > self.max_lag || self.decay <= 0.0 {
            return 0.0;
        }
        for step in i..j {
            let Some((champs, ch_items)) = self.changes.get(&(step, step + 1)) else {
                return 0.0;
            };
            if champs.contains(&champion) || items.iter().any(|k| ch_items.contains(k)) {
                return 0.0;
            }
        }
        self.decay.powi((j - i) as i32)
    }
}

/// Dense array-indexed item kit table for O(1) zero-hash cost/recipe/affordability checks.
struct KitTable {
    id_to_dense: HashMap<i64, u16>,
    gold: Vec<i64>,
    build: Vec<Vec<u16>>,
    purchasable: Vec<bool>,
    words: usize,
    /// Flattened bitset `[item * words .. (item + 1) * words]`.
    parts_bits: Vec<u64>,
    /// Precomputed full recipe for an empty relevant inventory (avoids ~90% of recipe_dense calls).
    base_recipe: Vec<Vec<(u16, u16)>>,
}

impl KitTable {
    fn from_meta(meta: &KitMetaInput) -> Self {
        let mut ids: Vec<i64> = meta
            .items
            .keys()
            .filter_map(|k| k.parse::<i64>().ok())
            .collect();
        ids.sort_unstable();
        let n = ids.len();
        let mut id_to_dense = HashMap::with_capacity(n);
        for (idx, &id) in ids.iter().enumerate() {
            id_to_dense.insert(id, idx as u16);
        }
        let mut gold = vec![0i64; n];
        let mut build = vec![Vec::new(); n];
        let mut purchasable = vec![true; n];
        for (idx, &id) in ids.iter().enumerate() {
            if let Some(info) = meta.items.get(&id.to_string()) {
                gold[idx] = info.gold;
                purchasable[idx] = info.purchasable;
                build[idx] = info
                    .build
                    .iter()
                    .filter_map(|cid| id_to_dense.get(cid).copied())
                    .collect();
            }
        }
        let words = n.div_ceil(64).max(1);
        let mut parts_bits = vec![0u64; n * words];
        let mut computed = vec![false; n];
        fn fill_parts(
            u: usize,
            build: &[Vec<u16>],
            words: usize,
            parts_bits: &mut [u64],
            computed: &mut [bool],
        ) {
            if computed[u] {
                return;
            }
            computed[u] = true;
            let children = build[u].clone();
            for c_u16 in children {
                let c = c_u16 as usize;
                fill_parts(c, build, words, parts_bits, computed);
                parts_bits[u * words + (c >> 6)] |= 1u64 << (c & 63);
                for w in 0..words {
                    let bits = parts_bits[c * words + w];
                    parts_bits[u * words + w] |= bits;
                }
            }
        }
        for i in 0..n {
            fill_parts(i, &build, words, &mut parts_bits, &mut computed);
        }
        let mut base_recipe: Vec<Vec<(u16, u16)>> = Vec::with_capacity(n);
        fn visit_base(parent: usize, build: &[Vec<u16>], counts: &mut Vec<(u16, u16)>) {
            for &part in &build[parent] {
                if let Some(entry) = counts.iter_mut().find(|(k, _)| *k == part) {
                    entry.1 += 1;
                } else {
                    counts.push((part, 1));
                }
                visit_base(part as usize, build, counts);
            }
        }
        for i in 0..n {
            let mut counts = Vec::new();
            visit_base(i, &build, &mut counts);
            base_recipe.push(counts);
        }
        Self {
            id_to_dense,
            gold,
            build,
            purchasable,
            words,
            parts_bits,
            base_recipe,
        }
    }

    #[inline]
    fn dense(&self, item_id: i64) -> Option<u16> {
        self.id_to_dense.get(&item_id).copied()
    }

    #[inline]
    fn has_part(&self, item: u16, candidate: u16) -> bool {
        let c = candidate as usize;
        (self.parts_bits[item as usize * self.words + (c >> 6)] >> (c & 63)) & 1 != 0
    }

    #[inline]
    fn inv_gold(&self, inv_ids: &[i64]) -> i64 {
        let mut total = 0i64;
        for &id in inv_ids {
            if let Some(d) = self.dense(id) {
                total += self.gold[d as usize];
            }
        }
        total
    }

    fn discount_slice(&self, item: u16, bag: &mut [u16], len: &mut usize) -> i64 {
        for idx in 0..*len {
            if bag[idx] == item {
                *len -= 1;
                bag[idx] = bag[*len];
                return self.gold[item as usize];
            }
        }
        let mut s = 0i64;
        for &c in &self.build[item as usize] {
            s += self.discount_slice(c, bag, len);
        }
        s
    }

    fn cost_dense(&self, item: u16, inv_ids: &[i64]) -> i64 {
        let full = self.gold[item as usize];
        if inv_ids.is_empty() || self.build[item as usize].is_empty() {
            return full;
        }
        let mut bag = [0u16; 16];
        let mut len = 0usize;
        for &id in inv_ids {
            if let Some(d) = self.dense(id)
                && self.has_part(item, d)
                && len < 16
            {
                bag[len] = d;
                len += 1;
            }
        }
        if len == 0 {
            return full;
        }
        let mut disc = 0i64;
        for &c in &self.build[item as usize] {
            disc += self.discount_slice(c, &mut bag, &mut len);
        }
        full - disc
    }

    fn can_afford_dense(
        &self,
        item: Option<u16>,
        inv_ids: &[i64],
        cash: i64,
        inv_gold: i64,
    ) -> bool {
        let Some(d) = item else {
            return 0 <= cash;
        };
        let g = self.gold[d as usize];
        if cash >= g {
            return true;
        }
        if cash + inv_gold < g {
            return false;
        }
        self.cost_dense(d, inv_ids) <= cash
    }

    /// Outstanding recipe counts as `(dense_id, count)` pairs.
    /// Returns a fast borrowed/cloned precomputed recipe when `inv_ids` holds no subcomponent.
    fn recipe_dense(&self, item: u16, inv_ids: &[i64]) -> Vec<(u16, u16)> {
        let mut bag: Vec<u16> = Vec::new();
        for &id in inv_ids {
            if let Some(d) = self.dense(id)
                && self.has_part(item, d)
            {
                bag.push(d);
            }
        }
        if bag.is_empty() {
            return self.base_recipe[item as usize].clone();
        }
        let mut counts: Vec<(u16, u16)> = Vec::new();
        fn visit(kit: &KitTable, parent: u16, bag: &mut Vec<u16>, counts: &mut Vec<(u16, u16)>) {
            for &part in &kit.build[parent as usize] {
                if let Some(pos) = bag.iter().position(|&x| x == part) {
                    bag.remove(pos);
                } else {
                    if let Some(entry) = counts.iter_mut().find(|(k, _)| *k == part) {
                        entry.1 += 1;
                    } else {
                        counts.push((part, 1));
                    }
                    visit(kit, part, bag, counts);
                }
            }
        }
        visit(self, item, &mut bag, &mut counts);
        counts
    }

    #[inline]
    fn has_any_part(&self, item: u16, inv_ids: &[i64]) -> bool {
        for &id in inv_ids {
            if let Some(d) = self.dense(id)
                && self.has_part(item, d)
            {
                return true;
            }
        }
        false
    }

    fn consume_raw(&self, item_id: i64, bag: &mut Vec<i64>) -> i64 {
        let Some(d) = self.dense(item_id) else {
            bag.push(item_id);
            return 0;
        };
        // Convert bag to dense where possible, remove consumed items by raw ID.
        fn discount_raw(kit: &KitTable, part: u16, bag: &mut Vec<i64>) -> i64 {
            if let Some(pos) = bag.iter().position(|&x| kit.dense(x) == Some(part)) {
                bag.remove(pos);
                return kit.gold[part as usize];
            }
            let mut s = 0i64;
            for &c in &kit.build[part as usize] {
                s += discount_raw(kit, c, bag);
            }
            s
        }
        let mut disc = 0i64;
        for &c in &self.build[d as usize] {
            disc += discount_raw(self, c, bag);
        }
        let paid = self.gold[d as usize] - disc;
        bag.push(item_id);
        paid
    }
}

#[inline]
fn recipe_get(counts: &[(u16, u16)], item: u16) -> u16 {
    counts
        .iter()
        .find(|(k, _)| *k == item)
        .map_or(0, |(_, c)| *c)
}

#[derive(Clone)]
struct HistRow {
    action0: i64,
    ts: i64,
    available_gold: i64,
    inventory_gold: i64,
    component_gold: i64,
    inventory: Vec<i64>,
    kills: i64,
    plates: i64,
    monsters: i64,
    lead: i64,
    ahead: i64,
    damage_code: u8, // 0=other, 1=magic, 2=physical
    enemy: [f64; 3],
    ally: [f64; 3],
    z0: f64,
    skill: f64,
    ahead_gold: i64,
}

struct ShardRow {
    match_id: String,
    player: String,
    champion: i64,
    opponent: i64,
    patch: String,
    win: u8,
    action: Vec<i64>,
    ts: i64,
    available_gold: i64,
    inventory_gold: i64,
    component_gold: i64,
    gold_exact: bool,
    inventory: Vec<i64>,
    kills: i64,
    plates: i64,
    monsters: i64,
    lead: i64,
    ahead: i64,
    damage_code: u8,
    enemy: [f64; 3],
    ally: [f64; 3],
    z0: f64,
    skill: f64,
    ahead_gold: i64,
    history: Vec<HistRow>,
}

struct TraceStep {
    hist_idx: usize,
    state: Vec<i64>,
    cash: i64,
    own_rem: Vec<(u16, u16)>,
    bought_dense: u16,
}

fn build_row_trace(row: &ShardRow, kit: &KitTable) -> Vec<TraceStep> {
    let Some(&own_id) = row.action.first() else {
        return Vec::new();
    };
    let Some(own_dense) = kit.dense(own_id) else {
        return Vec::new();
    };
    let mut bag: Vec<i64> = Vec::new();
    let mut spent: i64 = 0;
    let mut last_ts: Option<i64> = None;
    let mut trace = Vec::new();
    for (hi, p) in row.history.iter().enumerate() {
        if last_ts != Some(p.ts) {
            bag.clear();
            bag.extend_from_slice(&p.inventory);
            spent = 0;
            last_ts = Some(p.ts);
        }
        let bought = p.action0;
        if let Some(bought_d) = kit.dense(bought) {
            let own_rem = kit.recipe_dense(own_dense, &bag);
            if recipe_get(&own_rem, bought_d) > 0 {
                trace.push(TraceStep {
                    hist_idx: hi,
                    state: bag.clone(),
                    cash: p.available_gold - spent,
                    own_rem,
                    bought_dense: bought_d,
                });
            }
        }
        spent += kit.consume_raw(bought, &mut bag);
    }
    trace
}

/// Output of `decision_point`: either the original row unchanged, or a forked history state.
enum DecisionPoint {
    Same,
    Fork {
        hist_idx: usize,
        fork_bag: Vec<i64>,
        fork_cash: i64,
    },
}

#[allow(clippy::too_many_arguments)]
fn decision_point(
    row: &ShardRow,
    kind: &str,
    options: &[(Option<u16>, usize)], // (dense_item_id, opt_idx)
    own_opt_idx: usize,
    kit: &KitTable,
    min_gold: i64,
    max_gold: i64,
    trace_cache: Option<&[TraceStep]>,
) -> Option<DecisionPoint> {
    if !matches!(kind, "legendary" | "boot" | "component" | "shop") {
        return Some(DecisionPoint::Same);
    }
    let cash = row.available_gold;
    let inv = &row.inventory;
    let inv_gold = kit.inv_gold(inv);
    if kind != "legendary" {
        if kind == "shop" && !row.gold_exact {
            return None;
        }
        if cash >= max_gold {
            return Some(DecisionPoint::Same);
        }
        if cash + inv_gold < min_gold {
            return None;
        }
        for &(opt_d, _) in options {
            if !kit.can_afford_dense(opt_d, inv, cash, inv_gold) {
                return None;
            }
        }
        return Some(DecisionPoint::Same);
    }

    let own_d = row.action.first().and_then(|&id| kit.dense(id));
    if cash >= max_gold {
        return kit
            .can_afford_dense(own_d, inv, cash, inv_gold)
            .then_some(DecisionPoint::Same);
    }

    let mut alternatives: Vec<Option<u16>> = Vec::with_capacity(options.len());
    if cash + inv_gold < min_gold {
        if row.history.is_empty() {
            return None;
        }
        for &(opt_d, opt_i) in options {
            if opt_i != own_opt_idx {
                alternatives.push(opt_d);
            }
        }
        if alternatives.is_empty() {
            return kit
                .can_afford_dense(own_d, inv, cash, inv_gold)
                .then_some(DecisionPoint::Same);
        }
    } else {
        let mut has_true = false;
        let mut has_false = false;
        for &(opt_d, opt_i) in options {
            if opt_i == own_opt_idx {
                continue;
            }
            alternatives.push(opt_d);
            if kit.can_afford_dense(opt_d, inv, cash, inv_gold) {
                has_true = true;
            } else {
                has_false = true;
            }
            if has_true && has_false {
                return None;
            }
        }
        if !has_false {
            return kit
                .can_afford_dense(own_d, inv, cash, inv_gold)
                .then_some(DecisionPoint::Same);
        }
        if row.history.is_empty() {
            return None;
        }
    }

    let owned_trace;
    let trace: &[TraceStep] = match trace_cache {
        Some(t) => t,
        None => {
            owned_trace = build_row_trace(row, kit);
            &owned_trace
        }
    };
    if trace.is_empty() {
        return None;
    }

    let mut fork_hist: Option<usize> = None;
    let mut fork_ts: i64 = 0;
    let mut fork_bag: &[i64] = &[];
    let mut fork_cash: i64 = 0;
    let mut fork_bag_gold: i64 = 0;

    for alt_opt in alternatives {
        let alt_d = alt_opt?;
        type TraceHit<'a> = (&'a TraceStep, Option<Vec<(u16, u16)>>);
        let mut hit: Option<TraceHit<'_>> = None;
        for step in trace {
            // Fast bit-test: if `bought_dense` is not even a subcomponent of `alt_d`,
            // `alt_rem[bought_dense]` is guaranteed 0 without building the recipe tree.
            if !kit.has_part(alt_d, step.bought_dense) {
                hit = Some((step, None));
                break;
            }
            let alt_rem = kit.recipe_dense(alt_d, &step.state);
            if recipe_get(&alt_rem, step.bought_dense) == 0 {
                hit = Some((step, Some(alt_rem)));
                break;
            }
        }
        let (step, alt_rem_opt) = hit?;
        let first = &row.history[step.hist_idx];
        if fork_hist.is_none() {
            let bag_gold = kit.inv_gold(&step.state);
            let first_d = kit.dense(first.action0);
            if first.ts >= row.ts
                || !kit.can_afford_dense(first_d, &step.state, step.cash, bag_gold)
            {
                return None;
            }
            fork_hist = Some(step.hist_idx);
            fork_ts = first.ts;
            fork_bag = &step.state;
            fork_cash = step.cash;
            fork_bag_gold = bag_gold;
        } else if first.ts != fork_ts || step.state.as_slice() != fork_bag || step.cash != fork_cash
        {
            return None;
        }
        if !kit.can_afford_dense(Some(alt_d), fork_bag, fork_cash, fork_bag_gold) {
            let owned_rem;
            let alt_rem: &[(u16, u16)] = match alt_rem_opt {
                Some(ref r) => r,
                None if !kit.has_any_part(alt_d, fork_bag) => &kit.base_recipe[alt_d as usize],
                None => {
                    owned_rem = kit.recipe_dense(alt_d, fork_bag);
                    &owned_rem
                }
            };
            let mut found = false;
            for &(part_d, cnt) in alt_rem {
                if cnt > recipe_get(&step.own_rem, part_d)
                    && kit.purchasable[part_d as usize]
                    && kit.can_afford_dense(Some(part_d), fork_bag, fork_cash, fork_bag_gold)
                {
                    found = true;
                    break;
                }
            }
            if !found {
                return None;
            }
        }
    }

    Some(DecisionPoint::Fork {
        hist_idx: fork_hist?,
        fork_bag: fork_bag.to_vec(),
        fork_cash,
    })
}

fn row_controls(row: &ShardRow, dp: &DecisionPoint) -> [f64; CTRL_LEN] {
    match dp {
        DecisionPoint::Same => [
            row.ts as f64 / 60000.0,
            row.available_gold as f64,
            row.inventory_gold as f64,
            row.component_gold as f64,
            row.lead as f64,
            row.kills as f64,
            row.plates as f64,
            row.monsters as f64,
            row.skill,
            row.z0,
            row.enemy[0],
            row.enemy[1],
            row.enemy[2],
            row.ally[0],
            row.ally[1],
            row.ally[2],
            if row.damage_code == 1 { 1.0 } else { 0.0 },
            if row.damage_code == 2 { 1.0 } else { 0.0 },
            row.inventory.len() as f64,
        ],
        DecisionPoint::Fork {
            hist_idx,
            fork_bag,
            fork_cash,
        } => {
            let f = &row.history[*hist_idx];
            [
                f.ts as f64 / 60000.0,
                *fork_cash as f64,
                f.inventory_gold as f64,
                f.component_gold as f64,
                f.lead as f64,
                f.kills as f64,
                f.plates as f64,
                f.monsters as f64,
                f.skill,
                f.z0,
                f.enemy[0],
                f.enemy[1],
                f.enemy[2],
                f.ally[0],
                f.ally[1],
                f.ally[2],
                if f.damage_code == 1 { 1.0 } else { 0.0 },
                if f.damage_code == 2 { 1.0 } else { 0.0 },
                fork_bag.len() as f64,
            ]
        }
    }
}

#[derive(Clone, Copy)]
struct TransferRow {
    champion: i64,
    opponent: i64,
    ahead: i64,
    ts: i64,
    available_gold: i64,
    inventory_gold: i64,
    component_gold: i64,
    lead: i64,
    kills: i64,
    plates: i64,
    monsters: i64,
    ahead_gold: i64,
    z0: f64,
    skill: f64,
    weight: f64,
    enemy: [f64; 3],
    ally: [f64; 3],
    action_idx: u32,
    match_code: u32,
    player_code: u32,
    patch_idx: u16,
    win: u8,
    pad: u8,
}

impl TransferRow {
    const BYTE_SIZE: usize = 184;

    fn from_row(
        row: &ShardRow,
        dp: &DecisionPoint,
        weight: f64,
        action_idx: u32,
        match_code: u32,
        player_code: u32,
        patch_idx: u16,
    ) -> Self {
        match dp {
            DecisionPoint::Same => Self {
                champion: row.champion,
                opponent: row.opponent,
                ahead: row.ahead,
                ts: row.ts,
                available_gold: row.available_gold,
                inventory_gold: row.inventory_gold,
                component_gold: row.component_gold,
                lead: row.lead,
                kills: row.kills,
                plates: row.plates,
                monsters: row.monsters,
                ahead_gold: row.ahead_gold,
                z0: row.z0,
                skill: row.skill,
                weight,
                enemy: row.enemy,
                ally: row.ally,
                action_idx,
                match_code,
                player_code,
                patch_idx,
                win: row.win,
                pad: 0,
            },
            DecisionPoint::Fork {
                hist_idx,
                fork_cash,
                ..
            } => {
                let f = &row.history[*hist_idx];
                Self {
                    champion: row.champion,
                    opponent: row.opponent,
                    ahead: f.ahead,
                    ts: f.ts,
                    available_gold: *fork_cash,
                    inventory_gold: f.inventory_gold,
                    component_gold: f.component_gold,
                    lead: f.lead,
                    kills: f.kills,
                    plates: f.plates,
                    monsters: f.monsters,
                    ahead_gold: f.ahead_gold,
                    z0: f.z0,
                    skill: f.skill,
                    weight,
                    enemy: f.enemy,
                    ally: f.ally,
                    action_idx,
                    match_code,
                    player_code,
                    patch_idx,
                    win: row.win,
                    pad: 0,
                }
            }
        }
    }

    fn write_le<W: Write>(&self, w: &mut W) -> Result<()> {
        w.write_all(&self.champion.to_le_bytes())?;
        w.write_all(&self.opponent.to_le_bytes())?;
        w.write_all(&self.ahead.to_le_bytes())?;
        w.write_all(&self.ts.to_le_bytes())?;
        w.write_all(&self.available_gold.to_le_bytes())?;
        w.write_all(&self.inventory_gold.to_le_bytes())?;
        w.write_all(&self.component_gold.to_le_bytes())?;
        w.write_all(&self.lead.to_le_bytes())?;
        w.write_all(&self.kills.to_le_bytes())?;
        w.write_all(&self.plates.to_le_bytes())?;
        w.write_all(&self.monsters.to_le_bytes())?;
        w.write_all(&self.ahead_gold.to_le_bytes())?;
        w.write_all(&self.z0.to_le_bytes())?;
        w.write_all(&self.skill.to_le_bytes())?;
        w.write_all(&self.weight.to_le_bytes())?;
        for v in self.enemy {
            w.write_all(&v.to_le_bytes())?;
        }
        for v in self.ally {
            w.write_all(&v.to_le_bytes())?;
        }
        w.write_all(&self.action_idx.to_le_bytes())?;
        w.write_all(&self.match_code.to_le_bytes())?;
        w.write_all(&self.player_code.to_le_bytes())?;
        w.write_all(&self.patch_idx.to_le_bytes())?;
        w.write_all(&[self.win, self.pad])?;
        Ok(())
    }
}

fn damage_code(s: &str) -> u8 {
    match s {
        "magic" => 1,
        "physical" => 2,
        _ => 0,
    }
}

fn read_shard_rows(path: &Path, include_history: bool) -> Result<Vec<ShardRow>> {
    let mut needed = vec![
        "match",
        "player",
        "champion",
        "opponent",
        "patch",
        "win",
        "action",
        "ts",
        "available_gold",
        "inventory_gold",
        "component_gold",
        "gold_exact",
        "inventory",
        "kills",
        "plates",
        "monsters",
        "lead",
        "ahead",
        "damage",
        "enemy",
        "ally",
        "z0",
        "skill",
        "ahead_gold",
    ];
    if include_history {
        needed.push("history");
    }

    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file)?;
    let total_rows = builder.metadata().file_metadata().num_rows() as usize;
    let arrow_schema = builder.schema().clone();
    let parquet_schema = builder.parquet_schema().clone();
    let indices: Vec<usize> = needed
        .iter()
        .map(|name| arrow_schema.index_of(name))
        .collect::<std::result::Result<_, _>>()?;
    let mask = ProjectionMask::roots(&parquet_schema, indices);
    let reader = builder
        .with_projection(mask)
        .with_batch_size(65536)
        .build()?;

    let mut out = Vec::with_capacity(total_rows);
    for batch in reader {
        let batch = batch?;
        let n = batch.num_rows();
        let c_match = batch.column_by_name("match").unwrap().as_string::<i32>();
        let c_player = batch.column_by_name("player").unwrap().as_string::<i32>();
        let c_champ = batch
            .column_by_name("champion")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_opp = batch
            .column_by_name("opponent")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_patch = batch.column_by_name("patch").unwrap().as_string::<i32>();
        let c_win = batch
            .column_by_name("win")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_action: &ListArray = batch.column_by_name("action").unwrap().as_list::<i32>();
        let a_vals = c_action.values().as_primitive::<Int64Type>();
        let a_offs = c_action.value_offsets();
        let c_ts = batch
            .column_by_name("ts")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_ag = batch
            .column_by_name("available_gold")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_ig = batch
            .column_by_name("inventory_gold")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_cg = batch
            .column_by_name("component_gold")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_ge = batch
            .column_by_name("gold_exact")
            .unwrap()
            .as_any()
            .downcast_ref::<BooleanArray>()
            .unwrap();
        let c_inv: &ListArray = batch.column_by_name("inventory").unwrap().as_list::<i32>();
        let inv_vals = c_inv.values().as_primitive::<Int64Type>();
        let inv_offs = c_inv.value_offsets();
        let c_kills = batch
            .column_by_name("kills")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_plates = batch
            .column_by_name("plates")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_monsters = batch
            .column_by_name("monsters")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_lead = batch
            .column_by_name("lead")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_ahead = batch
            .column_by_name("ahead")
            .unwrap()
            .as_primitive::<Int64Type>();
        let c_dmg = batch.column_by_name("damage").unwrap().as_string::<i32>();
        let c_enemy: &ListArray = batch.column_by_name("enemy").unwrap().as_list::<i32>();
        let e_vals = c_enemy.values().as_primitive::<Float64Type>();
        let e_offs = c_enemy.value_offsets();
        let c_ally: &ListArray = batch.column_by_name("ally").unwrap().as_list::<i32>();
        let al_vals = c_ally.values().as_primitive::<Float64Type>();
        let al_offs = c_ally.value_offsets();
        let c_z0 = batch
            .column_by_name("z0")
            .unwrap()
            .as_primitive::<Float64Type>();
        let c_skill = batch
            .column_by_name("skill")
            .unwrap()
            .as_primitive::<Float64Type>();
        let c_agold = batch
            .column_by_name("ahead_gold")
            .unwrap()
            .as_primitive::<Int64Type>();

        // Optional history struct columns
        let hist_opt = if include_history {
            let h_list: &ListArray = batch.column_by_name("history").unwrap().as_list::<i32>();
            let h_offs = h_list.value_offsets();
            let h_struct = h_list
                .values()
                .as_any()
                .downcast_ref::<StructArray>()
                .unwrap();
            let ha: &ListArray = h_struct.column_by_name("action").unwrap().as_list::<i32>();
            let hinv: &ListArray = h_struct
                .column_by_name("inventory")
                .unwrap()
                .as_list::<i32>();
            let he: &ListArray = h_struct.column_by_name("enemy").unwrap().as_list::<i32>();
            let hal: &ListArray = h_struct.column_by_name("ally").unwrap().as_list::<i32>();
            Some((
                h_offs,
                ha.values().as_primitive::<Int64Type>(),
                ha.value_offsets(),
                h_struct
                    .column_by_name("ts")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("available_gold")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("inventory_gold")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("component_gold")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                hinv.values().as_primitive::<Int64Type>(),
                hinv.value_offsets(),
                h_struct
                    .column_by_name("kills")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("plates")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("monsters")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("lead")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("ahead")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
                h_struct
                    .column_by_name("damage")
                    .unwrap()
                    .as_string::<i32>(),
                he.values().as_primitive::<Float64Type>(),
                he.value_offsets(),
                hal.values().as_primitive::<Float64Type>(),
                hal.value_offsets(),
                h_struct
                    .column_by_name("z0")
                    .unwrap()
                    .as_primitive::<Float64Type>(),
                h_struct
                    .column_by_name("skill")
                    .unwrap()
                    .as_primitive::<Float64Type>(),
                h_struct
                    .column_by_name("ahead_gold")
                    .unwrap()
                    .as_primitive::<Int64Type>(),
            ))
        } else {
            None
        };

        for i in 0..n {
            let a0 = a_offs[i] as usize;
            let a1 = a_offs[i + 1] as usize;
            let mut action = Vec::with_capacity(a1 - a0);
            for k in a0..a1 {
                action.push(a_vals.value(k));
            }
            let i0 = inv_offs[i] as usize;
            let i1 = inv_offs[i + 1] as usize;
            let mut inventory = Vec::with_capacity(i1 - i0);
            for k in i0..i1 {
                inventory.push(inv_vals.value(k));
            }
            let e0 = e_offs[i] as usize;
            let e1 = e_offs[i + 1] as usize;
            let al0 = al_offs[i] as usize;
            let al1 = al_offs[i + 1] as usize;
            if e1 - e0 < 3 || al1 - al0 < 3 {
                anyhow::bail!("row {i}: enemy/ally list length < 3");
            }
            let history = if let Some((
                h_offs,
                ha_v,
                ha_o,
                h_ts,
                h_ag,
                h_ig,
                h_cg,
                hi_v,
                hi_o,
                h_k,
                h_pl,
                h_m,
                h_l,
                h_ah,
                h_dmg,
                he_v,
                he_o,
                hal_v,
                hal_o,
                h_z0,
                h_sk,
                h_agold,
            )) = hist_opt
            {
                let s0 = h_offs[i] as usize;
                let s1 = h_offs[i + 1] as usize;
                let mut hv = Vec::with_capacity(s1 - s0);
                for h in s0..s1 {
                    let ha0 = ha_o[h] as usize;
                    let ha1 = ha_o[h + 1] as usize;
                    let act0 = if ha0 < ha1 { ha_v.value(ha0) } else { 0 };
                    let hi0 = hi_o[h] as usize;
                    let hi1 = hi_o[h + 1] as usize;
                    let mut hinv_vec = Vec::with_capacity(hi1 - hi0);
                    for k in hi0..hi1 {
                        hinv_vec.push(hi_v.value(k));
                    }
                    let he0 = he_o[h] as usize;
                    let he1 = he_o[h + 1] as usize;
                    let hal0 = hal_o[h] as usize;
                    let hal1 = hal_o[h + 1] as usize;
                    if he1 - he0 < 3 || hal1 - hal0 < 3 {
                        anyhow::bail!("row {i} hist {h}: enemy/ally list length < 3");
                    }
                    hv.push(HistRow {
                        action0: act0,
                        ts: h_ts.value(h),
                        available_gold: h_ag.value(h),
                        inventory_gold: h_ig.value(h),
                        component_gold: h_cg.value(h),
                        inventory: hinv_vec,
                        kills: h_k.value(h),
                        plates: h_pl.value(h),
                        monsters: h_m.value(h),
                        lead: h_l.value(h),
                        ahead: h_ah.value(h),
                        damage_code: damage_code(h_dmg.value(h)),
                        enemy: [he_v.value(he0), he_v.value(he0 + 1), he_v.value(he0 + 2)],
                        ally: [
                            hal_v.value(hal0),
                            hal_v.value(hal0 + 1),
                            hal_v.value(hal0 + 2),
                        ],
                        z0: h_z0.value(h),
                        skill: h_sk.value(h),
                        ahead_gold: h_agold.value(h),
                    });
                }
                hv
            } else {
                Vec::new()
            };
            out.push(ShardRow {
                match_id: c_match.value(i).to_owned(),
                player: c_player.value(i).to_owned(),
                champion: c_champ.value(i),
                opponent: c_opp.value(i),
                patch: c_patch.value(i).to_owned(),
                win: c_win.value(i) as u8,
                action,
                ts: c_ts.value(i),
                available_gold: c_ag.value(i),
                inventory_gold: c_ig.value(i),
                component_gold: c_cg.value(i),
                gold_exact: c_ge.value(i),
                inventory,
                kills: c_kills.value(i),
                plates: c_plates.value(i),
                monsters: c_monsters.value(i),
                lead: c_lead.value(i),
                ahead: c_ahead.value(i),
                damage_code: damage_code(c_dmg.value(i)),
                enemy: [e_vals.value(e0), e_vals.value(e0 + 1), e_vals.value(e0 + 2)],
                ally: [
                    al_vals.value(al0),
                    al_vals.value(al0 + 1),
                    al_vals.value(al0 + 2),
                ],
                z0: c_z0.value(i),
                skill: c_skill.value(i),
                ahead_gold: c_agold.value(i),
                history,
            });
        }
    }
    Ok(out)
}

fn is_item_kind(kind: &str) -> bool {
    matches!(kind, "legendary" | "boot" | "component" | "shop" | "start")
}

fn is_item_choice(kind: &str) -> bool {
    matches!(kind, "legendary" | "boot" | "component" | "shop")
}

fn interleave_options(
    opt_indices: &[usize],
    options: &[Vec<i64>],
    kit: &KitTable,
) -> (Vec<(Option<u16>, usize)>, i64, i64) {
    let mut keyed: Vec<(i64, &Vec<i64>, Option<u16>, usize)> = opt_indices
        .iter()
        .map(|&oi| {
            let d = options[oi].first().and_then(|&id| kit.dense(id));
            let g = d.map_or(0, |di| kit.gold[di as usize]);
            (g, &options[oi], d, oi)
        })
        .collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)));
    let min_g = keyed.first().map_or(0, |x| x.0);
    let max_g = keyed.last().map_or(0, |x| x.0);
    let mut out = Vec::with_capacity(keyed.len());
    if !keyed.is_empty() {
        let mut lo = 0usize;
        let mut hi = keyed.len() - 1;
        while lo <= hi {
            out.push((keyed[lo].2, keyed[lo].3));
            if lo != hi {
                out.push((keyed[hi].2, keyed[hi].3));
            }
            if lo == hi {
                break;
            }
            lo += 1;
            hi -= 1;
        }
    }
    (out, min_g, max_g)
}

/// One comparison's rows, folds and cluster codes, before any `(n, p)` matrix exists.
struct DirectPlan {
    kept: Vec<(usize, f64, usize, DecisionPoint)>,
    a_opt: usize,
    inv_items: Vec<i64>,
    folds: Vec<i32>,
    match_codes: Vec<u32>,
    player_codes: Vec<u32>,
    pair_codes: Vec<u32>,
}

fn point_inventory<'a>(row: &'a ShardRow, dp: &'a DecisionPoint) -> &'a [i64] {
    match dp {
        DecisionPoint::Same => &row.inventory,
        DecisionPoint::Fork { fork_bag, .. } => fork_bag,
    }
}

fn point_z0(row: &ShardRow, dp: &DecisionPoint) -> f64 {
    match dp {
        DecisionPoint::Same => row.z0,
        DecisionPoint::Fork { hist_idx, .. } => row.history[*hist_idx].z0,
    }
}

impl DirectPlan {
    fn n(&self) -> usize {
        self.kept.len()
    }

    fn p(&self) -> usize {
        CTRL_LEN + self.inv_items.len()
    }

    fn treated(&self, pos: usize) -> bool {
        self.kept[pos].2 == self.a_opt
    }

    /// The dense FP64 problem for the native solver.
    fn materialize(self, rows: &[ShardRow]) -> Problem {
        let (n, p) = (self.n(), self.p());
        let mut x = vec![0.0f64; n * p];
        let mut t = Vec::with_capacity(n);
        let mut y = Vec::with_capacity(n);
        let mut z0 = Vec::with_capacity(n);
        let mut w = Vec::with_capacity(n);
        for (pos, (ri, wi, oi, dp)) in self.kept.iter().enumerate() {
            let r = &rows[*ri];
            x[pos * p..pos * p + CTRL_LEN].copy_from_slice(&row_controls(r, dp));
            for item in point_inventory(r, dp) {
                if let Ok(col) = self.inv_items.binary_search(item) {
                    x[pos * p + CTRL_LEN + col] += 1.0;
                }
            }
            t.push(if *oi == self.a_opt { 1.0 } else { 0.0 });
            y.push(r.win as f64);
            z0.push(point_z0(r, dp));
            w.push(*wi);
        }
        Problem {
            n,
            p,
            x,
            t,
            y,
            z0,
            w,
            folds: self.folds,
            match_codes: self.match_codes,
            player_codes: self.player_codes,
            pair_codes: self.pair_codes,
        }
    }
}

/// A comparison routed to the native solver (dense) or deferred to the GPU (row references).
enum DirectWork {
    Dense(Problem),
    Deferred(DirectPlan),
}

/// Select and check the rows comparing a pair of actions `(a_opt, b_opt)`.
#[allow(clippy::too_many_arguments)]
fn plan_direct_problem(
    rows: &[ShardRow],
    subset: &[(usize, f64, usize)], // (row_idx, weight, opt_idx)
    a_opt: usize,
    b_opt: usize,
    options: &[Vec<i64>],
    kind: &str,
    kit: &KitTable,
    match_rank: &[u32],
    player_code: &[u32],
    traces: Option<&IdMap<usize, Vec<TraceStep>>>,
) -> Option<DirectPlan> {
    let mut na = 0usize;
    let mut nb = 0usize;
    for &(_, _, oi) in subset {
        if oi == a_opt {
            na += 1;
        } else if oi == b_opt {
            nb += 1;
        }
    }
    if na < 2 || nb < 2 || na + nb < 10 {
        return None;
    }

    let is_item = is_item_choice(kind);
    let (pair_opts, min_g, max_g) = if is_item {
        let da = options[a_opt].first().and_then(|&id| kit.dense(id));
        let db = options[b_opt].first().and_then(|&id| kit.dense(id));
        let ga = da.map_or(0, |d| kit.gold[d as usize]);
        let gb = db.map_or(0, |d| kit.gold[d as usize]);
        (vec![(da, a_opt), (db, b_opt)], ga.min(gb), ga.max(gb))
    } else {
        (Vec::new(), 0, 0)
    };

    let mut kept: Vec<(usize, f64, usize, DecisionPoint)> = Vec::with_capacity(na + nb);
    for &(ri, w, oi) in subset {
        if oi != a_opt && oi != b_opt {
            continue;
        }
        let dp = if is_item {
            let tc = traces.and_then(|m| m.get(&ri).map(Vec::as_slice));
            match decision_point(&rows[ri], kind, &pair_opts, oi, kit, min_g, max_g, tc) {
                Some(d) => d,
                None => continue,
            }
        } else {
            DecisionPoint::Same
        };
        kept.push((ri, w, oi, dp));
    }
    let n = kept.len();
    if n < 10 {
        return None;
    }

    // Fast early reject before allocating `(n, p)` design matrix:
    // every `(treatment, win)` cell must appear in >= 2 distinct folds, so it must have >= 2 rows.
    let mut cell_tot = [0u32; 4];
    for &(ri, _, oi, _) in &kept {
        let ti = usize::from(oi == a_opt);
        let yi = usize::from(rows[ri].win != 0);
        cell_tot[ti * 2 + yi] += 1;
    }
    if cell_tot.iter().any(|&c| c < 2) {
        return None;
    }

    // Compute folds early and check fold support BEFORE building the `(n, p)` design matrix!
    let m_ranks: Vec<u32> = kept.iter().map(|&(ri, _, _, _)| match_rank[ri]).collect();
    let mut uniq_m = m_ranks.clone();
    uniq_m.sort_unstable();
    uniq_m.dedup();
    let n_m = uniq_m.len();
    let m_codes: Vec<u32> = m_ranks
        .iter()
        .map(|mr| uniq_m.binary_search(mr).unwrap() as u32)
        .collect();
    let folds = grouped_folds_sorted_keys(n_m, &m_codes, 5)?;
    let max_fold = folds.iter().copied().max().unwrap_or(0);
    if max_fold < 0 {
        return None;
    }
    let n_folds = (max_fold as usize) + 1;
    let mut fold_cells = vec![0u32; n_folds * 4];
    for (i, &(ri, _, oi, _)) in kept.iter().enumerate() {
        let f = folds[i];
        if f < 0 {
            return None;
        }
        let ti = usize::from(oi == a_opt);
        let yi = usize::from(rows[ri].win != 0);
        fold_cells[(f as usize) * 4 + ti * 2 + yi] += 1;
    }
    for c in 0..4 {
        let mut distinct = 0usize;
        for f in 0..n_folds {
            if fold_cells[f * 4 + c] > 0 {
                distinct += 1;
            }
        }
        if distinct < 2 {
            return None;
        }
    }

    // Collect sorted unique inventory item IDs.
    let mut inv_items: Vec<i64> = Vec::new();
    for (ri, _, _, dp) in &kept {
        for &item in point_inventory(&rows[*ri], dp) {
            if let Err(at) = inv_items.binary_search(&item) {
                inv_items.insert(at, item);
            }
        }
    }

    // Dense player_codes and pair_codes.
    let mut p_map: IdMap<u32, u32> = IdMap::default();
    let mut p_codes = Vec::with_capacity(n);
    for (ri, _, _, _) in &kept {
        let next = p_map.len() as u32;
        p_codes.push(*p_map.entry(player_code[*ri]).or_insert(next));
    }
    let mut pair_map: IdMap<(u32, u32), u32> = IdMap::default();
    let mut pair_codes = Vec::with_capacity(n);
    for (&mc, &pc) in m_codes.iter().zip(p_codes.iter()) {
        let next = pair_map.len() as u32;
        pair_codes.push(*pair_map.entry((mc, pc)).or_insert(next));
    }

    Some(DirectPlan {
        kept,
        a_opt,
        inv_items,
        folds,
        match_codes: m_codes,
        player_codes: p_codes,
        pair_codes,
    })
}

/// Each string's position among the sorted distinct strings.
fn string_ranks<'a>(values: impl Iterator<Item = &'a str>) -> Vec<u32> {
    let mut seen: HashMap<&str, u32> = HashMap::new();
    let first: Vec<u32> = values
        .map(|s| {
            let next = seen.len() as u32;
            *seen.entry(s).or_insert(next)
        })
        .collect();
    let mut distinct: Vec<(&str, u32)> = seen.into_iter().collect();
    distinct.sort_unstable();
    let mut rank = vec![0u32; distinct.len()];
    for (i, &(_, id)) in distinct.iter().enumerate() {
        rank[id as usize] = i as u32;
    }
    first.into_iter().map(|id| rank[id as usize]).collect()
}

/// Qualified options in `subset`: distinct players (max weight per player) >= 40.
fn qualified_options(
    subset: &[(usize, f64, usize)], // (row_idx, weight, opt_idx)
    player_code: &[u32],
    n_options: usize,
) -> Vec<usize> {
    let mut by_opt: Vec<IdMap<u32, f64>> = vec![IdMap::default(); n_options];
    for &(ri, w, oi) in subset {
        let pc = player_code[ri];
        let entry = by_opt[oi].entry(pc).or_insert(0.0);
        if w > *entry {
            *entry = w;
        }
    }
    let mut out = Vec::new();
    for (oi, m) in by_opt.into_iter().enumerate() {
        let s: f64 = m.values().sum();
        if s >= 40.0 {
            out.push(oi);
        }
    }
    out
}

pub const GPU_PROBS_VERSION: u32 = 2;

/// Write deferred comparisons as row references into one table of distinct decision states.
///
/// Comparisons of one champion share most of their rows, so a dense matrix per comparison
/// repeats the same controls many times. Layout (little endian, no padding):
///   "C3GP", version u32, count u32, states u32, controls u32, slots u32, codes u32
///   controls f32[states * controls], win f32[states], z0 f32[states],
///   inventory u16[states * slots]   (dense item code, `codes` marks an empty slot)
///   per comparison: patch u32, champion i64, option u32, n u32, p u32, weighted u8,
///     columns u16[p - controls]     (item code of each inventory column)
///     states u32[n], treated f32[n], weight f32[n] if weighted,
///     folds i32[n], match u32[n], player u32[n], pair u32[n]
fn write_gpu_probs<W: Write>(
    w: &mut W,
    rows: &[ShardRow],
    jobs: &[(u32, i64, DirectPlan)],
) -> Result<()> {
    // Unforked rows are shared. A forked state depends on the compared pair, so it stays separate.
    let mut state_of_row = vec![u32::MAX; rows.len()];
    let mut states: Vec<(usize, &DecisionPoint)> = Vec::new();
    let mut refs: Vec<Vec<u32>> = Vec::with_capacity(jobs.len());
    for (_, _, plan) in jobs {
        let mut idx = Vec::with_capacity(plan.n());
        for (ri, _, _, dp) in &plan.kept {
            let next = u32::try_from(states.len()).context("too many decision states")?;
            let shared = matches!(dp, DecisionPoint::Same);
            if shared && state_of_row[*ri] != u32::MAX {
                idx.push(state_of_row[*ri]);
                continue;
            }
            if shared {
                state_of_row[*ri] = next;
            }
            states.push((*ri, dp));
            idx.push(next);
        }
        refs.push(idx);
    }
    let mut items: Vec<i64> = jobs
        .iter()
        .flat_map(|(_, _, plan)| plan.inv_items.iter().copied())
        .collect();
    items.sort_unstable();
    items.dedup();
    let empty = u16::try_from(items.len()).context("too many inventory items")?;
    let code: HashMap<i64, u16> = items
        .iter()
        .enumerate()
        .map(|(i, &id)| (id, i as u16))
        .collect();
    let slots = states
        .iter()
        .map(|&(ri, dp)| point_inventory(&rows[ri], dp).len())
        .max()
        .unwrap_or(0);

    w.write_all(b"C3GP")?;
    for v in [
        GPU_PROBS_VERSION,
        jobs.len() as u32,
        states.len() as u32,
        CTRL_LEN as u32,
        slots as u32,
        items.len() as u32,
    ] {
        w.write_all(&v.to_le_bytes())?;
    }
    for &(ri, dp) in &states {
        for v in row_controls(&rows[ri], dp) {
            w.write_all(&(v as f32).to_le_bytes())?;
        }
    }
    for &(ri, _) in &states {
        w.write_all(&f32::from(rows[ri].win).to_le_bytes())?;
    }
    for &(ri, dp) in &states {
        w.write_all(&(point_z0(&rows[ri], dp) as f32).to_le_bytes())?;
    }
    for &(ri, dp) in &states {
        let inv = point_inventory(&rows[ri], dp);
        for slot in 0..slots {
            let v = inv.get(slot).map_or(empty, |id| code[id]);
            w.write_all(&v.to_le_bytes())?;
        }
    }
    for ((patch_idx, champ, plan), idx) in jobs.iter().zip(&refs) {
        let weighted = plan.kept.iter().any(|k| k.1 != 1.0);
        w.write_all(&patch_idx.to_le_bytes())?;
        w.write_all(&champ.to_le_bytes())?;
        for v in [plan.a_opt, plan.n(), plan.p()] {
            w.write_all(&(v as u32).to_le_bytes())?;
        }
        w.write_all(&[u8::from(weighted)])?;
        for id in &plan.inv_items {
            w.write_all(&code[id].to_le_bytes())?;
        }
        for v in idx {
            w.write_all(&v.to_le_bytes())?;
        }
        for pos in 0..plan.n() {
            w.write_all(&f32::from(u8::from(plan.treated(pos))).to_le_bytes())?;
        }
        if weighted {
            for k in &plan.kept {
                w.write_all(&(k.1 as f32).to_le_bytes())?;
            }
        }
        for v in &plan.folds {
            w.write_all(&v.to_le_bytes())?;
        }
        for codes in [&plan.match_codes, &plan.player_codes, &plan.pair_codes] {
            for v in codes {
                w.write_all(&v.to_le_bytes())?;
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn run_fit_shard(
    parquet_path: &Path,
    meta_path: &Path,
    role: &str,
    kind: &str,
    slot: i64,
    out_json: &Path,
    out_bin: &Path,
    probs_bin: Option<&Path>,
    gpu_min_n: usize,
    threads: usize,
    gates: bool,
) -> Result<()> {
    let meta: MetaInput = serde_json::from_slice(
        &std::fs::read(meta_path).with_context(|| format!("read {}", meta_path.display()))?,
    )?;
    let pool = PatchPool::from_meta(&meta);
    let kits: HashMap<String, KitTable> = meta
        .kits
        .iter()
        .map(|(p, k)| (p.clone(), KitTable::from_meta(k)))
        .collect();

    let t_start = std::time::Instant::now();
    let prof = std::env::var("RIFT_ML_C3_PROFILE").is_ok_and(|v| v == "1");
    let rows = read_shard_rows(parquet_path, kind == "legendary")?;
    let t_read = t_start.elapsed().as_secs_f64();
    let mut t_trace = 0.0f64;
    let mut t_build = 0.0f64;
    let mut t_solve = 0.0f64;
    let mut t_rune = 0.0f64;
    let mut t_folds = 0.0f64;
    let mut n_direct_probs = 0usize;
    let mut sum_n = 0usize;
    let mut sum_p = 0usize;
    let mut max_p = 0usize;
    let n_rows = rows.len();

    // Global per-shard rank-preserving match_rank and player_code and patch_idx.
    let match_rank = string_ranks(rows.iter().map(|r| r.match_id.as_str()));

    let mut player_map: HashMap<&str, u32> = HashMap::new();
    let mut player_code = Vec::with_capacity(n_rows);
    for r in &rows {
        let next = player_map.len() as u32;
        player_code.push(*player_map.entry(r.player.as_str()).or_insert(next));
    }

    let mut patch_list: Vec<String> = Vec::new();
    let mut rows_of_patch: Vec<Vec<usize>> = Vec::new();
    let mut row_patch_idx: Vec<u16> = Vec::with_capacity(n_rows);
    for (i, r) in rows.iter().enumerate() {
        let known = patch_list.iter().position(|p| *p == r.patch);
        let idx = known.unwrap_or_else(|| {
            patch_list.push(r.patch.clone());
            rows_of_patch.push(Vec::new());
            patch_list.len() - 1
        });
        rows_of_patch[idx].push(i);
        row_patch_idx.push(idx as u16);
    }
    let by_patch: BTreeMap<String, Vec<usize>> =
        patch_list.iter().cloned().zip(rows_of_patch).collect();

    // Distinct actions of the shard, so grouping by action needs no list hashing.
    let mut actions: Vec<&[i64]> = Vec::new();
    let mut action_map: HashMap<&[i64], u32> = HashMap::new();
    let row_action: Vec<u32> = rows
        .iter()
        .map(|r| {
            *action_map.entry(r.action.as_slice()).or_insert_with(|| {
                actions.push(r.action.as_slice());
                actions.len() as u32 - 1
            })
        })
        .collect();
    let t_index = t_start.elapsed().as_secs_f64() - t_read;
    let mut t_group = 0.0f64;

    let rayon_pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()?;

    let mut bin_file = BufWriter::with_capacity(1 << 20, File::create(out_bin)?);
    let mut bin_offset: u64 = 0;
    let defer_gpu = probs_bin.is_some();
    let mut deferred_gpu_probs: Vec<(u32, i64, DirectPlan)> = Vec::new();

    let mut patch_outputs: Vec<Value> = Vec::with_capacity(by_patch.len());
    let patches_sorted: Vec<String> = by_patch.keys().cloned().collect();

    for patch in patches_sorted {
        let tg0 = std::time::Instant::now();
        let own_indices = &by_patch[&patch];
        let kit = kits
            .get(&patch)
            .ok_or_else(|| anyhow!("missing kit for patch {patch}"))?;

        // Build earlier list in exact PatchPool.sources(patch) order.
        let mut earlier_indices: Vec<usize> = Vec::new();
        for q in pool.sources(&patch) {
            if let Some(q_rows) = by_patch.get(q) {
                earlier_indices.extend_from_slice(q_rows);
            }
        }

        // pooled_rows: ref = most common action in own (encounter-order tiebreak).
        let mut own_counts: Vec<(usize, usize)> = vec![(0, 0); actions.len()];
        for (seq, &ri) in own_indices.iter().enumerate() {
            let e = &mut own_counts[row_action[ri] as usize];
            if e.0 == 0 {
                e.1 = seq;
            }
            e.0 += 1;
        }
        let own_ref: &[i64] = own_counts
            .iter()
            .enumerate()
            .filter(|(_, e)| e.0 > 0)
            .max_by(|(_, a), (_, b)| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)))
            .map_or(&[], |(a, _)| actions[a]);

        let item_k = is_item_kind(kind);
        let mut group: Vec<(usize, f64)> =
            Vec::with_capacity(own_indices.len() + earlier_indices.len());
        for &ri in own_indices {
            group.push((ri, 1.0));
        }
        // A weight depends only on the source patch, the champion and (for items) the action.
        let mut weights: IdMap<(u32, i64, u32), f64> = IdMap::default();
        let mut items_buf: Vec<i64> = Vec::new();
        for &ri in &earlier_indices {
            let r = &rows[ri];
            let act = if item_k { row_action[ri] } else { 0 };
            let w = *weights
                .entry((u32::from(row_patch_idx[ri]), r.champion, act))
                .or_insert_with(|| {
                    items_buf.clear();
                    if item_k {
                        items_buf.extend_from_slice(&r.action);
                        items_buf.extend_from_slice(own_ref);
                    }
                    pool.weight(&r.patch, &patch, r.champion, &items_buf)
                });
            if w > 0.0 {
                group.push((ri, w));
            }
        }

        // Compute mass, current, and exact Python-ordered options.
        let mut opt_of_action = vec![usize::MAX; actions.len()];
        let mut mass: Vec<(u32, f64)> = Vec::new(); // in order of first appearance
        for &(ri, w) in &group {
            let slot = &mut opt_of_action[row_action[ri] as usize];
            if *slot == usize::MAX {
                *slot = mass.len();
                mass.push((row_action[ri], 0.0));
            }
            mass[*slot].1 += w;
        }
        let mut opt_sort: Vec<(usize, f64, usize, u32)> = mass
            .into_iter()
            .enumerate()
            .map(|(seen, (act, m))| (own_counts[act as usize].0, m, seen, act))
            .collect();
        opt_sort.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| a.2.cmp(&b.2))
        });
        let options: Vec<Vec<i64>> = opt_sort
            .iter()
            .map(|x| actions[x.3 as usize].to_vec())
            .collect();
        for (i, x) in opt_sort.iter().enumerate() {
            opt_of_action[x.3 as usize] = i;
        }
        let group_opt: Vec<(usize, f64, usize)> = group
            .iter()
            .map(|&(ri, w)| (ri, w, opt_of_action[row_action[ri] as usize]))
            .collect();

        let top_cur = opt_sort.first().map_or(0, |x| x.0);
        let group_popularity = top_cur as f64 / own_indices.len().max(1) as f64;
        let pooled_rows_cnt = group.len() - own_indices.len();
        let pooled_weight: f64 = group.iter().map(|x| x.1).sum::<f64>() - own_indices.len() as f64;

        t_group += tg0.elapsed().as_secs_f64();
        // Precompute legendary history traces in parallel ONCE per unique row in group!
        let ts0 = std::time::Instant::now();
        let traces_map: Option<IdMap<usize, Vec<TraceStep>>> = if kind == "legendary" {
            let unique_ris: Vec<usize> = group.iter().map(|&(ri, _)| ri).collect();
            let pairs: Vec<(usize, Vec<TraceStep>)> = rayon_pool.install(|| {
                unique_ris
                    .into_par_iter()
                    .filter(|&ri| !rows[ri].history.is_empty())
                    .map(|ri| (ri, build_row_trace(&rows[ri], kit)))
                    .collect()
            });
            Some(pairs.into_iter().collect())
        } else {
            None
        };
        t_trace += ts0.elapsed().as_secs_f64();

        // 1. Direct comparisons across all champions present in own.
        let tj0 = std::time::Instant::now();
        let mut own_by_champ: HashMap<i64, Vec<usize>> = HashMap::new();
        for &ri in own_indices {
            own_by_champ.entry(rows[ri].champion).or_default().push(ri);
        }
        let mut grp_by_champ: BTreeMap<i64, Vec<(usize, f64, usize)>> = BTreeMap::new();
        for &entry in &group_opt {
            let c = rows[entry.0].champion;
            if own_by_champ.contains_key(&c) {
                grp_by_champ.entry(c).or_default().push(entry);
            }
        }

        let mut champ_meta: BTreeMap<i64, (usize, f64)> = BTreeMap::new();
        struct ChampRows<'a> {
            champ: i64,
            ref_opt: usize,
            sample: &'a [(usize, f64, usize)],
            by_act: BTreeMap<usize, Vec<usize>>,
        }
        let mut champ_rows: Vec<ChampRows> = Vec::new();
        let mut direct_jobs: Vec<(usize, usize)> = Vec::new(); // (champ_rows index, option)
        for (c, sample) in &grp_by_champ {
            let own_c = &own_by_champ[c];
            let mut c_counts: HashMap<usize, (usize, usize)> = HashMap::new();
            for (seq, &ri) in own_c.iter().enumerate() {
                let oi = opt_of_action[row_action[ri] as usize];
                c_counts
                    .entry(oi)
                    .and_modify(|e| e.0 += 1)
                    .or_insert((1, seq));
            }
            let (&ref_opt, &(ref_cnt, _)) = c_counts
                .iter()
                .max_by(|a, b| a.1.0.cmp(&b.1.0).then_with(|| b.1.1.cmp(&a.1.1)))
                .unwrap();
            champ_meta.insert(*c, (ref_opt, ref_cnt as f64 / own_c.len() as f64));

            let mut by_act: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
            for (pos, &(_, _, oi)) in sample.iter().enumerate() {
                by_act.entry(oi).or_default().push(pos);
            }
            let nref = by_act.get(&ref_opt).map_or(0, Vec::len);
            if nref < 2 {
                continue;
            }
            for (&a_opt, a_positions) in &by_act {
                let na = a_positions.len();
                if a_opt == ref_opt || na < 2 || na + nref < 10 {
                    continue;
                }
                direct_jobs.push((champ_rows.len(), a_opt));
            }
            champ_rows.push(ChampRows {
                champ: *c,
                ref_opt,
                sample,
                by_act,
            });
        }
        // Both options' rows in sample order, without those the pair's own items rule out.
        let pair_subset = |cr: &ChampRows, a_opt: usize| -> Vec<(usize, f64, usize)> {
            let (mut a, mut b) = (&cr.by_act[&a_opt][..], &cr.by_act[&cr.ref_opt][..]);
            let mut cmp_items = Vec::new();
            if item_k {
                cmp_items.extend_from_slice(&options[a_opt]);
                cmp_items.extend_from_slice(&options[cr.ref_opt]);
            }
            let mut usable: Vec<Option<bool>> = vec![None; patch_list.len()];
            let mut out = Vec::with_capacity(a.len() + b.len());
            while !a.is_empty() || !b.is_empty() {
                let from_a = b.is_empty() || (!a.is_empty() && a[0] < b[0]);
                let side = if from_a { &mut a } else { &mut b };
                let entry = cr.sample[side[0]];
                *side = &side[1..];
                let src = row_patch_idx[entry.0] as usize;
                let keep = *usable[src].get_or_insert_with(|| {
                    patch_list[src] == patch
                        || pool.weight(&patch_list[src], &patch, cr.champ, &cmp_items) > 0.0
                });
                if keep {
                    out.push(entry);
                }
            }
            out
        };
        t_group += tj0.elapsed().as_secs_f64();

        let tb0 = std::time::Instant::now();
        let built_probs: Vec<(i64, usize, usize, DirectWork)> = rayon_pool.install(|| {
            direct_jobs
                .into_par_iter()
                .filter_map(|(champ, a_opt)| {
                    let cr = &champ_rows[champ];
                    let plan = plan_direct_problem(
                        &rows,
                        &pair_subset(cr, a_opt),
                        a_opt,
                        cr.ref_opt,
                        &options,
                        kind,
                        kit,
                        &match_rank,
                        &player_code,
                        traces_map.as_ref(),
                    )?;
                    let work = if defer_gpu && plan.n() >= gpu_min_n {
                        DirectWork::Deferred(plan)
                    } else {
                        DirectWork::Dense(plan.materialize(&rows))
                    };
                    Some((cr.champ, a_opt, cr.ref_opt, work))
                })
                .collect()
        });
        t_build += tb0.elapsed().as_secs_f64();
        n_direct_probs += built_probs.len();
        for (_, _, _, pr) in &built_probs {
            let (n, p) = match pr {
                DirectWork::Dense(pr) => (pr.n, pr.p),
                DirectWork::Deferred(plan) => (plan.n(), plan.p()),
            };
            sum_n += n;
            sum_p += p;
            max_p = max_p.max(p);
        }
        let tsv0 = std::time::Instant::now();
        let cur_patch_out_idx = patch_outputs.len() as u32;
        let mut solved_pairs_for_runes: Vec<(i64, usize, usize)> = Vec::new();
        let mut cpu_probs: Vec<(i64, usize, usize, Problem)> = Vec::new();
        for (champ, a_opt, ref_opt, work) in built_probs {
            match work {
                DirectWork::Dense(prob) => cpu_probs.push((champ, a_opt, ref_opt, prob)),
                // Planning already required every (arm, outcome) in at least two folds.
                DirectWork::Deferred(plan) => {
                    if kind == "runes" {
                        solved_pairs_for_runes.push((champ, a_opt, ref_opt));
                    }
                    deferred_gpu_probs.push((cur_patch_out_idx, champ, plan));
                }
            }
        }
        let direct_solved: Vec<(i64, usize, usize, SolveResult)> = rayon_pool.install(|| {
            cpu_probs
                .into_par_iter()
                .filter_map(|(champ, a_opt, ref_opt, prob)| {
                    let res = solve_one(&prob);
                    (res.ok != 0 && res.se.is_finite() && res.se > 0.0)
                        .then_some((champ, a_opt, ref_opt, res))
                })
                .collect()
        });
        t_solve += tsv0.elapsed().as_secs_f64();

        let mut local_cells: Map<String, Value> = Map::new();
        for (c, (ref_opt, pop)) in &champ_meta {
            local_cells.insert(
                c.to_string(),
                json!({
                    "ref": ref_opt,
                    "pairs": {},
                    "popularity": pop,
                }),
            );
        }
        for (c, a_opt, ref_opt, r) in direct_solved {
            if kind == "runes" {
                solved_pairs_for_runes.push((c, a_opt, ref_opt));
            }
            if let Some(entry) = local_cells.get_mut(&c.to_string()) {
                entry["pairs"][a_opt.to_string()] = json!([
                    r.delta,
                    r.se * r.se,
                    r.n_eff,
                    r.share,
                    r.overlap,
                    r.imbalance
                ]);
            }
        }

        // 2. Rune adjustments direct cells (parallel in Rayon!)
        let tr0 = std::time::Instant::now();
        let mut rune_cells_json: Map<String, Value> = Map::new();
        if kind == "runes" && !solved_pairs_for_runes.is_empty() {
            type RuneEntries = Vec<(usize, f64, usize)>;
            let mut by_co: IdMap<(i64, i64), RuneEntries> = IdMap::default();
            for &entry in &group_opt {
                let r = &rows[entry.0];
                by_co
                    .entry((r.champion, r.opponent))
                    .or_default()
                    .push(entry);
            }
            let mut act_keys: HashMap<usize, HashSet<(i64, i64)>> = HashMap::new();
            for (&co, grp) in &by_co {
                let mut ac: HashMap<usize, usize> = HashMap::new();
                for &(_, _, oi) in grp {
                    *ac.entry(oi).or_insert(0) += 1;
                }
                for (oi, cnt) in ac {
                    if cnt >= 2 {
                        act_keys.entry(oi).or_default().insert(co);
                    }
                }
            }
            let unique_ab: HashSet<(usize, usize)> = solved_pairs_for_runes
                .iter()
                .map(|&(_, a, b)| (a, b))
                .collect();
            let mut rune_jobs: Vec<(usize, usize, i64, i64)> = Vec::new();
            for (a, b) in unique_ab {
                if let (Some(ka), Some(kb)) = (act_keys.get(&a), act_keys.get(&b)) {
                    let mut common: Vec<(i64, i64)> = ka.intersection(kb).copied().collect();
                    common.sort_unstable();
                    for (c, o) in common {
                        rune_jobs.push((a, b, c, o));
                    }
                }
            }
            let rune_solved: Vec<(usize, usize, i64, i64, SolveResult)> =
                rayon_pool.install(|| {
                    rune_jobs
                        .into_par_iter()
                        .filter_map(|(a, b, c, o)| {
                            let grp = &by_co[&(c, o)];
                            let plan = plan_direct_problem(
                                &rows,
                                grp,
                                a,
                                b,
                                &options,
                                kind,
                                kit,
                                &match_rank,
                                &player_code,
                                None,
                            )?;
                            let res = solve_one(&plan.materialize(&rows));
                            (res.ok != 0 && res.se.is_finite() && res.se > 0.0)
                                .then_some((a, b, c, o, res))
                        })
                        .collect()
                });
            let mut grouped_rune: BTreeMap<String, Vec<Value>> = BTreeMap::new();
            for (a, b, c, o, r) in rune_solved {
                grouped_rune
                    .entry(format!("{a},{b}"))
                    .or_default()
                    .push(json!([
                        c,
                        o,
                        r.delta,
                        r.se * r.se,
                        r.n_eff,
                        r.share,
                        r.overlap,
                        r.imbalance
                    ]));
            }
            for (k, v) in grouped_rune {
                rune_cells_json.insert(k, Value::Array(v));
            }
        }

        // 3. Transfer support extraction (gate folds + serving folds) into compact binary pool.
        t_rune += tr0.elapsed().as_secs_f64();
        let tf0 = std::time::Instant::now();
        let mut pool_rows: Vec<TransferRow> = Vec::new();
        let mut same_row_pos: Vec<u32> = Vec::new();
        let mut gate_folds_json: Vec<Value> = Vec::new();
        let mut serve_folds_json: Vec<Value> = Vec::new();
        let mut idx_slices: Vec<(u64, usize)> = Vec::new();
        let mut pending_indices: Vec<Vec<u32>> = Vec::new();

        let is_item = is_item_choice(kind);
        let emit_serve = !gates || !matches!(kind, "legendary" | "component");
        let can_transfer = options.len() > 1
            && (!is_item || qualified_options(&group_opt, &player_code, options.len()).len() >= 2);

        if can_transfer {
            // Allocate base pool entries for original rows in group_opt.
            same_row_pos.resize(group_opt.len(), u32::MAX);
            let mut get_or_push = |g_idx: usize, dp: DecisionPoint| -> u32 {
                match dp {
                    DecisionPoint::Same => {
                        let p = same_row_pos[g_idx];
                        if p != u32::MAX {
                            p
                        } else {
                            let (ri, w, oi) = group_opt[g_idx];
                            let new_p = pool_rows.len() as u32;
                            pool_rows.push(TransferRow::from_row(
                                &rows[ri],
                                &DecisionPoint::Same,
                                w,
                                oi as u32,
                                match_rank[ri],
                                player_code[ri],
                                row_patch_idx[ri],
                            ));
                            same_row_pos[g_idx] = new_p;
                            new_p
                        }
                    }
                    fork @ DecisionPoint::Fork { .. } => {
                        let (ri, w, oi) = group_opt[g_idx];
                        let new_p = pool_rows.len() as u32;
                        pool_rows.push(TransferRow::from_row(
                            &rows[ri],
                            &fork,
                            w,
                            oi as u32,
                            match_rank[ri],
                            player_code[ri],
                            row_patch_idx[ri],
                        ));
                        new_p
                    }
                }
            };

            // Compute grouped_folds on group's matches (seed=0) matching prepare_transfer_folds.
            if gates {
                let mut g_m_ranks: Vec<u32> =
                    group_opt.iter().map(|&(ri, _, _)| match_rank[ri]).collect();
                g_m_ranks.sort_unstable();
                g_m_ranks.dedup();
                let group_folds: Vec<i32> = if g_m_ranks.len() > 1 {
                    let inv: Vec<u32> = group_opt
                        .iter()
                        .map(|&(ri, _, _)| g_m_ranks.binary_search(&match_rank[ri]).unwrap() as u32)
                        .collect();
                    grouped_folds_sorted_keys(g_m_ranks.len(), &inv, 5)
                        .unwrap_or_else(|| vec![0; group_opt.len()])
                } else {
                    vec![0; group_opt.len()]
                };

                // Compute all 5 gate folds in parallel!
                struct GateFoldRes {
                    fold: usize,
                    options: Vec<usize>,
                    train_dps: Vec<(usize, DecisionPoint)>,
                    test_dps: Vec<(usize, DecisionPoint)>,
                }
                let gate_res: Vec<GateFoldRes> = rayon_pool.install(|| {
                    (0..5usize)
                        .into_par_iter()
                        .filter_map(|f| {
                            let f_i32 = f as i32;
                            let train_raw: Vec<(usize, usize, f64, usize)> = group_opt
                                .iter()
                                .enumerate()
                                .filter(|&(gi, &(ri, _, _))| {
                                    (rows[ri].champion.rem_euclid(5) as usize) != f
                                        && group_folds[gi] != f_i32
                                })
                                .map(|(gi, &(ri, w, oi))| (gi, ri, w, oi))
                                .collect();
                            if train_raw.is_empty() {
                                return None;
                            }
                            let train_dps: Vec<(usize, DecisionPoint)> = if is_item {
                                let sub: Vec<(usize, f64, usize)> = train_raw
                                    .iter()
                                    .map(|&(_, ri, w, oi)| (ri, w, oi))
                                    .collect();
                                let q_opts = qualified_options(&sub, &player_code, options.len());
                                if q_opts.len() < 2 {
                                    return None;
                                }
                                let q_set: HashSet<usize> = q_opts.iter().copied().collect();
                                let (ordered, min_g, max_g) =
                                    interleave_options(&q_opts, &options, kit);
                                train_raw
                                    .iter()
                                    .filter(|&&(_, _, _, oi)| q_set.contains(&oi))
                                    .filter_map(|&(gi, ri, _, oi)| {
                                        let tc = traces_map
                                            .as_ref()
                                            .and_then(|m| m.get(&ri).map(Vec::as_slice));
                                        let dp = decision_point(
                                            &rows[ri], kind, &ordered, oi, kit, min_g, max_g, tc,
                                        )?;
                                        Some((gi, dp))
                                    })
                                    .collect()
                            } else {
                                train_raw
                                    .iter()
                                    .map(|&(gi, _, _, _)| (gi, DecisionPoint::Same))
                                    .collect()
                            };
                            if train_dps.is_empty() {
                                return None;
                            }
                            let mut tr_opts: Vec<usize> =
                                train_dps.iter().map(|&(gi, _)| group_opt[gi].2).collect();
                            tr_opts.sort_unstable();
                            tr_opts.dedup();
                            let has_w0 = train_dps
                                .iter()
                                .any(|&(gi, _)| rows[group_opt[gi].0].win == 0);
                            let has_w1 = train_dps
                                .iter()
                                .any(|&(gi, _)| rows[group_opt[gi].0].win == 1);
                            if tr_opts.len() < 2 || !(has_w0 && has_w1) {
                                return None;
                            }
                            let tr_set: HashSet<usize> = tr_opts.iter().copied().collect();
                            let test_dps: Vec<(usize, DecisionPoint)> = if is_item {
                                let (ordered, min_g, max_g) =
                                    interleave_options(&tr_opts, &options, kit);
                                group_opt
                                    .iter()
                                    .enumerate()
                                    .filter(|&(gi, &(ri, w, oi))| {
                                        (rows[ri].champion.rem_euclid(5) as usize) == f
                                            && group_folds[gi] == f_i32
                                            && w == 1.0
                                            && tr_set.contains(&oi)
                                    })
                                    .filter_map(|(gi, &(ri, _, oi))| {
                                        let tc = traces_map
                                            .as_ref()
                                            .and_then(|m| m.get(&ri).map(Vec::as_slice));
                                        let dp = decision_point(
                                            &rows[ri], kind, &ordered, oi, kit, min_g, max_g, tc,
                                        )?;
                                        Some((gi, dp))
                                    })
                                    .collect()
                            } else {
                                group_opt
                                    .iter()
                                    .enumerate()
                                    .filter(|&(gi, &(ri, w, oi))| {
                                        (rows[ri].champion.rem_euclid(5) as usize) == f
                                            && group_folds[gi] == f_i32
                                            && w == 1.0
                                            && tr_set.contains(&oi)
                                    })
                                    .map(|(gi, _)| (gi, DecisionPoint::Same))
                                    .collect()
                            };
                            if test_dps.is_empty() {
                                return None;
                            }
                            Some(GateFoldRes {
                                fold: f,
                                options: tr_opts,
                                train_dps,
                                test_dps,
                            })
                        })
                        .collect()
                });

                for gf in gate_res {
                    let tr_idx: Vec<u32> = gf
                        .train_dps
                        .into_iter()
                        .map(|(gi, dp)| get_or_push(gi, dp))
                        .collect();
                    let te_idx: Vec<u32> = gf
                        .test_dps
                        .into_iter()
                        .map(|(gi, dp)| get_or_push(gi, dp))
                        .collect();
                    let tr_slot = pending_indices.len();
                    pending_indices.push(tr_idx);
                    let te_slot = pending_indices.len();
                    pending_indices.push(te_idx);
                    gate_folds_json.push(json!({
                        "fold": gf.fold,
                        "options": gf.options,
                        "trainSlot": tr_slot,
                        "testSlot": te_slot,
                    }));
                }
            }

            // Compute all 5 serving folds in parallel (skip for gated legendary/component where
            // gates almost always fail; Python re-requests with --gates 0 on rare passes).
            struct ServeFoldRes {
                fold: usize,
                dps: Vec<(usize, DecisionPoint)>,
            }
            let serve_res: Vec<ServeFoldRes> = if emit_serve {
                rayon_pool.install(|| {
                    (0..5usize)
                        .into_par_iter()
                        .filter_map(|f| {
                            let raw: Vec<(usize, usize, f64, usize)> = group_opt
                                .iter()
                                .enumerate()
                                .filter(|&(_, &(ri, _, _))| {
                                    (rows[ri].champion.rem_euclid(5) as usize) != f
                                })
                                .map(|(gi, &(ri, w, oi))| (gi, ri, w, oi))
                                .collect();
                            if raw.is_empty() {
                                return None;
                            }
                            let dps: Vec<(usize, DecisionPoint)> = if is_item {
                                let sub: Vec<(usize, f64, usize)> =
                                    raw.iter().map(|&(_, ri, w, oi)| (ri, w, oi)).collect();
                                let q_opts = qualified_options(&sub, &player_code, options.len());
                                if q_opts.len() < 2 {
                                    return None;
                                }
                                let q_set: HashSet<usize> = q_opts.iter().copied().collect();
                                let (ordered, min_g, max_g) =
                                    interleave_options(&q_opts, &options, kit);
                                raw.iter()
                                    .filter(|&&(_, _, _, oi)| q_set.contains(&oi))
                                    .filter_map(|&(gi, ri, _, oi)| {
                                        let tc = traces_map
                                            .as_ref()
                                            .and_then(|m| m.get(&ri).map(Vec::as_slice));
                                        let dp = decision_point(
                                            &rows[ri], kind, &ordered, oi, kit, min_g, max_g, tc,
                                        )?;
                                        Some((gi, dp))
                                    })
                                    .collect()
                            } else {
                                raw.iter()
                                    .map(|&(gi, _, _, _)| (gi, DecisionPoint::Same))
                                    .collect()
                            };
                            let mut uniq_o: HashSet<usize> = HashSet::new();
                            for &(gi, _) in &dps {
                                uniq_o.insert(group_opt[gi].2);
                                if uniq_o.len() >= 2 {
                                    break;
                                }
                            }
                            if uniq_o.len() < 2 {
                                return None;
                            }
                            Some(ServeFoldRes { fold: f, dps })
                        })
                        .collect()
                })
            } else {
                Vec::new()
            };

            for sf in serve_res {
                let s_idx: Vec<u32> = sf
                    .dps
                    .into_iter()
                    .map(|(gi, dp)| get_or_push(gi, dp))
                    .collect();
                let slot_i = pending_indices.len();
                pending_indices.push(s_idx);
                serve_folds_json.push(json!({
                    "fold": sf.fold,
                    "slot": slot_i,
                }));
            }
        }

        t_folds += tf0.elapsed().as_secs_f64();
        // Write pool_rows and pending_indices to out_bin.
        let pool_byte_off = bin_offset;
        let pool_len = pool_rows.len();
        for tr in &pool_rows {
            tr.write_le(&mut bin_file)?;
        }
        bin_offset += (pool_len * TransferRow::BYTE_SIZE) as u64;

        for vec_idx in &pending_indices {
            let off = bin_offset;
            for &v in vec_idx {
                bin_file.write_all(&v.to_le_bytes())?;
            }
            bin_offset += (vec_idx.len() * 4) as u64;
            idx_slices.push((off, vec_idx.len()));
        }

        let idx_meta: Vec<Value> = idx_slices
            .into_iter()
            .map(|(off, len)| json!([off, len]))
            .collect();

        let group_has_ts = group_opt
            .first()
            .is_some_and(|&(ri, _, _)| rows[ri].ts != 0);

        patch_outputs.push(json!({
            "patch": patch,
            "key": format!("{patch}/{role}/{kind}/{slot}"),
            "options": options,
            "popularity": group_popularity,
            "pooled": {
                "rows": pooled_rows_cnt,
                "weight": pooled_weight,
            },
            "groupHasTs": group_has_ts,
            "cells": local_cells,
            "runeCells": rune_cells_json,
            "poolOffset": pool_byte_off,
            "poolLen": pool_len,
            "indexSlices": idx_meta,
            "serveOmitted": !emit_serve,
            "gateFolds": gate_folds_json,
            "serveFolds": serve_folds_json,
        }));
    }

    bin_file.flush()?;
    if let Some(p_path) = probs_bin {
        let mut w = BufWriter::with_capacity(4 << 20, File::create(p_path)?);
        write_gpu_probs(&mut w, &rows, &deferred_gpu_probs)?;
        w.flush()?;
    }
    let out_doc = json!({
        "patches": patch_list,
        "groups": patch_outputs,
    });
    std::fs::write(out_json, serde_json::to_vec(&out_doc)?)?;
    if prof {
        let avg_n = sum_n / n_direct_probs.max(1);
        let avg_p = sum_p / n_direct_probs.max(1);
        eprintln!(
            "[c3-prof] {role}/{kind}/{slot} rows={n_rows} probs={n_direct_probs} avg_n={avg_n} avg_p={avg_p} max_p={max_p} | read={t_read:.2}s index={t_index:.2}s group={t_group:.2}s trace={t_trace:.2}s build={t_build:.2}s solve={t_solve:.2}s rune={t_rune:.2}s folds={t_folds:.2}s total={:.2}s",
            t_start.elapsed().as_secs_f64()
        );
    }
    // The process ends here; freeing millions of small row buffers first is wasted time.
    std::mem::forget(rows);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(i: i64, inventory: &[i64]) -> ShardRow {
        ShardRow {
            match_id: format!("m{i}"),
            player: format!("p{}", i % 7),
            champion: 3,
            opponent: 4,
            patch: "1.1".into(),
            win: (i % 2) as u8,
            action: vec![10 + i % 2],
            ts: 60_000 * i,
            available_gold: 1000 + i,
            inventory_gold: 17 * i,
            component_gold: i,
            gold_exact: true,
            inventory: inventory.to_vec(),
            kills: i,
            plates: 0,
            monsters: 1,
            lead: -5 * i,
            ahead: 4,
            damage_code: (i % 3) as u8,
            enemy: [0.1 * i as f64, 0.2, 0.3],
            ally: [0.4, 0.5, 0.6],
            z0: 0.01 * i as f64,
            skill: 0.7,
            ahead_gold: 0,
            history: vec![HistRow {
                action0: 9,
                ts: 30_000 * i,
                available_gold: 500,
                inventory_gold: 300,
                component_gold: 200,
                inventory: vec![],
                kills: 0,
                plates: 0,
                monsters: 0,
                lead: 9,
                ahead: 4,
                damage_code: 2,
                enemy: [1.0; 3],
                ally: [2.0; 3],
                z0: -0.3,
                skill: 0.2,
                ahead_gold: 0,
            }],
        }
    }

    struct Reader<'a>(&'a [u8]);
    impl Reader<'_> {
        fn take<const N: usize>(&mut self) -> [u8; N] {
            let (head, tail) = self.0.split_at(N);
            self.0 = tail;
            head.try_into().unwrap()
        }
        fn u32(&mut self) -> usize {
            u32::from_le_bytes(self.take()) as usize
        }
        fn u16(&mut self) -> usize {
            u16::from_le_bytes(self.take()) as usize
        }
        fn f32s(&mut self, n: usize) -> Vec<f32> {
            (0..n).map(|_| f32::from_le_bytes(self.take())).collect()
        }
        fn u32s(&mut self, n: usize) -> Vec<u32> {
            (0..n).map(|_| u32::from_le_bytes(self.take())).collect()
        }
    }

    #[test]
    fn string_ranks_follow_sorted_distinct_order() {
        let ids = ["b", "a", "c10", "b", "c2", "a"];
        assert_eq!(string_ranks(ids.into_iter()), [1, 0, 2, 1, 3, 0]);
    }

    /// Decoding the shared states must give the exact dense problem, including repeated
    /// items, forked states and case weights.
    #[test]
    fn shared_states_reproduce_every_dense_problem() {
        let rows: Vec<ShardRow> = (0..12)
            .map(|i| row(i, [[7, 7, 5].as_slice(), &[], &[8]][i as usize % 3]))
            .collect();
        let plan = |ids: &[usize], fork: Option<usize>, weight: f64| {
            let kept: Vec<_> = ids
                .iter()
                .map(|&ri| {
                    let dp = if Some(ri) == fork {
                        DecisionPoint::Fork {
                            hist_idx: 0,
                            fork_bag: vec![6, 7],
                            fork_cash: 321,
                        }
                    } else {
                        DecisionPoint::Same
                    };
                    (ri, if ri == 1 { weight } else { 1.0 }, ri % 2, dp)
                })
                .collect();
            let mut inv_items: Vec<i64> = kept
                .iter()
                .flat_map(|(ri, _, _, dp)| point_inventory(&rows[*ri], dp).to_vec())
                .collect();
            inv_items.sort_unstable();
            inv_items.dedup();
            let codes: Vec<u32> = (0..ids.len() as u32).collect();
            DirectPlan {
                kept,
                a_opt: 1,
                inv_items,
                folds: codes.iter().map(|&c| c as i32 % 5).collect(),
                match_codes: codes.clone(),
                player_codes: codes.iter().map(|c| c % 3).collect(),
                pair_codes: codes,
            }
        };
        let make = || {
            vec![
                (0u32, 3i64, plan(&[0, 1, 2, 5, 9], None, 1.0)),
                (0, 3, plan(&[1, 2, 5, 10], Some(5), 0.5)),
                (1, 8, plan(&[1, 4, 7], None, 1.0)), // no inventory columns
            ]
        };
        let mut bytes = Vec::new();
        write_gpu_probs(&mut bytes, &rows, &make()).unwrap();
        let mut r = Reader(&bytes);
        assert_eq!(&r.take::<4>(), b"C3GP");
        assert_eq!(r.u32() as u32, GPU_PROBS_VERSION);
        let (count, states, ctrl, slots, n_codes) = (r.u32(), r.u32(), r.u32(), r.u32(), r.u32());
        // Rows 0, 1, 2, 5, 9, 10, 4, 7 once each, plus one fork of row 5.
        assert_eq!(
            (count, states, ctrl, slots, n_codes),
            (3, 9, CTRL_LEN, 3, 4)
        );
        let controls = r.f32s(states * ctrl);
        let win = r.f32s(states);
        let z0 = r.f32s(states);
        let inventory: Vec<usize> = (0..states * slots).map(|_| r.u16()).collect();
        for (patch, champ, plan) in make() {
            let dense = plan.materialize(&rows);
            assert_eq!(r.u32() as u32, patch);
            assert_eq!(i64::from_le_bytes(r.take()), champ);
            assert_eq!(r.u32(), 1);
            let (n, p) = (r.u32(), r.u32());
            assert_eq!((n, p), (dense.n, dense.p));
            let weighted = r.take::<1>()[0] == 1;
            assert_eq!(weighted, dense.w.iter().any(|&v| v != 1.0));
            let columns: Vec<usize> = (0..p - ctrl).map(|_| r.u16()).collect();
            let idx = r.u32s(n);
            let treated = r.f32s(n);
            let weight = if weighted { r.f32s(n) } else { vec![1.0; n] };
            let folds: Vec<i32> = r.u32s(n).into_iter().map(|v| v as i32).collect();
            assert_eq!(folds, dense.folds);
            assert_eq!(r.u32s(n), dense.match_codes);
            assert_eq!(r.u32s(n), dense.player_codes);
            assert_eq!(r.u32s(n), dense.pair_codes);
            for (i, &s) in idx.iter().enumerate() {
                let s = s as usize;
                let mut x = controls[s * ctrl..(s + 1) * ctrl].to_vec();
                x.resize(p, 0.0);
                for &c in &inventory[s * slots..(s + 1) * slots] {
                    if c != n_codes {
                        x[ctrl + columns.iter().position(|&v| v == c).unwrap()] += 1.0;
                    }
                }
                let want: Vec<f32> = dense.x[i * p..(i + 1) * p]
                    .iter()
                    .map(|&v| v as f32)
                    .collect();
                assert_eq!(x, want);
                assert_eq!(
                    (win[s], z0[s], treated[i], weight[i]),
                    (
                        dense.y[i] as f32,
                        dense.z0[i] as f32,
                        dense.t[i] as f32,
                        dense.w[i] as f32
                    )
                );
            }
        }
        assert!(r.0.is_empty());
    }
}
