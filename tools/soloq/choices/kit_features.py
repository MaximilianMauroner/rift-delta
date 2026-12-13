"""Patch-exact Data Dragon champion kit, item stat, and bilinear compatibility feature extraction."""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

DEFAULT_DDRAGON_ROOT = Path('/home/codex/work/rift-delta/data/raw/ddragon')

CHAMPION_KIT_FEATURE_NAMES = (
    'hp_base',
    'hp_per_level',
    'hp_lv11',
    'mp_base',
    'mp_per_level',
    'movespeed',
    'armor_base',
    'armor_per_level',
    'mr_base',
    'mr_per_level',
    'attack_range',
    'hp_regen',
    'mp_regen',
    'ad_base',
    'ad_per_level',
    'ad_lv11',
    'as_base',
    'as_per_level',
    'as_lv11',
    'is_ranged',
    'is_melee',
    'uses_mana',
    'uses_energy',
    'uses_fury_rage',
    'uses_no_resource',
    'tag_fighter',
    'tag_tank',
    'tag_mage',
    'tag_assassin',
    'tag_marksman',
    'tag_support',
    'primary_fighter',
    'primary_tank',
    'primary_mage',
    'primary_assassin',
    'primary_marksman',
    'primary_support',
    'info_attack',
    'info_magic',
    'info_defense',
    'ap_scaling_score',
    'ad_scaling_score',
    'bonus_ad_scaling_score',
    'hp_scaling_score',
    'armor_mr_scaling_score',
    'mana_scaling_score',
    'as_crit_scaling_score',
    'physical_damage_share',
    'magic_damage_share',
    'true_damage_share',
    'has_cc',
    'has_shield',
    'has_heal',
    'has_mobility',
    'has_crit_synergy',
    'has_onhit_synergy',
    'has_spellblade_synergy',
    'is_hybrid_scaler',
    # Extended ability ratios, damage types, CC, healing/shielding, and cadence features.
    'ratio_ap_cue',
    'ratio_ad_cue',
    'ratio_bonus_ad_cue',
    'ratio_hp_cue',
    'ratio_resist_cue',
    'ratio_mana_cue',
    'ratio_crit_cue',
    'ratio_as_onhit_cue',
    'ratio_pen_shred_cue',
    'phys_ability_share',
    'magic_ability_share',
    'true_ability_share',
    'mixed_damage_kit',
    'pct_hp_damage_score',
    'dot_burn_score',
    'hard_cc_ability_count',
    'soft_cc_ability_count',
    'ally_heal_score',
    'self_heal_score',
    'ally_shield_score',
    'self_shield_score',
    'ally_buff_score',
    'min_basic_cd_inv',
    'median_basic_cd_inv',
    'ult_cd_inv',
    'spell_range_log',
    'spell_to_aa_range_ratio',
    'mana_drain_rate',
    'has_stealth_invis',
    'has_ammo_or_reset',
    'is_melee_magic',
    'is_ranged_spell_caster',
)

ITEM_STAT_FEATURE_NAMES = (
    'gold_total',
    'gold_base',
    'tier_starter',
    'tier_boot',
    'tier_component',
    'tier_legendary',
    'component_count',
    'tree_depth',
    'ad',
    'ap',
    'as_pct',
    'crit_pct',
    'lethality',
    'pct_arm_pen',
    'flat_magic_pen',
    'pct_magic_pen',
    'hp',
    'armor',
    'mr',
    'ability_haste',
    'mana',
    'mana_regen_pct',
    'ms_flat',
    'ms_pct',
    'lifesteal_pct',
    'omnivamp_pct',
    'heal_shield_power_pct',
    'tenacity_pct',
    'is_sheen_spellblade',
    'is_tear_mana',
    'is_onhit',
    'is_crit_modifier',
    'is_burn_liandry',
    'is_grievous_wounds',
    'is_anti_tank_pct_hp',
    'is_lifeline_shield',
    'is_zhonya_stasis',
    'is_immolate_bami',
    'is_support_quest',
    'is_melee_favored',
    'is_hydra_cleave',
    'is_energized',
    # Extended item stats, passives/actives, stat-budget shares, and component interactions.
    'hp_regen_pct',
    'gold_per_10',
    'tier_consumable',
    'tier_support_upgrade',
    'is_vision_ward',
    'is_jungle_item',
    'has_active',
    'has_aura',
    'passive_magic_proc',
    'passive_phys_proc',
    'passive_true_proc',
    'passive_cc_slow',
    'passive_ally_heal_shield',
    'passive_self_heal_shield',
    'passive_mobility_ms',
    'passive_defensive_mitigation',
    'passive_stacking_scaling',
    'passive_shred_pen',
    'passive_ability_cast_trigger',
    'passive_attack_trigger',
    'passive_crit_scaling',
    'share_ad',
    'share_ap',
    'share_as',
    'share_crit',
    'share_leth_armpen',
    'share_mpen',
    'share_hp',
    'share_resist',
    'share_ah',
    'share_mana_mregen',
    'share_hsp',
    'share_vamp',
    'share_ms',
    'builds_into_count_log',
    'component_gold_ratio',
    'comp_sheen',
    'comp_tear',
    'comp_recurve_onhit',
    'comp_dirk_lethality',
    'comp_crit_zeal',
    'comp_lost_chapter_mana',
    'comp_ap_burst',
    'comp_ap_burn_hp',
    'comp_bruiser_hp_ad',
    'comp_tank_resist',
    'comp_enchanter_support',
    'comp_vamp_sustain',
    'comp_pen_shred',
    'target_share_ad',
    'target_share_ap',
    'target_share_as',
    'target_share_crit',
    'target_share_leth_armpen',
    'target_share_mpen',
    'target_share_hp',
    'target_share_resist',
    'target_share_hsp',
    'target_is_onhit',
    'target_is_burn',
    'target_is_sheen',
    'target_is_tear',
    'target_is_ally_utility',
)

COMPATIBILITY_FEATURE_NAMES = (
    'ap_scaling_x_item_ap',
    'ad_scaling_x_item_ad',
    'bonus_ad_x_item_ad',
    'magic_share_x_ap_mpen',
    'phys_share_x_ad_pen',
    'marksman_crit_x_crit_as',
    'onhit_x_onhit_as',
    'uses_mana_x_mana_tear',
    'manaless_x_mana_penalty',
    'ap_mismatch_penalty',
    'ad_crit_mismatch_penalty',
    'lethality_mismatch_penalty',
    'melee_bruiser_compat',
    'ranged_hydra_penalty',
    'tank_compat',
    'enchanter_compat',
    'assassin_compat',
    'sheen_compat',
    'mage_ah_burn_compat',
    'adc_lifesteal_compat',
    'armor_mr_scaler_x_resist',
    'hybrid_x_hybrid_item',
)

