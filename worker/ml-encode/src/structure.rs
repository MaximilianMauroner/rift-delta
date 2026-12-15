//! Structure counters of `rift_ml.lake.timeline`: plates lost per team and lane, nexus turrets
//! down per team (they respawn) and elemental dragons per team and type, built from
//! `structure.parquet` or `events.parquet` rows exactly like `features.read_structure` and
//! counted at frame timestamps like `features.structure_counts`.

pub const DRAGON_TYPES: [&str; 6] = [
    "FIRE_DRAGON",
    "WATER_DRAGON",
    "EARTH_DRAGON",
    "AIR_DRAGON",
    "HEXTECH_DRAGON",
    "CHEMTECH_DRAGON",
];
pub const LANES: [&str; 3] = ["TOP_LANE", "MID_LANE", "BOT_LANE"];
pub const STRUCTURE_EVENTS: [&str; 3] = [
    "BUILDING_KILL",
    "TURRET_PLATE_DESTROYED",
    "ELITE_MONSTER_KILL",
];
pub const STRUCTURE_SIZE: usize = 6 + 2 + 2 * DRAGON_TYPES.len();
/// `NEXUS = slice(6, 8)`.
pub const NEXUS: std::ops::Range<usize> = 6..8;
pub const NEXUS_RESPAWN_MS: i64 = 180_000;

/// One structure-relevant `events.parquet` row with nulls as `None`.
#[derive(Debug, Clone, Default)]
pub struct EventRow<'a> {
    pub event_type: Option<&'a str>,
    pub team_id: Option<i64>,
    pub killer_id: Option<i64>,
    pub lane_type: Option<&'a str>,
    pub building_type: Option<&'a str>,
    pub monster_subtype: Option<&'a str>,
    pub pos_x: Option<i64>,
    pub pos_y: Option<i64>,
}

impl EventRow<'_> {
    /// Counter index of the vectorized `structure_codes` (nulls filled with 0, -1 or "").
    pub fn code(&self) -> Option<i8> {
        let kind = self.event_type.unwrap_or("");
        let team = self.team_id.unwrap_or(0);
        let killer = self.killer_id.unwrap_or(0);
        let lane = self.lane_type.unwrap_or("");
        let (px, py) = (self.pos_x.unwrap_or(-1), self.pos_y.unwrap_or(-1));
        let side = match team {
            100 => 0,
            200 => 1,
            _ => -1,
        };
        let mut code = -1i64;
        let lane_i = LANES.iter().position(|l| *l == lane);
        if kind == "TURRET_PLATE_DESTROYED"
            && side >= 0
            && let Some(l) = lane_i
        {
            code = 3 * side + l as i64;
        }
        let corner = if side == 0 {
            px + py < 5500 && px >= 0
        } else {
            px + py > 24000 && side == 1
        };
        let at_nexus = lane == "MID_LANE" && corner && py >= 0;
        if kind == "BUILDING_KILL"
            && side >= 0
            && self.building_type == Some("TOWER_BUILDING")
            && at_nexus
        {
            code = 6 + side;
        }
        let taker = if side >= 0 {
            side
        } else if killer > 0 {
            i64::from(killer > 5)
        } else {
            -1
        };
        let dragon = DRAGON_TYPES
            .iter()
            .position(|d| Some(*d) == self.monster_subtype);
        if kind == "ELITE_MONSTER_KILL"
            && taker >= 0
            && let Some(d) = dragon
        {
            code = 8 + DRAGON_TYPES.len() as i64 * taker + d as i64;
        }
        (code >= 0).then_some(code as i8)
    }
}

/// One match's sorted structure events: `(timestamps, codes)`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Timeline {
    pub times: Vec<i64>,
    pub codes: Vec<i8>,
}

impl Timeline {
    /// Sort `(timestamp, event_idx, code)` triples like `np.lexsort((event_idx, stamp))`.
    pub fn from_events(mut events: Vec<(i64, i64, i8)>) -> Self {
        events.sort_by_key(|&(t, idx, _)| (t, idx));
        Self {
            times: events.iter().map(|e| e.0).collect(),
            codes: events.iter().map(|e| e.2).collect(),
        }
    }

    /// `structure_counts(timeline, [stamp])[0]`: counters of events with time <= stamp; nexus
    /// turrets count only within `NEXUS_RESPAWN_MS` and at most 2.
    pub fn counts_at(&self, stamp: i64) -> [i32; STRUCTURE_SIZE] {
        let upto = self.times.partition_point(|&t| t <= stamp);
        let expired = self
            .times
            .partition_point(|&t| t <= stamp - NEXUS_RESPAWN_MS);
        let mut counts = [0i32; STRUCTURE_SIZE];
        for (i, &c) in self.codes[..upto].iter().enumerate() {
            let c = c as usize;
            if NEXUS.contains(&c) && i < expired {
                continue;
            }
            counts[c] += 1;
        }
        for c in NEXUS {
            counts[c] = counts[c].min(2);
        }
        counts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_follow_structure_codes() {
        let plate = EventRow {
            event_type: Some("TURRET_PLATE_DESTROYED"),
            team_id: Some(200),
            lane_type: Some("BOT_LANE"),
            ..EventRow::default()
        };
        assert_eq!(plate.code(), Some(5));
        let nexus = EventRow {
            event_type: Some("BUILDING_KILL"),
            team_id: Some(100),
            lane_type: Some("MID_LANE"),
            building_type: Some("TOWER_BUILDING"),
            pos_x: Some(2000),
            pos_y: Some(2000),
            ..EventRow::default()
        };
        assert_eq!(nexus.code(), Some(6));
        let no_position = EventRow {
            pos_x: None,
            ..nexus.clone()
        };
        assert_eq!(no_position.code(), None);
        let dragon = EventRow {
            event_type: Some("ELITE_MONSTER_KILL"),
            killer_id: Some(7),
            monster_subtype: Some("WATER_DRAGON"),
            ..EventRow::default()
        };
        assert_eq!(dragon.code(), Some(8 + 6 + 1));
    }

    #[test]
    fn nexus_turrets_respawn() {
        let t = Timeline::from_events(vec![(1000, 1, 6), (500, 0, 6), (2000, 0, 6), (900, 0, 0)]);
        assert_eq!(t.times, [500, 900, 1000, 2000]);
        assert_eq!(t.counts_at(1000)[6], 2);
        assert_eq!(t.counts_at(2000)[6], 2);
        assert_eq!(t.counts_at(1000 + NEXUS_RESPAWN_MS)[6], 1);
        assert_eq!(t.counts_at(10_000_000)[0], 1);
        assert_eq!(t.counts_at(10_000_000)[6], 0);
    }
}
