//! C1 entity arrays (`embeddings.npz`) and `entities.analogs`.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};

use crate::npz;

pub const CHAMPION_KIT_FEATURE_NAMES: [&str; 90] = [
    "hp_base",
    "hp_per_level",
    "hp_lv11",
    "mp_base",
    "mp_per_level",
    "movespeed",
    "armor_base",
    "armor_per_level",
    "mr_base",
    "mr_per_level",
    "attack_range",
    "hp_regen",
    "mp_regen",
    "ad_base",
    "ad_per_level",
    "ad_lv11",
    "as_base",
    "as_per_level",
    "as_lv11",
    "is_ranged",
    "is_melee",
    "uses_mana",
    "uses_energy",
    "uses_fury_rage",
    "uses_no_resource",
    "tag_fighter",
    "tag_tank",
    "tag_mage",
    "tag_assassin",
    "tag_marksman",
    "tag_support",
    "primary_fighter",
    "primary_tank",
    "primary_mage",
    "primary_assassin",
    "primary_marksman",
    "primary_support",
    "info_attack",
    "info_magic",
    "info_defense",
    "ap_scaling_score",
    "ad_scaling_score",
    "bonus_ad_scaling_score",
    "hp_scaling_score",
    "armor_mr_scaling_score",
    "mana_scaling_score",
    "as_crit_scaling_score",
    "physical_damage_share",
    "magic_damage_share",
    "true_damage_share",
    "has_cc",
    "has_shield",
    "has_heal",
    "has_mobility",
    "has_crit_synergy",
    "has_onhit_synergy",
    "has_spellblade_synergy",
    "is_hybrid_scaler",
    "ratio_ap_cue",
    "ratio_ad_cue",
    "ratio_bonus_ad_cue",
    "ratio_hp_cue",
    "ratio_resist_cue",
    "ratio_mana_cue",
    "ratio_crit_cue",
    "ratio_as_onhit_cue",
    "ratio_pen_shred_cue",
    "phys_ability_share",
    "magic_ability_share",
    "true_ability_share",
    "mixed_damage_kit",
    "pct_hp_damage_score",
    "dot_burn_score",
    "hard_cc_ability_count",
    "soft_cc_ability_count",
    "ally_heal_score",
    "self_heal_score",
    "ally_shield_score",
    "self_shield_score",
    "ally_buff_score",
    "min_basic_cd_inv",
    "median_basic_cd_inv",
    "ult_cd_inv",
    "spell_range_log",
    "spell_to_aa_range_ratio",
    "mana_drain_rate",
    "has_stealth_invis",
    "has_ammo_or_reset",
    "is_melee_magic",
    "is_ranged_spell_caster",
];

