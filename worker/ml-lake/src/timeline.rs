//! Port of `rift_ml.lake.timeline`: replay in Riot event order.

use std::collections::HashMap;

use anyhow::{Result, anyhow, bail};

use crate::py::{
    Obj, Value, dumps_obj, get, get_or, i32_of, int, int32, key, obj, py_index, req_int, string,
    truthy,
};

pub const LANES: [&str; 3] = ["TOP_LANE", "MID_LANE", "BOT_LANE"];
pub const OBJECTIVES: [&str; 7] = [
    "baron", "elder", "dragon", "soul", "grub", "herald", "atakhan",
];
pub const CHAMPION_STATS: [&str; 25] = [
    "abilityHaste",
    "abilityPower",
    "armor",
    "armorPen",
    "armorPenPercent",
    "attackDamage",
    "attackSpeed",
    "bonusArmorPenPercent",
    "bonusMagicPenPercent",
    "ccReduction",
    "cooldownReduction",
    "health",
    "healthMax",
    "healthRegen",
    "lifesteal",
    "magicPen",
    "magicPenPercent",
    "magicResist",
    "movementSpeed",
    "omnivamp",
    "physicalVamp",
    "power",
    "powerMax",
    "powerRegen",
    "spellVamp",
];
const BASE_RESPAWN_SECONDS: [f64; 18] = [
    10.0, 10.0, 12.0, 12.0, 14.0, 16.0, 20.0, 25.0, 28.0, 32.5, 35.0, 37.5, 40.0, 42.5, 45.0, 47.5,
    50.0, 52.5,
];
/// `BUFF_MS` in Python order: baron, elder.
const BUFF_MS: [i64; 2] = [180000, 150000];
const BARON: usize = 0;
const ELDER: usize = 1;

pub fn respawn_seconds(level: i64, minute: f64) -> f64 {
    let steps = |start: f64, end: f64| -> f64 {
        let span = minute.min(end) - start;
        let span = if span > 0.0 { span } else { 0.0 };
        (span * 2.0).ceil()
    };
    let impact =
        steps(15.0, 30.0) * 0.00425 + steps(30.0, 45.0) * 0.003 + steps(45.0, 55.0) * 0.0145;
    let impact = if 0.5 < impact { 0.5 } else { impact };
    let idx = ((level as f64 + 0.5).floor() as i64).clamp(1, 18) - 1;
    BASE_RESPAWN_SECONDS[idx as usize] * (1.0 + impact)
}

/// One item from `item.json`, reduced to what replay reads.
#[derive(Clone, Debug, Default)]
pub struct ItemInfo {
    /// `"total" in gold`, with its value.
    pub total: Option<Option<i64>>,
    pub sell: Option<i64>,
    pub trinket: bool,
    pub stacks: i64,
}

pub type Catalog = HashMap<Option<i64>, ItemInfo>;

pub fn parse_catalog(data: &Obj) -> Result<Catalog> {
    let mut out = Catalog::new();
    for (k, desc) in data.iter() {
        let key_id = if k == "None" {
            None
        } else if let Ok(id) = k.parse::<i64>() {
            Some(id)
        } else {
            continue;
        };
        let Some(desc) = desc.as_object() else {
            out.insert(
                key_id,
                ItemInfo {
                    stacks: 1,
                    ..Default::default()
                },
            );
            continue;
        };
        let gold = desc.get("gold").and_then(Value::as_object);
        let info = ItemInfo {
            total: gold.and_then(|g| g.get("total")).map(|t| t.as_i64()),
            sell: gold.and_then(|g| get(g, "sell")).and_then(Value::as_i64),
            trinket: desc
                .get("tags")
                .and_then(Value::as_array)
                .is_some_and(|t| t.iter().any(|x| x.as_str() == Some("Trinket"))),
            stacks: match desc.get("stacks") {
                None => 1,
                Some(v) => v.as_i64().ok_or_else(|| anyhow!("item {k}: bad stacks"))?,
            },
        };
        out.insert(key_id, info);
    }
    Ok(out)
}