_STAT_LINE_RE = re.compile(r'<attention>([0-9]+(?:\.[0-9]+)?)(%?)</attention>\s*([^<]+)')
_CC_KEYWORDS = ('stun', 'root', 'knock', 'airborne', 'suppress', 'charm', 'fear', 'taunt', 'silence', 'slow', 'snare', 'sleep', 'polymorph')
_HARD_CC_RE = re.compile(
    r'\bstun(?:s|ned|ning)?\b|\broot(?:s|ed|ing)?\b|\bsnare(?:s|d|ing)?\b|'
    r'\bknock(?:s|ed|ing)?\s*(?:up|back|aside|away)\b|\bairborne\b|'
    r'\bpull(?:s|ed|ing)?\b|\bcharm(?:s|ed|ing)?\b|\bfear(?:s|ed|ing)?\b|'
    r'\btaunt(?:s|ed|ing)?\b|\bsuppress(?:es|ed|ing)?\b|\bsleep(?:s|ing)?\b|'
    r'\bpolymorph(?:s|ed|ing)?\b|\bimmobiliz(?:e|es|ed|ing)\b|\bberserk\b|'
    r'\b(?:stun|root|knockup|charm|fear|taunt|suppress)duration\b'
)
_SOFT_CC_RE = re.compile(
    r'\bslow(?:s|ed|ing)?\b|\bsilenc(?:e|es|ed|ing)\b|\bblind(?:s|ed|ing)?\b|'
    r'\bground(?:s|ed|ing)?\b|\bnearsight(?:s|ed|ing)?\b|\bcrippl(?:e|es|ed|ing)\b|'
    r'\b(?:slow|silence)duration\b'
)
_ALLY_RECEIVED_RE = re.compile(r'\b(?:by|from)\s+(?:an?\s+)?all(?:y|ies|ied)\b')
_ALLY_HEAL_RE = re.compile(
    r'(?:<healing>|\bheal(?:s|ing)?\b|\brestore(?:s|ing)?[^.]{0,30}\bhealth\b)[^.]{0,65}\b(?:ally|allies|allied)\b|'
    r'\b(?:ally|allies|allied)\b[^.]{0,65}(?:<healing>|\bheal(?:s|ing)?\b|\brestore(?:s|ing)?[^.]{0,30}\bhealth\b)'
)
_ALLY_SHIELD_RE = re.compile(
    r'(?:<shield>|\bshield(?:s|ing)?\b)[^.]{0,65}\b(?:ally|allies|allied)\b|'
    r'\b(?:ally|allies|allied)\b[^.]{0,65}(?:<shield>|\bshield(?:s|ing)?\b)'
)
_ALLY_BUFF_RE = re.compile(
    r'\b(?:ally|allies|allied)\b[^.]{0,65}(?:<speed>|<attackspeed>|move speed|attack speed|bonus damage|attack damage|ability power|armor|magic resist|grant(?:s|ing)?|empower(?:s|ed|ing)?)|'
    r'(?:grant(?:s|ing)?|empower(?:s|ed|ing)?)[^.]{0,50}\b(?:ally|allies|allied)\b'
)
_HEAL_ANY_RE = re.compile(r'<healing>|\bheal(?:s|ing)?\b|\blife\s*steal\b|\bomnivamp\b|\brestore(?:s|ing)?[^.]{0,30}\bhealth\b')
_SHIELD_ANY_RE = re.compile(r'<shield>|\bshield(?:s|ing)?\b')
_DOT_BURN_RE = re.compile(
    r'\bover\s+(?:\{\{[^}]+\}\}|\d+(?:\.\d+)?)\s*seconds?\b|\bper\s+second\b|'
    r'\bdamage\s+over\s+time\b|\bburn(?:s|ed|ing)?\b|\bpoison(?:s|ed|ing)?\b|'
    r'\bbleed(?:s|ing)?\b|\btrail\b|\btether(?:s|ed|ing)?\b'
)
_PCT_HP_DMG_RE = re.compile(
    r'\b(?:max(?:imum)?|missing|current)\s+health\b|\b%\s*(?:max|missing|current)?\s*health\b|'
    r'\b(?:maxhealth|missinghealth|percenthp|perchp)damage\b'
)
_PEN_SHRED_RE = re.compile(
    r'<armorpen>|<magicpen>|\barmor\s+(?:penetration|reduction|shred)\b|'
    r'\bmagic\s+(?:penetration|resist\s+(?:reduction|shred))\b|\bdefense\s+reduction\b|\bshred(?:s|ding|amount)?\b'
)
_MOBILITY_KEYWORDS = ('dash', 'blink', 'leap', 'lunge', 'teleport', 'vault', 'tumble', 'ghosted', 'movespeed', 'move speed')

# Iconic Data Dragon component families for recursive recipe-tree features.
_COMPONENT_FAMILIES: dict[str, frozenset[int]] = {
    'comp_sheen': frozenset({3057}),
    'comp_tear': frozenset({3070}),
    'comp_recurve_onhit': frozenset({1043, 3051}),
    'comp_dirk_lethality': frozenset({3134, 2020}),
    'comp_crit_zeal': frozenset({1018, 3086, 3144, 6670, 1038}),
    'comp_lost_chapter_mana': frozenset({3802, 3803}),
    'comp_ap_burst': frozenset({3145, 1058, 3113}),
    'comp_ap_burn_hp': frozenset({2508, 3147}),
    'comp_bruiser_hp_ad': frozenset({3044, 2021, 3077, 3133, 2019}),
    'comp_tank_resist': frozenset({6660, 3076, 3082, 3211, 1031, 1057, 1011}),
    'comp_enchanter_support': frozenset({3114, 4642, 3867, 1004}),
    'comp_vamp_sustain': frozenset({1053}),
    'comp_pen_shred': frozenset({3035, 4630, 3123, 3916}),
}

_TARGET_SHARE_KEYS = (
    ('target_share_ad', 'share_ad'),
    ('target_share_ap', 'share_ap'),
    ('target_share_as', 'share_as'),
    ('target_share_crit', 'share_crit'),
    ('target_share_leth_armpen', 'share_leth_armpen'),
    ('target_share_mpen', 'share_mpen'),
    ('target_share_hp', 'share_hp'),
    ('target_share_resist', 'share_resist'),
    ('target_share_hsp', 'share_hsp'),
    ('target_is_onhit', 'is_onhit'),
    ('target_is_burn', 'is_burn_liandry'),
    ('target_is_sheen', 'is_sheen_spellblade'),
    ('target_is_tear', 'is_tear_mana'),
    ('target_is_ally_utility', 'passive_ally_heal_shield'),
)


@dataclass(frozen=True)
class ChampionKitProfile:
    champion_id: int
    key: str
    name: str
    tags: tuple[str, ...]
    partype: str
    vector: np.ndarray
    features: dict[str, float]


@dataclass(frozen=True)
class ItemStatProfile:
    item_id: int
    name: str
    gold_total: int
    tier: str
    build_from: tuple[int, ...]
    build_into: tuple[int, ...]
    purchasable: bool
    vector: np.ndarray
    features: dict[str, float]


@dataclass
class KitCatalog:
    patch: str
    champions: dict[int, ChampionKitProfile]
    items: dict[int, ItemStatProfile]
    champion_id_by_name: dict[str, int]
    champion_mean: np.ndarray
    champion_std: np.ndarray
    item_mean: np.ndarray
    item_std: np.ndarray

    def champion_vector_std(self, champion_id: int) -> np.ndarray:
        prof = self.champions[champion_id]
        return (prof.vector - self.champion_mean) / self.champion_std

    def item_vector_std(self, item_id: int) -> np.ndarray:
        prof = self.items[item_id]
        return (prof.vector - self.item_mean) / self.item_std

    def compatibility(self, champion_id: int, item_id: int) -> np.ndarray:
        return compute_kit_item_compatibility(self.champions[champion_id], self.items[item_id])

    def legendary_item_ids(self) -> list[int]:
        return sorted(iid for iid, it in self.items.items() if it.tier == 'legendary' and it.purchasable)

    def boot_item_ids(self) -> list[int]:
        return sorted(iid for iid, it in self.items.items() if it.tier == 'boot' and it.purchasable)


def resolve_ddragon_patch_dir(ddragon_root: Path | str = DEFAULT_DDRAGON_ROOT, patch: str | None = None) -> Path:
    root = Path(ddragon_root)
    if (root / 'championFull.json').exists() and (root / 'item.json').exists():
        return root
    candidates = sorted(
        (p for p in root.iterdir() if p.is_dir() and (p / 'championFull.json').exists() and (p / 'item.json').exists()),
        key=lambda p: tuple(int(part) if part.isdigit() else 0 for part in p.name.split('.')),
    )
    if not candidates:
        raise FileNotFoundError(f'No Data Dragon patch directories found under {root}')
    if patch:
        norm = patch.strip()
        for c in reversed(candidates):
            if c.name == norm or c.name.startswith(norm + '.'):
                return c
    return candidates[-1]


def _extract_ability_texts(champ: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]]]:
    """Return per-ability combined text (passive + spells with leveltip metadata) and legacy vars."""
    passive = champ.get('passive') or {}
    spells = champ.get('spells') or []
    ability_texts = [
        f"{passive.get('name', '')} {passive.get('description', '')}".strip(),
    ]
    all_vars: list[dict[str, Any]] = []
    for sp in spells:
        lt = sp.get('leveltip') or {}
        lt_labels = ' '.join(str(x) for x in (lt.get('label') or []))
        lt_effects = ' '.join(str(x) for x in (lt.get('effect') or []))
        ability_texts.append(
            f"{sp.get('name', '')} {sp.get('tooltip', '')} {sp.get('description', '')} {lt_labels} {lt_effects}".strip()
        )
        for v in sp.get('vars') or []:
            if isinstance(v, dict):
                all_vars.append(v)
    return ability_texts, all_vars


