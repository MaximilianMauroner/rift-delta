//! The v0.2 C2 row layout (`rift_ml.world_model.features.FIELDS`) and `derive()`: the DERIVED
//! columns and `off_role` rebuilt from one row's raw columns. NumPy dtype promotion is
//! reproduced: float32 reductions run sequentially from the first element, counts divided by
//! Python ints promote to float64, and each value is cast to float32 once on assignment.

use std::sync::OnceLock;

pub const FIELDS: [&str; 170] = [
    "minute",
    "in_game",
    "champion",
    "item0",
    "item1",
    "item2",
    "item3",
    "item4",
    "item5",
    "TOP",
    "JUNGLE",
    "MIDDLE",
    "BOTTOM",
    "UTILITY",
    "total_gold",
    "current_gold",
    "xp",
    "level",
    "cs",
    "kills",
    "deaths",
    "assists",
    "pos_x",
    "pos_y",
    "physical_damage_to_champions",
    "magic_damage_to_champions",
    "true_damage_to_champions",
    "damage_taken",
    "living",
    "respawn_s",
    "has_baron",
    "has_elder",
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
    "turret0",
    "turret1",
    "turret2",
    "inhibitor0",
    "inhibitor1",
    "inhibitor2",
    "baron",
    "elder",
    "dragon",
    "soul",
    "grub",
    "herald",
    "atakhan",
    "baron_buff_s",
    "elder_buff_s",
    "atakhan_recent",
    "dragon_recent",
    "herald_recent",
    "has_structure",
    "plates_lost0",
    "plates_lost1",
    "plates_lost2",
    "nexus_lost",
    "dragon_fire",
    "dragon_water",
    "dragon_earth",
    "dragon_air",
    "dragon_hextech",
    "dragon_chemtech",
    "legendaries",
    "completed_items",
    "item_bp1",
    "item_bp2",
    "item_bp3",
    "unspent_share",
    "gold_share",
    "alive_own",
    "alive_enemy",
    "death_timer_own",
    "death_timer_enemy",
    "long_dead_own",
    "long_dead_enemy",
    "outer_lost_own",
    "inner_lost_own",
    "base_lost_own",
    "nexus_lost_own",
    "outer_lost_enemy",
    "inner_lost_enemy",
    "base_lost_enemy",
    "nexus_lost_enemy",
    "inhib_down_own",
    "inhib_down_enemy",
    "soul_point_own",
    "soul_point_enemy",
    "soul_own",
    "soul_enemy",
    "baron_active_own",
    "baron_active_enemy",
    "elder_active_own",
    "elder_active_enemy",
    "legendaries_own",
    "legendaries_enemy",
    "unspent_own",
    "unspent_enemy",
    "top2_share_own",
    "top2_share_enemy",
    "legendary_diff",
    "gold_diff",
    "gold_ratio",
    "xp_diff",
    "cs_diff",
    "kill_diff",
    "level_diff",
    "carry_gold_diff",
    "carry_lead",
    "has_history",
    "log_games",
    "win_rate",
    "log_champion_games",
    "champion_win_rate",
    "share_TOP",
    "share_JUNGLE",
    "share_MIDDLE",
    "share_BOTTOM",
    "share_UTILITY",
    "recent_games",
    "recent_win_rate",
    "session_games",
    "skill",
    "skill_var",
    "gold_residual",
    "xp_residual",
    "dmg_residual",
    "vision_residual",
    "death_residual",
    "pregame_rank_observed",
    "pregame_rank_mmr",
    "has_form",
    "form_log_games_30d",
    "form_win_rate_30d",
    "form_log_champ_games_30d",
    "form_champ_win_rate_30d",
    "form_champ_played",
    "form_champ_days",
    "form_hours_since_last",
    "form_win_streak",
    "form_loss_streak",
    "form_session_losses",
    "form_residual",
    "form_rating",
    "form_log_rated",
    "mastery_form_gap",
    "off_role",
];