pub type Item = Option<i64>;

fn remove_first(items: &mut Vec<Item>, x: Item) -> bool {
    match items.iter().position(|i| *i == x) {
        Some(p) => {
            items.remove(p);
            true
        }
        None => false,
    }
}

/// Track components consumed in the same transaction so undo restores them.
pub struct Inventory<'c> {
    catalog: &'c Catalog,
    pub items: Vec<Item>,
    consumed: Vec<Item>,
    at: Option<i64>,
    transactions: Vec<(Item, Item, Vec<Item>)>,
}

impl<'c> Inventory<'c> {
    pub fn new(catalog: &'c Catalog) -> Self {
        Self {
            catalog,
            items: Vec::new(),
            consumed: Vec::new(),
            at: None,
            transactions: Vec::new(),
        }
    }

    fn info(&self, item: Item) -> Option<&'c ItemInfo> {
        self.catalog.get(&item)
    }

    pub fn apply(&mut self, e: &Obj, t: i64, kind: &str) -> Result<Option<i64>> {
        if self.at != Some(t) {
            self.consumed.clear();
            self.at = Some(t);
        }
        let item = int(get(e, "itemId"), "itemId")?;
        let gold = self.info(item);
        if kind == "ITEM_UNDO" {
            let before = int(get(e, "beforeId"), "beforeId")?;
            let after = int(get(e, "afterId"), "afterId")?;
            if self
                .transactions
                .last()
                .is_some_and(|tr| (tr.0, tr.1) == (before, after))
            {
                self.items = self.transactions.pop().expect("checked").2;
            } else {
                remove_first(&mut self.items, before);
                if after.is_some_and(|a| a != 0) {
                    self.items.push(after);
                }
            }
            return int(get(e, "goldGain"), "goldGain");
        }
        if kind == "ITEM_SOLD" {
            self.transactions.push((Some(0), item, self.items.clone()));
            remove_first(&mut self.items, item);
            return Ok(gold.and_then(|g| g.sell));
        }
        if kind == "ITEM_DESTROYED" && remove_first(&mut self.items, item) {
            self.consumed.push(item);
        }
        if kind == "ITEM_PURCHASED" {
            let mut before = self.items.clone();
            before.extend_from_slice(&self.consumed);
            self.transactions.push((item, Some(0), before));
            self.items.push(item);
            let prices: Vec<Option<i64>> = self
                .consumed
                .iter()
                .map(|i| self.info(*i).and_then(|g| g.total.flatten()))
                .collect();
            self.consumed.clear();
            if let Some(total) = gold.and_then(|g| g.total)
                && prices.iter().all(Option::is_some)
            {
                let total = total.ok_or_else(|| anyhow!("TypeError: item total is None"))?;
                let sum: i64 = prices.iter().map(|p| p.expect("checked")).sum();
                return Ok(Some(-(total - sum).max(0)));
            }
        }
        Ok(None)
    }

    pub fn slots(&self) -> [Item; 6] {
        let mut slots: Vec<Item> = Vec::new();
        for &item in &self.items {
            let desc = self.info(item);
            if matches!(item, Some(3340 | 3363 | 3364 | 2052)) || desc.is_some_and(|d| d.trinket) {
                continue;
            }
            if desc.map_or(1, |d| d.stacks) > 1 && slots.contains(&item) {
                continue;
            }
            slots.push(item);
        }
        let mut out = [Some(0); 6];
        for (o, s) in out.iter_mut().zip(slots) {
            *o = s;
        }
        out
    }
}

pub struct LiveState<'c> {
    level: [i64; 10],
    until: [f64; 10],
    buff: [[i64; 10]; 2],
    kda: [[i64; 10]; 3],
    pub items: Vec<Inventory<'c>>,
    count: [[i64; 2]; 7],
    last: [[Option<i64>; 2]; 7],
    turrets: [[i64; 3]; 2],
    inhib: [[i64; 3]; 2],
}

