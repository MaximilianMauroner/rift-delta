//! `rift_ml.lake.timeline.LiveState`: replay Riot timeline events into the frame snapshot fields.

use serde_json::Value;

use crate::catalog::StoreItem;
use crate::error::{ApiResult, invalid};
use crate::lake::{Frame, HAS_BARON, HAS_ELDER, LIVING, RESPAWN};
use std::collections::HashMap;

const BASE_RESPAWN_SECONDS: [f64; 18] = [
    10.0, 10.0, 12.0, 12.0, 14.0, 16.0, 20.0, 25.0, 28.0, 32.5, 35.0, 37.5, 40.0, 42.5, 45.0, 47.5,
    50.0, 52.5,
];
const LANES: [&str; 3] = ["TOP_LANE", "MID_LANE", "BOT_LANE"];
const BARON: usize = 0;
const ELDER: usize = 1;

/// Sentinel for a `None` item id appended by an event without `itemId`.
pub const NO_ITEM: i64 = i64::MIN;

pub fn respawn_seconds(level: f64, minute: f64) -> f64 {
    let steps = |start: f64, end: f64| ((minute.min(end) - start).max(0.0) * 2.0).ceil();
    let impact =
        (steps(15.0, 30.0) * 0.00425 + steps(30.0, 45.0) * 0.003 + steps(45.0, 55.0) * 0.0145)
            .min(0.5);
    let index = ((level + 0.5).floor() as i64).clamp(1, 18) as usize;
    BASE_RESPAWN_SECONDS[index - 1] * (1.0 + impact)
}

fn wrap(i: i64, n: usize) -> ApiResult<usize> {
    let j = if i < 0 { i + n as i64 } else { i };
    if j < 0 || j >= n as i64 {
        return Err(invalid("IndexError: list index out of range"));
    }
    Ok(j as usize)
}

fn opt_int(e: &Value, key: &str) -> ApiResult<Option<i64>> {
    match e.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => crate::py::int(v).map(Some),
    }
}

#[derive(Clone)]
struct Inventory {
    items: Vec<i64>,
    consumed: Vec<i64>,
    at: Option<Value>,
    transactions: Vec<(Option<i64>, Option<i64>, Vec<i64>)>,
}

fn remove(list: &mut Vec<i64>, item: i64) -> bool {
    if let Some(i) = list.iter().position(|&v| v == item) {
        list.remove(i);
        true
    } else {
        false
    }
}

impl Inventory {
    fn new() -> Self {
        Inventory {
            items: vec![],
            consumed: vec![],
            at: None,
            transactions: vec![],
        }
    }

    fn apply(&mut self, e: &Value, kind: &str) -> ApiResult<()> {
        let ts = e.get("timestamp").cloned();
        if self
            .at
            .as_ref()
            .map(|a| !crate::py::eq(a, ts.as_ref().unwrap_or(&Value::Null)))
            .unwrap_or(true)
        {
            self.consumed.clear();
            self.at = ts;
        }
        let item = opt_int(e, "itemId")?;
        let item_value = item.unwrap_or(NO_ITEM);
        if kind == "ITEM_UNDO" {
            let before = opt_int(e, "beforeId")?;
            let after = opt_int(e, "afterId")?;
            let matches = self
                .transactions
                .last()
                .is_some_and(|(a, b, _)| *a == before && *b == after);
            if matches {
                self.items = self.transactions.pop().unwrap().2;
            } else {
                if let Some(b) = before {
                    remove(&mut self.items, b);
                }
                if let Some(a) = after.filter(|&a| a != 0) {
                    self.items.push(a);
                }
            }
            return Ok(());
        }
        if kind == "ITEM_SOLD" {
            self.transactions.push((Some(0), item, self.items.clone()));
            remove(&mut self.items, item_value);
            return Ok(());
        }
        if kind == "ITEM_DESTROYED" && remove(&mut self.items, item_value) {
            self.consumed.push(item_value);
        }
        if kind == "ITEM_PURCHASED" {
            let mut previous = self.items.clone();
            previous.extend_from_slice(&self.consumed);
            self.transactions.push((item, Some(0), previous));
            self.items.push(item_value);
            self.consumed.clear();
        }
        Ok(())
    }

    fn slots(&self, store: &HashMap<String, StoreItem>) -> [i64; 6] {
        let mut slots: Vec<i64> = Vec::new();
        for &item in &self.items {
            let key = if item == NO_ITEM {
                "None".to_string()
            } else {
                item.to_string()
            };
            let desc = store.get(&key);
            if [3340, 3363, 3364, 2052].contains(&item) || desc.is_some_and(|d| d.trinket) {
                continue;
            }
            if desc.map(|d| d.stacks).unwrap_or(1.0) > 1.0 && slots.contains(&item) {
                continue;
            }
            slots.push(item);
        }
        let mut out = [0i64; 6];
        for (o, v) in out.iter_mut().zip(slots) {
            *o = v;
        }
        out
    }
}

