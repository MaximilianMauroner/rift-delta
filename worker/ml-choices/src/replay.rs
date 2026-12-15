//! Port of `rift_ml.choices.extract` (`Replay`, `committed`, `extract_match`) and
//! `rift_ml.lake.timeline.Inventory`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use anyhow::{Result, anyhow, bail};

use crate::catalog::{Kit, Store, StoreItem, Tier, page};
use crate::lake::{Event, Frame, Kind, MatchMeta, OofRow};

#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub match_id: Arc<str>,
    pub player: Arc<str>,
    pub champion: i64,
    pub role: Arc<str>,
    pub opponent: i64,
    pub patch: Arc<str>,
    pub win: i64,
    pub kind: &'static str,
    pub action: Vec<i64>,
    pub slot: i64,
    pub ts: i64,
    pub available_gold: i64,
    pub inventory_gold: i64,
    pub component_gold: i64,
    pub gold_exact: bool,
    pub inventory: Vec<i64>,
    pub kills: i64,
    pub plates: i64,
    pub monsters: i64,
    pub lead: i64,
    pub ahead: i64,
    pub damage: &'static str,
    pub enemy: [f64; 3],
    pub ally: [f64; 3],
    pub z0: f64,
    pub skill: f64,
    pub history: Vec<Decision>,
    /// Gold lead of the most-fed enemy over its own lane opponent at decision time.
    pub ahead_gold: i64,
    pub ahead_role: Arc<str>,
    /// Patch-decay weight; extraction always writes 1.0.
    pub weight: f64,
}

const NO_STORE: StoreItem = StoreItem {
    total: None,
    sell: None,
    trinket: false,
    stacks_gt1: false,
};

fn desc(store: &Store, item: Option<i64>) -> &StoreItem {
    item.and_then(|i| store.get(&i)).unwrap_or(&NO_STORE)
}

fn truthy(v: Option<i64>) -> bool {
    v.is_some_and(|v| v != 0)
}

fn remove_first(items: &mut Vec<Option<i64>>, item: Option<i64>) -> bool {
    match items.iter().position(|x| *x == item) {
        Some(pos) => {
            items.remove(pos);
            true
        }
        None => false,
    }
}

type Transaction = (Option<i64>, Option<i64>, Vec<Option<i64>>);

/// `lake.timeline.Inventory` over the raw item.json store.
pub struct Inventory<'a> {
    store: &'a Store,
    pub items: Vec<Option<i64>>,
    consumed: Vec<Option<i64>>,
    at: Option<i64>,
    transactions: Vec<Transaction>,
}

impl<'a> Inventory<'a> {
    pub fn new(store: &'a Store) -> Self {
        Inventory {
            store,
            items: Vec::new(),
            consumed: Vec::new(),
            at: None,
            transactions: Vec::new(),
        }
    }