/// The live-state part of one frames row.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub kda: [[i64; 10]; 3],
    pub living: [bool; 10],
    pub respawn_s: [f64; 10],
    pub items: [[Item; 6]; 10],
    pub turrets: [[i64; 3]; 2],
    pub inhib: [[f64; 3]; 2],
    pub count: [[i64; 2]; 7],
    pub last: [[Option<i64>; 2]; 7],
    pub has_buff: [[bool; 10]; 2],
    pub buff_s: [[f64; 2]; 2],
}

fn team_of(v: Option<&Value>) -> Option<usize> {
    match v.and_then(Value::as_i64) {
        Some(100) => Some(0),
        Some(200) => Some(1),
        _ => None,
    }
}

impl<'c> LiveState<'c> {
    pub fn new(catalog: &'c Catalog) -> Self {
        Self {
            level: [1; 10],
            until: [0.0; 10],
            buff: [[0; 10]; 2],
            kda: [[0; 10]; 3],
            items: (0..10).map(|_| Inventory::new(catalog)).collect(),
            count: [[0; 2]; 7],
            last: [[None; 2]; 7],
            turrets: [[3; 3]; 2],
            inhib: [[0; 3]; 2],
        }
    }

    pub fn apply(&mut self, e: &Obj) -> Result<Option<i64>> {
        let t = req_int(Some(key(e, "timestamp")?), "timestamp")?;
        let kind = key(e, "type")?
            .as_str()
            .ok_or_else(|| anyhow!("event type is not str"))?;
        let pid = if e.contains_key("participantId") {
            get(e, "participantId")
        } else {
            None
        };
        if truthy(pid) {
            let i = py_index(req_int(pid, "participantId")? - 1, 10)?;
            if kind == "LEVEL_UP" {
                let level = req_int(Some(key(e, "level")?), "level")?;
                self.level[i] = self.level[i].max(level);
            }
            if kind.starts_with("ITEM_") {
                return self.items[i].apply(e, t, kind);
            }
        }
        if kind == "CHAMPION_KILL" && truthy(get(e, "victimId")) {
            let i = py_index(req_int(get(e, "victimId"), "victimId")? - 1, 10)?;
            self.until[i] = t as f64 + 1000.0 * respawn_seconds(self.level[i], t as f64 / 60000.0);
            for buff in &mut self.buff {
                buff[i] = 0;
            }
            self.kda[1][i] += 1;
            if truthy(get(e, "killerId")) {
                let k = py_index(req_int(get(e, "killerId"), "killerId")? - 1, 10)?;
                self.kda[0][k] += 1;
            }
            if let Some(ids) = e.get("assistingParticipantIds") {
                let ids = ids
                    .as_array()
                    .ok_or_else(|| anyhow!("assistingParticipantIds"))?;
                for aid in ids {
                    let a = py_index(req_int(Some(aid), "assist")? - 1, 10)?;
                    self.kda[2][a] += 1;
                }
            }
        }
        if kind == "BUILDING_KILL" {
            let lane = get(e, "laneType")
                .and_then(Value::as_str)
                .and_then(|l| LANES.iter().position(|x| *x == l));
            if let (Some(lane), Some(team)) = (lane, team_of(get(e, "teamId"))) {
                let building = key(e, "buildingType")?;
                if building.as_str() == Some("INHIBITOR_BUILDING") {
                    self.inhib[team][lane] = t + 300000;
                } else if building.as_str() == Some("TOWER_BUILDING")
                    && get(e, "towerType").and_then(Value::as_str) != Some("NEXUS_TURRET")
                {
                    self.turrets[team][lane] = (self.turrets[team][lane] - 1).max(0);
                }
            }
        }
        let (obj, team) = if kind == "DRAGON_SOUL_GIVEN" {
            (Some(3), team_of(get(e, "teamId")))
        } else if kind == "ELITE_MONSTER_KILL" {
            let obj = if get(e, "monsterSubType").and_then(Value::as_str) == Some("ELDER_DRAGON") {
                Some(ELDER)
            } else {
                match get(e, "monsterType").and_then(Value::as_str) {
                    Some("BARON_NASHOR") => Some(BARON),
                    Some("ELDER_DRAGON") => Some(ELDER),
                    Some("DRAGON") => Some(2),
                    Some("HORDE") => Some(4),
                    Some("RIFTHERALD") => Some(5),
                    Some("ATAKHAN") => Some(6),
                    _ => None,
                }
            };
            let mut team = team_of(get(e, "killerTeamId"));
            if team.is_none() && truthy(get(e, "killerId")) {
                team = Some(if req_int(get(e, "killerId"), "killerId")? <= 5 {
                    0
                } else {
                    1
                });
            }
            (obj, team)
        } else {
            return Ok(None);
        };
        let (Some(obj), Some(team)) = (obj, team) else {
            return Ok(None);
        };
        self.count[obj][team] += 1;
        self.last[obj][team] = Some(t);
        if obj < 2 {
            for i in team * 5..team * 5 + 5 {
                self.buff[obj][i] = if self.until[i] <= t as f64 {
                    t + BUFF_MS[obj]
                } else {
                    0
                };
            }
        }
        Ok(None)
    }