pub const N_FIELDS: usize = FIELDS.len();
/// `FIELDS.index("has_history")`: per-player history columns start here.
pub const HISTORY: usize = 132;
pub const IDX_TOTAL_GOLD: usize = 14;
pub const IDX_TURRET0: usize = 57;
/// First `EXTRA` column (`atakhan_recent`).
pub const IDX_EXTRA: usize = 72;
pub const IDX_STRUCTURE: usize = 75;
pub const IDX_LEGENDARIES: usize = 86;
pub const IDX_DERIVED: usize = 87;
pub const ROLE0: usize = 9;
pub const SHARES0: usize = 137;
pub const IDX_OFF_ROLE: usize = 169;
pub const IDX_HAS_FORM: usize = 154;
/// Width of `history_vector`: history, pregame rank, `FORM_FIELDS` and `off_role`.
pub const N_HISTORY: usize = N_FIELDS - HISTORY;
/// `RECENT_MS`: recency decays to zero three minutes after a take.
pub const RECENT_MS: f64 = 180000.0;

/// `FIELDS.index(name)`.
pub fn index(name: &str) -> usize {
    FIELDS
        .iter()
        .position(|f| *f == name)
        .unwrap_or_else(|| panic!("unknown C2 field {name}"))
}

struct Columns {
    in_game: usize,
    total_gold: usize,
    current_gold: usize,
    living: usize,
    respawn_s: usize,
    legendaries: usize,
    has_structure: usize,
    nexus_lost: usize,
    xp: usize,
    cs: usize,
    kills: usize,
    level: usize,
    dragon: usize,
    baron_buff_s: usize,
    elder_buff_s: usize,
    has_history: usize,
    /// Output column of each `Derived` value in `PER_PLAYER` order.
    player: [usize; 6],
    /// `{name}_own` and `{name}_enemy` for the fifteen per-side values.
    side: [(usize, usize); 15],
    /// legendary_diff, gold_diff, gold_ratio, xp_diff, cs_diff, kill_diff, level_diff,
    /// carry_gold_diff, carry_lead.
    diffs: [usize; 9],
}

const SIDE_NAMES: [&str; 15] = [
    "alive",
    "death_timer",
    "long_dead",
    "outer_lost",
    "inner_lost",
    "base_lost",
    "nexus_lost",
    "inhib_down",
    "soul_point",
    "soul",
    "baron_active",
    "elder_active",
    "legendaries",
    "unspent",
    "top2_share",
];

fn columns() -> &'static Columns {
    static COLUMNS: OnceLock<Columns> = OnceLock::new();
    COLUMNS.get_or_init(|| Columns {
        in_game: index("in_game"),
        total_gold: index("total_gold"),
        current_gold: index("current_gold"),
        living: index("living"),
        respawn_s: index("respawn_s"),
        legendaries: index("legendaries"),
        has_structure: index("has_structure"),
        nexus_lost: index("nexus_lost"),
        xp: index("xp"),
        cs: index("cs"),
        kills: index("kills"),
        level: index("level"),
        dragon: index("dragon"),
        baron_buff_s: index("baron_buff_s"),
        elder_buff_s: index("elder_buff_s"),
        has_history: index("has_history"),
        player: [
            "completed_items",
            "item_bp1",
            "item_bp2",
            "item_bp3",
            "unspent_share",
            "gold_share",
        ]
        .map(index),
        side: SIDE_NAMES.map(|k| (index(&format!("{k}_own")), index(&format!("{k}_enemy")))),
        diffs: [
            "legendary_diff",
            "gold_diff",
            "gold_ratio",
            "xp_diff",
            "cs_diff",
            "kill_diff",
            "level_diff",
            "carry_gold_diff",
            "carry_lead",
        ]
        .map(index),
    })
}