    pub fn apply(
        &mut self,
        ts: i64,
        kind: Kind,
        item: Option<i64>,
        before: Option<i64>,
        after: Option<i64>,
        gold_gain: Option<i64>,
    ) -> Option<i64> {
        if self.at != Some(ts) {
            self.consumed.clear();
            self.at = Some(ts);
        }
        let gold = desc(self.store, item);
        match kind {
            Kind::ItemUndo => {
                if self
                    .transactions
                    .last()
                    .is_some_and(|t| (t.0, t.1) == (before, after))
                {
                    self.items = self.transactions.pop().map(|t| t.2).unwrap_or_default();
                } else {
                    remove_first(&mut self.items, before);
                    if truthy(after) {
                        self.items.push(after);
                    }
                }
                gold_gain
            }
            Kind::ItemSold => {
                self.transactions.push((Some(0), item, self.items.clone()));
                remove_first(&mut self.items, item);
                gold.sell
            }
            Kind::ItemDestroyed => {
                if remove_first(&mut self.items, item) {
                    self.consumed.push(item);
                }
                None
            }
            Kind::ItemPurchased => {
                let mut snapshot = self.items.clone();
                snapshot.extend_from_slice(&self.consumed);
                self.transactions.push((item, Some(0), snapshot));
                self.items.push(item);
                let prices: Option<Vec<i64>> = self
                    .consumed
                    .iter()
                    .map(|&i| desc(self.store, i).total)
                    .collect();
                self.consumed.clear();
                match (gold.total, prices) {
                    (Some(total), Some(prices)) => {
                        Some(-(total - prices.iter().sum::<i64>()).max(0))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    pub fn slots(&self) -> Vec<Option<i64>> {
        let mut slots: Vec<Option<i64>> = Vec::with_capacity(6);
        for &item in &self.items {
            let d = desc(self.store, item);
            if matches!(item, Some(3340 | 3363 | 3364 | 2052)) || d.trinket {
                continue;
            }
            if d.stacks_gt1 && slots.contains(&item) {
                continue;
            }
            slots.push(item);
        }
        slots.resize(slots.len().max(6), Some(0));
        slots.truncate(6);
        slots
    }
}

pub struct State {
    pub ts: i64,
    pub inventory: Vec<i64>,
    pub available_gold: i64,
    pub gold_exact: bool,
    pub kills: i64,
    pub plates: i64,
    pub monsters: i64,
    pub lead: i64,
}

pub struct Replay<'a> {
    pub bags: Vec<Inventory<'a>>,
    pub frame: Option<i64>,
    pub cash: Vec<i64>,
    pub total: Vec<i64>,
    deltas: [[i64; 3]; 2],
}

fn index(v: &[i64], i: usize) -> Result<i64> {
    v.get(i)
        .copied()
        .ok_or_else(|| anyhow!("player index {i} out of range"))
}

impl<'a> Replay<'a> {
    pub fn new(store: &'a Store) -> Self {
        Replay {
            bags: (0..10).map(|_| Inventory::new(store)).collect(),
            frame: None,
            cash: Vec::new(),
            total: Vec::new(),
            deltas: [[0; 3]; 2],
        }
    }

    pub fn snapshot(&mut self, frame: &Frame) {
        self.frame = Some(frame.ts);
        self.cash = frame.current_gold.clone();
        self.total = frame.total_gold.clone();
        self.deltas = [[0; 3]; 2];
        for (bag, items) in self.bags.iter_mut().zip(&frame.items) {
            if bag.slots() != *items {
                bag.items = items.iter().copied().filter(|&i| truthy(i)).collect();
            }
        }
    }

    pub fn apply(&mut self, e: &Event) -> Result<()> {
        let is_item = e.kind.is_item();
        let pid = if is_item {
            e.pid
        } else if truthy(e.killer) {
            e.killer
        } else {
            e.pid
        };
        let counter = match e.kind {
            Kind::ChampionKill => Some(0),
            Kind::TurretPlateDestroyed => Some(1),
            Kind::EliteMonsterKill => Some(2),
            _ => None,
        };
        if let (Some(c), Some(_)) = (counter, self.frame) {
            let mut team = if truthy(pid) {
                pid.map(|p| (p - 1).div_euclid(5))
            } else {
                None
            };
            if team.is_none() && truthy(e.team) {
                let t = e.team.unwrap_or(0).div_euclid(100) - 1;
                team = Some(if e.kind == Kind::TurretPlateDestroyed {
                    1 - t
                } else {
                    t
                });
            }
            if let Some(t @ 0..=1) = team {
                self.deltas[t as usize][c] += 1;
            }
        }
        let Some(pid) = pid.filter(|&p| p != 0) else {
            return Ok(());
        };
        if !(1..=10).contains(&pid) {
            bail!("participant {pid} out of range");
        }
        let i = (pid - 1) as usize;
        let mut delta = e.gold;
        if is_item {
            let amount = self.bags[i].apply(e.ts, e.kind, e.item, e.before, e.after, e.gold);
            if delta.is_none() {
                delta = amount;
            }
        } else if self.frame.is_some() {
            if e.kind == Kind::ChampionKill
                && let Some(b) = e.bounty
            {
                delta = Some(delta.unwrap_or(0) + b);
            }
            *self
                .total
                .get_mut(i)
                .ok_or_else(|| anyhow!("total_gold too short"))? += delta.unwrap_or(0);
        }
        if self.frame.is_some() {
            *self
                .cash
                .get_mut(i)
                .ok_or_else(|| anyhow!("current_gold too short"))? += delta.unwrap_or(0);
        }
        Ok(())
    }

    pub fn state(&self, i: usize, ts: i64) -> Result<State> {
        let Some(frame) = self.frame.filter(|&f| ts > f) else {
            bail!("Missing strictly earlier frame");
        };
        let team = i / 5;
        let (a, b) = (self.deltas[team], self.deltas[1 - team]);
        let blue: i64 = self.total.iter().take(5).sum();
        let red: i64 = self.total.iter().skip(5).sum();
        Ok(State {
            ts,
            inventory: self.bags[i]
                .slots()
                .into_iter()
                .flatten()
                .filter(|&v| v != 0)
                .collect(),
            available_gold: index(&self.cash, i)?,
            gold_exact: ts == frame + 1,
            kills: a[0] - b[0],
            plates: a[1] - b[1],
            monsters: a[2] - b[2],
            lead: (1 - 2 * team as i64) * (blue - red),
        })
    }
}

/// `extract.committed`: event_idx values whose purchase/sale survived undo.
pub fn committed(events: &[Event]) -> HashSet<i64> {
    let mut stacks: HashMap<Option<i64>, Vec<&Event>> = HashMap::new();
    for e in events {
        let s = stacks.entry(e.pid).or_default();
        match e.kind {
            Kind::ItemPurchased | Kind::ItemSold => s.push(e),
            Kind::ItemUndo
                if s.last()
                    .is_some_and(|l| l.item == e.before || l.item == e.after) =>
            {
                s.pop();
            }
            _ => {}
        }
    }
    stacks.values().flatten().map(|e| e.idx).collect()
}

/// CPython 3.12+ `sum()` over floats: Neumaier-compensated, starting from int 0.
#[derive(Default)]
pub struct PySum {
    total: f64,
    c: f64,
}

impl PySum {
    pub fn add(&mut self, x: f64) {
        let t = self.total + x;
        if self.total.abs() >= x.abs() {
            self.c += (self.total - t) + x;
        } else {
            self.c += (x - t) + self.total;
        }
        self.total = t;
    }

    pub fn value(&self) -> f64 {
        if self.c != 0.0 && self.c.is_finite() {
            self.total + self.c
        } else {
            self.total
        }
    }
}

/// `extract.composition`: per-feature `sum()` in the order of `ids`.
pub fn composition(kit: &Kit, ids: impl IntoIterator<Item = i64>) -> [f64; 3] {
    let mut sums: [PySum; 3] = Default::default();
    for c in ids {
        if let Some(f) = kit.champions.get(&c) {
            for k in 0..3 {
                sums[k].add(f[k]);
            }
        }
    }
    sums.map(|s| s.value())
}

pub struct MatchInput {
    pub meta: Arc<MatchMeta>,
    pub frames: Vec<Frame>,
    pub events: Vec<Event>,
    pub skills: HashMap<i64, f64>,
    pub oof: Vec<OofRow>,
}

/// `(timestamp, probability)` series from C2 out-of-fold rows, as `_extract_chunk_worker` builds it.
pub fn series(frames: &[Frame], oof: &[OofRow]) -> Vec<(i64, Option<f64>)> {
    let mut out = Vec::new();
    let Some(first) = oof.first() else { return out };
    let times: HashMap<i64, i64> = frames.iter().map(|f| (f.frame_idx, f.ts)).collect();
    out.push((-1, first.with_history));
    for r in oof {
        if let Some(&t) = times.get(&r.frame_idx) {
            out.push((t, r.probability));
        }
    }
    out.sort_by(|a, b| {
        a.0.cmp(&b.0).then_with(|| match (a.1, b.1) {
            (Some(x), Some(y)) => x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal),
            _ => std::cmp::Ordering::Equal,
        })
    });
    out
}

struct Ctx<'a> {
    kit: &'a Kit,
    series: Vec<(i64, Option<f64>)>,
    champs: &'a [i64],
    lanes: Vec<usize>,
    base: Vec<Decision>,
}

impl Ctx<'_> {
    fn offset(&self, i: usize, ts: i64) -> Result<f64> {
        if self.series.is_empty() {
            return Ok(0.0);
        }
        let below = self.series.partition_point(|&(t, _)| t < ts);
        let (_, p) = if below == 0 {
            self.series[self.series.len() - 1]
        } else {
            self.series[below - 1]
        };
        let p = p.ok_or_else(|| anyhow!("Invalid C2 probability"))?;
        if !(0.0 < p && p < 1.0) {
            bail!("Invalid C2 probability");
        }
        let sign = if i < 5 { 1.0 } else { -1.0 };
        Ok(sign * (p / (1.0 - p)).ln())
    }

    fn opportunity(
        &self,
        replay: &Replay,
        i: usize,
        ts: i64,
        kind: &'static str,
        action: Vec<i64>,
    ) -> Result<Decision> {
        let state = replay.state(i, ts)?;
        let items = &self.kit.items;
        let mut inventory_gold = 0;
        let mut component_gold = 0;
        let mut slot = 1;
        for k in &state.inventory {
            if let Some(item) = items.get(k) {
                inventory_gold += item.gold_total;
                if item.tier == Tier::Component {
                    component_gold += item.gold_total;
                }
                if item.tier == Tier::Legendary {
                    slot += 1;
                }
            }
        }
        let opponents = if i < 5 { 5..10 } else { 0..5 };
        let advantage = |j: usize| -> Result<i64> {
            Ok(index(&replay.total, j)? - index(&replay.total, self.lanes[j])?)
        };
        let mut best = opponents.start;
        let mut best_adv = advantage(best)?;
        for j in opponents.skip(1) {
            let a = advantage(j)?;
            if a > best_adv {
                best = j;
                best_adv = a;
            }
        }
        let ahead = if best_adv > 0 { self.champs[best] } else { 0 };
        let [magic, physical, _] = composition(self.kit, [ahead]);
        let damage = if ahead != 0 {
            if magic > physical {
                "magic"
            } else {
                "physical"
            }
        } else {
            "unknown"
        };
        let mut row = self.base[i].clone();
        row.kind = kind;
        row.action = action;
        row.slot = slot;
        row.ahead = ahead;
        row.ahead_gold = if ahead != 0 { best_adv } else { 0 };
        row.ahead_role = if ahead != 0 {
            self.base[best].role.clone()
        } else {
            "".into()
        };
        row.damage = damage;
        row.z0 = self.offset(i, ts)?;
        row.ts = state.ts;
        row.inventory = state.inventory;
        row.available_gold = state.available_gold;
        row.gold_exact = state.gold_exact;
        row.kills = state.kills;
        row.plates = state.plates;
        row.monsters = state.monsters;
        row.lead = state.lead;
        row.inventory_gold = inventory_gold;
        row.component_gold = component_gold;
        Ok(row)
    }
}

enum Entry<'a> {
    Event(&'a Event),
    Frame(&'a Frame),
}

impl Entry<'_> {
    fn ts(&self) -> i64 {
        match self {
            Entry::Event(e) => e.ts,
            Entry::Frame(f) => f.ts,
        }
    }
}

fn tier_name(t: Tier) -> Option<&'static str> {
    match t {
        Tier::Legendary => Some("legendary"),
        Tier::Boot => Some("boot"),
        Tier::Component => Some("component"),
        Tier::Other => None,
    }
}

