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
_MOBILITY_KEYWORDS = ('dash', 'blink', 'leap', 'lunge', 'teleport', 'vault', 'tumble', 'ghosted', 'movespeed', 'move speed')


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


def _extract_spell_text(champ: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    passive = champ.get('passive') or {}
    spells = champ.get('spells') or []
    parts = [str(passive.get('description', '')), str(passive.get('name', ''))]
    all_vars: list[dict[str, Any]] = []
    for sp in spells:
        parts.append(str(sp.get('tooltip', '')))
        parts.append(str(sp.get('description', '')))
        for v in sp.get('vars') or []:
            if isinstance(v, dict):
                all_vars.append(v)
    return ' '.join(parts), all_vars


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

    raw_text, spell_vars = _extract_spell_text(entry)
    text_lc = raw_text.lower()

    # Count XML scaling & damage tags plus legacy vars links.
    n_phys_tag = len(re.findall(r'<physicaldamage>', text_lc))
    n_mag_tag = len(re.findall(r'<magicdamage>', text_lc))
    n_true_tag = len(re.findall(r'<truedamage>', text_lc))
    n_scale_ap = len(re.findall(r'<scaleap>|\bability power\b', text_lc))
    n_scale_ad = len(re.findall(r'<scalead>|\battack damage\b', text_lc))
    n_scale_bonus_ad = len(re.findall(r'bonus attack damage|bonus ad', text_lc))
    n_scale_hp = len(re.findall(r'<scalehealth>|\bmax(?:imum)? health\b|\bbonus health\b', text_lc))
    n_scale_armor = len(re.findall(r'<scalearmor>|\bbonus armor\b', text_lc))
    n_scale_mr = len(re.findall(r'<scalemr>|\bmagic resist\b', text_lc))
    n_scale_mana = len(re.findall(r'<scalemana>|\bmaximum mana\b|\bmax mana\b', text_lc))
    n_onhit = len(re.findall(r'<onhit>|on-hit|on hit', text_lc))
    n_as_tag = len(re.findall(r'<attackspeed>|attack speed', text_lc))
    n_crit_kw = len(re.findall(r'critical strike|critically strike|crit chance', text_lc))
    n_heal = len(re.findall(r'<healing>|\bheal(?:s|ing)?\b', text_lc))
    n_shield = len(re.findall(r'<shield>|\bshield(?:s|ing)?\b', text_lc))
    n_status = len(re.findall(r'<status>', text_lc))

    var_ap = sum(1 for v in spell_vars if str(v.get('link', '')).lower() == 'spelldamage')
    var_ad = sum(1 for v in spell_vars if 'attackdamage' in str(v.get('link', '')).lower())
    var_bonus_ad = sum(1 for v in spell_vars if 'bonusattackdamage' in str(v.get('link', '')).lower())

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

    is_sheen = 1.0 if ('spellblade' in desc_lc or 3057 in build_from) else 0.0
    is_tear = 1.0 if ('awe' in desc_lc and mana >= 300) or 3070 in build_from or 'manaflow' in desc_lc else 0.0
    is_onhit = 1.0 if ('OnHit' in tags or 'on-hit' in desc_lc or 'on hit' in desc_lc) else 0.0
    is_crit_mod = 1.0 if (crit_pct > 0 or 'critical strike damage' in desc_lc) else 0.0
    is_burn = 1.0 if ('torment' in desc_lc or 'burn' in desc_lc or 'blackfire' in name.lower()) else 0.0
    is_gw = 1.0 if 'grievous wounds' in desc_lc else 0.0
    is_anti_tank = 1.0 if (pct_arm_pen >= 20 or pct_magic_pen >= 25 or 'max health' in desc_lc or 'maximum health' in desc_lc) else 0.0
    is_lifeline = 1.0 if 'lifeline' in desc_lc else 0.0
    is_zhonya = 1.0 if ('stasis' in desc_lc or 'time stop' in desc_lc) else 0.0
    is_immolate = 1.0 if 'immolate' in desc_lc else 0.0
    is_support_quest = 1.0 if ('GoldPer' in tags or 'quest:' in desc_lc or 'support' in name.lower()) else 0.0
    is_hydra = 1.0 if ('cleave' in desc_lc or 'hydra' in name.lower() or 3077 in build_from) else 0.0
    is_melee_favored = 1.0 if (is_hydra or 'melee' in desc_lc and 'ranged' in desc_lc and hp >= 250) else 0.0
    is_energized = 1.0 if 'energized' in desc_lc else 0.0

    feats = {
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
    }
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
    for raw_id, entry in data.items():
        if not str(raw_id).isdigit():
            continue
        iid = int(raw_id)
        if summoners_rift_only:
            if iid >= 10000:
                continue
            maps = entry.get('maps') or {}
            if maps and not maps.get('11', False):
                continue
            if entry.get('inStore') is False:
                continue
            if entry.get('requiredChampion') or entry.get('requiredAlly') or entry.get('specialRecipe'):
                continue
        profiles[iid] = _parse_item_entry(iid, entry)
    return profiles


def compute_kit_item_compatibility(champ: ChampionKitProfile, item: ItemStatProfile) -> np.ndarray:
    """Explicit bilinear champion-kit x item-stat compatibility features (prevents cold-start inversions)."""
    c = champ.features
    it = item.features

    item_ap = min(1.5, it['ap'] / 80.0)
    item_ad = min(1.5, it['ad'] / 55.0)
    item_as = min(1.5, it['as_pct'] / 35.0)
    item_crit = min(1.5, it['crit_pct'] / 25.0)
    item_leth = min(1.5, it['lethality'] / 15.0)
    item_armpen = min(1.5, it['pct_arm_pen'] / 30.0)
    item_mpen = min(1.5, it['flat_magic_pen'] / 15.0 + it['pct_magic_pen'] / 35.0)
    item_hp = min(1.5, it['hp'] / 400.0)
    item_resist = min(1.5, (it['armor'] + it['mr']) / 60.0)
    item_ah = min(1.5, it['ability_haste'] / 20.0)
    item_mana = min(1.5, it['mana'] / 500.0)
    item_mregen = min(1.5, it['mana_regen_pct'] / 100.0)
    item_hsp = min(1.5, it['heal_shield_power_pct'] / 10.0)
    item_ls = min(1.5, it['lifesteal_pct'] / 15.0)

    ap_aff = c['ap_scaling_score']
    ad_aff = c['ad_scaling_score']
    is_pure_ad_carry = max(0.0, ad_aff - ap_aff)
    is_pure_ap = max(0.0, ap_aff - ad_aff)

    values = [
        ap_aff * item_ap,
        ad_aff * item_ad,
        c['bonus_ad_scaling_score'] * item_ad,
        c['magic_damage_share'] * (item_ap + item_mpen),
        c['physical_damage_share'] * (item_ad + item_leth + item_armpen),
        c['as_crit_scaling_score'] * (item_crit + 0.7 * item_as + 0.5 * it['is_crit_modifier']),
        c['has_onhit_synergy'] * (it['is_onhit'] + 0.7 * item_as),
        c['uses_mana'] * (item_mana + it['is_tear_mana']),
        (1.0 - c['uses_mana']) * (item_mana + it['is_tear_mana'] + 0.5 * item_mregen),
        is_pure_ad_carry * (item_ap + item_mpen),
        is_pure_ap * (item_ad + item_crit + 0.7 * item_as),
        (1.0 - c['physical_damage_share']) * item_leth,
        c['is_melee'] * (c['tag_fighter'] + 0.5 * c['tag_tank']) * (item_hp + item_ad + it['is_hydra_cleave'] + it['is_melee_favored']),
        c['is_ranged'] * (it['is_hydra_cleave'] + it['is_melee_favored']),
        (c['tag_tank'] + 0.5 * c['hp_scaling_score']) * (item_hp + item_resist + it['is_immolate_bami']),
        (c['tag_support'] + 0.6 * (c['has_shield'] + c['has_heal'])) * (item_hsp + item_mregen + 0.4 * item_ah),
        (c['tag_assassin'] + 0.3 * c['has_mobility']) * (item_leth + 0.5 * item_ad * (1.0 - c['tag_mage'])),
        (c['has_spellblade_synergy'] + 0.25 * c['tag_fighter']) * it['is_sheen_spellblade'],
        (c['tag_mage'] + 0.3 * c['magic_damage_share']) * (item_ah + it['is_burn_liandry'] + it['is_zhonya_stasis']),
        c['primary_marksman'] * (item_ls + item_crit + item_ad),
        c['armor_mr_scaling_score'] * item_resist,
        c['is_hybrid_scaler'] * (min(item_ap, item_ad) + 0.5 * it['is_onhit'] * (item_ap + item_ad)),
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