pub struct LiveState<'a> {
    store: &'a HashMap<String, StoreItem>,
    level: [f64; 10],
    until: [f64; 10],
    buff: [[f64; 10]; 2],
    kda: [[f64; 10]; 3],
    items: Vec<Inventory>,
    count: [[f64; 2]; 7],
    /// `last[objective][team]`: the timestamp of the latest take.
    last: [[Option<f64>; 2]; 7],
    turrets: [[f64; 3]; 2],
    inhib: [[f64; 3]; 2],
}

fn objective(name: &str) -> usize {
    crate::lake::OBJECTIVES
        .iter()
        .position(|o| *o == name)
        .unwrap()
}

impl<'a> LiveState<'a> {
    pub fn new(store: &'a HashMap<String, StoreItem>) -> Self {
        LiveState {
            store,
            level: [1.0; 10],
            until: [0.0; 10],
            buff: [[0.0; 10]; 2],
            kda: [[0.0; 10]; 3],
            items: vec![Inventory::new(); 10],
            count: [[0.0; 2]; 7],
            last: [[None; 2]; 7],
            turrets: [[3.0; 3]; 2],
            inhib: [[0.0; 3]; 2],
        }
    }

    pub fn apply(&mut self, e: &Value) -> ApiResult<()> {
        let t = crate::py::num(crate::py::item(e, "timestamp")?)?;
        let kind = match crate::py::item(e, "type")? {
            Value::String(s) => s.clone(),
            _ => return Err(crate::error::internal("AttributeError: startswith")),
        };
        let pid = match e.get("participantId") {
            None => 0,
            Some(v) if v.is_null() => 0,
            Some(v) => crate::py::int(v)?,
        };
        if pid != 0 {
            if kind == "LEVEL_UP" {
                let i = wrap(pid - 1, 10)?;
                let level = crate::py::num(crate::py::item(e, "level")?)?;
                self.level[i] = if level > self.level[i] {
                    level
                } else {
                    self.level[i]
                };
            }
            if kind.starts_with("ITEM_") {
                let i = wrap(pid - 1, 10)?;
                return self.items[i].apply(e, &kind);
            }
        }
        if kind == "CHAMPION_KILL" && e.get("victimId").is_some_and(crate::py::truthy) {
            let i = wrap(crate::py::int(&e["victimId"])? - 1, 10)?;
            self.until[i] = t + 1000.0 * respawn_seconds(self.level[i], t / 60000.0);
            for buff in self.buff.iter_mut() {
                buff[i] = 0.0;
            }
            self.kda[1][i] += 1.0;
            if let Some(k) = e.get("killerId").filter(|v| crate::py::truthy(v)) {
                let k = wrap(crate::py::int(k)? - 1, 10)?;
                self.kda[0][k] += 1.0;
            }
            if let Some(assists) = e.get("assistingParticipantIds") {
                for a in crate::py::array(assists)? {
                    let a = wrap(crate::py::int(a)? - 1, 10)?;
                    self.kda[2][a] += 1.0;
                }
            }
        }
        let team_of = |v: Option<&Value>| -> Option<usize> {
            let v = v?;
            if crate::py::eq_int(v, 100) {
                Some(0)
            } else if crate::py::eq_int(v, 200) {
                Some(1)
            } else {
                None
            }
        };
        if kind == "BUILDING_KILL" {
            let lane = e
                .get("laneType")
                .and_then(Value::as_str)
                .and_then(|l| LANES.iter().position(|x| *x == l));
            if let (Some(lane), Some(team)) = (lane, team_of(e.get("teamId"))) {
                let building = crate::py::item(e, "buildingType")?;
                if building.as_str() == Some("INHIBITOR_BUILDING") {
                    self.inhib[team][lane] = t + 300000.0;
                } else if building.as_str() == Some("TOWER_BUILDING")
                    && e.get("towerType").and_then(Value::as_str) != Some("NEXUS_TURRET")
                {
                    self.turrets[team][lane] = (self.turrets[team][lane] - 1.0).max(0.0);
                }
            }
        }
        let (obj, team) = if kind == "DRAGON_SOUL_GIVEN" {
            (Some(objective("soul")), team_of(e.get("teamId")))
        } else if kind == "ELITE_MONSTER_KILL" {
            let obj = if e.get("monsterSubType").and_then(Value::as_str) == Some("ELDER_DRAGON") {
                Some(objective("elder"))
            } else {
                match e.get("monsterType").and_then(Value::as_str) {
                    Some("BARON_NASHOR") => Some(objective("baron")),
                    Some("ELDER_DRAGON") => Some(objective("elder")),
                    Some("DRAGON") => Some(objective("dragon")),
                    Some("HORDE") => Some(objective("grub")),
                    Some("RIFTHERALD") => Some(objective("herald")),
                    Some("ATAKHAN") => Some(objective("atakhan")),
                    _ => None,
                }
            };
            let mut team = team_of(e.get("killerTeamId"));
            if team.is_none()
                && let Some(k) = e.get("killerId").filter(|v| crate::py::truthy(v))
            {
                team = Some(if crate::py::num(k)? <= 5.0 { 0 } else { 1 });
            }
            (obj, team)
        } else {
            return Ok(());
        };
        let (Some(obj), Some(team)) = (obj, team) else {
            return Ok(());
        };
        self.count[obj][team] += 1.0;
        self.last[obj][team] = Some(t);
        if obj == BARON || obj == ELDER {
            let length = if obj == BARON { 180000.0 } else { 150000.0 };
            for i in team * 5..team * 5 + 5 {
                self.buff[obj][i] = if self.until[i] <= t { t + length } else { 0.0 };
            }
        }
        Ok(())
    }