    pub fn snapshot(&self, t: i64) -> Snapshot {
        let tf = t as f64;
        let remaining = |end: f64| -> f64 {
            let d = end - tf;
            (if d > 0.0 { d } else { 0.0 }) / 1000.0
        };
        let mut items = [[None; 6]; 10];
        for (o, inv) in items.iter_mut().zip(&self.items) {
            *o = inv.slots();
        }
        let mut has_buff = [[false; 10]; 2];
        let mut buff_s = [[0.0; 2]; 2];
        for b in 0..2 {
            has_buff[b] = self.buff[b].map(|end| end > t);
            let blue = *self.buff[b][..5].iter().max().expect("five");
            let red = *self.buff[b][5..].iter().max().expect("five");
            buff_s[b] = [remaining(blue as f64), remaining(red as f64)];
        }
        Snapshot {
            kda: self.kda,
            living: self.until.map(|u| u <= tf),
            respawn_s: self.until.map(remaining),
            items,
            turrets: self.turrets,
            inhib: self.inhib.map(|row| row.map(|v| remaining(v as f64))),
            count: self.count,
            last: self.last,
            has_buff,
            buff_s,
        }
    }
}

/// One `frames.parquet` row.
#[derive(Clone, Debug)]
pub struct FrameRow {
    pub frame_idx: i32,
    pub timestamp_ms: i64,
    pub minute: i32,
    pub is_terminal_partial: bool,
    pub last_event_ms: Option<i64>,
    /// `FRAME_STATS` order, ten players each.
    pub stats: [[Option<i32>; 10]; 14],
    pub living: [bool; 10],
    pub respawn_s: [f32; 10],
    pub has_buff: [[bool; 10]; 2],
    pub champion_stats: [Option<[Option<i32>; 25]>; 10],
    pub items: [[Option<i32>; 6]; 10],
    pub turrets: [[i32; 3]; 2],
    pub inhib: [[f32; 3]; 2],
    pub count: [[i32; 2]; 7],
    pub last: [[Option<i64>; 2]; 7],
    pub buff_s: [[f32; 2]; 2],
}

