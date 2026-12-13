"""Unit tests for shared outcome-free entity embeddings and safe lookup."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

import numpy as np

from tools.serve.shared_entities import (
    EMBED_DIM,
    ENTITY_KINDS,
    _batch_compatibility,
    _extract_extra_champ_features,
    fit_entities,
    lookup,
)
from tools.serve.validate_entities import token_losses
from tools.soloq.choices.kit_features import (
    DEFAULT_DDRAGON_ROOT,
    compute_kit_item_compatibility,
    load_kit_catalog,
)


def _cos(a: np.ndarray, b: np.ndarray) -> float:
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(a, b) / denom)


def _make_archetype_loadouts(
    catalog,
    n_games: int = 800,
    seed: int = 42,
    *,
    shift_champ_to_mage: int | None = None,
) -> tuple[np.ndarray, dict[str, list[int]]]:
    """Generate realistic multi-archetype loadouts holding out key cold-start IDs."""
    rng = np.random.default_rng(seed)

    def cids(names: list[str]) -> list[int]:
        return [
            catalog.champion_id_by_name[n]
            for n in names
            if n in catalog.champion_id_by_name
        ]

    adcs = cids(
        [
            "jinx",
            "caitlyn",
            "ashe",
            "xayah",
            "sivir",
            "tristana",
            "lucian",
            "vayne",
            "missfortune",
            "jhin",
            "aphelios",
            "draven",
            "kogmaw",
            "varus",
        ]
    )
    mages = cids(
        [
            "ahri",
            "lux",
            "syndra",
            "orianna",
            "viktor",
            "hwei",
            "xerath",
            "veigar",
            "annie",
            "anivia",
            "brand",
            "velkoz",
            "ziggs",
            "lissandra",
        ]
    )
    tanks = cids(
        [
            "ornn",
            "sion",
            "malphite",
            "maokai",
            "shen",
            "ksante",
            "sejuani",
            "zac",
            "amumu",
            "leona",
            "nautilus",
            "alistar",
            "braum",
            "rammus",
        ]
    )
    fighters = cids(
        [
            "darius",
            "garen",
            "jax",
            "irelia",
            "fiora",
            "riven",
            "camille",
            "aatrox",
            "renekton",
            "sett",
            "vi",
            "leesin",
            "wukong",
            "jarvaniv",
        ]
    )
    assassins = cids(
        [
            "zed",
            "talon",
            "qiyana",
            "khazix",
            "rengar",
            "kayn",
            "naafiri",
            "pyke",
            "nocturne",
            "shaco",
        ]
    )

    # Hold out 3031 (Infinity Edge) and 3089 (Rabadon's Deathcap) for cold-start tests.
    adc_items = [
        i
        for i in (3036, 3094, 3046, 3072, 3032, 3006, 6672, 6676, 3085, 3124)
        if i in catalog.items
    ]
    mage_items = [
        i
        for i in (3157, 3135, 3118, 2503, 3020, 4645, 3102, 6653, 3116, 4628)
        if i in catalog.items
    ]
    tank_items = [
        i
        for i in (3068, 3075, 3143, 3084, 3065, 3047, 3111, 3110, 2504, 3742)
        if i in catalog.items
    ]
    fighter_items = [
        i
        for i in (3071, 3053, 3078, 3074, 3161, 6610, 6333, 3156, 3047, 3111)
        if i in catalog.items
    ]
    assassin_items = [
        i
        for i in (3142, 6692, 6696, 6697, 3814, 6694, 3179, 3158, 3026, 6695)
        if i in catalog.items
    ]

    # Slot order matches (TOP=0, JUNGLE=1, MIDDLE=2, BOTTOM=3, UTILITY=4).
    groups = [
        (
            fighters,
            fighter_items,
            [8010, 9111, 9105, 8299, 8473, 8451],
            [5005, 5008, 5001],
            [4, 12],
        ),
        (
            assassins,
            assassin_items,
            [8112, 8143, 8138, 8135, 8210, 8237],
            [5008, 5008, 5001],
            [4, 11],
        ),
        (
            mages,
            mage_items,
            [8229, 8226, 8210, 8237, 8304, 8347],
            [5008, 5008, 5001],
            [4, 12],
        ),
        (
            adcs,
            adc_items,
            [8008, 9111, 9104, 8014, 8233, 8236],
            [5005, 5008, 5001],
            [4, 21],
        ),
        (
            tanks,
            tank_items,
            [8437, 8446, 8429, 8451, 8304, 8345],
            [5007, 5001, 5001],
            [4, 3],
        ),
    ]

    loadouts = np.zeros((n_games, 10, 18), dtype=np.int32)
    for g in range(n_games):
        for s in range(10):
            role = s % 5
            cs, its, rns, shs, sps = groups[role]
            cid = int(rng.choice(cs))
            if shift_champ_to_mage is not None and cid == shift_champ_to_mage:
                _, its, rns, shs, sps = groups[2]
            loadouts[g, s, 0] = cid
            loadouts[g, s, 1:7] = rns
            loadouts[g, s, 7:10] = shs
            if role == 1 and rng.random() < 0.25:
                loadouts[g, s, 10:12] = [14, 11]  # Non-Flash jungler subset
            else:
                loadouts[g, s, 10:12] = sps
            chosen = rng.choice(its, size=min(4, len(its)), replace=False)
            loadouts[g, s, 12 : 12 + chosen.size] = chosen

    meta = {
        "adcs": adcs,
        "mages": mages,
        "tanks": tanks,
        "fighters": fighters,
        "assassins": assassins,
        "adc_items": adc_items,
        "mage_items": mage_items,
        "tank_items": tank_items,
    }
    return loadouts, meta


class SharedEntitiesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.ddragon = Path(os.environ.get("DDRAGON", DEFAULT_DDRAGON_ROOT))
        cls.catalog = load_kit_catalog(cls.ddragon, "16.23")
        cls.loadouts, cls.meta = _make_archetype_loadouts(
            cls.catalog, n_games=800, seed=42
        )
        cls.patches = np.full(cls.loadouts.shape[0], "16.23", dtype=object)
        cls.tables = fit_entities(cls.loadouts, cls.patches, cls.ddragon)

    def test_schema_dtypes_neutral_row_and_determinism(self) -> None:
        self.assertEqual(set(self.tables.keys()), {"16.23"})
        patch_tables = self.tables["16.23"]
        self.assertEqual(set(patch_tables.keys()), set(ENTITY_KINDS))

        for kind, table in patch_tables.items():
            self.assertEqual(table.dtype, np.float32, f"{kind} must be float32")
            self.assertEqual(table.ndim, 2)
            self.assertEqual(table.shape[1], EMBED_DIM)
            self.assertGreater(table.shape[0], 1)
            self.assertTrue(
                np.isfinite(table).all(), f"{kind} contains non-finite values"
            )
            np.testing.assert_array_equal(
                table[0],
                np.zeros(EMBED_DIM, dtype=np.float32),
                f"{kind} row 0 must be neutral",
            )

        # Deterministic across repeated runs.
        again = fit_entities(self.loadouts, self.patches, self.ddragon)
        for kind in ENTITY_KINDS:
            np.testing.assert_array_equal(patch_tables[kind], again["16.23"][kind])

    def test_lookup_scalar_array_multidim_and_oov(self) -> None:
        champ_table = self.tables["16.23"]["champion"]
        jinx_id = self.catalog.champion_id_by_name["jinx"]

        # Scalar valid & OOV / neutral / negative.
        v_jinx = lookup(champ_table, jinx_id)
        self.assertEqual(v_jinx.shape, (EMBED_DIM,))
        self.assertEqual(v_jinx.dtype, np.float32)
        np.testing.assert_array_equal(v_jinx, champ_table[jinx_id])
        # Mutating returned scalar lookup must not corrupt shared table.
        v_jinx[:] = 999.0
        self.assertFalse(np.allclose(champ_table[jinx_id], 999.0))

        zeros = np.zeros(EMBED_DIM, dtype=np.float32)
        for bad_id in (0, -1, -999, champ_table.shape[0], champ_table.shape[0] + 5000):
            np.testing.assert_array_equal(lookup(champ_table, bad_id), zeros)

        # 1D, 2D, and 3D lookups with mixed valid and OOV IDs.
        ids_1d = np.array([jinx_id, 0, -7, 999999], dtype=np.int32)
        out_1d = lookup(champ_table, ids_1d)
        self.assertEqual(out_1d.shape, (4, EMBED_DIM))
        np.testing.assert_array_equal(out_1d[0], champ_table[jinx_id])
        np.testing.assert_array_equal(
            out_1d[1:], np.zeros((3, EMBED_DIM), dtype=np.float32)
        )

        ids_3d = self.loadouts[:4, :, 12:18]
        out_3d = lookup(self.tables["16.23"]["item"], ids_3d)
        self.assertEqual(out_3d.shape, (4, 10, 6, EMBED_DIM))
        self.assertEqual(out_3d.dtype, np.float32)

        # Empty ids and empty table edge cases.
        self.assertEqual(
            lookup(champ_table, np.empty(0, dtype=np.int32)).shape, (0, EMBED_DIM)
        )
        empty_table = np.zeros((0, EMBED_DIM), dtype=np.float32)
        np.testing.assert_array_equal(
            lookup(empty_table, np.array([1, 2], dtype=np.int32)),
            np.zeros((2, EMBED_DIM), dtype=np.float32),
        )

        # Defensive OOV zeroing even if a custom table has a non-zero row 0.
        dirty_table = np.ones((4, EMBED_DIM), dtype=np.float32)
        dirty_out = lookup(dirty_table, np.array([2, 0, -1, 10], dtype=np.int32))
        np.testing.assert_array_equal(
            dirty_out[0], np.ones(EMBED_DIM, dtype=np.float32)
        )
        np.testing.assert_array_equal(
            dirty_out[1:], np.zeros((3, EMBED_DIM), dtype=np.float32)
        )

    def test_shared_space_alignment_and_archetype_structure(self) -> None:
        t = self.tables["16.23"]
        c_tab, i_tab, r_tab, s_tab = t["champion"], t["item"], t["rune"], t["spell"]
        by_name = self.catalog.champion_id_by_name

        jinx = lookup(c_tab, by_name["jinx"])
        cait = lookup(c_tab, by_name["caitlyn"])
        ahri = lookup(c_tab, by_name["ahri"])
        syndra = lookup(c_tab, by_name["syndra"])
        ornn = lookup(c_tab, by_name["ornn"])
        zed = lookup(c_tab, by_name["zed"])

        # Same-archetype champions cluster together.
        self.assertGreater(_cos(jinx, cait), 0.7)
        self.assertGreater(_cos(jinx, cait), _cos(jinx, ahri) + 0.3)
        self.assertGreater(_cos(ahri, syndra), _cos(ahri, ornn) + 0.3)

        # Cross-modality shared alignment: champions <-> items, runes, shards, spells.
        ldr = lookup(i_tab, 3036)  # ADC item
        zhonya = lookup(i_tab, 3157)  # Mage item
        self.assertGreater(float(np.dot(jinx, ldr)), float(np.dot(jinx, zhonya)))
        self.assertGreater(float(np.dot(ahri, zhonya)), float(np.dot(ahri, ldr)))

        lethal_tempo = lookup(r_tab, 8008)  # ADC keystone rune
        comet = lookup(r_tab, 8229)  # Mage keystone rune
        as_shard = lookup(r_tab, 5005)  # Attack Speed stat shard
        ah_shard = lookup(r_tab, 5007)  # Ability Haste stat shard (tanks in fixture)
        self.assertGreater(
            float(np.dot(jinx, lethal_tempo)), float(np.dot(jinx, comet))
        )
        self.assertGreater(
            float(np.dot(ahri, comet)), float(np.dot(ahri, lethal_tempo))
        )
        self.assertGreater(float(np.linalg.norm(as_shard)), 0.05)
        self.assertGreater(float(np.linalg.norm(ah_shard)), 0.05)
        self.assertGreater(float(np.dot(ornn, ah_shard)), float(np.dot(jinx, ah_shard)))

        flash = lookup(s_tab, 4)
        smite = lookup(s_tab, 11)
        barrier = lookup(s_tab, 21)
        # Ubiquitous Flash must still have a non-zero embedding.
        self.assertGreater(float(np.linalg.norm(flash)), 1e-3)
        self.assertGreater(float(np.dot(zed, smite)), float(np.dot(jinx, smite)))
        self.assertGreater(float(np.dot(jinx, barrier)), float(np.dot(zed, barrier)))

    def test_cold_start_kit_ridge_projection_champions_and_items(self) -> None:
        t = self.tables["16.23"]
        c_tab, i_tab = t["champion"], t["item"]
        by_name = self.catalog.champion_id_by_name
        seen_champs = {int(x) for x in np.unique(self.loadouts[:, :, 0]) if x > 0}
        seen_items = {int(x) for x in np.unique(self.loadouts[:, :, 12:18]) if x > 0}

        # Cold-start items: Infinity Edge (3031) and Rabadon's Deathcap (3089).
        self.assertNotIn(3031, seen_items)
        self.assertNotIn(3089, seen_items)
        ie_cold = lookup(i_tab, 3031)
        rab_cold = lookup(i_tab, 3089)
        self.assertGreater(float(np.linalg.norm(ie_cold)), 0.1)
        self.assertGreater(float(np.linalg.norm(rab_cold)), 0.1)

        ldr_obs = lookup(i_tab, 3036)
        zhonya_obs = lookup(i_tab, 3157)
        self.assertGreater(_cos(ie_cold, ldr_obs), _cos(ie_cold, zhonya_obs) + 0.3)
        self.assertGreater(_cos(rab_cold, zhonya_obs), _cos(rab_cold, ldr_obs) + 0.3)

        # Cold-start champions: unseen marksmen and unseen mages.
        for adc_name in ("yunara", "kaisa", "ezreal"):
            cid = by_name[adc_name]
            self.assertNotIn(cid, seen_champs)
            ec = lookup(c_tab, cid)
            self.assertGreater(float(np.linalg.norm(ec)), 0.1)
            self.assertGreater(
                float(np.dot(ec, ie_cold)),
                float(np.dot(ec, rab_cold)),
                f"Cold-start {adc_name} inverted into AP mage",
            )
            top3 = sorted(
                ((_cos(ec, lookup(c_tab, oc)), oc) for oc in seen_champs),
                reverse=True,
            )[:3]
            for _, analog_id in top3:
                self.assertIn(
                    "Marksman",
                    self.catalog.champions[analog_id].tags,
                    f"Non-Marksman analog for cold-start {adc_name}: {self.catalog.champions[analog_id].name}",
                )

        for mage_name in ("zoe", "malzahar"):
            cid = by_name[mage_name]
            self.assertNotIn(cid, seen_champs)
            ec = lookup(c_tab, cid)
            self.assertGreater(float(np.dot(ec, rab_cold)), float(np.dot(ec, ie_cold)))

    def test_multi_patch_alignment_meta_shift_and_kit_rework(self) -> None:
        by_name = self.catalog.champion_id_by_name
        shifter_id = by_name["lucian"]
        cold_rework_id = by_name["kaisa"]

        l_old, _ = _make_archetype_loadouts(self.catalog, n_games=350, seed=101)
        l_new, _ = _make_archetype_loadouts(
            self.catalog, n_games=350, seed=202, shift_champ_to_mage=shifter_id
        )
        loadouts = np.concatenate([l_old, l_new], axis=0)
        patches = np.array(
            ["16.22"] * l_old.shape[0] + ["16.23"] * l_new.shape[0], dtype=object
        )

        # Build a synthetic multi-patch Data Dragon where Kai'Sa is reworked into an AP Mage in 16.23.1.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            p22 = root / "16.22.1"
            p23 = root / "16.23.1"
            p22.mkdir()
            p23.mkdir()

            src22 = self.ddragon / "16.22.1"
            src23 = self.ddragon / "16.23.1"
            (p22 / "championFull.json").write_bytes(
                (src22 / "championFull.json").read_bytes()
            )
            (p22 / "item.json").write_bytes((src22 / "item.json").read_bytes())
            (p23 / "item.json").write_bytes((src23 / "item.json").read_bytes())

            champ_json = json.loads(
                (src23 / "championFull.json").read_text(encoding="utf8")
            )
            # Copy Ahri's kit profile onto Kai's key to simulate an extreme AP mage rework on 16.23.
            ahri_entry = champ_json["data"]["Ahri"]
            for k, entry in champ_json["data"].items():
                if int(entry["key"]) == cold_rework_id:
                    reworked = dict(ahri_entry)
                    reworked["key"] = str(cold_rework_id)
                    reworked["id"] = entry["id"]
                    reworked["name"] = entry["name"]
                    champ_json["data"][k] = reworked
                    break
            (p23 / "championFull.json").write_text(
                json.dumps(champ_json), encoding="utf8"
            )

            multi = fit_entities(loadouts, patches, root)

        self.assertEqual(set(multi.keys()), {"16.22", "16.23"})
        t22, t23 = multi["16.22"], multi["16.23"]

        # Unchanged champions stay aligned in the shared coordinate space across patches.
        for stable_name in ("jinx", "ahri", "ornn"):
            cid = by_name[stable_name]
            self.assertGreater(
                _cos(lookup(t22["champion"], cid), lookup(t23["champion"], cid)),
                0.95,
                f"{stable_name} drifted across patches",
            )

        # Meta build shift moves Lucian from ADC items toward Mage items on 16.23.
        jinx_23 = lookup(t23["champion"], by_name["jinx"])
        ahri_23 = lookup(t23["champion"], by_name["ahri"])
        luc_22 = lookup(t22["champion"], shifter_id)
        luc_23 = lookup(t23["champion"], shifter_id)
        self.assertGreater(_cos(luc_22, jinx_23), _cos(luc_22, ahri_23))
        self.assertGreater(_cos(luc_23, ahri_23), _cos(luc_23, jinx_23))

        # Patch-exact kit rework shifts cold-start Kai'Sa from ADC (16.22) to Mage (16.23).
        ks_22 = lookup(t22["champion"], cold_rework_id)
        ks_23 = lookup(t23["champion"], cold_rework_id)
        self.assertGreater(_cos(ks_22, jinx_23), _cos(ks_22, ahri_23))
        self.assertGreater(_cos(ks_23, ahri_23), _cos(ks_23, jinx_23))

    def test_non_store_items_and_edge_cases(self) -> None:
        # Empty input returns empty dict.
        self.assertEqual(
            fit_entities(np.zeros((0, 10, 18), dtype=np.int32), [], self.ddragon),
            {},
        )

        # Invalid shapes / mismatched patch lengths raise ValueError.
        with self.assertRaises(ValueError):
            fit_entities(
                np.zeros((2, 10, 17), dtype=np.int32), ["16.23", "16.23"], self.ddragon
            )
        with self.assertRaises(ValueError):
            fit_entities(np.zeros((2, 10, 18), dtype=np.int32), ["16.23"], self.ddragon)

        # Non-store SR items (Seraph's 3040, Muramana 3042), zero spells, negative IDs,
        # and a high synthetic rune ID > 200_000 (exercises searchsorted fallback).
        small = self.loadouts[:40].copy()
        small[:, :, 10:12] = 0
        small[0, 0, 12] = 3040  # Seraph's Embrace (inStore=False)
        small[0, 1, 12] = 3042  # Muramana (inStore=False)
        small[1, 0, 13] = -1  # Negative ID ignored safely
        small[2, 0, 1] = 250001  # High ID > _FAST_MAP_MAX_ID

        out = fit_entities(small, ["16.23"] * small.shape[0], self.ddragon)
        t = out["16.23"]
        self.assertEqual(t["spell"].shape, (1, EMBED_DIM))
        np.testing.assert_array_equal(
            t["spell"][0], np.zeros(EMBED_DIM, dtype=np.float32)
        )
        # Item table stays compact (no Arena 994403 bloat) while covering observed 3040/3042.
        self.assertLess(t["item"].shape[0], 10000)
        self.assertGreater(float(np.linalg.norm(lookup(t["item"], 3040))), 0.0)
        self.assertEqual(t["rune"].shape[0], 250002)
        for table in t.values():
            self.assertTrue(np.isfinite(table).all())
            np.testing.assert_array_equal(
                table[0], np.zeros(EMBED_DIM, dtype=np.float32)
            )

        # All-zero loadouts and single-game inputs remain finite and neutral.
        zeros_out = fit_entities(
            np.zeros((3, 10, 18), dtype=np.int32), ["16.23"] * 3, self.ddragon
        )
        for table in zeros_out["16.23"].values():
            self.assertEqual(table.dtype, np.float32)
            self.assertEqual(table.shape[1], EMBED_DIM)
            np.testing.assert_array_equal(table, np.zeros_like(table))

        one_game = fit_entities(self.loadouts[:1], ["16.23"], self.ddragon)
        for table in one_game["16.23"].values():
            self.assertEqual(table.dtype, np.float32)
            self.assertEqual(table.shape[1], EMBED_DIM)
            self.assertTrue(np.isfinite(table).all())
            np.testing.assert_array_equal(
                table[0], np.zeros(EMBED_DIM, dtype=np.float32)
            )

    def test_chunked_consistency_and_efficiency(self) -> None:
        # Chunking must not change embeddings.
        chunked = fit_entities(
            self.loadouts, self.patches, self.ddragon, chunk_games=17
        )
        for kind in ENTITY_KINDS:
            np.testing.assert_allclose(
                self.tables["16.23"][kind],
                chunked["16.23"][kind],
                atol=1e-5,
                rtol=1e-5,
            )

        # Scale sanity check: 10,000 games (100,000 players) fits rapidly without huge dense intermediates.
        big = np.tile(self.loadouts[:500], (20, 1, 1))
        big_patches = np.full(big.shape[0], "16.23", dtype=object)
        big_tables = fit_entities(big, big_patches, self.ddragon, chunk_games=2048)
        self.assertEqual(big_tables["16.23"]["champion"].dtype, np.float32)

    def test_batch_compatibility_exact_parity(self) -> None:
        cids = sorted(self.catalog.champions)[:25]
        iids = sorted(self.catalog.items)[:35]
        c_raw = np.stack([self.catalog.champions[cid].vector for cid in cids], axis=0)
        i_raw = np.stack([self.catalog.items[iid].vector for iid in iids], axis=0)
        batch = _batch_compatibility(c_raw, i_raw)
        self.assertEqual(batch.shape, (len(cids), len(iids), 22))
        for ci, cid in enumerate(cids):
            for ii, iid in enumerate(iids):
                ref = compute_kit_item_compatibility(
                    self.catalog.champions[cid], self.catalog.items[iid]
                )
                np.testing.assert_allclose(batch[ci, ii], ref, atol=1e-12, rtol=1e-12)

    def test_cold_start_hidden_item_and_component_transfer_beats_popularity(
        self,
    ) -> None:
        t = self.tables["16.23"]
        c_tab, i_tab = t["champion"], t["item"]
        seen_items = {int(x) for x in np.unique(self.loadouts[:, :, 12:18]) if x > 0}

        # Unseen legendaries and components inherit archetype alignment via passives and recipe DAG.
        # 3144 (Scout's Slingshot) builds into ADC AS/Crit items; 3145 (Hextech Alternator) into Mage burst.
        self.assertNotIn(3144, seen_items)
        self.assertNotIn(3145, seen_items)
        slingshot = lookup(i_tab, 3144)
        alternator = lookup(i_tab, 3145)
        ldr_obs = lookup(i_tab, 3036)
        zhonya_obs = lookup(i_tab, 3157)
        self.assertGreater(_cos(slingshot, ldr_obs), _cos(slingshot, zhonya_obs) + 0.2)
        self.assertGreater(_cos(alternator, zhonya_obs), _cos(alternator, ldr_obs) + 0.2)

        # Unseen Infinity Edge (3031) vs Rabadon's Deathcap (3089) transfer improves token loss over popularity.
        self.assertNotIn(3031, seen_items)
        self.assertNotIn(3089, seen_items)
        adc_id = self.catalog.champion_id_by_name["jinx"]
        mage_id = self.catalog.champion_id_by_name["ahri"]
        training_items = np.array([[3031], [3089]] * 50, dtype=np.int32)
        held_items = np.array([[3031]] * 25 + [[3089]] * 25, dtype=np.int32)
        held_champs = np.array([adc_id] * 25 + [mage_id] * 25, dtype=np.int32)
        losses = token_losses(training_items, held_items, held_champs, c_tab, i_tab)
        pop_loss, emb_loss, _ = losses.mean(axis=0)
        self.assertLess(emb_loss, pop_loss - 0.15)

    def test_extra_champ_features_mechanical_signals(self) -> None:
        extra = _extract_extra_champ_features(self.ddragon / "16.23.1")
        self.assertEqual(len(extra), len(self.catalog.champions))
        by_name = self.catalog.champion_id_by_name
        for cid, vec in extra.items():
            self.assertEqual(vec.ndim, 1)
            self.assertEqual(vec.shape[0], 41)
            self.assertTrue(np.isfinite(vec).all(), f"Non-finite extra features for {cid}")

        # Feature index 28 is onhit_marksman: attack-proc/on-hit marksmen score higher than pure-crit Caitlyn.
        cait = extra[by_name["caitlyn"]]
        varus = extra[by_name["varus"]]
        vayne = extra[by_name["vayne"]]
        self.assertGreater(float(varus[28]), float(cait[28]))
        self.assertGreater(float(vayne[28]), float(cait[28]))

    def test_within_role_subarchetype_cold_start_inventory_transfer(self) -> None:
        """Within-role crit vs on-hit marksman cold-start inventory transfer beats popularity."""
        rng = np.random.default_rng(7)
        by_name = self.catalog.champion_id_by_name
        crit_train = [
            by_name[n]
            for n in ("jinx", "caitlyn", "xayah", "sivir", "draven", "aphelios", "tristana", "lucian")
        ]
        onhit_train = [
            by_name[n] for n in ("kogmaw", "kalista", "teemo", "kayle", "vayne", "twitch")
        ]
        crit_hold = by_name["ashe"]
        onhit_hold = by_name["varus"]

        crit_items = [i for i in (3031, 3036, 3094, 3046, 3032, 6676) if i in self.catalog.items]
        onhit_items = [i for i in (3124, 3153, 6672, 3085, 3091, 3302) if i in self.catalog.items]

        base, _ = _make_archetype_loadouts(self.catalog, n_games=400, seed=99)
        # Replace bottom-role (role=3) with two distinct marksman item sub-archetypes.
        for g in range(base.shape[0]):
            for s in (3, 8):
                if rng.random() < 0.55:
                    base[g, s, 0] = int(rng.choice(crit_train))
                    base[g, s, 1:7] = [8021, 9111, 9103, 8014, 8233, 8236]
                    base[g, s, 10:12] = [4, 21]
                    chosen = rng.choice(crit_items, size=4, replace=False)
                else:
                    base[g, s, 0] = int(rng.choice(onhit_train))
                    base[g, s, 1:7] = [8008, 9111, 9104, 8014, 8233, 8236]
                    base[g, s, 10:12] = [4, 6]
                    chosen = rng.choice(onhit_items, size=4, replace=False)
                base[g, s, 12:18] = 0
                base[g, s, 12:16] = chosen

        seen = {int(x) for x in np.unique(base[:, :, 0]) if x > 0}
        self.assertNotIn(crit_hold, seen)
        self.assertNotIn(onhit_hold, seen)

        patches = np.full(base.shape[0], "16.23", dtype=object)
        tables = fit_entities(base, patches, self.ddragon)
        t = tables["16.23"]

        train_bot_items = base[:, 3::5, 12:18].reshape(-1, 6)
        held_items = np.array([crit_items[:4]] * 20 + [onhit_items[:4]] * 20, dtype=np.int32)
        held_champs = np.array([crit_hold] * 20 + [onhit_hold] * 20, dtype=np.int32)
        inv_losses = token_losses(train_bot_items, held_items, held_champs, t["champion"], t["item"])
        pop_inv, emb_inv, _ = inv_losses.mean(axis=0)
        self.assertLess(emb_inv, pop_inv - 0.25)

        train_bot_key = base[:, 3::5, 1:2].reshape(-1, 1)
        held_key = np.array([[8021]] * 20 + [[8008]] * 20, dtype=np.int32)
        key_losses = token_losses(train_bot_key, held_key, held_champs, t["champion"], t["rune"])
        pop_key, emb_key, _ = key_losses.mean(axis=0)
        self.assertLess(emb_key, pop_key - 0.15)

        train_bot_sp = base[:, 3::5, 10:12].reshape(-1, 2)
        held_sp = np.array([[4, 21]] * 20 + [[4, 6]] * 20, dtype=np.int32)
        sp_losses = token_losses(train_bot_sp, held_sp, held_champs, t["champion"], t["spell"])
        pop_sp, emb_sp, _ = sp_losses.mean(axis=0)
        self.assertLess(emb_sp, pop_sp - 0.05)

    def test_npz_checkpoint_format_backwards_compatibility(self) -> None:
        # Tables serialize cleanly with allow_pickle=False and preserve exact EMBED_DIM=12 contract.
        t = self.tables["16.23"]
        self.assertEqual(EMBED_DIM, 12)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "features.npz"
            np.savez(path, **{f"16.23/{k}": v for k, v in t.items()})
            with np.load(path, allow_pickle=False) as loaded:
                for kind in ENTITY_KINDS:
                    mat = loaded[f"16.23/{kind}"]
                    self.assertEqual(mat.dtype, np.float32)
                    self.assertEqual(mat.shape[1], 12)
                    np.testing.assert_array_equal(mat[0], np.zeros(12, dtype=np.float32))
                    np.testing.assert_array_equal(
                        lookup(mat, np.array([0, -1, mat.shape[0] + 5])),
                        np.zeros((3, 12), dtype=np.float32),
                    )


if __name__ == "__main__":
    unittest.main()