pub fn extract_match(input: MatchInput, kit: &Kit) -> Result<Vec<Decision>> {
    let MatchInput {
        meta: m,
        frames,
        mut events,
        skills,
        oof,
    } = input;
    let mut out = Vec::new();
    let champs = &m.champions;
    let roles = &m.roles;
    let n = champs.len();
    if n != 10 || roles.len() != 10 || m.puuids.len() != 10 || m.spells.len() != 10 {
        bail!("{}: expected 10 players", m.id);
    }
    events.sort_by_key(|e| (e.ts, e.idx));
    let kept = committed(&events);
    let mut purchases: Vec<Vec<(i64, i64)>> = vec![Vec::new(); 10];
    for e in &events {
        if e.kind == Kind::ItemPurchased
            && kept.contains(&e.idx)
            && let Some(pid) = e.pid.filter(|&p| p != 0)
            && let Some(item) = e.item.filter(|i| kit.items.contains_key(i))
        {
            if !(1..=10).contains(&pid) {
                bail!("participant {pid} out of range");
            }
            purchases[(pid - 1) as usize].push((e.ts, item));
        }
    }
    let mut ctx = Ctx {
        kit,
        series: series(&frames, &oof),
        champs,
        lanes: Vec::new(),
        base: Vec::new(),
    };
    for i in 0..10 {
        let side = 5 * (i / 5);
        let enemies = (5 - side)..(10 - side);
        let lane = enemies
            .clone()
            .find(|&j| roles[j] == roles[i])
            .unwrap_or((i + 5) % 10);
        ctx.lanes.push(lane);
        let mut spells = m.spells[i]
            .iter()
            .map(|s| s.ok_or_else(|| anyhow!("{}: null summoner spell", m.id)))
            .collect::<Result<Vec<_>>>()?;
        spells.sort_unstable();
        let row = Decision {
            match_id: m.id.clone(),
            player: m.puuids[i].clone(),
            champion: champs[i],
            role: roles[i].clone(),
            opponent: champs[lane],
            patch: m.patch.clone(),
            win: i64::from(m.blue_win == Some(i < 5)),
            kind: "spells",
            action: spells,
            slot: 0,
            ts: 0,
            available_gold: 500,
            inventory_gold: 0,
            component_gold: 0,
            gold_exact: true,
            inventory: Vec::new(),
            kills: 0,
            plates: 0,
            monsters: 0,
            lead: 0,
            ahead: 0,
            damage: "unknown",
            enemy: composition(kit, enemies.clone().map(|j| champs[j])),
            ally: composition(kit, (side..side + 5).filter(|&j| j != i).map(|j| champs[j])),
            z0: ctx.offset(i, 0)?,
            skill: skills.get(&(i as i64)).copied().unwrap_or(0.0),
            history: Vec::new(),
            ahead_gold: 0,
            ahead_role: "".into(),
            weight: 1.0,
        };
        let a = &row.action;
        if a.iter().all(|&s| s != 0) && a.iter().collect::<HashSet<_>>().len() == 2 {
            out.push(row.clone());
        }
        if let (Some(runes), Some(shards)) = (m.runes.get(i), m.shards.get(i))
            && let Some(action) = page(&kit.rune_rows, runes, shards)
        {
            out.push(Decision {
                kind: "runes",
                action,
                ..row.clone()
            });
        }
        let mut start: Vec<i64> = purchases[i]
            .iter()
            .filter(|&&(t, item)| t < 60000 && kit.items[&item].gold_total != 0)
            .map(|&(_, item)| item)
            .collect();
        if !start.is_empty() {
            start.sort_unstable();
            out.push(Decision {
                kind: "start",
                action: start,
                ..row.clone()
            });
        }
        ctx.base.push(row);
    }

    let mut replay = Replay::new(&kit.store);
    let mut histories: HashMap<(usize, Option<i64>), VecDeque<Vec<Decision>>> = HashMap::new();
    let mut timeline: Vec<Entry> = events
        .iter()
        .map(Entry::Event)
        .chain(frames.iter().map(Entry::Frame))
        .collect();
    timeline.sort_by_key(Entry::ts);
    let end_ms = m.duration_s.map(|d| 1000 * d);
    let mut start = 0;
    while start < timeline.len() {
        let t = timeline[start].ts();
        let mut stop = start;
        while stop < timeline.len() && timeline[stop].ts() == t {
            stop += 1;
        }
        let batch = &timeline[start..stop];
        start = stop;
        let mut consumed: HashMap<usize, Vec<Option<i64>>> = HashMap::new();
        for entry in batch {
            let Entry::Event(e) = entry else { continue };
            let Some(pid) = e.pid.filter(|&p| p != 0) else {
                continue;
            };
            if !(1..=10).contains(&pid) {
                bail!("participant {pid} out of range");
            }
            let i = (pid - 1) as usize;
            if e.kind == Kind::ItemDestroyed {
                consumed.entry(i).or_default().push(e.item);
                continue;
            }
            if !matches!(e.kind, Kind::ItemPurchased | Kind::ItemSold) {
                continue;
            }
            let parts = consumed.remove(&i).unwrap_or_default();
            if !kept.contains(&e.idx) {
                continue;
            }
            if e.kind == Kind::ItemSold {
                if let Some(copies) = histories.get_mut(&(i, e.item)) {
                    copies.pop_front();
                }
                continue;
            }
            let mut history: Vec<Decision> = Vec::new();
            for part in parts {
                if let Some(prior) = histories.get_mut(&(i, part))
                    && let Some(rows) = prior.pop_front()
                {
                    history.extend(rows);
                }
            }
            let Some(item) = e.item.and_then(|k| kit.items.get(&k)) else {
                continue;
            };
            if !item.purchasable || replay.frame.is_none() {
                continue;
            }
            let Some(kind) = tier_name(item.tier) else {
                continue;
            };
            let mut row = ctx.opportunity(&replay, i, t, kind, vec![item.item_id])?;
            match item.tier {
                Tier::Component => {
                    history.push(row.clone());
                    histories.entry((i, e.item)).or_default().push_back(history);
                }
                Tier::Legendary => {
                    history.sort_by_key(|r| r.ts);
                    row.history = history;
                }
                _ => {}
            }
            if t >= 60000 {
                out.push(row);
            }
        }
        for entry in batch {
            let f = match entry {
                Entry::Event(e) => {
                    replay.apply(e)?;
                    continue;
                }
                Entry::Frame(f) => f,
            };
            replay.snapshot(f);
            if t < 60000 {
                continue;
            }
            let Some(end_ms) = end_ms else {
                bail!("{}: null duration_s", m.id)
            };
            if t + 5000 > end_ms {
                continue;
            }
            for (i, (x, y)) in f.pos_x.iter().zip(&f.pos_y).enumerate() {
                let (Some(x), Some(y)) = (x, y) else {
                    bail!("{}: null frame position", m.id)
                };
                let fountain = if i < 5 { 500 } else { 14370 };
                let far = (x - fountain).pow(2) + (y - fountain).pow(2) > 1_000_000;
                let living = f.living.get(i).copied().flatten().unwrap_or(false);
                if far || index(&replay.cash, i)? < 250 || !living {
                    continue;
                }
                let choice: Vec<i64> = purchases[i]
                    .iter()
                    .filter(|&&(at, item)| {
                        t < at && at <= t + 5000 && kit.items[&item].gold_total != 0
                    })
                    .map(|&(_, item)| item)
                    .take(1)
                    .collect();
                out.push(ctx.opportunity(&replay, i, t + 1, "shop", choice)?);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::parse_store;

    fn ev(ts: i64, kind: Kind, gold: Option<i64>, item: Option<i64>) -> Event {
        Event {
            ts,
            kind,
            pid: Some(1),
            gold,
            item,
            ..Event::default()
        }
    }

    /// Mirrors `test_replay_strict_boundary_and_undo` with an empty store.
    #[test]
    fn replay_strict_boundary_and_undo() {
        let store = Store::new();
        let frame = Frame {
            ts: 60000,
            current_gold: vec![500; 10],
            total_gold: vec![1200; 10],
            items: vec![vec![Some(1), Some(2), Some(0), Some(0), Some(0), Some(0)]; 10],
            ..Frame::default()
        };
        let mut undo = ev(62000, Kind::ItemUndo, Some(200), None);
        undo.before = Some(3);
        undo.after = Some(0);
        let events = vec![
            ev(60000, Kind::ChampionKill, Some(300), None),
            ev(61000, Kind::ItemDestroyed, None, Some(1)),
            ev(61000, Kind::ItemPurchased, Some(-200), Some(3)),
            undo,
            ev(64000, Kind::TurretPlateDestroyed, Some(125), None),
            ev(65000, Kind::EliteMonsterKill, Some(25), None),
            ev(65999, Kind::ChampionKill, Some(300), None),
            ev(66000, Kind::ChampionKill, Some(900), None),
        ];
        let mut replay = Replay::new(&store);
        replay.snapshot(&frame);
        for e in &events {
            if 60000 < e.ts && e.ts < 66000 {
                replay.apply(e).unwrap();
            }
        }
        let s = replay.state(0, 66000).unwrap();
        assert_eq!(s.available_gold, 950);
        assert!(!s.gold_exact);
        assert_eq!(s.inventory, vec![2, 1]);
        assert_eq!((s.kills, s.plates, s.monsters), (1, 1, 1));
        assert!(replay.state(0, 60000).is_err());
    }

    #[test]
    fn purchase_credits_consumed_components_and_undo_restores_them() {
        let store = parse_store(&serde_json::json!({
            "1036": {"gold": {"total": 350, "sell": 245}},
            "3133": {"gold": {"total": 1050, "sell": 735}},
            "3340": {"gold": {"total": 0}, "tags": ["Trinket"]}
        }))
        .unwrap();
        let mut bag = Inventory::new(&store);
        bag.items = vec![Some(1036), Some(1036), Some(3340)];
        assert_eq!(
            bag.apply(5, Kind::ItemDestroyed, Some(1036), None, None, None),
            None
        );
        assert_eq!(
            bag.apply(5, Kind::ItemPurchased, Some(3133), None, None, None),
            Some(-700)
        );
        assert_eq!(bag.slots()[..2], [Some(1036), Some(3133)]);
        bag.apply(6, Kind::ItemUndo, None, Some(3133), Some(0), Some(700));
        assert_eq!(bag.items, vec![Some(1036), Some(3340), Some(1036)]);
        assert_eq!(
            bag.apply(7, Kind::ItemSold, Some(1036), None, None, None),
            Some(245)
        );
    }

    #[test]
    fn committed_pops_undone_purchases() {
        let mut undo = ev(3, Kind::ItemUndo, None, None);
        undo.before = Some(10);
        undo.after = Some(0);
        let mut events = vec![
            ev(1, Kind::ItemPurchased, None, Some(9)),
            ev(2, Kind::ItemPurchased, None, Some(10)),
            undo,
        ];
        for (k, e) in events.iter_mut().enumerate() {
            e.idx = k as i64;
        }
        assert_eq!(committed(&events), HashSet::from([0]));
    }

    #[test]
    fn sum_matches_cpython_compensation() {
        // Python 3.12: sum([0.1] * 10) == 1.0 while naive addition gives 0.9999999999999999.
        let mut s = PySum::default();
        (0..10).for_each(|_| s.add(0.1));
        assert_eq!(s.value(), 1.0);
        let mut s = PySum::default();
        [1e100, 1.0, -1e100].iter().for_each(|&x| s.add(x));
        assert_eq!(s.value(), 1.0);
    }

    #[test]
    fn offset_uses_last_strictly_earlier_point() {
        let kit = Kit::default();
        let ctx = Ctx {
            kit: &kit,
            series: vec![(-1, Some(0.6)), (0, Some(0.3)), (60000, Some(0.8))],
            champs: &[],
            lanes: Vec::new(),
            base: Vec::new(),
        };
        assert_eq!(ctx.offset(0, 0).unwrap(), (0.6f64 / 0.4).ln());
        assert_eq!(ctx.offset(7, 60000).unwrap(), -(0.3f64 / 0.7).ln());
        assert_eq!(ctx.offset(0, 60001).unwrap(), (0.8f64 / (1.0 - 0.8)).ln());
        let bad = Ctx {
            series: vec![(-1, Some(1.0))],
            ..ctx
        };
        assert!(bad.offset(0, 0).is_err());
    }
}