    /// `dict(anchor, **state.snapshot(t), timestamp_ms=t, total_gold=gold, current_gold=cash)`.
    pub fn snapshot_onto(
        &self,
        anchor: &Frame,
        t: f64,
        gold: &[f64; 10],
        cash: &[f64; 10],
    ) -> Frame {
        let remaining = |end: f64| (end - t).max(0.0) / 1000.0;
        let mut f = anchor.clone();
        f.timestamp_ms = t as i64;
        for i in 0..10 {
            f.players[5][i] = self.kda[0][i];
            f.players[6][i] = self.kda[1][i];
            f.players[7][i] = self.kda[2][i];
            f.players[LIVING][i] = f64::from(u8::from(self.until[i] <= t));
            f.players[RESPAWN][i] = remaining(self.until[i]);
            f.players[HAS_BARON][i] = f64::from(u8::from(self.buff[BARON][i] > t));
            f.players[HAS_ELDER][i] = f64::from(u8::from(self.buff[ELDER][i] > t));
            f.items[i] = self.items[i].slots(self.store);
        }
        f.players[0] = *gold;
        f.players[1] = *cash;
        f.turrets = self.turrets;
        for side in 0..2 {
            for lane in 0..3 {
                f.inhibitors[side][lane] = remaining(self.inhib[side][lane]);
            }
        }
        f.counts = self.count;
        for (k, name) in crate::lake::RECENT.iter().enumerate() {
            f.recent[k] = self.last[objective(name)];
        }
        f.structure = None;
        let max = |b: &[f64]| b.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        f.baron_buff_s = [
            remaining(max(&self.buff[BARON][..5])),
            remaining(max(&self.buff[BARON][5..])),
        ];
        f.elder_buff_s = [
            remaining(max(&self.buff[ELDER][..5])),
            remaining(max(&self.buff[ELDER][5..])),
        ];
        f
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn respawn_matches_python() {
        assert_eq!(respawn_seconds(1.0, 1.0), 10.0);
        assert!(
            (respawn_seconds(18.0, 31.0) - 52.5 * (1.0 + 30.0 * 0.00425 + 2.0 * 0.003)).abs()
                < 1e-12
        );
        assert_eq!(respawn_seconds(40.0, 80.0), 52.5 * 1.5);
    }

    #[test]
    fn undo_restores_components() {
        let store = HashMap::new();
        let mut s = LiveState::new(&store);
        fn s_apply(s: &mut LiveState, v: Value) {
            s.apply(&v).unwrap();
        }
        s_apply(
            &mut s,
            serde_json::json!({"timestamp": 1, "type": "ITEM_PURCHASED", "participantId": 1, "itemId": 1036}),
        );
        s_apply(
            &mut s,
            serde_json::json!({"timestamp": 2, "type": "ITEM_DESTROYED", "participantId": 1, "itemId": 1036}),
        );
        s_apply(
            &mut s,
            serde_json::json!({"timestamp": 2, "type": "ITEM_PURCHASED", "participantId": 1, "itemId": 3134}),
        );
        assert_eq!(s.items[0].slots(&store)[..2], [3134, 0]);
        s_apply(
            &mut s,
            serde_json::json!({"timestamp": 3, "type": "ITEM_UNDO", "participantId": 1, "beforeId": 3134, "afterId": 0}),
        );
        assert_eq!(s.items[0].slots(&store)[..2], [1036, 0]);
    }
}