pub const ITEM_STAT_FEATURE_NAMES: [&str; 105] = [
    "gold_total",
    "gold_base",
    "tier_starter",
    "tier_boot",
    "tier_component",
    "tier_legendary",
    "component_count",
    "tree_depth",
    "ad",
    "ap",
    "as_pct",
    "crit_pct",
    "lethality",
    "pct_arm_pen",
    "flat_magic_pen",
    "pct_magic_pen",
    "hp",
    "armor",
    "mr",
    "ability_haste",
    "mana",
    "mana_regen_pct",
    "ms_flat",
    "ms_pct",
    "lifesteal_pct",
    "omnivamp_pct",
    "heal_shield_power_pct",
    "tenacity_pct",
    "is_sheen_spellblade",
    "is_tear_mana",
    "is_onhit",
    "is_crit_modifier",
    "is_burn_liandry",
    "is_grievous_wounds",
    "is_anti_tank_pct_hp",
    "is_lifeline_shield",
    "is_zhonya_stasis",
    "is_immolate_bami",
    "is_support_quest",
    "is_melee_favored",
    "is_hydra_cleave",
    "is_energized",
    "hp_regen_pct",
    "gold_per_10",
    "tier_consumable",
    "tier_support_upgrade",
    "is_vision_ward",
    "is_jungle_item",
    "has_active",
    "has_aura",
    "passive_magic_proc",
    "passive_phys_proc",
    "passive_true_proc",
    "passive_cc_slow",
    "passive_ally_heal_shield",
    "passive_self_heal_shield",
    "passive_mobility_ms",
    "passive_defensive_mitigation",
    "passive_stacking_scaling",
    "passive_shred_pen",
    "passive_ability_cast_trigger",
    "passive_attack_trigger",
    "passive_crit_scaling",
    "share_ad",
    "share_ap",
    "share_as",
    "share_crit",
    "share_leth_armpen",
    "share_mpen",
    "share_hp",
    "share_resist",
    "share_ah",
    "share_mana_mregen",
    "share_hsp",
    "share_vamp",
    "share_ms",
    "builds_into_count_log",
    "component_gold_ratio",
    "comp_sheen",
    "comp_tear",
    "comp_recurve_onhit",
    "comp_dirk_lethality",
    "comp_crit_zeal",
    "comp_lost_chapter_mana",
    "comp_ap_burst",
    "comp_ap_burn_hp",
    "comp_bruiser_hp_ad",
    "comp_tank_resist",
    "comp_enchanter_support",
    "comp_vamp_sustain",
    "comp_pen_shred",
    "target_share_ad",
    "target_share_ap",
    "target_share_as",
    "target_share_crit",
    "target_share_leth_armpen",
    "target_share_mpen",
    "target_share_hp",
    "target_share_resist",
    "target_share_hsp",
    "target_is_onhit",
    "target_is_burn",
    "target_is_sheen",
    "target_is_tear",
    "target_is_ally_utility",
];

pub struct Raw {
    pub shape: [usize; 3],
    pub data: Vec<f32>,
}

impl Raw {
    #[inline]
    pub fn row(&self, p: usize, i: usize) -> &[f32] {
        let k = self.shape[2];
        let start = (p * self.shape[1] + i) * k;
        &self.data[start..start + k]
    }
}

pub struct Entities {
    pub patches: Vec<String>,
    pub champions_ids: Vec<i64>,
    pub items_ids: Vec<i64>,
    pub champions_raw: Raw,
    pub items_raw: Raw,
    /// `champions` embeddings `(patch, champion, d)`.
    pub champions: Raw,
    /// Pre-normalized `champions` embeddings `(patch, champion, d)` + non-zero mask for `analogs`.
    champions_norm: Vec<f32>,
    champions_nonzero: Vec<bool>,
    champion_any: Vec<bool>,
    /// `legendary_lookup(data)`: flat C2 item index -> completed legendary flag.
    legendary: Vec<f32>,
}

fn raw(arrays: &std::collections::HashMap<String, npz::Array>, key: &str) -> Result<Raw> {
    let a = arrays
        .get(key)
        .ok_or_else(|| anyhow!("embeddings.npz lacks {key}"))?;
    if a.shape.len() != 3 {
        bail!("{key} must be three-dimensional");
    }
    Ok(Raw {
        shape: [a.shape[0], a.shape[1], a.shape[2]],
        data: a.f32()?,
    })
}