/// One `events.parquet` row.
#[derive(Clone, Debug, Default)]
pub struct EventRow {
    pub timestamp_ms: i64,
    pub frame_idx: i32,
    pub event_idx: i32,
    pub event_type: String,
    /// participant, team, item, before, after, killer, victim.
    pub ids: [Option<i32>; 7],
    pub assisting_ids: Option<Vec<i32>>,
    /// building, lane, monster, monster subtype, ward.
    pub strs: [Option<String>; 5],
    pub gold_delta: Option<i32>,
    pub level: Option<i32>,
    pub pos_x: Option<i32>,
    pub pos_y: Option<i32>,
    pub raw_json: Vec<u8>,
}

fn event_row(idx: i32, n: usize, e: &Obj) -> Result<EventRow> {
    let pos = match e.get("position") {
        None => None,
        Some(p) => Some(obj(p, "position")?),
    };
    let assisting_ids = match e.get("assistingParticipantIds") {
        None => Some(Vec::new()),
        Some(Value::Null) => None,
        Some(Value::Array(a)) => Some(
            a.iter()
                .map(|v| {
                    int32(Some(v), "assistingParticipantIds")?.ok_or_else(|| anyhow!("null assist"))
                })
                .collect::<Result<_>>()?,
        ),
        Some(_) => bail!("assistingParticipantIds: expected list"),
    };
    let mut raw = Vec::with_capacity(256);
    dumps_obj(e, &mut raw);
    Ok(EventRow {
        timestamp_ms: req_int(Some(key(e, "timestamp")?), "timestamp")?,
        frame_idx: idx,
        event_idx: i32::try_from(n)?,
        event_type: string(Some(key(e, "type")?), "type")?
            .ok_or_else(|| anyhow!("type is None"))?,
        ids: [
            int32(get_or(e, "participantId", "creatorId"), "participant_id")?,
            int32(get_or(e, "teamId", "killerTeamId"), "team_id")?,
            int32(get(e, "itemId"), "item_id")?,
            int32(get(e, "beforeId"), "before_id")?,
            int32(get(e, "afterId"), "after_id")?,
            int32(get(e, "killerId"), "killer_id")?,
            int32(get(e, "victimId"), "victim_id")?,
        ],
        assisting_ids,
        strs: [
            string(get(e, "buildingType"), "building_type")?,
            string(get(e, "laneType"), "lane_type")?,
            string(get(e, "monsterType"), "monster_type")?,
            string(get(e, "monsterSubType"), "monster_subtype")?,
            string(get(e, "wardType"), "ward_type")?,
        ],
        gold_delta: int32(get_or(e, "goldGain", "bounty"), "gold_delta")?,
        level: int32(get(e, "level"), "level")?,
        pos_x: int32(pos.and_then(|p| get(p, "x")), "pos_x")?,
        pos_y: int32(pos.and_then(|p| get(p, "y")), "pos_y")?,
        raw_json: raw,
    })
}

fn f32s<const N: usize>(v: [f64; N]) -> [f32; N] {
    v.map(|x| x as f32)
}

fn i32s<const N: usize>(v: [i64; N]) -> Result<[i32; N]> {
    let mut out = [0; N];
    for (o, x) in out.iter_mut().zip(v) {
        *o = i32::try_from(x)?;
    }
    Ok(out)
}