/// `np.maximum(a, b)`: NaN propagates.
#[inline]
fn np_max(a: f32, b: f32) -> f32 {
    if a.is_nan() || a >= b { a } else { b }
}

/// `v.reshape(2, 5).sum(-1)` for one side: float32, sequential from the first player.
#[inline]
fn team(row: &[f32], side: usize, col: usize, f: impl Fn(f32) -> f32) -> f32 {
    let mut total = f(row[5 * side * N_FIELDS + col]);
    for p in 1..5 {
        total += f(row[(5 * side + p) * N_FIELDS + col]);
    }
    total
}

/// `np.sort(gold)[-2:].sum()`: NaN sorts last.
fn top2(gold: &[f32]) -> f32 {
    let mut g = [0f32; 5];
    g.copy_from_slice(gold);
    g.sort_by(|a, b| match (a.is_nan(), b.is_nan()) {
        (true, true) => std::cmp::Ordering::Equal,
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        _ => a.partial_cmp(b).unwrap(),
    });
    g[3] + g[4]
}

/// `derive(x, out=x)` for every row of ten players in `x`.
pub fn derive(x: &mut [f32]) {
    let c = columns();
    let gold_scale = 10000f32;
    let cash_scale = 2000f32;
    for row in x.as_chunks_mut::<{ 10 * N_FIELDS }>().0 {
        let at = |p: usize, k: usize| row[p * N_FIELDS + k];
        let gold: [f32; 10] = std::array::from_fn(|p| at(p, c.total_gold) * gold_scale);
        let cash: [f32; 10] = std::array::from_fn(|p| at(p, c.current_gold) * cash_scale);
        let sum5 = |v: &[f32; 10], s: usize| {
            let mut t = v[5 * s];
            for p in 1..5 {
                t += v[5 * s + p];
            }
            t
        };
        let team_gold = [sum5(&gold, 0), sum5(&gold, 1)];
        let top = [top2(&gold[..5]), top2(&gold[5..])];
        let mut per_side = [[0f64; 15]; 2];
        let mut totals = [[0f32; 6]; 2];
        for s in 0..2 {
            let first = |k: usize| at(5 * s, k);
            let count = |base: usize, test: &dyn Fn(f32) -> bool| -> f64 {
                (0..3).filter(|&k| test(first(base + k))).count() as f64 / 3.0
            };
            let dragons = first(c.dragon);
            let other_dragons = at(5 * (1 - s), c.dragon);
            let soul = dragons >= 4.0;
            let other_soul = other_dragons >= 4.0;
            let flag = |b: bool| f64::from(u8::from(b));
            per_side[s] = [
                f64::from(team(row, s, c.living, |v| v) / 5.0),
                f64::from(team(row, s, c.respawn_s, |v| v) / 5.0),
                f64::from(
                    team(row, s, c.respawn_s, |v| {
                        f32::from(u8::from(v * 60.0 > 20.0))
                    }) / 5.0,
                ),
                count(IDX_TURRET0, &|v| v <= 2.0),
                count(IDX_TURRET0, &|v| v <= 1.0),
                count(IDX_TURRET0, &|v| v <= 0.0),
                f64::from(first(c.nexus_lost) * first(c.has_structure)),
                count(IDX_TURRET0 + 3, &|v| v > 0.0),
                flag(dragons == 3.0 && !other_soul),
                flag(soul),
                flag(first(c.baron_buff_s) > 0.0),
                flag(first(c.elder_buff_s) > 0.0),
                f64::from(team(row, s, c.legendaries, |v| v) / 5.0),
                f64::from(sum5(&cash, s) / 5000.0),
                f64::from(top[s] / np_max(team_gold[s], 1.0)),
            ];
            totals[s] = [
                team_gold[s] / 10000.0,
                team(row, s, c.xp, |v| v),
                team(row, s, c.cs, |v| v),
                team(row, s, c.kills, |v| v),
                team(row, s, c.level, |v| v),
                top[s] / 10000.0,
            ];
        }
        let live_of: [f32; 10] = std::array::from_fn(|p| at(p, c.in_game));
        let legend_of: [f32; 10] = std::array::from_fn(|p| at(p, c.legendaries));
        for p in 0..10 {
            let (s, o) = (p / 5, 1 - p / 5);
            let live = live_of[p];
            let legend = legend_of[p];
            let diff: [f32; 6] = std::array::from_fn(|k| totals[s][k] - totals[o][k]);
            let gold_own = team_gold[s];
            let gold_ratio = gold_own / np_max(gold_own + team_gold[o], 1.0);
            let narrow = [
                legend / 3.0,
                f32::from(u8::from(legend >= 1.0)),
                f32::from(u8::from(legend >= 2.0)),
                f32::from(u8::from(legend >= 3.0)),
                cash[p] / np_max(gold[p], 1.0),
                gold[p] / np_max(gold_own, 1.0),
            ];
            let base = p * N_FIELDS;
            for (k, v) in narrow.iter().enumerate() {
                row[base + c.player[k]] = v * live;
            }
            let wide = |v: f64| (v * f64::from(live)) as f32;
            for (k, &(own, enemy)) in c.side.iter().enumerate() {
                row[base + own] = wide(per_side[s][k]);
                row[base + enemy] = wide(per_side[o][k]);
            }
            row[base + c.diffs[0]] = wide(per_side[s][12] - per_side[o][12]);
            row[base + c.diffs[1]] = diff[0] * live;
            row[base + c.diffs[2]] = (gold_ratio - 0.5) * live;
            row[base + c.diffs[3]] = diff[1] * live;
            row[base + c.diffs[4]] = diff[2] * live;
            row[base + c.diffs[5]] = diff[3] / 5.0 * live;
            row[base + c.diffs[6]] = diff[4] * live;
            row[base + c.diffs[7]] = diff[5] * live;
            row[base + c.diffs[8]] = wide(per_side[s][14] * f64::from(diff[0]));
        }
        set_off_role(row);
    }
}