def _extract_spell_text(champ: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    ability_texts, all_vars = _extract_ability_texts(champ)
    return ' '.join(ability_texts), all_vars


def _last_numeric(values: Any, default: float) -> float:
    if isinstance(values, (list, tuple)) and values:
        for v in reversed(values):
            try:
                val = float(v)
            except (TypeError, ValueError):
                continue
            if math.isfinite(val):
                return val
    return default


def _first_numeric(values: Any, default: float) -> float:
    if isinstance(values, (list, tuple)) and values:
        for v in values:
            try:
                val = float(v)
            except (TypeError, ValueError):
                continue
            if math.isfinite(val):
                return val
    return default


def _parse_champion_entry(entry: dict[str, Any]) -> ChampionKitProfile:
    cid = int(entry['key'])
    name = str(entry.get('name', entry.get('id', cid)))
    key = str(entry.get('id', name))
    tags = tuple(str(t) for t in entry.get('tags') or [])
    primary_tag = tags[0] if tags else ''
    secondary_tag = tags[1] if len(tags) > 1 else ''
    partype = str(entry.get('partype', ''))
    partype_lc = partype.lower()
    stats = entry.get('stats') or {}
    info = entry.get('info') or {}

    hp = float(stats.get('hp', 600.0))
    hp_pl = float(stats.get('hpperlevel', 95.0))
    mp = float(stats.get('mp', 0.0))
    mp_pl = float(stats.get('mpperlevel', 0.0))
    ms = float(stats.get('movespeed', 335.0))
    armor = float(stats.get('armor', 30.0))
    armor_pl = float(stats.get('armorperlevel', 4.0))
    mr = float(stats.get('spellblock', 30.0))
    mr_pl = float(stats.get('spellblockperlevel', 1.3))
    atk_range = float(stats.get('attackrange', 175.0))
    hp_regen = float(stats.get('hpregen', 6.0))
    mp_regen = float(stats.get('mpregen', 0.0))
    ad = float(stats.get('attackdamage', 60.0))
    ad_pl = float(stats.get('attackdamageperlevel', 3.0))
    as_base = float(stats.get('attackspeed', 0.65))
    as_pl = float(stats.get('attackspeedperlevel', 2.5))

    hp_lv11 = hp + 10.0 * hp_pl
    ad_lv11 = ad + 10.0 * ad_pl
    as_lv11 = as_base * (1.0 + 0.1 * as_pl)

    is_ranged = 1.0 if atk_range >= 300.0 else 0.0
    is_melee = 1.0 - is_ranged
    uses_mana = 1.0 if 'mana' in partype_lc else 0.0
    uses_energy = 1.0 if 'energy' in partype_lc else 0.0
    uses_fury_rage = 1.0 if any(k in partype_lc for k in ('fury', 'rage', 'ferocity', 'grit', 'heat', 'flow', 'courage')) else 0.0
    uses_no_resource = 1.0 if (uses_mana == 0.0 and uses_energy == 0.0 and uses_fury_rage == 0.0) else 0.0

    def tag_score(t: str) -> float:
        if primary_tag == t:
            return 1.0
        if secondary_tag == t:
            return 0.55
        return 0.0

    tag_fighter = tag_score('Fighter')
    tag_tank = tag_score('Tank')
    tag_mage = tag_score('Mage')
    tag_assassin = tag_score('Assassin')
    tag_marksman = tag_score('Marksman')
    tag_support = tag_score('Support')

    info_attack = float(info.get('attack', 5.0)) / 10.0
    info_magic = float(info.get('magic', 5.0)) / 10.0
    info_defense = float(info.get('defense', 5.0)) / 10.0

    ability_texts, spell_vars = _extract_ability_texts(entry)
    ability_texts_lc = [t.lower() for t in ability_texts]
    text_lc = ' '.join(ability_texts_lc)

    # Count XML scaling & damage tags plus legacy vars links and leveltip ratio cues.
    n_phys_tag = len(re.findall(r'<physicaldamage>', text_lc))
    n_mag_tag = len(re.findall(r'<magicdamage>', text_lc))
    n_true_tag = len(re.findall(r'<truedamage>', text_lc))
    n_scale_ap = len(re.findall(r'<scaleap>|\bability power\b|\bap\s*ratio\b|\bapratio\b', text_lc))
    n_scale_ad = len(re.findall(r'<scalead>|\battack damage\b|\bad\s*ratio\b|\b(?:total)?adratio\b|\baddamagecalc\b', text_lc))
    n_scale_bonus_ad = len(re.findall(r'bonus attack damage|bonus ad|bonusadratio', text_lc))
    n_scale_hp = len(re.findall(r'<scalehealth>|\bmax(?:imum)? health\b|\bbonus health\b|\bhealth ratio\b', text_lc))
    n_scale_armor = len(re.findall(r'<scalearmor>|\bbonus armor\b|\barmor and magic resist\b', text_lc))
    n_scale_mr = len(re.findall(r'<scalemr>|\bmagic resist\b', text_lc))
    n_scale_mana = len(re.findall(r'<scalemana>|\bmaximum mana\b|\bmax mana\b|\bmana\s*(?:refund|restore)\b|\bmana(?:refund|restore)\b', text_lc))
    n_onhit = len(re.findall(r'<onhit>|on-hit|on hit|damage on attack|onhitdamage|attacks deal', text_lc))
    n_as_tag = len(re.findall(r'<attackspeed>|attack speed', text_lc))
    n_crit_kw = len(re.findall(r'critical strike|critically strike|crit chance|critratio', text_lc))
    n_heal = len(re.findall(r'<healing>|\bheal(?:s|ing)?\b', text_lc))
    n_shield = len(re.findall(r'<shield>|\bshield(?:s|ing)?\b', text_lc))
    n_status = len(re.findall(r'<status>', text_lc))
    n_pen_shred = len(_PEN_SHRED_RE.findall(text_lc))

    var_ap = sum(1 for v in spell_vars if str(v.get('link', '')).lower() == 'spelldamage')
    var_ad = sum(1 for v in spell_vars if 'attackdamage' in str(v.get('link', '')).lower())
    var_bonus_ad = sum(1 for v in spell_vars if 'bonusattackdamage' in str(v.get('link', '')).lower())

    # Per-ability structural analysis (passive + Q/W/E/R).
    n_abilities = max(1, len(ability_texts_lc))
    phys_abilities = sum(1 for t in ability_texts_lc if '<physicaldamage>' in t or 'physical damage' in t)
    magic_abilities = sum(1 for t in ability_texts_lc if '<magicdamage>' in t or 'magic damage' in t)
    true_abilities = sum(1 for t in ability_texts_lc if '<truedamage>' in t or 'true damage' in t)
    phys_ability_share = phys_abilities / float(n_abilities)
    magic_ability_share = magic_abilities / float(n_abilities)
    true_ability_share = true_abilities / float(n_abilities)
    mixed_damage_kit = 2.0 * min(phys_ability_share, magic_ability_share)

    pct_hp_abilities = sum(1 for t in ability_texts_lc if _PCT_HP_DMG_RE.search(t))
    dot_burn_abilities = sum(1 for t in ability_texts_lc if _DOT_BURN_RE.search(t))
    hard_cc_abilities = sum(1 for t in ability_texts_lc if _HARD_CC_RE.search(t))
    soft_cc_abilities = sum(1 for t in ability_texts_lc if _SOFT_CC_RE.search(t))

    ally_heal_abilities = 0
    self_heal_abilities = 0
    ally_shield_abilities = 0
    self_shield_abilities = 0
    ally_buff_abilities = 0
    for t in ability_texts_lc:
        t_clean = _ALLY_RECEIVED_RE.sub('', t)
        if _ALLY_HEAL_RE.search(t_clean):
            ally_heal_abilities += 1
        elif _HEAL_ANY_RE.search(t_clean):
            self_heal_abilities += 1
        if _ALLY_SHIELD_RE.search(t_clean):
            ally_shield_abilities += 1
        elif _SHIELD_ANY_RE.search(t_clean):
            self_shield_abilities += 1
        if _ALLY_BUFF_RE.search(t_clean):
            ally_buff_abilities += 1

    spells = entry.get('spells') or []
    basic_spells = spells[:3]
    basic_cds = [
        max(0.5, _last_numeric(sp.get('cooldown'), 8.0))
        for sp in basic_spells
        if _last_numeric(sp.get('cooldown'), 0.0) > 0.0
    ]
    min_basic_cd = min(basic_cds) if basic_cds else 8.0
    median_basic_cd = float(np.median(basic_cds)) if basic_cds else 8.0
    ult_cd = _last_numeric(spells[3].get('cooldown'), 100.0) if len(spells) > 3 else 100.0
    ult_cd = max(1.0, ult_cd) if ult_cd > 0.0 else 100.0

    basic_ranges = [
        min(2500.0, max(100.0, _first_numeric(sp.get('range'), atk_range)))
        for sp in basic_spells
        if _first_numeric(sp.get('range'), 0.0) > 0.0
    ]
    median_spell_range = float(np.median(basic_ranges)) if basic_ranges else atk_range
    spell_range_log = math.log1p(median_spell_range) / 8.0
    spell_to_aa_range_ratio = float(np.clip((median_spell_range - atk_range) / 800.0, -0.5, 2.0))

    mana_drain_raw = 0.0
    if uses_mana > 0.0:
        for sp in basic_spells:
            sp_cost = max(0.0, _last_numeric(sp.get('cost'), 0.0))
            sp_cd = max(1.5, _last_numeric(sp.get('cooldown'), 8.0))
            mana_drain_raw += sp_cost / sp_cd
    mana_drain_rate = float(np.clip(mana_drain_raw / 30.0, 0.0, 2.0))

    has_stealth_invis = 1.0 if re.search(r'<keywordstealth>|\binvisib(?:le|ility)\b|\bcamouflag(?:e|ed)\b|\bstealth\b', text_lc) else 0.0
    has_ammo_or_reset = 1.0 if (
        any(str(sp.get('maxammo', '-1')) not in ('-1', '0', '1', '') for sp in spells)
        or bool(re.search(r'<recast>|\breset(?:s|ting)?\b|\bcooldown\s+(?:is\s+)?reduced\b|\brefund(?:s|ed|ing)?\b', text_lc))
    ) else 0.0

    # Grounded scaling scores combining Riot tags, info, stats, and spell tooltips so
    # Marksmen with magic passive procs (e.g., Yunara, Kai'Sa, Ezreal) never invert into AP Mages.
    primary_marksman = 1.0 if primary_tag == 'Marksman' else 0.0
    primary_mage = 1.0 if primary_tag == 'Mage' else 0.0
    primary_fighter = 1.0 if primary_tag == 'Fighter' else 0.0
    primary_tank = 1.0 if primary_tag == 'Tank' else 0.0
    primary_assassin = 1.0 if primary_tag == 'Assassin' else 0.0
    primary_support = 1.0 if primary_tag == 'Support' else 0.0

    # Pure AP mages & AP assassins vs AD carries.
    ap_from_text = min(1.0, (n_scale_ap + var_ap) / 3.0)
    ap_from_magic_spells = min(1.0, n_mag_tag / 4.0) * (0.25 if primary_marksman else 0.75)
    ap_scaling = float(np.clip(
        0.50 * info_magic
        + 0.35 * tag_mage
        + 0.20 * tag_support * (1.0 - primary_tank)
        + 0.25 * ap_from_text
        + 0.15 * ap_from_magic_spells
        - 0.35 * primary_marksman * (1.0 - info_magic),
        0.0,
        1.0,
    ))

    ad_from_text = min(1.0, (n_phys_tag + n_scale_ad + var_ad) / 4.0)
    ad_scaling = float(np.clip(
        0.45 * info_attack
        + 0.40 * primary_marksman
        + 0.28 * tag_fighter
        + 0.25 * tag_assassin * (1.0 - tag_mage)
        + 0.20 * ad_from_text
        - 0.25 * primary_mage * (1.0 - info_attack),
        0.0,
        1.0,
    ))

    bonus_ad_scaling = float(np.clip(
        0.35 * tag_assassin * (1.0 - tag_mage)
        + 0.35 * tag_fighter
        + 0.25 * primary_marksman
        + 0.25 * min(1.0, (n_scale_bonus_ad + var_bonus_ad + n_phys_tag * 0.5) / 3.0),
        0.0,
        1.0,
    ))

    hp_scaling = float(np.clip(
        0.45 * tag_tank + 0.25 * tag_fighter + 0.30 * info_defense + 0.25 * min(1.0, n_scale_hp / 2.0),
        0.0,
        1.0,
    ))
    armor_mr_scaling = float(np.clip(
        0.45 * tag_tank + 0.20 * info_defense + 0.35 * min(1.0, (n_scale_armor + n_scale_mr) / 2.0),
        0.0,
        1.0,
    ))
    mana_scaling = float(np.clip(
        uses_mana * (0.30 + 0.35 * min(1.0, n_scale_mana) + 0.25 * tag_mage + 0.20 * (1.0 if mp >= 350 else 0.0)),
        0.0,
        1.0,
    ))
    as_crit_scaling = float(np.clip(
        0.55 * primary_marksman
        + 0.15 * (1.0 if as_pl >= 3.0 else 0.0)
        + 0.20 * min(1.0, n_as_tag / 2.0)
        + 0.25 * min(1.0, n_crit_kw / 1.5)
        + 0.15 * info_attack * is_ranged,
        0.0,
        1.0,
    ))

    # Effective damage-type shares including auto-attack physical contribution for auto-attackers.
    auto_phys_weight = 3.5 * primary_marksman + 2.0 * tag_fighter + 1.5 * info_attack
    phys_raw = float(n_phys_tag) + auto_phys_weight
    mag_raw = float(n_mag_tag) * (0.45 if primary_marksman and info_magic < 0.35 else 1.0) + 2.5 * primary_mage + 1.5 * info_magic
    true_raw = float(n_true_tag)
    dmg_sum = max(1e-6, phys_raw + mag_raw + true_raw)
    phys_share = phys_raw / dmg_sum
    mag_share = mag_raw / dmg_sum
    true_share = true_raw / dmg_sum

    has_cc = 1.0 if (n_status >= 1 or any(kw in text_lc for kw in _CC_KEYWORDS)) else 0.0
    has_shield = min(1.0, n_shield / 2.0)
    has_heal = min(1.0, n_heal / 2.0)
    has_mobility = 1.0 if any(kw in text_lc for kw in _MOBILITY_KEYWORDS) else 0.0
    has_crit_synergy = float(np.clip(0.5 * primary_marksman + 0.5 * min(1.0, n_crit_kw), 0.0, 1.0))
    has_onhit_synergy = float(np.clip(0.6 * min(1.0, n_onhit / 1.5) + 0.3 * min(1.0, n_as_tag / 2.0) * primary_marksman, 0.0, 1.0))
    # Spellblade affinity: low-CD spell-weaving AD/fighter/marksman champions (Ezreal, Camille, Jax, Corki, GP, etc.).
    has_spellblade = float(np.clip(
        0.45 * (1.0 if (primary_marksman and tag_mage > 0 and uses_mana) else 0.0)
        + 0.35 * (1.0 if (tag_fighter > 0 and n_onhit > 0) else 0.0)
        + 0.25 * (1.0 if ('next attack' in text_lc or 'basic attack' in text_lc) and ad_scaling >= 0.5 else 0.0),
        0.0,
        1.0,
    ))
    is_hybrid = 1.0 if (ad_scaling >= 0.45 and ap_scaling >= 0.35) else 0.0

    min_basic_cd_inv = 1.0 / (1.0 + min_basic_cd)
    median_basic_cd_inv = 1.0 / (1.0 + median_basic_cd)
    ult_cd_inv = 1.0 / (1.0 + ult_cd / 30.0)
    is_melee_magic = 1.0 if (is_melee > 0.5 and magic_ability_share > phys_ability_share and magic_ability_share > 0.0) else 0.0
    is_ranged_spell_caster = float(is_ranged * np.clip(2.0 * min_basic_cd_inv + 0.5 * max(0.0, spell_to_aa_range_ratio), 0.0, 2.0))

    feats = {
        'hp_base': hp,
        'hp_per_level': hp_pl,
        'hp_lv11': hp_lv11,
        'mp_base': mp,
        'mp_per_level': mp_pl,
        'movespeed': ms,
        'armor_base': armor,
        'armor_per_level': armor_pl,
        'mr_base': mr,
        'mr_per_level': mr_pl,
        'attack_range': atk_range,
        'hp_regen': hp_regen,
        'mp_regen': mp_regen,
        'ad_base': ad,
        'ad_per_level': ad_pl,
        'ad_lv11': ad_lv11,
        'as_base': as_base,
        'as_per_level': as_pl,
        'as_lv11': as_lv11,
        'is_ranged': is_ranged,
        'is_melee': is_melee,
        'uses_mana': uses_mana,
        'uses_energy': uses_energy,
        'uses_fury_rage': uses_fury_rage,
        'uses_no_resource': uses_no_resource,
        'tag_fighter': tag_fighter,
        'tag_tank': tag_tank,
        'tag_mage': tag_mage,
        'tag_assassin': tag_assassin,
        'tag_marksman': tag_marksman,
        'tag_support': tag_support,
        'primary_fighter': primary_fighter,
        'primary_tank': primary_tank,
        'primary_mage': primary_mage,
        'primary_assassin': primary_assassin,
        'primary_marksman': primary_marksman,
        'primary_support': primary_support,
        'info_attack': info_attack,
        'info_magic': info_magic,
        'info_defense': info_defense,
        'ap_scaling_score': ap_scaling,
        'ad_scaling_score': ad_scaling,
        'bonus_ad_scaling_score': bonus_ad_scaling,
        'hp_scaling_score': hp_scaling,
        'armor_mr_scaling_score': armor_mr_scaling,
        'mana_scaling_score': mana_scaling,
        'as_crit_scaling_score': as_crit_scaling,
        'physical_damage_share': phys_share,
        'magic_damage_share': mag_share,
        'true_damage_share': true_share,
        'has_cc': has_cc,
        'has_shield': has_shield,
        'has_heal': has_heal,
        'has_mobility': has_mobility,
        'has_crit_synergy': has_crit_synergy,
        'has_onhit_synergy': has_onhit_synergy,
        'has_spellblade_synergy': has_spellblade,
        'is_hybrid_scaler': is_hybrid,
        'ratio_ap_cue': min(1.0, (n_scale_ap + var_ap) / 3.0),
        'ratio_ad_cue': min(1.0, (n_scale_ad + var_ad) / 3.0),
        'ratio_bonus_ad_cue': min(1.0, (n_scale_bonus_ad + var_bonus_ad) / 2.0),
        'ratio_hp_cue': min(1.0, n_scale_hp / 3.0),
        'ratio_resist_cue': min(1.0, (n_scale_armor + n_scale_mr) / 3.0),
        'ratio_mana_cue': min(1.0, n_scale_mana / 2.0),
        'ratio_crit_cue': min(1.0, n_crit_kw / 2.0),
        'ratio_as_onhit_cue': min(1.0, (n_onhit + n_as_tag) / 4.0),
        'ratio_pen_shred_cue': min(1.0, n_pen_shred / 2.0),
        'phys_ability_share': phys_ability_share,
        'magic_ability_share': magic_ability_share,
        'true_ability_share': true_ability_share,
        'mixed_damage_kit': mixed_damage_kit,
        'pct_hp_damage_score': min(1.0, pct_hp_abilities / 2.0),
        'dot_burn_score': min(1.0, dot_burn_abilities / 2.0),
        'hard_cc_ability_count': min(1.0, hard_cc_abilities / 3.0),
        'soft_cc_ability_count': min(1.0, soft_cc_abilities / 3.0),
        'ally_heal_score': min(1.0, ally_heal_abilities / 2.0),
        'self_heal_score': min(1.0, self_heal_abilities / 2.0),
        'ally_shield_score': min(1.0, ally_shield_abilities / 2.0),
        'self_shield_score': min(1.0, self_shield_abilities / 2.0),
        'ally_buff_score': min(1.0, ally_buff_abilities / 2.0),
        'min_basic_cd_inv': min_basic_cd_inv,
        'median_basic_cd_inv': median_basic_cd_inv,
        'ult_cd_inv': ult_cd_inv,
        'spell_range_log': spell_range_log,
        'spell_to_aa_range_ratio': spell_to_aa_range_ratio,
        'mana_drain_rate': mana_drain_rate,
        'has_stealth_invis': has_stealth_invis,
        'has_ammo_or_reset': has_ammo_or_reset,
        'is_melee_magic': is_melee_magic,
        'is_ranged_spell_caster': is_ranged_spell_caster,
    }
    vec = np.array([feats[k] for k in CHAMPION_KIT_FEATURE_NAMES], dtype=np.float64)
    return ChampionKitProfile(
        champion_id=cid,
        key=key,
        name=name,
        tags=tags,
        partype=partype,
        vector=vec,
        features=feats,
    )


def extract_champion_kit_features(
    source: Path | str | dict[str, Any] = DEFAULT_DDRAGON_ROOT,
    patch: str | None = None,
) -> dict[int, ChampionKitProfile]:
    if isinstance(source, dict):
        data = source.get('data', source)
    else:
        patch_dir = resolve_ddragon_patch_dir(source, patch=patch)
        data = json.loads((patch_dir / 'championFull.json').read_text(encoding='utf8'))['data']
    profiles: dict[int, ChampionKitProfile] = {}
    for entry in data.values():
        prof = _parse_champion_entry(entry)
        profiles[prof.champion_id] = prof
    return profiles


def _parse_item_description_stats(description: str) -> dict[str, float]:
    parsed: dict[str, float] = {}
    stats_match = re.search(r'<stats>(.*?)</stats>', description, flags=re.IGNORECASE | re.DOTALL)
    block = stats_match.group(1) if stats_match else description[:400]
    for raw_val, pct_sign, raw_label in _STAT_LINE_RE.findall(block):
        val = float(raw_val)
        label = raw_label.strip().lower()
        if 'attack damage' in label:
            parsed['ad'] = max(parsed.get('ad', 0.0), val)
        elif 'ability power' in label:
            parsed['ap'] = max(parsed.get('ap', 0.0), val)
        elif 'attack speed' in label:
            parsed['as_pct'] = max(parsed.get('as_pct', 0.0), val)
        elif 'critical strike chance' in label:
            parsed['crit_pct'] = max(parsed.get('crit_pct', 0.0), val)
        elif 'lethality' in label:
            parsed['lethality'] = max(parsed.get('lethality', 0.0), val)
        elif 'armor penetration' in label:
            parsed['pct_arm_pen'] = max(parsed.get('pct_arm_pen', 0.0), val)
        elif 'magic penetration' in label:
            if pct_sign == '%':
                parsed['pct_magic_pen'] = max(parsed.get('pct_magic_pen', 0.0), val)
            else:
                parsed['flat_magic_pen'] = max(parsed.get('flat_magic_pen', 0.0), val)
        elif 'ability haste' in label:
            parsed['ability_haste'] = max(parsed.get('ability_haste', 0.0), val)
        elif 'magic resist' in label:
            parsed['mr'] = max(parsed.get('mr', 0.0), val)
        elif 'armor' in label and 'penetration' not in label:
            parsed['armor'] = max(parsed.get('armor', 0.0), val)
        elif 'base mana regen' in label:
            parsed['mana_regen_pct'] = max(parsed.get('mana_regen_pct', 0.0), val)
        elif 'mana' in label:
            parsed['mana'] = max(parsed.get('mana', 0.0), val)
        elif 'heal and shield power' in label:
            parsed['heal_shield_power_pct'] = max(parsed.get('heal_shield_power_pct', 0.0), val)
        elif 'life steal' in label:
            parsed['lifesteal_pct'] = max(parsed.get('lifesteal_pct', 0.0), val)
        elif 'omnivamp' in label:
            parsed['omnivamp_pct'] = max(parsed.get('omnivamp_pct', 0.0), val)
        elif 'tenacity' in label:
            parsed['tenacity_pct'] = max(parsed.get('tenacity_pct', 0.0), val)
        elif 'move speed' in label:
            if pct_sign == '%':
                parsed['ms_pct'] = max(parsed.get('ms_pct', 0.0), val)
            else:
                parsed['ms_flat'] = max(parsed.get('ms_flat', 0.0), val)
        elif 'base health regen' in label or 'health regen' in label:
            parsed['hp_regen_pct'] = max(parsed.get('hp_regen_pct', 0.0), val)
        elif 'gold per 10' in label:
            parsed['gold_per_10'] = max(parsed.get('gold_per_10', 0.0), val)
        elif 'health' in label and 'regen' not in label:
            parsed['hp'] = max(parsed.get('hp', 0.0), val)
    return parsed


def _classify_item_tier(entry: dict[str, Any], gold_total: int, build_from: tuple[int, ...], build_into: tuple[int, ...]) -> str:
    tags = {str(t) for t in entry.get('tags') or []}
    if 'Consumable' in tags or 'Trinket' in tags:
        return 'consumable'
    if 'Boots' in tags:
        return 'boot'
    if 'Jungle' in tags or 'Lane' in tags or (gold_total <= 500 and not build_from and not build_into):
        return 'starter'
    if gold_total >= 2000 and (not build_into or len(build_from) >= 2):
        return 'legendary'
    if build_into or gold_total < 2000:
        return 'component'
    return 'legendary'


def _strip_stats_block(description: str) -> str:
    return re.sub(r'<stats>.*?</stats>', ' ', description, flags=re.IGNORECASE | re.DOTALL)


def _compute_item_stat_shares(
    ad: float,
    ap: float,
    as_pct: float,
    crit_pct: float,
    lethality: float,
    pct_arm_pen: float,
    flat_magic_pen: float,
    pct_magic_pen: float,
    hp: float,
    armor: float,
    mr: float,
    ah: float,
    mana: float,
    mana_regen_pct: float,
    hsp_pct: float,
    lifesteal_pct: float,
    omnivamp_pct: float,
    ms_flat: float,
    ms_pct: float,
) -> dict[str, float]:
    """Convert raw item stats into scale-invariant gold-value budget shares in [0, 1]."""
    budgets = {
        'share_ad': 35.0 * ad,
        'share_ap': 20.0 * ap,
        'share_as': 25.0 * as_pct,
        'share_crit': 40.0 * crit_pct,
        'share_leth_armpen': 30.0 * lethality + 35.0 * pct_arm_pen,
        'share_mpen': 31.0 * flat_magic_pen + 35.0 * pct_magic_pen,
        'share_hp': 2.67 * hp,
        'share_resist': 20.0 * armor + 18.0 * mr,
        'share_ah': 50.0 * ah,
        'share_mana_mregen': 1.0 * mana + 5.0 * mana_regen_pct,
        'share_hsp': 50.0 * hsp_pct,
        'share_vamp': 40.0 * lifesteal_pct + 45.0 * omnivamp_pct,
        'share_ms': 12.0 * ms_flat + 40.0 * ms_pct,
    }
    total = sum(budgets.values())
    if total <= 1e-6:
        return {k: 0.0 for k in budgets}
    return {k: v / total for k, v in budgets.items()}


def _parse_item_entry(item_id: int, entry: dict[str, Any]) -> ItemStatProfile:
    name = str(entry.get('name', item_id))
    gold = entry.get('gold') or {}
    gold_total = int(gold.get('total', 0))
    gold_base = int(gold.get('base', 0))
    purchasable = bool(gold.get('purchasable', True))
    build_from = tuple(int(x) for x in entry.get('from') or [] if str(x).isdigit())
    build_into = tuple(int(x) for x in entry.get('into') or [] if str(x).isdigit())
    tier = _classify_item_tier(entry, gold_total, build_from, build_into)
    depth = float(entry.get('depth', 1 if not build_from else 2))

    stats = entry.get('stats') or {}
    desc = str(entry.get('description', ''))
    desc_lc = desc.lower()
    passive_lc = _strip_stats_block(desc).lower()
    passive_clean = _ALLY_RECEIVED_RE.sub('', passive_lc)
    tags = {str(t) for t in entry.get('tags') or []}
    dstats = _parse_item_description_stats(desc)

    ad = max(float(stats.get('FlatPhysicalDamageMod', 0.0)), dstats.get('ad', 0.0))
    ap = max(float(stats.get('FlatMagicDamageMod', 0.0)), dstats.get('ap', 0.0))
    as_pct = max(float(stats.get('PercentAttackSpeedMod', 0.0)) * 100.0, dstats.get('as_pct', 0.0))
    crit_pct = max(float(stats.get('FlatCritChanceMod', 0.0)) * 100.0, dstats.get('crit_pct', 0.0))
    lethality = dstats.get('lethality', 0.0)
    pct_arm_pen = dstats.get('pct_arm_pen', 0.0)
    flat_magic_pen = dstats.get('flat_magic_pen', 0.0)
    pct_magic_pen = dstats.get('pct_magic_pen', 0.0)
    hp = max(float(stats.get('FlatHPPoolMod', 0.0)), dstats.get('hp', 0.0))
    armor = max(float(stats.get('FlatArmorMod', 0.0)), dstats.get('armor', 0.0))
    mr = max(float(stats.get('FlatSpellBlockMod', 0.0)), dstats.get('mr', 0.0))
    ah = dstats.get('ability_haste', 0.0)
    mana = max(float(stats.get('FlatMPPoolMod', 0.0)), dstats.get('mana', 0.0))
    mana_regen_pct = dstats.get('mana_regen_pct', 0.0)
    ms_flat = max(float(stats.get('FlatMovementSpeedMod', 0.0)), dstats.get('ms_flat', 0.0))
    ms_pct = max(float(stats.get('PercentMovementSpeedMod', 0.0)) * 100.0, dstats.get('ms_pct', 0.0))
    lifesteal_pct = max(float(stats.get('PercentLifeStealMod', 0.0)) * 100.0, dstats.get('lifesteal_pct', 0.0))
    omnivamp_pct = dstats.get('omnivamp_pct', 0.0)
    hsp_pct = dstats.get('heal_shield_power_pct', 0.0)
    tenacity_pct = dstats.get('tenacity_pct', 0.0)
    hp_regen_pct = max(float(stats.get('FlatHPRegenMod', 0.0)) * 100.0, dstats.get('hp_regen_pct', 0.0))
    gold_per_10 = dstats.get('gold_per_10', 0.0)

    passive_crit_scaling = 1.0 if (
        'CriticalStrike' in tags
        or 'critical strike' in passive_lc
        or 'critically strike' in passive_lc
    ) else 0.0
    is_sheen = 1.0 if ('spellblade' in desc_lc or 3057 in build_from) else 0.0
    is_tear = 1.0 if ('awe' in desc_lc and mana >= 300) or 3070 in build_from or 'manaflow' in desc_lc else 0.0
    is_onhit = 1.0 if ('OnHit' in tags or 'on-hit' in desc_lc or 'on hit' in desc_lc) else 0.0
    is_crit_mod = 1.0 if (crit_pct > 0 or passive_crit_scaling > 0.0) else 0.0
    is_burn = 1.0 if ('torment' in desc_lc or 'burn' in desc_lc or 'blackfire' in name.lower()) else 0.0
    is_gw = 1.0 if 'grievous wounds' in desc_lc else 0.0
    is_anti_tank = 1.0 if (pct_arm_pen >= 20 or pct_magic_pen >= 25 or 'max health' in desc_lc or 'maximum health' in desc_lc or 'current health' in desc_lc) else 0.0
    is_lifeline = 1.0 if 'lifeline' in desc_lc else 0.0
    is_zhonya = 1.0 if ('stasis' in desc_lc or 'time stop' in desc_lc) else 0.0
    is_immolate = 1.0 if 'immolate' in desc_lc else 0.0
    tier_support_upgrade = 1.0 if (3867 in build_from or ('GoldPer' in tags and bool(build_from))) else 0.0
    is_support_quest = 1.0 if ('GoldPer' in tags or 'quest:' in desc_lc or tier_support_upgrade > 0.0 or 'support' in name.lower()) else 0.0
    is_hydra = 1.0 if ('cleave' in desc_lc or 'hydra' in name.lower() or 3077 in build_from) else 0.0
    is_melee_favored = 1.0 if (is_hydra or ('melee' in desc_lc and 'ranged' in desc_lc and hp >= 250)) else 0.0
    is_energized = 1.0 if 'energized' in desc_lc else 0.0

    # Passive/active semantic flags parsed from non-stats item text and Riot tags.
    has_active = 1.0 if ('Active' in tags or '<active>' in desc_lc) else 0.0
    has_aura = 1.0 if ('Aura' in tags or 'nearby allies' in passive_lc or 'nearby enemies' in passive_lc) else 0.0
    passive_magic_proc = 1.0 if ('<magicdamage>' in passive_lc or 'magic damage' in passive_lc) else 0.0
    passive_phys_proc = 1.0 if ('<physicaldamage>' in passive_lc or 'physical damage' in passive_lc) else 0.0
    passive_true_proc = 1.0 if ('<truedamage>' in passive_lc or 'true damage' in passive_lc) else 0.0
    passive_cc_slow = 1.0 if ('Slow' in tags or '<status>' in passive_lc or bool(_SOFT_CC_RE.search(passive_lc)) or bool(_HARD_CC_RE.search(passive_lc))) else 0.0
    passive_ally_heal_shield = 1.0 if (
        bool(_ALLY_HEAL_RE.search(passive_clean))
        or bool(_ALLY_SHIELD_RE.search(passive_clean))
        or (hsp_pct > 0.0 and 'ally' in passive_clean)
        or ('allied champion' in passive_clean and ('heal' in passive_clean or 'shield' in passive_clean or 'buff' in passive_clean))
    ) else 0.0
    passive_self_heal_shield = 1.0 if (
        passive_ally_heal_shield == 0.0
        and (
            is_lifeline > 0.0
            or bool(_HEAL_ANY_RE.search(passive_lc))
            or bool(_SHIELD_ANY_RE.search(passive_lc))
        )
    ) else 0.0
    passive_mobility_ms = 1.0 if (
        'NonbootsMovement' in tags
        or '<speed>' in passive_lc
        or bool(re.search(r'\bdash(?:es|ing)?\b|\blunge(?:s|ing)?\b|\bmove speed\b', passive_lc))
    ) else 0.0
    passive_defensive_mitigation = 1.0 if (
        is_zhonya > 0.0
        or is_lifeline > 0.0
        or bool(re.search(
            r'\bannul\b|\bspell shield\b|\brevive\b|\bignore pain\b|\bdamage reduction\b|'
            r'\breduce(?:s|d)?[^.]{0,30}damage\b|\bresilience\b|\brock solid\b|\bcleanse\b|\bremove all\b',
            passive_lc,
        ))
    ) else 0.0
    passive_stacking_scaling = 1.0 if (
        is_tear > 0.0
        or bool(re.search(
            r'\bstack(?:s|ing)?\b|\bpermanently\b|\bglory\b|\bmanaflow\b|\beternity\b|\bcolossal consumption\b',
            passive_lc,
        ))
    ) else 0.0
    passive_shred_pen = 1.0 if (
        bool(_PEN_SHRED_RE.search(passive_lc))
        or 'shield reaver' in passive_lc
        or 'below 5% health' in passive_lc
        or 'below 40% health' in passive_lc
        or ('ArmorPenetration' in tags and pct_arm_pen == 0.0 and lethality == 0.0)
        or ('MagicPenetration' in tags and pct_magic_pen == 0.0 and flat_magic_pen == 0.0)
    ) else 0.0
    passive_ability_cast_trigger = 1.0 if (
        is_sheen > 0.0
        or is_burn > 0.0
        or bool(re.search(
            r'\bdamaging abilities\b|\bability damage\b|\busing an ability\b|\bcasting an ability\b|'
            r'\bspell damage\b|\bimmobilizing\b|\bultimate\b',
            passive_lc,
        ))
    ) else 0.0
    passive_attack_trigger = 1.0 if (
        is_onhit > 0.0
        or is_energized > 0.0
        or is_hydra > 0.0
        or bool(re.search(r'\bon-attack\b|\battacks deal\b|\bbasic attacks?\b|\bevery third attack\b|\bnext attack\b', passive_lc))
    ) else 0.0

    # If an item gets passive crit scaling (e.g. Yun Tal Wildarrows), reflect effective crit weight in shares.
    effective_crit_pct = crit_pct if crit_pct > 0.0 else (25.0 if ('CriticalStrike' in tags and 'up to 25%' in passive_lc) else 0.0)
    shares = _compute_item_stat_shares(
        ad, ap, as_pct, effective_crit_pct, lethality, pct_arm_pen, flat_magic_pen, pct_magic_pen,
        hp, armor, mr, ah, mana, mana_regen_pct, hsp_pct, lifesteal_pct, omnivamp_pct, ms_flat, ms_pct,
    )

    direct_lineage = {item_id, *build_from}
    comp_flags = {
        fname: (1.0 if bool(direct_lineage & fids) else 0.0)
        for fname, fids in _COMPONENT_FAMILIES.items()
    }

    feats: dict[str, float] = {
        'gold_total': float(gold_total),
        'gold_base': float(gold_base),
        'tier_starter': 1.0 if tier == 'starter' else 0.0,
        'tier_boot': 1.0 if tier == 'boot' else 0.0,
        'tier_component': 1.0 if tier == 'component' else 0.0,
        'tier_legendary': 1.0 if tier == 'legendary' else 0.0,
        'component_count': float(len(build_from)),
        'tree_depth': depth,
        'ad': ad,
        'ap': ap,
        'as_pct': as_pct,
        'crit_pct': crit_pct,
        'lethality': lethality,
        'pct_arm_pen': pct_arm_pen,
        'flat_magic_pen': flat_magic_pen,
        'pct_magic_pen': pct_magic_pen,
        'hp': hp,
        'armor': armor,
        'mr': mr,
        'ability_haste': ah,
        'mana': mana,
        'mana_regen_pct': mana_regen_pct,
        'ms_flat': ms_flat,
        'ms_pct': ms_pct,
        'lifesteal_pct': lifesteal_pct,
        'omnivamp_pct': omnivamp_pct,
        'heal_shield_power_pct': hsp_pct,
        'tenacity_pct': tenacity_pct,
        'is_sheen_spellblade': is_sheen,
        'is_tear_mana': is_tear,
        'is_onhit': is_onhit,
        'is_crit_modifier': is_crit_mod,
        'is_burn_liandry': is_burn,
        'is_grievous_wounds': is_gw,
        'is_anti_tank_pct_hp': is_anti_tank,
        'is_lifeline_shield': is_lifeline,
        'is_zhonya_stasis': is_zhonya,
        'is_immolate_bami': is_immolate,
        'is_support_quest': is_support_quest,
        'is_melee_favored': is_melee_favored,
        'is_hydra_cleave': is_hydra,
        'is_energized': is_energized,
        'hp_regen_pct': hp_regen_pct,
        'gold_per_10': gold_per_10,
        'tier_consumable': 1.0 if tier == 'consumable' else 0.0,
        'tier_support_upgrade': tier_support_upgrade,
        'is_vision_ward': 1.0 if ('Vision' in tags or 'Trinket' in tags) else 0.0,
        'is_jungle_item': 1.0 if 'Jungle' in tags else 0.0,
        'has_active': has_active,
        'has_aura': has_aura,
        'passive_magic_proc': passive_magic_proc,
        'passive_phys_proc': passive_phys_proc,
        'passive_true_proc': passive_true_proc,
        'passive_cc_slow': passive_cc_slow,
        'passive_ally_heal_shield': passive_ally_heal_shield,
        'passive_self_heal_shield': passive_self_heal_shield,
        'passive_mobility_ms': passive_mobility_ms,
        'passive_defensive_mitigation': passive_defensive_mitigation,
        'passive_stacking_scaling': passive_stacking_scaling,
        'passive_shred_pen': passive_shred_pen,
        'passive_ability_cast_trigger': passive_ability_cast_trigger,
        'passive_attack_trigger': passive_attack_trigger,
        'passive_crit_scaling': passive_crit_scaling,
        **shares,
        'builds_into_count_log': math.log1p(len(build_into)),
        'component_gold_ratio': float(np.clip((gold_total - gold_base) / max(float(gold_total), 1.0), 0.0, 1.0)) if build_from else 0.0,
        **comp_flags,
    }
    for target_key, src_key in _TARGET_SHARE_KEYS:
        feats[target_key] = feats[src_key]

    vec = np.array([feats[k] for k in ITEM_STAT_FEATURE_NAMES], dtype=np.float64)
    return ItemStatProfile(
        item_id=item_id,
        name=name,
        gold_total=gold_total,
        tier=tier,
        build_from=build_from,
        build_into=build_into,
        purchasable=purchasable,
        vector=vec,
        features=feats,
    )


def _is_summoners_rift_store_item(iid: int, entry: dict[str, Any]) -> bool:
    if iid >= 10000:
        return False
    maps = entry.get('maps') or {}
    if maps and not maps.get('11', False):
        return False
    if entry.get('inStore') is False:
        return False
    return not (entry.get('requiredChampion') or entry.get('requiredAlly') or entry.get('specialRecipe'))


def _enrich_item_component_interactions(
    profiles: dict[int, ItemStatProfile],
    graph_profiles: dict[int, ItemStatProfile],
) -> dict[int, ItemStatProfile]:
    """Propagate recursive Data Dragon component ancestry (from) and upgrade targets (into)."""
    if not profiles:
        return profiles

    anc_cache: dict[int, frozenset[int]] = {}
    desc_cache: dict[int, frozenset[int]] = {}

    def transitive_from(iid: int, stack: frozenset[int] = frozenset()) -> frozenset[int]:
        cached = anc_cache.get(iid)
        if cached is not None:
            return cached
        prof = graph_profiles.get(iid)
        if prof is None:
            return frozenset({iid})
        acc = {iid}
        next_stack = stack | {iid}
        for fid in prof.build_from:
            acc.add(fid)
            if fid not in next_stack and fid in graph_profiles:
                acc.update(transitive_from(fid, next_stack))
        res = frozenset(acc)
        anc_cache[iid] = res
        return res

    def transitive_into(iid: int, stack: frozenset[int] = frozenset()) -> frozenset[int]:
        cached = desc_cache.get(iid)
        if cached is not None:
            return cached
        prof = graph_profiles.get(iid)
        if prof is None:
            return frozenset()
        acc: set[int] = set()
        next_stack = stack | {iid}
        for tid in prof.build_into:
            if tid in graph_profiles and tid not in next_stack:
                acc.add(tid)
                acc.update(transitive_into(tid, next_stack))
        res = frozenset(acc)
        desc_cache[iid] = res
        return res

    enriched: dict[int, ItemStatProfile] = {}
    for iid, prof in profiles.items():
        feats = dict(prof.features)
        anc = transitive_from(iid)
        for fname, fids in _COMPONENT_FAMILIES.items():
            if anc & fids:
                feats[fname] = 1.0
        # Propagate iconic component passives transitively to upgrades built from them.
        if 3057 in anc:
            feats['is_sheen_spellblade'] = 1.0
        if 3070 in anc:
            feats['is_tear_mana'] = 1.0
        if 3077 in anc:
            feats['is_hydra_cleave'] = 1.0
            feats['is_melee_favored'] = 1.0

        desc = transitive_into(iid)
        feats['builds_into_count_log'] = math.log1p(len(desc))
        if prof.build_from:
            comp_gold = sum(
                graph_profiles[fid].gold_total for fid in prof.build_from if fid in graph_profiles
            )
            if comp_gold > 0 and prof.gold_total > 0:
                feats['component_gold_ratio'] = float(np.clip(comp_gold / float(prof.gold_total), 0.0, 1.0))

        # For components, aggregate the stat/passive profile of the completed items they build into;
        # for completed items, use their own profile so components and legendaries share one space.
        terminals = [
            graph_profiles[tid]
            for tid in desc
            if graph_profiles[tid].tier in ('legendary', 'boot') or not graph_profiles[tid].build_into
        ]
        if terminals and prof.tier in ('component', 'starter'):
            inv_n = 1.0 / float(len(terminals))
            for target_key, src_key in _TARGET_SHARE_KEYS:
                feats[target_key] = sum(t.features[src_key] for t in terminals) * inv_n
        else:
            for target_key, src_key in _TARGET_SHARE_KEYS:
                feats[target_key] = feats[src_key]

        vec = np.array([feats[k] for k in ITEM_STAT_FEATURE_NAMES], dtype=np.float64)
        enriched[iid] = ItemStatProfile(
            item_id=prof.item_id,
            name=prof.name,
            gold_total=prof.gold_total,
            tier=prof.tier,
            build_from=prof.build_from,
            build_into=prof.build_into,
            purchasable=prof.purchasable,
            vector=vec,
            features=feats,
        )
    return enriched


def extract_item_stat_features(
    source: Path | str | dict[str, Any] = DEFAULT_DDRAGON_ROOT,
    patch: str | None = None,
    summoners_rift_only: bool = True,
) -> dict[int, ItemStatProfile]:
    if isinstance(source, dict):
        data = source.get('data', source)
    else:
        patch_dir = resolve_ddragon_patch_dir(source, patch=patch)
        data = json.loads((patch_dir / 'item.json').read_text(encoding='utf8'))['data']
    profiles: dict[int, ItemStatProfile] = {}
    sr_graph_profiles: dict[int, ItemStatProfile] = {}
    for raw_id, entry in data.items():
        if not str(raw_id).isdigit():
            continue
        iid = int(raw_id)
        is_sr = _is_summoners_rift_store_item(iid, entry)
        if is_sr:
            parsed = _parse_item_entry(iid, entry)
            sr_graph_profiles[iid] = parsed
            profiles[iid] = parsed
        elif not summoners_rift_only:
            parsed = _parse_item_entry(iid, entry)
            profiles[iid] = parsed
            if iid < 10000:
                sr_graph_profiles.setdefault(iid, parsed)
    return _enrich_item_component_interactions(profiles, sr_graph_profiles if sr_graph_profiles else profiles)


def compute_kit_item_compatibility(champ: ChampionKitProfile, item: ItemStatProfile) -> np.ndarray:
    """Explicit bilinear champion-kit x item-stat compatibility features (prevents cold-start inversions)."""
    c = champ.features
    it = item.features

    item_ap = min(1.5, it.get('ap', 0.0) / 80.0)
    item_ad = min(1.5, it.get('ad', 0.0) / 55.0)
    item_as = min(1.5, it.get('as_pct', 0.0) / 35.0)
    item_crit = min(1.5, it.get('crit_pct', 0.0) / 25.0)
    item_leth = min(1.5, it.get('lethality', 0.0) / 15.0)
    item_armpen = min(1.5, it.get('pct_arm_pen', 0.0) / 30.0)
    item_mpen = min(1.5, it.get('flat_magic_pen', 0.0) / 15.0 + it.get('pct_magic_pen', 0.0) / 35.0)
    item_hp = min(1.5, it.get('hp', 0.0) / 400.0)
    item_resist = min(1.5, (it.get('armor', 0.0) + it.get('mr', 0.0)) / 60.0)
    item_ah = min(1.5, it.get('ability_haste', 0.0) / 20.0)
    item_mana = min(1.5, it.get('mana', 0.0) / 500.0)
    item_mregen = min(1.5, it.get('mana_regen_pct', 0.0) / 100.0)
    item_hsp = min(1.5, it.get('heal_shield_power_pct', 0.0) / 10.0)
    item_ls = min(1.5, it.get('lifesteal_pct', 0.0) / 15.0)

    ap_aff = c.get('ap_scaling_score', 0.0)
    ad_aff = c.get('ad_scaling_score', 0.0)
    is_pure_ad_carry = max(0.0, ad_aff - ap_aff)
    is_pure_ap = max(0.0, ap_aff - ad_aff)
    ally_utility = c.get('ally_shield_score', 0.0) + c.get('ally_heal_score', 0.0)
    support_utility = ally_utility if ('ally_shield_score' in c or 'ally_heal_score' in c) else (c.get('has_shield', 0.0) + c.get('has_heal', 0.0))

    values = [
        ap_aff * item_ap,
        ad_aff * item_ad,
        c.get('bonus_ad_scaling_score', 0.0) * item_ad,
        c.get('magic_damage_share', 0.0) * (item_ap + item_mpen),
        c.get('physical_damage_share', 0.0) * (item_ad + item_leth + item_armpen),
        c.get('as_crit_scaling_score', 0.0) * (item_crit + 0.7 * item_as + 0.5 * it.get('is_crit_modifier', 0.0)),
        c.get('has_onhit_synergy', 0.0) * (it.get('is_onhit', 0.0) + 0.7 * item_as),
        c.get('uses_mana', 0.0) * (item_mana + it.get('is_tear_mana', 0.0)),
        (1.0 - c.get('uses_mana', 0.0)) * (item_mana + it.get('is_tear_mana', 0.0) + 0.5 * item_mregen),
        is_pure_ad_carry * (item_ap + item_mpen),
        is_pure_ap * (item_ad + item_crit + 0.7 * item_as),
        (1.0 - c.get('physical_damage_share', 0.0)) * item_leth,
        c.get('is_melee', 0.0) * (c.get('tag_fighter', 0.0) + 0.5 * c.get('tag_tank', 0.0)) * (item_hp + item_ad + it.get('is_hydra_cleave', 0.0) + it.get('is_melee_favored', 0.0)),
        c.get('is_ranged', 0.0) * (it.get('is_hydra_cleave', 0.0) + it.get('is_melee_favored', 0.0)),
        (c.get('tag_tank', 0.0) + 0.5 * c.get('hp_scaling_score', 0.0)) * (item_hp + item_resist + it.get('is_immolate_bami', 0.0)),
        (c.get('tag_support', 0.0) + 0.6 * support_utility) * (item_hsp + item_mregen + 0.4 * item_ah + 0.4 * it.get('passive_ally_heal_shield', 0.0)),
        (c.get('tag_assassin', 0.0) + 0.3 * c.get('has_mobility', 0.0)) * (item_leth + 0.5 * item_ad * (1.0 - c.get('tag_mage', 0.0))),
        (c.get('has_spellblade_synergy', 0.0) + 0.25 * c.get('tag_fighter', 0.0)) * it.get('is_sheen_spellblade', 0.0),
        (c.get('tag_mage', 0.0) + 0.3 * c.get('magic_damage_share', 0.0)) * (item_ah + it.get('is_burn_liandry', 0.0) + it.get('is_zhonya_stasis', 0.0)),
        c.get('primary_marksman', 0.0) * (item_ls + item_crit + item_ad),
        c.get('armor_mr_scaling_score', 0.0) * item_resist,
        c.get('is_hybrid_scaler', 0.0) * (min(item_ap, item_ad) + 0.5 * it.get('is_onhit', 0.0) * (item_ap + item_ad)),
    ]
    return np.array(values, dtype=np.float64)


def kit_compatibility_prior(champ: ChampionKitProfile, item: ItemStatProfile) -> float:
    """Quick domain-grounded prior compatibility score (higher = better kit fit, negative = kit inversion)."""
    phi = compute_kit_item_compatibility(champ, item)
    # Positive weights on synergies, strong negative weights on explicit mismatch penalties.
    weights = np.array([
        1.2,   # ap_scaling_x_item_ap
        1.1,   # ad_scaling_x_item_ad
        0.5,   # bonus_ad_x_item_ad
        0.7,   # magic_share_x_ap_mpen
        0.7,   # phys_share_x_ad_pen
        1.2,   # marksman_crit_x_crit_as
        0.9,   # onhit_x_onhit_as
        0.5,   # uses_mana_x_mana_tear
        -2.5,  # manaless_x_mana_penalty
        -2.8,  # ap_mismatch_penalty
        -2.8,  # ad_crit_mismatch_penalty
        -2.0,  # lethality_mismatch_penalty
        0.9,   # melee_bruiser_compat
        -1.5,  # ranged_hydra_penalty
        1.1,   # tank_compat
        1.2,   # enchanter_compat
        0.9,   # assassin_compat
        1.0,   # sheen_compat
        0.8,   # mage_ah_burn_compat
        0.8,   # adc_lifesteal_compat
        0.8,   # armor_mr_scaler_x_resist
        1.0,   # hybrid_x_hybrid_item
    ], dtype=np.float64)
    return float(np.dot(phi, weights))


def load_kit_catalog(
    ddragon_root: Path | str = DEFAULT_DDRAGON_ROOT,
    patch: str | None = None,
) -> KitCatalog:
    patch_dir = resolve_ddragon_patch_dir(ddragon_root, patch=patch)
    champions = extract_champion_kit_features(patch_dir)
    items = extract_item_stat_features(patch_dir)
    champ_mat = np.stack([c.vector for c in champions.values()], axis=0)
    item_mat = np.stack([it.vector for it in items.values()], axis=0)
    champ_mean = champ_mat.mean(axis=0)
    champ_std = np.where(champ_mat.std(axis=0) > 1e-8, champ_mat.std(axis=0), 1.0)
    item_mean = item_mat.mean(axis=0)
    item_std = np.where(item_mat.std(axis=0) > 1e-8, item_mat.std(axis=0), 1.0)
    by_name = {}
    for cid, prof in champions.items():
        by_name[prof.name.lower()] = cid
        by_name[prof.key.lower()] = cid
    return KitCatalog(
        patch=patch_dir.name,
        champions=champions,
        items=items,
        champion_id_by_name=by_name,
        champion_mean=champ_mean,
        champion_std=champ_std,
        item_mean=item_mean,
        item_std=item_std,
    )
