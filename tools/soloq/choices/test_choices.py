"""Unit tests for greenfield Coach Choice Transfer (C1), Hierarchical DR Engine (C3), and Build Paths."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from choices.build_paths import (
    BuildPathObservation,
    compare_build_paths,
    first_differing_slot,
)
from choices.choice_engine import (
    ChoiceContext,
    ChoiceDecisionRecord,
    HierarchicalChoiceEngine,
    evaluate_hidden_champion_transfer,
    run_lead_bias_diagnostic,
    run_random_item_placebo,
)
from choices.entity_encoder import JointKitEntityEncoder
from choices.kit_features import (
    DEFAULT_DDRAGON_ROOT,
    compute_kit_item_compatibility,
    kit_compatibility_prior,
    load_kit_catalog,
)


class ChoicesUnitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = load_kit_catalog(DEFAULT_DDRAGON_ROOT)

    def test_kit_features_parse_all_champions_and_prevent_marksman_inversions(self):
        cat = self.catalog
        self.assertGreaterEqual(len(cat.champions), 160)
        self.assertGreaterEqual(len(cat.items), 150)

        # Verify Yunara, Kai'Sa, Ezreal are never inverted into AP mages while Ahri is pure AP.
        yunara = cat.champions[cat.champion_id_by_name['yunara']]
        kaisa = cat.champions[cat.champion_id_by_name['kaisa']]
        ezreal = cat.champions[cat.champion_id_by_name['ezreal']]
        ahri = cat.champions[cat.champion_id_by_name['ahri']]
        garen = cat.champions[cat.champion_id_by_name['garen']]

        ie = cat.items[3031]       # Infinity Edge (AD + Crit)
        rabadon = cat.items[3089]  # Rabadon's Deathcap (pure AP)
        manamune = cat.items[3004] # Manamune (AD + Mana)

        for adc in (yunara, kaisa, ezreal):
            self.assertGreater(
                kit_compatibility_prior(adc, ie),
                kit_compatibility_prior(adc, rabadon),
                f'{adc.name} must strongly prefer AD/Crit over pure AP Rabadon',
            )
        self.assertGreater(
            kit_compatibility_prior(ahri, rabadon),
            kit_compatibility_prior(ahri, ie),
            'Ahri must strongly prefer AP Rabadon over Infinity Edge',
        )
        # Manaless Garen should incur an explicit mana penalty on Manamune.
        garen_manamune = compute_kit_item_compatibility(garen, manamune)
        self.assertGreater(garen_manamune[8], 0.5)  # manaless_x_mana_penalty > 0

    def test_c1_encoder_cold_start_transfer_and_analogs(self):
        cat = self.catalog
        rng = np.random.default_rng(7)
        # Train on a set of ADCs + Mages + Tanks, hiding Yunara (804), Kai'Sa (145), and Ezreal (81).
        adcs = ['jinx', 'caitlyn', 'ashe', 'xayah', 'sivir', 'tristana', 'lucian', 'vayne']
        mages = ['ahri', 'lux', 'syndra', 'orianna', 'viktor', 'hwei', 'xerath', 'veigar']
        tanks = ['ornn', 'sion', 'malphite', 'maokai', 'shen', 'ksante']

        adc_items = [3031, 3036, 3094, 3046, 3072]   # IE, LDR, RFC, PD, BT
        mage_items = [3089, 3157, 3135, 3118, 2503]  # Rabadon, Zhonya, Void, Malignance, Blackfire
        tank_items = [3068, 3075, 3143, 3084, 3065]  # Sunfire, Thornmail, Randuin, Heartsteel, Spirit Visage
        adc_items = [i for i in adc_items if i in cat.items]
        mage_items = [i for i in mage_items if i in cat.items]
        tank_items = [i for i in tank_items if i in cat.items]
        pool = adc_items + mage_items + tank_items

        records = []
        for group, role, items in ((adcs, 'BOTTOM', adc_items), (mages, 'MIDDLE', mage_items), (tanks, 'TOP', tank_items)):
            for cname in group:
                cid = cat.champion_id_by_name[cname]
                for _ in range(90):
                    iid = int(rng.choice(items))
                    z0 = float(rng.normal(0.0, 0.7))
                    # Plant small positive logit delta for kit-matched items.
                    p_win = 1.0 / (1.0 + np.exp(-(z0 + 0.12)))
                    records.append({
                        'champion_id': cid,
                        'role': role,
                        'option_id': iid,
                        'win': int(rng.random() < p_win),
                        'z0': z0,
                    })

        enc = JointKitEntityEncoder(embed_dim=12, champ_id_dropout=0.25, seed=7)
        summary = enc.fit(records, cat, candidate_item_ids=pool, epochs=40, batch_size=128)
        self.assertGreater(summary.n_samples, 1000)

        # Check hidden champions (never seen in training!).
        for hidden_name in ('yunara', 'kaisa', 'ezreal'):
            cid = cat.champion_id_by_name[hidden_name]
            self.assertNotIn(cid, enc.seen_champ_ids)
            probs = enc.predict_choice_probs(cid, 'BOTTOM', item_ids=pool, cold_start=True)
            top3 = sorted(probs.items(), key=lambda kv: -kv[1])[:3]
            for iid, _ in top3:
                self.assertIn(iid, adc_items, f'Cold-start {hidden_name} picked non-ADC item {cat.items[iid].name}')
            analogs = enc.find_analog_champions(cid, top_k=3)
            self.assertEqual(len(analogs), 3)
            self.assertTrue(all('Marksman' in a['tags'] for a in analogs), f'Analogs for {hidden_name}: {analogs}')

    def test_c3_engine_recovers_planted_effect_absorbs_lead_bias_and_passes_placebo(self):
        cat = self.catalog
        rng = np.random.default_rng(42)
        adcs = ['jinx', 'caitlyn', 'ashe', 'xayah', 'sivir', 'yunara']
        mages = ['ahri', 'lux', 'syndra', 'orianna']
        ie, ldr, rabadon, malignance = 3031, 3036, 3089, 3118
        pool = [ie, ldr, rabadon, malignance]

        records: list[ChoiceDecisionRecord] = []
        # Plant a strong lead-bias confounder: buyers of IE are ahead (z0 > 0), buyers of LDR are even,
        # while true item effect of LDR vs IE is +0.25 logit (~+6pp) against tanky enemies!
        for idx in range(1800):
            is_adc = idx < 1200
            cname = adcs[idx % len(adcs)] if is_adc else mages[idx % len(mages)]
            cid = cat.champion_id_by_name[cname]
            role = 'BOTTOM' if is_adc else 'MIDDLE'
            gold_diff = float(rng.normal(0.0, 2200.0))
            true_z0 = 0.00055 * gold_diff
            enemy_tank = float(rng.uniform(0.05, 0.85))
            ahead_tank = float(rng.uniform(0.0, 1.0)) if enemy_tank > 0.5 else 0.0
            ctx = ChoiceContext(
                enemy_physical_share=0.55,
                enemy_magic_share=0.45,
                enemy_tank_score=enemy_tank,
                ahead_enemy_tank=ahead_tank,
            )
            if is_adc:
                # Confounded choice: ahead players buy IE more often!
                p_ie = 1.0 / (1.0 + np.exp(-(0.5 + 0.9 * true_z0)))
                opt = ie if rng.random() < p_ie else ldr
                true_item_logit = (0.30 + 0.45 * (enemy_tank - 0.25) + 0.35 * ahead_tank) if opt == ldr else 0.0
            else:
                opt = malignance if rng.random() < 0.6 else rabadon
                true_item_logit = 0.20 if opt == rabadon else 0.0

            p_win = 1.0 / (1.0 + np.exp(-(true_z0 + true_item_logit)))
            records.append(ChoiceDecisionRecord(
                match_id=f'M_{idx}',
                player_id=f'P_{idx % 400}',
                champion_id=cid,
                role=role,
                slot=2,
                option_id=opt,
                win=int(rng.random() < p_win),
                state_covariates={'team_gold_diff': gold_diff, 'purchase_minute': 18.0 - 0.001 * gold_diff},
                context=ctx,
            ))

        engine = HierarchicalChoiceEngine(seed=42)
        engine.fit(records, cat, encoder_epochs=25, candidate_item_ids=pool)

        # Recommend for Yunara vs tanky enemy comp with fed tank -> LDR should be Model Best with positive adjustedPp!
        yunara_id = cat.champion_id_by_name['yunara']
        rec_tank = engine.recommend(
            yunara_id,
            'BOTTOM',
            slot=2,
            context=ChoiceContext(enemy_tank_score=0.80, ahead_enemy_tank=0.90),
            candidate_item_ids=[ie, ldr],
        )
        self.assertIsNotNone(rec_tank['mostPlayed'])
        self.assertIsNotNone(rec_tank['modelBest'])
        self.assertEqual(rec_tank['modelBest']['optionId'], ldr)
        self.assertGreater(rec_tank['modelBest']['adjustedPp'], 0.0)
        self.assertIn(rec_tank['modelBest']['confidenceTier'], ('Strong', 'Lean'))
        # Dynamic context shift: LDR should gain extra value vs tanky/fed-tank comp compared to squishy comp.
        rec_squishy = engine.recommend(
            yunara_id,
            'BOTTOM',
            slot=2,
            context=ChoiceContext(enemy_tank_score=0.05, ahead_enemy_tank=0.0),
            candidate_item_ids=[ie, ldr],
        )
        ldr_tank = next(o for o in rec_tank['options'] if o['optionId'] == ldr)
        ldr_squishy = next(o for o in rec_squishy['options'] if o['optionId'] == ldr)
        self.assertGreater(ldr_tank['adjustedPp'], ldr_squishy['adjustedPp'])

        # Lead-bias diagnostic must pass (z0 absorbed the gold_diff lead bias!).
        lead_diag = run_lead_bias_diagnostic(engine, records)
        self.assertTrue(lead_diag['passed'], f'Lead-bias diagnostic failed: {lead_diag}')

        # Random-item placebo must pass (zero-centered!).
        placebo = run_random_item_placebo(records, cat, seed=23, encoder_epochs=10)
        self.assertTrue(placebo['passed'], f'Random-item placebo failed: {placebo}')

    def test_hidden_champion_transfer_beats_zero_and_option_only_with_zero_inversions(self):
        cat = self.catalog
        rng = np.random.default_rng(101)
        adcs = ['jinx', 'caitlyn', 'ashe', 'xayah', 'sivir', 'tristana', 'lucian', 'vayne', 'yunara', 'kaisa', 'ezreal']
        mages = ['ahri', 'lux', 'syndra', 'orianna', 'viktor', 'hwei', 'xerath', 'veigar', 'annie', 'lissandra']
        tanks = ['ornn', 'sion', 'malphite', 'maokai', 'shen', 'ksante', 'sejuani', 'amumu']

        ie, ldr = 3031, 3036
        rabadon, malignance = 3089, 3118
        sunfire, randuin = 3068, 3143
        pool = [ie, ldr, rabadon, malignance, sunfire, randuin]

        # Shared item pool with kit-dependent item win-rate effects:
        # Option-only averages across all champions to ~0, whereas kit-grounded transfer
        # predicts positive delta for kit-matched items and negative delta for off-kit items!
        records: list[ChoiceDecisionRecord] = []
        idx = 0
        for group, role, good_items, off_items in (
            (adcs, 'BOTTOM', (ie, ldr), (rabadon, sunfire)),
            (mages, 'MIDDLE', (rabadon, malignance), (ie, randuin)),
            (tanks, 'TOP', (sunfire, randuin), (ie, rabadon)),
        ):
            for cname in group:
                cid = cat.champion_id_by_name[cname]
                for _ in range(140):
                    z0 = float(rng.normal(0.0, 0.6))
                    # 80% pick kit-matched items, 20% pick off-kit items.
                    if rng.random() < 0.80:
                        opt = int(rng.choice(good_items))
                        true_delta = 0.45
                    else:
                        opt = int(rng.choice(off_items))
                        true_delta = -0.65
                    p_win = 1.0 / (1.0 + np.exp(-(z0 + true_delta)))
                    records.append(ChoiceDecisionRecord(
                        match_id=f'HT_{idx}',
                        player_id=f'HP_{idx % 600}',
                        champion_id=cid,
                        role=role,
                        slot=1,
                        option_id=opt,
                        win=int(rng.random() < p_win),
                        z0=z0,
                    ))
                    idx += 1

        hidden_ids = [
            cat.champion_id_by_name['yunara'],
            cat.champion_id_by_name['kaisa'],
            cat.champion_id_by_name['ezreal'],
            cat.champion_id_by_name['ahri'],
        ]
        hidden_eval = evaluate_hidden_champion_transfer(
            records,
            cat,
            hidden_champion_ids=hidden_ids,
            encoder_epochs=30,
            seed=101,
        )
        self.assertTrue(hidden_eval['zeroKitInversions'], f'Kit inversions found: {hidden_eval}')
        self.assertTrue(hidden_eval['beatsZero'], f'Did not beat zero baseline: {hidden_eval}')
        self.assertTrue(hidden_eval['beatsOptionOnly'], f'Did not beat option-only: {hidden_eval}')

    def test_survival_aware_build_paths_eliminates_survivorship_bias(self):
        self.assertEqual(first_differing_slot([3031, 3036, 3094], [3031, 3046, 3094]), 1)
        rng = np.random.default_rng(19)
        path_a = (3031, 3046, 3036)  # IE -> PD -> LDR
        path_b = (3031, 3094, 3036)  # IE -> RFC -> LDR

        # Plant a pure NULL treatment effect at fork slot 2 (true delta = 0pp),
        # EXCEPT path_b games that are losing end early before completing slot 3 (strong survivorship bias!).
        # Naive completed-only comparison will falsely inflate path_b, while survival-aware IPW recovers ~0pp!
        obs: list[BuildPathObservation] = []
        for i in range(1600):
            z1 = float(rng.normal(0.0, 0.5))
            p_win = 1.0 / (1.0 + np.exp(-z1))
            win = int(rng.random() < p_win)
            chose_b = int(rng.random() < 0.5)
            slot2 = path_b[1] if chose_b else path_a[1]

            if chose_b:
                # Losing games on path B often end before finishing item 3 -> severe survivorship bias if dropped!
                reaches_slot3 = rng.random() < (0.85 if win == 1 else 0.25)
            else:
                reaches_slot3 = rng.random() < 0.65

            if reaches_slot3:
                # 80% continue to LDR (3036), 20% branch to Bloodthirster (3072).
                slot3 = 3036 if rng.random() < 0.8 else 3072
                items = (3031, slot2, slot3)
                slot_z0 = (0.0, z1, z1)
            else:
                items = (3031, slot2)
                slot_z0 = (0.0, z1)

            obs.append(BuildPathObservation(
                match_id=f'G_{i}',
                player_id=f'U_{i % 500}',
                champion_id=804,
                role='BOTTOM',
                items=items,
                win=win,
                slot_z0=slot_z0,
            ))

        result = compare_build_paths(obs, path_a, path_b)
        self.assertEqual(result['forkSlot'], 2)
        self.assertEqual(result['sharedPrefix'], [3031])
        self.assertGreater(result['unfinishedGamesRetained'], 400)
        # Naive completed-only should exhibit huge upward survivorship bias (> +12pp)!
        self.assertGreater(result['naiveCompletedOnlyPp'], 12.0)
        # Survival-aware IPW should eliminate the bias and stay near 0pp (< 5pp abs)!
        self.assertLess(abs(result['survivalAwarePp']), 5.0)
        self.assertGreater(result['survivorshipBiasPp'], 10.0)

    def test_single_buyer_with_300_purchases_per_arm_cannot_qualify_for_strong_or_lean(self):
        cat = self.catalog
        rng = np.random.default_rng(77)
        yunara_id = cat.champion_id_by_name['yunara']
        jinx_id = cat.champion_id_by_name['jinx']
        ie, ldr = 3031, 3036
        records: list[ChoiceDecisionRecord] = []
        # One single player makes 300 purchases of IE and 300 purchases of LDR on Yunara.
        for i in range(300):
            records.append(ChoiceDecisionRecord(
                match_id=f'SB_IE_{i}',
                player_id='SINGLE_OTP',
                champion_id=yunara_id,
                role='BOTTOM',
                slot=2,
                option_id=ie,
                win=int(i % 2 == 0),
                z0=0.0,
            ))
            records.append(ChoiceDecisionRecord(
                match_id=f'SB_LDR_{i}',
                player_id='SINGLE_OTP',
                champion_id=yunara_id,
                role='BOTTOM',
                slot=2,
                option_id=ldr,
                win=int(i % 5 != 0),
                z0=0.0,
            ))
        # Add background records on Jinx so the global/encoder fit has multiple champions.
        for i in range(120):
            records.append(ChoiceDecisionRecord(
                match_id=f'BG_{i}',
                player_id=f'BG_P_{i}',
                champion_id=jinx_id,
                role='BOTTOM',
                slot=2,
                option_id=ie if i % 2 == 0 else ldr,
                win=int(rng.random() < 0.5),
                z0=0.0,
            ))

        engine = HierarchicalChoiceEngine(seed=77)
        engine.fit(records, cat, encoder_epochs=15, candidate_item_ids=[ie, ldr])
        rec = engine.recommend(yunara_id, 'BOTTOM', slot=2, candidate_item_ids=[ie, ldr])
        for opt in rec['options']:
            self.assertLessEqual(opt['effectiveN'], 1.0)
            self.assertNotIn(opt['confidenceTier'], ('Strong', 'Lean'))
        self.assertNotIn(rec['modelBest']['confidenceTier'], ('Strong', 'Lean'))


if __name__ == '__main__':
    unittest.main()