/// `set_off_role(x)`: share of earlier games outside the assigned role, for every row.
pub fn set_off_role(x: &mut [f32]) {
    let has_history = columns().has_history;
    for player in x.as_chunks_mut::<N_FIELDS>().0 {
        let mut assigned = player[ROLE0];
        let mut dot = player[SHARES0] * player[ROLE0];
        for r in 1..5 {
            assigned += player[ROLE0 + r];
            dot += player[SHARES0 + r] * player[ROLE0 + r];
        }
        player[IDX_OFF_ROLE] = player[has_history] * assigned * (1.0 - dot);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_matches_python() {
        assert_eq!(N_FIELDS, 170);
        assert_eq!(index("has_history"), HISTORY);
        assert_eq!(index("total_gold"), IDX_TOTAL_GOLD);
        assert_eq!(index("turret0"), IDX_TURRET0);
        assert_eq!(index("atakhan_recent"), IDX_EXTRA);
        assert_eq!(index("has_structure"), IDX_STRUCTURE);
        assert_eq!(index("legendaries"), IDX_LEGENDARIES);
        assert_eq!(index("completed_items"), IDX_DERIVED);
        assert_eq!(index("TOP"), ROLE0);
        assert_eq!(index("share_TOP"), SHARES0);
        assert_eq!(index("off_role"), IDX_OFF_ROLE);
        assert_eq!(index("has_form"), IDX_HAS_FORM);
        let _ = columns();
    }

    #[test]
    fn derive_zeroes_rows_outside_the_game() {
        let mut x = vec![1.5f32; 10 * N_FIELDS];
        for p in 0..10 {
            x[p * N_FIELDS + 1] = 0.0;
        }
        derive(&mut x);
        assert_eq!(x[IDX_DERIVED], 0.0);
        assert_eq!(x[index("carry_lead")], 0.0);
    }
}