pub fn replay(
    mid: &str,
    frames: &[Value],
    catalog: &Catalog,
) -> Result<(Vec<FrameRow>, Vec<EventRow>)> {
    let mut state = LiveState::new(catalog);
    let mut frame_objs = Vec::with_capacity(frames.len());
    let mut events: Vec<(i64, &Obj)> = Vec::new();
    for f in frames {
        let f = obj(f, "frame")?;
        frame_objs.push(f);
        let evs = key(f, "events")?
            .as_array()
            .ok_or_else(|| anyhow!("events: expected list"))?;
        for e in evs {
            let e = obj(e, "event")?;
            events.push((req_int(Some(key(e, "timestamp")?), "timestamp")?, e));
        }
    }
    events.sort_by_key(|(t, _)| *t);
    let mut rows = Vec::with_capacity(frames.len());
    let mut log: Vec<EventRow> = Vec::with_capacity(events.len());
    let mut prev_t = 0;
    for (idx, f) in frame_objs.iter().enumerate() {
        let t = req_int(Some(key(f, "timestamp")?), "frame timestamp")?;
        let fidx = i32::try_from(idx)?;
        while log.len() < events.len() && events[log.len()].0 <= t {
            let e = events[log.len()].1;
            let delta = state.apply(e)?;
            let mut row = event_row(fidx, log.len(), e)?;
            if delta.is_some() {
                row.gold_delta = i32_of(delta, "gold_delta")?;
            }
            log.push(row);
        }
        let snap = state.snapshot(t);
        let pf = obj(key(f, "participantFrames")?, "participantFrames")?;
        let mut stats = [[None; 10]; 14];
        let mut champion_stats = [None; 10];
        for i in 0..10 {
            let p = obj(key(pf, &(i + 1).to_string())?, "participant frame")?;
            champion_stats[i] = match get(p, "championStats") {
                None => None,
                Some(cs) => {
                    let cs = obj(cs, "championStats")?;
                    let mut vals = [None; 25];
                    for (v, k) in vals.iter_mut().zip(CHAMPION_STATS) {
                        *v = int32(get(cs, k), k)?;
                    }
                    Some(vals)
                }
            };
            let damage = match p.get("damageStats") {
                None => None,
                Some(d) => Some(obj(d, "damageStats")?),
            };
            let pos = match p.get("position") {
                None => None,
                Some(d) => Some(obj(d, "position")?),
            };
            let cs = req_int(Some(key(p, "minionsKilled")?), "minionsKilled")?
                + req_int(Some(key(p, "jungleMinionsKilled")?), "jungleMinionsKilled")?;
            let dmg = |k: &str| -> Result<Option<i32>> { int32(damage.and_then(|d| get(d, k)), k) };
            let vals = [
                int32(Some(key(p, "totalGold")?), "totalGold")?,
                int32(Some(key(p, "currentGold")?), "currentGold")?,
                int32(Some(key(p, "xp")?), "xp")?,
                int32(Some(key(p, "level")?), "level")?,
                i32_of(Some(cs), "cs")?,
                Some(i32::try_from(snap.kda[0][i])?),
                Some(i32::try_from(snap.kda[1][i])?),
                Some(i32::try_from(snap.kda[2][i])?),
                int32(pos.and_then(|d| get(d, "x")), "pos_x")?,
                int32(pos.and_then(|d| get(d, "y")), "pos_y")?,
                dmg("physicalDamageDoneToChampions")?,
                dmg("magicDamageDoneToChampions")?,
                dmg("trueDamageDoneToChampions")?,
                dmg("totalDamageTaken")?,
            ];
            for (s, v) in stats.iter_mut().zip(vals) {
                s[i] = v;
            }
        }
        let mut items = [[None; 6]; 10];
        for (o, slots) in items.iter_mut().zip(snap.items) {
            for (x, s) in o.iter_mut().zip(slots) {
                *x = i32_of(s, "item")?;
            }
        }
        let mut count = [[0; 2]; 7];
        for (o, c) in count.iter_mut().zip(snap.count) {
            *o = i32s(c)?;
        }
        rows.push(FrameRow {
            frame_idx: fidx,
            timestamp_ms: t,
            minute: i32::try_from(t.div_euclid(60000))?,
            is_terminal_partial: idx > 0 && idx == frames.len() - 1 && t - prev_t < 60000,
            last_event_ms: log.last().map(|e| e.timestamp_ms),
            stats,
            living: snap.living,
            respawn_s: f32s(snap.respawn_s),
            has_buff: snap.has_buff,
            champion_stats,
            items,
            turrets: [i32s(snap.turrets[0])?, i32s(snap.turrets[1])?],
            inhib: [f32s(snap.inhib[0]), f32s(snap.inhib[1])],
            count,
            last: snap.last,
            buff_s: [f32s(snap.buff_s[0]), f32s(snap.buff_s[1])],
        });
        prev_t = t;
    }
    if log.len() != events.len() {
        bail!("{mid}: event after last frame");
    }
    Ok((rows, log))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(v: serde_json::Value) -> Obj<'static> {
        crate::py::from_serde(&v).as_object().unwrap().clone()
    }

    #[test]
    fn respawn_matches_python() {
        // Values from rift_ml.lake.timeline.respawn_seconds.
        assert_eq!(respawn_seconds(1, 0.0), 10.0);
        assert_eq!(respawn_seconds(18, 60.0), 52.5 * 1.5);
        assert_eq!(respawn_seconds(10, 20.0), 32.5 * (1.0 + 10.0 * 0.00425));
        assert_eq!(respawn_seconds(0, 1.0), 10.0);
        assert_eq!(respawn_seconds(30, 1.0), 52.5);
        let impact: f64 = 30.0 * 0.00425 + 10.0 * 0.003 + 0.0;
        assert_eq!(respawn_seconds(12, 35.0), 37.5 * (1.0 + impact));
    }

    #[test]
    fn inventory_undo() {
        let data = json!({"1": {"gold": {"total": 350}}, "2": {"gold": {"total": 900}}});
        let catalog = parse_catalog(&ev(data)).unwrap();
        let mut inv = Inventory::new(&catalog);
        let apply = |inv: &mut Inventory, v: serde_json::Value| {
            let e = ev(v);
            let t = e.get("timestamp").unwrap().as_i64().unwrap();
            let kind = e.get("type").unwrap().as_str().unwrap().to_owned();
            inv.apply(&e, t, &kind).unwrap()
        };
        for t in [1, 2] {
            assert_eq!(
                apply(
                    &mut inv,
                    json!({"timestamp": t, "type": "ITEM_PURCHASED", "itemId": 1})
                ),
                Some(-350)
            );
        }
        for _ in 0..2 {
            apply(
                &mut inv,
                json!({"timestamp": 3, "type": "ITEM_DESTROYED", "itemId": 1}),
            );
        }
        assert_eq!(
            apply(
                &mut inv,
                json!({"timestamp": 3, "type": "ITEM_PURCHASED", "itemId": 2})
            ),
            Some(-200)
        );
        assert_eq!(
            inv.slots(),
            [Some(2), Some(0), Some(0), Some(0), Some(0), Some(0)]
        );
        apply(
            &mut inv,
            json!({"timestamp": 4, "type": "ITEM_UNDO", "beforeId": 2, "afterId": 0}),
        );
        assert_eq!(
            inv.slots(),
            [Some(1), Some(1), Some(0), Some(0), Some(0), Some(0)]
        );
        // Undo without a matching transaction removes before and adds after.
        assert_eq!(
            apply(
                &mut inv,
                json!({"timestamp": 5, "type": "ITEM_UNDO", "beforeId": 1, "afterId": 7, "goldGain": 3})
            ),
            Some(3)
        );
        assert_eq!(inv.items, vec![Some(1), Some(7)]);
    }

    #[test]
    fn event_after_last_frame_fails() {
        let pf: serde_json::Map<String, serde_json::Value> = (1..=10)
            .map(|i| {
                (i.to_string(), json!({"totalGold": 0, "currentGold": 0, "xp": 0, "level": 1, "minionsKilled": 0, "jungleMinionsKilled": 0}))
            })
            .collect();
        let frames: Vec<Value> = [
            json!({"timestamp": 0, "events": [{"type": "X", "timestamp": 5}], "participantFrames": pf}),
            json!({"timestamp": 1, "events": [], "participantFrames": pf}),
        ]
        .iter()
        .map(crate::py::from_serde)
        .collect();
        let err = replay("M", &frames, &Catalog::new()).unwrap_err();
        assert_eq!(err.to_string(), "M: event after last frame");
    }
}
