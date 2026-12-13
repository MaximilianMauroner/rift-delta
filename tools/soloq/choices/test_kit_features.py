"""Unit tests for extended Data Dragon kit features, item passives/components, and checkpoint compatibility."""
from __future__ import annotations

import os
import pickle
import unittest
from pathlib import Path

import numpy as np

from tools.soloq.choices.kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    COMPATIBILITY_FEATURE_NAMES,
    DEFAULT_DDRAGON_ROOT,
    ITEM_STAT_FEATURE_NAMES,
    ChampionKitProfile,
    ItemStatProfile,
    KitCatalog,
    compute_kit_item_compatibility,
    extract_champion_kit_features,
    extract_item_stat_features,
    kit_compatibility_prior,
    load_kit_catalog,
)

LEGACY_CHAMPION_FEATURE_COUNT = 58
LEGACY_ITEM_FEATURE_COUNT = 42
LEGACY_COMPAT_FEATURE_COUNT = 22


class ExtendedKitFeaturesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.ddragon = Path(os.environ.get('DDRAGON', DEFAULT_DDRAGON_ROOT))
        cls.catalog = load_kit_catalog(cls.ddragon, '16.23')

    def test_feature_schema_prefixes_and_compat_length_preserved(self) -> None:
        self.assertGreater(len(CHAMPION_KIT_FEATURE_NAMES), LEGACY_CHAMPION_FEATURE_COUNT)
        self.assertGreater(len(ITEM_STAT_FEATURE_NAMES), LEGACY_ITEM_FEATURE_COUNT)
        self.assertEqual(len(COMPATIBILITY_FEATURE_NAMES), LEGACY_COMPAT_FEATURE_COUNT)
        self.assertEqual(CHAMPION_KIT_FEATURE_NAMES[0], 'hp_base')
        self.assertEqual(CHAMPION_KIT_FEATURE_NAMES[57], 'is_hybrid_scaler')
        self.assertEqual(ITEM_STAT_FEATURE_NAMES[0], 'gold_total')
        self.assertEqual(ITEM_STAT_FEATURE_NAMES[41], 'is_energized')
        self.assertEqual(COMPATIBILITY_FEATURE_NAMES[8], 'manaless_x_mana_penalty')

        for patch in ('16.20', '16.21', '16.22', '16.23', '16.24'):
            cat = load_kit_catalog(self.ddragon, patch)
            self.assertGreaterEqual(len(cat.champions), 165)
            self.assertGreaterEqual(len(cat.items), 150)
            self.assertEqual(cat.champion_mean.shape, (len(CHAMPION_KIT_FEATURE_NAMES),))
            self.assertEqual(cat.item_mean.shape, (len(ITEM_STAT_FEATURE_NAMES),))
            self.assertTrue(np.isfinite(cat.champion_mean).all())
            self.assertTrue(np.isfinite(cat.champion_std).all())
            self.assertTrue(np.isfinite(cat.item_mean).all())
            self.assertTrue(np.isfinite(cat.item_std).all())

    def test_champion_ratios_damage_types_cc_healing_and_shielding(self) -> None:
        cat = self.catalog
        by_name = cat.champion_id_by_name

        darius = cat.champions[by_name['darius']].features
        varus = cat.champions[by_name['varus']].features
        kogmaw = cat.champions[by_name['kogmaw']].features
        mordekaiser = cat.champions[by_name['mordekaiser']].features
        rumble = cat.champions[by_name['rumble']].features
        soraka = cat.champions[by_name['soraka']].features
        lulu = cat.champions[by_name['lulu']].features
        lucian = cat.champions[by_name['lucian']].features
        leona = cat.champions[by_name['leona']].features
        jinx = cat.champions[by_name['jinx']].features
        ryze = cat.champions[by_name['ryze']].features
        zed = cat.champions[by_name['zed']].features

        # Ability ratios, penetration/shred, and on-hit/%HP damage cues.
        self.assertGreater(darius['ratio_ad_cue'], 0.0)
        self.assertGreater(darius['ratio_pen_shred_cue'], 0.0)
        self.assertGreater(darius['true_ability_share'], 0.0)
        self.assertGreater(varus['ratio_as_onhit_cue'], 0.0)
        self.assertGreater(varus['pct_hp_damage_score'], 0.0)
        self.assertGreater(varus['mixed_damage_kit'], 0.0)
        self.assertGreater(kogmaw['ratio_as_onhit_cue'], 0.0)
        self.assertGreater(kogmaw['ratio_pen_shred_cue'], 0.0)

        # Melee magic damage separation (AP bruisers vs AD fighters/assassins).
        self.assertEqual(mordekaiser['is_melee_magic'], 1.0)
        self.assertEqual(rumble['is_melee_magic'], 1.0)
        self.assertEqual(darius['is_melee_magic'], 0.0)
        self.assertEqual(zed['is_melee_magic'], 0.0)
        self.assertGreater(rumble['dot_burn_score'], 0.0)

        # Hard CC vs soft CC separation.
        self.assertGreater(leona['hard_cc_ability_count'], jinx['hard_cc_ability_count'])
        self.assertGreater(leona['hard_cc_ability_count'], zed['hard_cc_ability_count'])

        # Ally vs self healing and shielding separation (with received-from-ally guard).
        self.assertGreater(soraka['ally_heal_score'], 0.0)
        self.assertGreater(lulu['ally_shield_score'], 0.0)
        self.assertGreater(darius['self_heal_score'], 0.0)
        self.assertEqual(darius['ally_heal_score'], 0.0)
        self.assertGreater(mordekaiser['self_shield_score'], 0.0)
        self.assertEqual(mordekaiser['ally_shield_score'], 0.0)
        self.assertEqual(lucian['ally_heal_score'], 0.0)
        self.assertEqual(lucian['ally_shield_score'], 0.0)

        # Cadence & mana drain.
        self.assertGreater(ryze['mana_drain_rate'], 0.0)
        self.assertEqual(zed['mana_drain_rate'], 0.0)
        self.assertGreater(ryze['min_basic_cd_inv'], leona['min_basic_cd_inv'])

    def test_item_passives_stat_shares_and_component_interactions(self) -> None:
        cat = self.catalog
        items = cat.items

        # Passive crit scaling on Yun Tal Wildarrows (3032).
        yuntal = items[3032].features
        self.assertEqual(yuntal['passive_crit_scaling'], 1.0)
        self.assertEqual(yuntal['is_crit_modifier'], 1.0)
        self.assertGreater(yuntal['share_crit'], 0.0)
        self.assertEqual(yuntal['comp_crit_zeal'], 1.0)

        # On-hit + passive pen/shred + Recurve Bow ancestry on Terminus (3302).
        terminus = items[3302].features
        self.assertEqual(terminus['is_onhit'], 1.0)
        self.assertEqual(terminus['passive_magic_proc'], 1.0)
        self.assertEqual(terminus['passive_shred_pen'], 1.0)
        self.assertEqual(terminus['comp_recurve_onhit'], 1.0)

        # Active aura ally shield on Locket of the Iron Solari (3190).
        locket = items[3190].features
        self.assertEqual(locket['has_active'], 1.0)
        self.assertEqual(locket['has_aura'], 1.0)
        self.assertEqual(locket['passive_ally_heal_shield'], 1.0)

        # Support quest upgrade & magic proc on Zaz'Zak's Realmspike (3871).
        zazzak = items[3871].features
        self.assertEqual(zazzak['tier_support_upgrade'], 1.0)
        self.assertEqual(zazzak['is_support_quest'], 1.0)
        self.assertEqual(zazzak['passive_magic_proc'], 1.0)
        self.assertGreater(zazzak['gold_per_10'], 0.0)

        # Consumable vision ward (Control Ward 2055).
        ward = items[2055].features
        self.assertEqual(ward['tier_consumable'], 1.0)
        self.assertEqual(ward['is_vision_ward'], 1.0)
        self.assertEqual(ward['has_active'], 1.0)

        # Multi-component ancestry on Trinity Force (3078) and Liandry's Torment (6653).
        trinity = items[3078].features
        self.assertEqual(trinity['comp_sheen'], 1.0)
        self.assertEqual(trinity['comp_bruiser_hp_ad'], 1.0)
        self.assertEqual(trinity['comp_recurve_onhit'], 1.0)
        self.assertEqual(trinity['passive_phys_proc'], 1.0)
        self.assertGreater(trinity['component_gold_ratio'], 0.5)

        liandry = items[6653].features
        self.assertEqual(liandry['comp_ap_burn_hp'], 1.0)
        self.assertEqual(liandry['is_burn_liandry'], 1.0)
        self.assertEqual(liandry['passive_magic_proc'], 1.0)

        # Component -> legendary upgrade target propagation (`into` graph).
        slingshot = items[3144].features  # Scout's Slingshot -> crit/AS ADC legendaries
        self.assertGreater(slingshot['builds_into_count_log'], 0.0)
        self.assertGreater(slingshot['target_share_crit'], 0.0)
        self.assertGreater(slingshot['target_share_as'], 0.0)

        steel_sigil = items[2019].features  # Steel Sigil -> Death's Dance / GA
        self.assertGreater(steel_sigil['target_share_ad'], 0.0)
        self.assertGreater(steel_sigil['target_share_resist'], 0.0)

        forbidden_idol = items[3114].features
        self.assertEqual(forbidden_idol['comp_enchanter_support'], 1.0)
        self.assertGreater(forbidden_idol['target_share_hsp'], 0.0)

        # Non-SR lookup preserves consistent feature vector length.
        all_items = extract_item_stat_features(self.ddragon, patch='16.23', summoners_rift_only=False)
        self.assertIn(3042, all_items)
        self.assertEqual(all_items[3042].vector.shape, (len(ITEM_STAT_FEATURE_NAMES),))
        self.assertEqual(all_items[3042].features['is_tear_mana'], 1.0)

    def test_checkpoint_backwards_compatibility_with_legacy_pickled_profiles(self) -> None:
        cat = self.catalog
        legacy_champ_keys = CHAMPION_KIT_FEATURE_NAMES[:LEGACY_CHAMPION_FEATURE_COUNT]
        legacy_item_keys = ITEM_STAT_FEATURE_NAMES[:LEGACY_ITEM_FEATURE_COUNT]

        old_champs: dict[int, ChampionKitProfile] = {}
        for name in ('jinx', 'ahri', 'garen'):
            cid = cat.champion_id_by_name[name]
            prof = cat.champions[cid]
            old_feats = {k: prof.features[k] for k in legacy_champ_keys}
            old_vec = np.array([old_feats[k] for k in legacy_champ_keys], dtype=np.float64)
            old_champs[cid] = ChampionKitProfile(
                champion_id=prof.champion_id,
                key=prof.key,
                name=prof.name,
                tags=prof.tags,
                partype=prof.partype,
                vector=old_vec,
                features=old_feats,
            )

        old_items: dict[int, ItemStatProfile] = {}
        for iid in (3031, 3089, 3004):
            prof = cat.items[iid]
            old_feats = {k: prof.features[k] for k in legacy_item_keys}
            old_vec = np.array([old_feats[k] for k in legacy_item_keys], dtype=np.float64)
            old_items[iid] = ItemStatProfile(
                item_id=prof.item_id,
                name=prof.name,
                gold_total=prof.gold_total,
                tier=prof.tier,
                build_from=prof.build_from,
                build_into=prof.build_into,
                purchasable=prof.purchasable,
                vector=old_vec,
                features=old_feats,
            )

        legacy_catalog = KitCatalog(
            patch='16.23.1',
            champions=old_champs,
            items=old_items,
            champion_id_by_name={p.key.lower(): cid for cid, p in old_champs.items()},
            champion_mean=np.zeros(LEGACY_CHAMPION_FEATURE_COUNT, dtype=np.float64),
            champion_std=np.ones(LEGACY_CHAMPION_FEATURE_COUNT, dtype=np.float64),
            item_mean=np.zeros(LEGACY_ITEM_FEATURE_COUNT, dtype=np.float64),
            item_std=np.ones(LEGACY_ITEM_FEATURE_COUNT, dtype=np.float64),
        )
        restored: KitCatalog = pickle.loads(pickle.dumps(legacy_catalog))

        jinx_id = restored.champion_id_by_name['jinx']
        ahri_id = restored.champion_id_by_name['ahri']
        garen_id = restored.champion_id_by_name['garen']

        self.assertEqual(
            restored.champion_vector_std(jinx_id).shape,
            (LEGACY_CHAMPION_FEATURE_COUNT,),
        )
        self.assertEqual(
            restored.item_vector_std(3031).shape,
            (LEGACY_ITEM_FEATURE_COUNT,),
        )

        compat = compute_kit_item_compatibility(
            restored.champions[garen_id], restored.items[3004]
        )
        self.assertEqual(compat.shape, (LEGACY_COMPAT_FEATURE_COUNT,))
        self.assertTrue(np.isfinite(compat).all())
        self.assertGreater(compat[8], 0.5)

        self.assertGreater(
            kit_compatibility_prior(restored.champions[jinx_id], restored.items[3031]),
            kit_compatibility_prior(restored.champions[jinx_id], restored.items[3089]),
        )
        self.assertGreater(
            kit_compatibility_prior(restored.champions[ahri_id], restored.items[3089]),
            kit_compatibility_prior(restored.champions[ahri_id], restored.items[3031]),
        )

    def test_extract_champion_kit_features_accepts_minimal_dict_source(self) -> None:
        minimal = {
            'data': {
                'TestChamp': {
                    'key': '999',
                    'id': 'TestChamp',
                    'name': 'TestChamp',
                    'tags': ['Mage'],
                    'partype': 'Mana',
                    'stats': {'attackrange': 550},
                    'info': {'attack': 2, 'magic': 9, 'defense': 3},
                    'passive': {'name': 'P', 'description': 'Deals magic damage over 3 seconds.'},
                    'spells': [
                        {
                            'name': 'Q',
                            'tooltip': 'Deals <magicDamage>damage</magicDamage> and <status>Stuns</status>.',
                            'description': '',
                            'cooldown': [6, 5, 4],
                            'cost': [50, 55, 60],
                            'range': [900],
                            'leveltip': {'label': ['Total AP Ratio', 'Stun Duration']},
                        }
                    ],
                }
            }
        }
        profs = extract_champion_kit_features(minimal)
        self.assertIn(999, profs)
        prof = profs[999]
        self.assertEqual(prof.vector.shape, (len(CHAMPION_KIT_FEATURE_NAMES),))
        self.assertTrue(np.isfinite(prof.vector).all())
        self.assertGreater(prof.features['ratio_ap_cue'], 0.0)
        self.assertGreater(prof.features['hard_cc_ability_count'], 0.0)
        self.assertGreater(prof.features['dot_burn_score'], 0.0)


if __name__ == '__main__':
    unittest.main()