impl Entities {
    pub fn load(dir: &Path) -> Result<Self> {
        let arrays = npz::load(&dir.join("embeddings.npz")).context("embeddings.npz")?;
        let get = |k: &str| {
            arrays
                .get(k)
                .ok_or_else(|| anyhow!("embeddings.npz lacks {k}"))
        };
        let patches = get("patches")?.strings()?;
        let champions_ids = get("champions_ids")?.i64()?;
        let items_ids = get("items_ids")?.i64()?;
        let champions_raw = raw(&arrays, "champions_raw")?;
        let items_raw = raw(&arrays, "items_raw")?;
        let champions = raw(&arrays, "champions")?;
        let mut champion_any = vec![false; champions_raw.shape[0] * champions_raw.shape[1]];
        for p in 0..champions_raw.shape[0] {
            for i in 0..champions_raw.shape[1] {
                champion_any[p * champions_raw.shape[1] + i] =
                    champions_raw.row(p, i).iter().any(|&v| v != 0.0);
            }
        }
        if champions_raw.shape[2] != CHAMPION_KIT_FEATURE_NAMES.len()
            || items_raw.shape[2] != ITEM_STAT_FEATURE_NAMES.len()
        {
            bail!("C1 raw features do not match the kit feature names");
        }
        let tier = ITEM_STAT_FEATURE_NAMES
            .iter()
            .position(|k| *k == "tier_legendary")
            .ok_or_else(|| anyhow!("tier_legendary"))?;
        let [n_patches, n_items, _] = items_raw.shape;
        let mut legendary = vec![0f32; n_patches * n_items];
        for p in 0..n_patches {
            for i in 1..n_items {
                legendary[p * n_items + i] = f32::from(u8::from(items_raw.row(p, i)[tier] > 0.0));
            }
        }
        let [cp, cn, cd] = champions.shape;
        let mut champions_norm = vec![0f32; cp * cn * cd];
        let mut champions_nonzero = vec![false; cp * cn];
        for p in 0..cp {
            for i in 0..cn {
                let row = champions.row(p, i);
                let norm = row.iter().map(|&v| v * v).sum::<f32>().sqrt();
                let denom = norm.max(1e-8);
                let base = (p * cn + i) * cd;
                let mut nz = false;
                for j in 0..cd {
                    let v = row[j] / denom;
                    champions_norm[base + j] = v;
                    if v != 0.0 {
                        nz = true;
                    }
                }
                champions_nonzero[p * cn + i] = nz;
            }
        }
        Ok(Entities {
            patches,
            champions_ids,
            items_ids,
            champions_raw,
            items_raw,
            champions,
            champions_norm,
            champions_nonzero,
            champion_any,
            legendary,
        })
    }

    /// `legendary_lookup(data)[code]` for an encoded item column value.
    #[inline]
    pub fn legendary(&self, code: usize) -> f32 {
        self.legendary.get(code).copied().unwrap_or(0.0)
    }

    pub fn patch_index(&self, patch: &str) -> Option<usize> {
        self.patches.iter().position(|p| p == patch)
    }

    /// `{int(c): i for i, c in enumerate(champions_ids)}` (last duplicate wins).
    pub fn champion_index(&self, champion: i64) -> Option<usize> {
        self.champions_ids.iter().rposition(|&c| c == champion)
    }

    pub fn champion_available(&self, p: usize, i: usize) -> bool {
        self.champion_any[p * self.champions_raw.shape[1] + i]
    }

    /// `entities.analogs(data, patch, champion, k=5)`.
    pub fn analogs(
        &self,
        patch: &str,
        champion: i64,
        k: usize,
    ) -> crate::error::ApiResult<Vec<(i64, f64)>> {
        use crate::error::invalid;
        let p = self
            .patch_index(patch)
            .ok_or_else(|| invalid("ValueError: patch not in list"))?;
        let c = self
            .champions_ids
            .iter()
            .position(|&v| v == champion)
            .ok_or_else(|| invalid("ValueError: champion not in list"))?;
        let n = self.champions.shape[1];
        let d = self.champions.shape[2];
        let x = &self.champions_norm[p * n * d..(p + 1) * n * d];
        let nonzero = &self.champions_nonzero[p * n..(p + 1) * n];
        let target = &x[c * d..(c + 1) * d];
        let scores: Vec<f32> = (0..n)
            .map(|i| {
                x[i * d..(i + 1) * d]
                    .iter()
                    .zip(target)
                    .map(|(a, b)| a * b)
                    .sum()
            })
            .collect();
        let mut order: Vec<usize> = (0..n).collect();
        // np.argsort(-scores) is quicksort-based and not stable; ties are rare in float scores.
        order.sort_by(|&a, &b| {
            (-scores[a])
                .partial_cmp(&(-scores[b]))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(order
            .into_iter()
            .filter(|&i| self.champions_ids[i] != champion && nonzero[i])
            .take(k)
            .map(|i| (self.champions_ids[i], f64::from(scores[i])))
            .collect())
    }
}
