"""Packing, the split view and the comparison rule. These tests need only NumPy.

Run with: python3 -m unittest discover -s tools/soloq/nn -p "test_*.py"
"""

import json
import re
from dataclasses import replace
from unittest import mock
import tempfile
import unittest
from pathlib import Path

import numpy as np

import blend
import compare
import player_history as ph
import testing
import views
from corpus import (E_HAS_POSITION, E_ITEM, E_TIME, E_TYPE, EVENT_CODES, EVENT_TYPES, FIRST_ITEM_EVENT,
                    _moments, epoch_batches, fit_scales, load_corpus, load_history)
from pack_shards import pack


class PackTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.records = testing.synthetic_records(12)
        testing.write_champions(self.directory / "championFull.json")

    def pack(self, name: str, workers: int = 1) -> dict:
        testing.write_export(self.directory / name, self.records, workers)
        return pack([self.directory / name], self.directory / "championFull.json", self.directory / f"{name}-packed")

    def test_shards_hold_every_match_frame_and_event_of_the_export(self):
        manifest = self.pack("export")
        corpus = load_corpus(self.directory / "export-packed")
        self.assertEqual(manifest["counts"], {"matches": 12, "frames": sum(len(r["frames"]["minute"]) for r in self.records),
                                              "events": sum(len(r["events"]) for r in self.records)})
        self.assertEqual(len(manifest["shards"]), 6)
        for index, record in enumerate(self.records):
            first, last = corpus.frame_start[index], corpus.frame_start[index + 1]
            self.assertEqual(corpus.match_id[index], record["matchId"])
            self.assertEqual(corpus.minute[first:last].tolist(), record["frames"]["minute"])
            self.assertEqual(corpus.frame_ms[first:last].tolist(), record["frames"]["timestampMs"])
            np.testing.assert_array_equal(corpus.players[first:last, :, :-1], np.asarray(record["frames"]["players"])[:, :, :len(testing.PLAYER_FIELDS)])
            np.testing.assert_array_equal(corpus.team[first:last], record["frames"]["team"])
            np.testing.assert_array_equal(corpus.v5[first:last], record["frames"]["v5"])
            events = corpus.events[corpus.event_start[index]:corpus.event_start[index + 1]]
            np.testing.assert_array_equal(events[:, :len(record["events"][0])], record["events"])

    def test_scopes_pack_into_one_corpus_with_platform_and_patch_indexes(self):
        older = testing.synthetic_records(4, seed=1, patch="16.22", first_game_creation=testing.FIRST_GAME_CREATION - 10 * testing.DAY_MS,
                                          first_id=6_000_000)
        other = testing.synthetic_records(3, seed=2, platform="NA1")
        for name, records in (("euw23", self.records), ("euw22", older), ("na23", other)):
            testing.write_export(self.directory / name, records)
        manifest = pack([self.directory / name for name in ("euw23", "euw22", "na23")], self.directory / "championFull.json",
                        self.directory / "packed")
        corpus = load_corpus(self.directory / "packed")
        self.assertEqual(manifest["vocabulary"]["platforms"], ["EUW1", "NA1"])
        self.assertEqual(manifest["vocabulary"]["patches"], ["16.22", "16.23"])
        self.assertEqual(manifest["counts"]["matches"], 19)
        by_id = {record["matchId"]: record for record in [*self.records, *older, *other]}
        for index, match_id in enumerate(corpus.match_id):
            record = by_id[str(match_id)]
            self.assertEqual((corpus.platform_name[index], corpus.patch_name[index]), (record["platform"], record["patch"]))
            self.assertEqual(manifest["vocabulary"]["platforms"][corpus.platform[index] - 1], record["platform"])
            self.assertEqual(manifest["vocabulary"]["patches"][corpus.patch[index] - 1], record["patch"])
        with self.assertRaises(SystemExit):
            pack([self.directory / "euw23", self.directory / "euw23"], self.directory / "championFull.json", self.directory / "again")

    def test_pack_does_not_depend_on_the_number_of_export_workers(self):
        hashes = lambda manifest: [shard["contentSha256"] for shard in manifest["shards"]]
        self.assertEqual(hashes(self.pack("one")), hashes(self.pack("three", workers=3)))

    def test_pack_refuses_a_part_that_differs_from_the_export_manifest(self):
        testing.write_export(self.directory / "export", self.records)
        part = next((self.directory / "export").glob("matches-*.ndjson.gz"))
        part.write_bytes(part.read_bytes() + b"\n")
        with self.assertRaises(SystemExit):
            pack([self.directory / "export"], self.directory / "championFull.json", self.directory / "packed")

    def test_load_refuses_a_shard_that_differs_from_the_pack_manifest(self):
        manifest = self.pack("export")
        path = self.directory / "export-packed" / manifest["shards"][0]["file"]
        with np.load(path) as stored:
            arrays = {name: stored[name] for name in stored.files}
        arrays["blue_win"] = 1 - arrays["blue_win"]
        np.savez(path, **arrays)
        with self.assertRaises(SystemExit):
            load_corpus(self.directory / "export-packed")

    def test_load_refuses_an_event_code_the_model_cannot_embed(self):
        monster = next(event for event in self.records[0]["events"] if event[E_TYPE] == EVENT_TYPES["ELITE_MONSTER_KILL"])
        monster[8] = EVENT_CODES
        self.pack("export")
        with self.assertRaises(SystemExit):
            load_corpus(self.directory / "export-packed")


class CorpusTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        cls.corpus = testing.synthetic_corpus(cls.directory)
        cls.records = testing.synthetic_records(12)

    def test_vocabulary_indexes_point_back_to_the_raw_ids(self):
        corpus, vocabulary = self.corpus, self.corpus.manifest["vocabulary"]
        raw_items = np.concatenate([np.asarray(record["frames"]["players"])[:, :, len(testing.PLAYER_FIELDS):] for record in self.records])
        np.testing.assert_array_equal(np.asarray([0, *vocabulary["items"]])[corpus.items], raw_items)
        raw_champions = [[slot["championId"] for slot in record["slots"]] for record in self.records]
        np.testing.assert_array_equal(np.asarray([0, *vocabulary["champions"]])[corpus.champion], raw_champions)
        item_event = corpus.events[:, E_TYPE] >= FIRST_ITEM_EVENT
        np.testing.assert_array_equal(np.asarray([0, *vocabulary["items"]])[corpus.events[item_event, E_ITEM]], corpus.events[item_event, 8])
        self.assertFalse(corpus.events[~item_event, E_ITEM].any())
        self.assertEqual(corpus.sizes(), {"champions": len(vocabulary["champions"]) + 1, "keystones": 3, "spells": 5, "items": 5,
                                          "platforms": 2, "patches": 2})
        self.assertEqual(corpus.champion_stats.shape, (len(vocabulary["champions"]) + 1, 3 + 6))
        self.assertFalse(corpus.champion_stats[0].any())

    def test_events_after_the_last_minute_frame_are_left_out(self):
        corpus = self.corpus
        dropped = 0
        for index in range(len(corpus.match_id)):
            times = corpus.events[corpus.event_start[index]:corpus.event_start[index + 1], E_TIME]
            last_frame = corpus.frame_ms[corpus.frame_start[index + 1] - 1]
            self.assertEqual(corpus.event_count[index], int(np.sum(times <= last_frame)))
            dropped += len(times) - corpus.event_count[index]
        self.assertGreater(dropped, 0)

    def test_rows_without_a_position_are_flagged(self):
        corpus = self.corpus
        self.assertEqual(corpus.players[1, 3, :2].tolist(), [0, 0])
        self.assertEqual(corpus.players[1, 3, -1], 0)
        self.assertEqual(float(corpus.players[:, :, -1].sum()), corpus.players.shape[0] * 10 - len(self.records))
        np.testing.assert_array_equal(corpus.events[:, E_HAS_POSITION] == 0, corpus.events[:, E_TYPE] >= FIRST_ITEM_EVENT)

    def test_scales_come_from_the_named_matches_and_leave_positions_in_map_units(self):
        corpus = self.corpus
        scales = fit_scales(corpus, np.array([0, 1]))
        rows = corpus.players[:corpus.frame_start[2]].reshape(-1, corpus.players.shape[2])
        self.assertAlmostEqual(float(scales["player_mean"][2]), float(rows[:, 2].mean()), places=2)
        self.assertEqual(scales["player_mean"][[0, 1, -1]].tolist(), [0, 0, 0])
        self.assertEqual(scales["player_std"][[0, 1, -1]].tolist(), [14870, 14870, 1])
        self.assertEqual(scales["team_mean"].shape, (len(testing.TEAM_FIELDS),))

    def test_block_moments_equal_the_moments_of_all_rows(self):
        values = np.random.default_rng(3).normal(5000, 300, size=(50, 4, 3)).astype(np.float32)
        rows = np.array([0, 3, 4, 9, 10, 11, 20, 33, 34, 49])
        mean, std = _moments(values, rows, chunk=3)
        chosen = values[rows].reshape(-1, 3).astype(np.float64)
        np.testing.assert_allclose(mean, chosen.mean(axis=0), rtol=1e-12)
        np.testing.assert_allclose(std, chosen.std(axis=0), rtol=1e-10)

    def test_epoch_batches_defaults_to_strict_random_match_batching(self):
        rng = np.random.default_rng(123)
        n = 512
        matches = np.arange(n)
        lengths = np.arange(1, n + 1, dtype=np.int64)
        batches = epoch_batches(lengths, matches, batch_size=32, rng=rng)
        self.assertEqual(len(batches), n // 32)
        seen = np.concatenate(batches)
        np.testing.assert_array_equal(np.sort(seen), matches)
        # Under unbiased random batching, within-batch length variance is close to the global variance
        # (whereas length-grouped bucketing collapses within-batch variance by >95%).
        global_var = float(np.var(lengths))
        within_vars = [float(np.var(lengths[batch])) for batch in batches]
        self.assertGreater(np.mean(within_vars), 0.70 * global_var)
        # Explicit opt-in bucketing still groups similar-length matches when requested.
        bucketed = epoch_batches(lengths, matches, batch_size=32, rng=np.random.default_rng(123), group=16, bucketing=True)
        np.testing.assert_array_equal(np.sort(np.concatenate(bucketed)), matches)
        bucket_vars = [float(np.var(lengths[batch])) for batch in bucketed]
        self.assertLess(np.mean(bucket_vars), 0.05 * global_var)


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_python_embargo_scopes_match_the_exporter(self):
        source = Path(__file__).with_name("export-matches.ts").read_text(encoding="utf8")
        declaration = source.split("export const GAME_STATE_EMBARGOES = [", 1)[1].split("] as const", 1)[0]
        scopes = re.findall(r"platform:\s*'([^']+)'.*?patch:\s*'([^']+)'", declaration, re.DOTALL)
        self.assertEqual(sorted(scopes), sorted(ph.GAME_STATE_EMBARGOES))

    def test_builder_excludes_overlapping_and_embargoed_games(self):
        root = self.directory / "archives"
        # Ten completed games, one overlapping game, then the match whose inputs we inspect.
        for index in range(10):
            testing.write_match_archive(root, f"EUW1_{index}", index * 100, index * 100 + 50)
        testing.write_match_archive(root, "EUW1_overlap", 1000, 1300, champion=11)
        testing.write_match_archive(root, "EUW1_current", 1200, 1500, champion=12, role="MIDDLE")
        # The equality boundary admits current, but overlap still excludes current at its own start.
        testing.write_match_archive(root, "EUW1_boundary", 1500, 1600)
        testing.write_match_archive(root, "EUW1_embargo", 1050, 1100, patch="16.24", champion=12, role="MIDDLE")
        testing.write_match_archive(root, "EUW1_queue", 1050, 1100, queue=400, champion=12)
        testing.write_match_archive(root, "EUW1_remake", 1050, 1100, remake=True, champion=12)
        testing.write_match_archive(root, "NA1_allowed", 1700, 1800, patch="16.24")
        testing.write_match_archive(root, "LA1_foreign", 1050, 1100, champion=12, role="MIDDLE")
        out = self.directory / "history.npz"
        manifest = ph.build([root], out, workers=1)
        # Exact .npz bytes produced by the same fixture at baseline commit 00666856d.
        self.assertEqual(manifest["sha256"], "c46281ccea3802cadddc0cc5e02768898d2a165366b5f38ec84bf123fb69d6e2")
        self.assertFalse(manifest["performance"])
        self.assertFalse(manifest["performanceDetail"])
        self.assertEqual(manifest["names"], ["historyGames", "championGames", "championWinRate", "firstTime", "roleShare", "offRole"])
        self.assertEqual(manifest["skipped"], {"embargoed": 1, "platform": 1, "queue": 1, "remake": 1})
        self.assertEqual(manifest["counts"], {"EUW1 16.23": 13, "NA1 16.24": 1})
        self.assertEqual(manifest["matches"], 14)
        self.assertEqual(json.loads(out.with_suffix(".json").read_text()), manifest)
        with np.load(out) as stored:
            self.assertEqual(stored["features"].dtype, np.float32)
            self.assertEqual(stored["champion"].dtype, np.int32)
            current = stored["features"][stored["match_id"] == "EUW1_current"][0, 0]
            np.testing.assert_allclose(current, [np.log1p(10), 0, 0.5, 1, 1 / 12, 1])
            boundary = stored["features"][stored["match_id"] == "EUW1_boundary"][0, 0]
            np.testing.assert_allclose(boundary, [np.log1p(12), np.log1p(10), 12 / 14, 0, 12 / 14, 0])
            first = stored["features"][stored["match_id"] == "EUW1_0"][0, 0]
            np.testing.assert_allclose(first, [0, 0, 0.5, 0, 0.5, 0])
        with self.assertRaises(AssertionError):
            ph.History(last_end=1300).features(1, "TOP", 1200)

    def test_history_join_reorders_slots_and_rejects_missing_matches_and_champions(self):
        original = testing.synthetic_corpus(self.directory)
        vocabulary = {**original.manifest["vocabulary"], "champions": list(range(1, 11))}
        corpus = replace(original, manifest={**original.manifest, "vocabulary": vocabulary},
                         champion=np.tile(np.arange(1, 11), (len(original.match_id), 1)))
        features = np.arange(len(corpus.match_id) * 60, dtype=np.float32).reshape(-1, 10, 6)
        path = self.directory / "history.npz"
        arrays = {"match_id": corpus.match_id[::-1], "champion": corpus.champion[::-1, ::-1],
                  "features": features[::-1, ::-1], "names": np.array(ph.FEATURE_NAMES)}
        np.savez(path, **arrays)
        np.testing.assert_array_equal(load_history(path, corpus), features)
        scales = fit_scales(corpus, np.array([0, 1]))
        np.testing.assert_allclose(scales["history_mean"], features[:2].mean(axis=(0, 1)))
        np.testing.assert_allclose(scales["history_std"], features[:2].std(axis=(0, 1)))
        np.savez(path, **{**arrays, "match_id": np.full(len(corpus.match_id), "missing")})
        with self.assertRaisesRegex(SystemExit, "duplicate match IDs"):
            load_history(path, corpus)
        np.savez(path, **{**arrays, "match_id": np.array(["missing", *arrays["match_id"][1:]])})
        with self.assertRaisesRegex(SystemExit, "missing.*corpus matches"):
            load_history(path, corpus)
        np.savez(path, **{**arrays, "champion": arrays["champion"] + 100})
        with self.assertRaisesRegex(SystemExit, "champion sets differ"):
            load_history(path, corpus)

        extended = np.concatenate([features, np.ones((*features.shape[:2], 8), dtype=np.float32)], axis=2)
        arrays = {**arrays, "features": extended[::-1, ::-1], "names": np.array(ph.FEATURE_NAMES + ph.PERFORMANCE_NAMES)}
        np.savez(path, **arrays)
        np.testing.assert_array_equal(load_history(path, corpus), extended)
        detailed = np.concatenate([extended, np.arange(len(corpus.match_id) * 160, dtype=np.float32).reshape(-1, 10, 16)], axis=2)
        arrays = {**arrays, "features": detailed[::-1, ::-1],
                  "names": np.array(ph.FEATURE_NAMES + ph.PERFORMANCE_NAMES + ph.PERFORMANCE_DETAIL_NAMES)}
        np.savez(path, **arrays)
        np.testing.assert_array_equal(load_history(path, corpus), detailed)
        np.savez(path, **{**arrays, "names": arrays["names"][::-1]})
        with self.assertRaisesRegex(SystemExit, "invalid history arrays or feature names"):
            load_history(path, corpus)
        np.savez(path, **{**arrays, "features": arrays["features"][..., :-1]})
        with self.assertRaisesRegex(SystemExit, "invalid history arrays or feature names"):
            load_history(path, corpus)

    def test_inactive_columns_reset_each_match_and_keep_has_position_last(self):
        records = testing.synthetic_records(2)
        xp = testing.PLAYER_FIELDS.index("xp")
        for record in records:
            for frame, (x, y, experience) in zip(record["frames"]["players"], [(4, 8, 100), (4, 8, 100),
                                                                                 (4, 8, 100), (4, 8, 101), (5, 8, 101)]):
                frame[0][0], frame[0][1], frame[0][xp] = x, y, experience
        testing.write_export(self.directory / "export", records)
        testing.write_champions(self.directory / "championFull.json")
        pack([self.directory / "export"], self.directory / "championFull.json", self.directory / "packed")
        plain = load_corpus(self.directory / "packed")
        corpus = load_corpus(self.directory / "packed", inactive=True)
        np.testing.assert_array_equal(corpus.players[..., :-3], plain.players[..., :-1])
        np.testing.assert_array_equal(corpus.players[..., -1], plain.players[..., -1])
        np.testing.assert_array_equal(corpus.players[:, 0, -3], [0, 1, 1, 0, 0, 1, 1, 0, 0])
        np.testing.assert_allclose(corpus.players[:, 0, -2], [0, .1, .2, 0, 0, .1, .2, 0, 0])
        scales = fit_scales(corpus, np.array([0]))
        self.assertEqual(scales["player_mean"][-1], 0)
        self.assertEqual(scales["player_std"][-1], 1)
        self.assertGreater(scales["player_std"][-2], 0)
        self.assertGreater(scales["player_std"][-3], 0)
        # A future frame cannot change any earlier inactivity input.
        records[0]["frames"]["players"][-1][0][xp] += 999
        testing.write_export(self.directory / "changed", records)
        pack([self.directory / "changed"], self.directory / "championFull.json", self.directory / "changed-packed")
        changed = load_corpus(self.directory / "changed-packed", inactive=True)
        np.testing.assert_array_equal(corpus.players[:3], changed.players[:3])


class ViewTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.records = testing.synthetic_records(12)
        self.ids = np.array([record["matchId"] for record in self.records])
        self.created = np.array([record["gameCreation"] for record in self.records])
        self.frames = np.array([len(record["frames"]["minute"]) for record in self.records])

    def frozen(self, records=None):
        testing.write_frozen(self.directory, self.records if records is None else records, (5, 3, 2, 2))
        return views.load_frozen(self.directory)

    def assign(self, ids, created, platform="EUW1", patch="16.23"):
        return views.assign_splits(ids, created, np.full(len(ids), platform), np.full(len(ids), patch), self.frozen())

    def test_matches_take_the_split_of_their_creation_time(self):
        split = self.assign(self.ids, self.created)
        self.assertEqual(split.tolist(), [0] * 5 + [1] * 3 + [2] * 2 + [3] * 2)
        views.check_complete(split, self.frames, self.frozen())

    def test_an_unlisted_match_trains_only_when_it_shares_no_day_with_evaluation(self):
        fit_last, test_last = self.created[4], self.created[-1]
        self.assertEqual(self.assign(np.array(["EUW1_9999999"]), np.array([fit_last - 1])).tolist(), [views.EXTRA])
        self.assertEqual(self.assign(np.array(["EUW1_9999999"]), np.array([fit_last - 1]), patch="16.22").tolist(), [views.EXTRA])
        self.assertEqual(self.assign(np.array(["NA1_9999999"]), np.array([test_last]), platform="NA1").tolist(), [views.EXTRA])
        for patch in ("16.23", "16.22"):
            with self.assertRaises(SystemExit):
                self.assign(np.array(["EUW1_9999999"]), np.array([fit_last + 1]), patch=patch)
        with self.assertRaises(SystemExit):
            self.assign(self.ids[:1], self.created[-1:] + 1)

    def test_an_incomplete_corpus_is_refused(self):
        split = self.assign(self.ids[1:], self.created[1:])
        with self.assertRaises(SystemExit):
            views.check_complete(split, self.frames[1:], self.frozen())

    def test_training_shares_are_nested_and_repeatable(self):
        matches = np.arange(5, 205)
        quarter, half = views.training_share(matches, 0.25, 3), views.training_share(matches, 0.5, 3)
        self.assertEqual((len(quarter), len(half)), (50, 100))
        self.assertTrue(set(quarter) <= set(half) <= set(matches))
        np.testing.assert_array_equal(quarter, np.sort(quarter))
        np.testing.assert_array_equal(quarter, views.training_share(matches, 0.25, 3))
        self.assertFalse(np.array_equal(quarter, views.training_share(matches, 0.25, 4)))
        self.assertIs(views.training_share(matches, 1.0, 3), matches)
        with self.assertRaises(SystemExit):
            views.training_share(matches, 0.0, 3)

    def test_predictions_are_stored_in_match_and_minute_order(self):
        path = self.directory / "predictions.npz"
        views.save_predictions(path, match_id=np.array(["B", "A", "B"]), minute=np.array([3, 2, 2]), y=np.array([1, 0, 1]),
                               split=np.array(["test", "earlyStop", "test"]), raw=np.array([0.6, 0.4, 0.55]), p=np.array([0.61, 0.41, 0.56]))
        rows = views.load_predictions(path, "test")
        self.assertEqual((rows["match_id"].tolist(), rows["minute"].tolist(), rows["raw"].tolist()), (["B", "B"], [2, 3], [0.55, 0.6]))
        self.assertEqual(len(views.load_predictions(path)["y"]), 3)


class CompareTest(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(3)
        matches, frames = 400, 20
        strength = rng.normal(0, 1, matches)
        self.truth = 1 / (1 + np.exp(-np.repeat(strength, frames) * np.tile(np.arange(2, 2 + frames), matches) / 10))
        self.keys = {"match_id": np.repeat([f"EUW1_{index}" for index in range(matches)], frames),
                     "minute": np.tile(np.arange(2, 2 + frames), matches),
                     "y": np.repeat((rng.random(matches) < 1 / (1 + np.exp(-2 * strength))).astype(np.int8), frames)}
        self.rng = rng

    def rows(self, p: np.ndarray) -> dict:
        return {**self.keys, "raw": p, "p": p}

    def test_a_clear_gain_is_better_and_the_mirrored_case_is_worse(self):
        flat, sharp = self.rows(np.full(len(self.truth), 0.5)), self.rows(self.truth)
        better = compare.compare(flat, {"seed1": sharp, "seed2": sharp}, "raw", replicates=200)
        self.assertEqual(better["seedMean"]["verdict"], "better")
        self.assertLess(better["seedMean"]["high"], 0)
        self.assertAlmostEqual(better["seedMean"]["difference"], better["seeds"][0]["logLoss"] - better["baselineLogLoss"])
        self.assertEqual(sum(cell["frames"] for cell in better["byMinute"]), better["frames"])
        self.assertEqual(compare.compare(sharp, {"seed1": flat}, "raw", replicates=200)["seedMean"]["verdict"], "worse")

    def test_a_difference_below_the_margin_gets_no_verdict(self):
        base = self.rows(self.truth)
        # The baseline plus a little noise: a real but tiny loss, far below the 0.002 margin.
        seeds = {f"seed{index}": self.rows(np.clip(self.truth + self.rng.normal(0, 0.002, len(self.truth)), 0.01, 0.99)) for index in range(3)}
        result = compare.compare(base, seeds, "raw", replicates=200)
        self.assertLess(abs(result["seedMean"]["difference"]), 0.002)
        self.assertEqual(result["seedMean"]["verdict"], "no difference shown")
        self.assertEqual(compare.verdict(-0.0015, -0.0020, -0.0010, 0.002), "no difference shown")
        self.assertEqual(compare.verdict(-0.0030, -0.0050, 0.0001, 0.002), "no difference shown")
        self.assertEqual(compare.verdict(-0.0030, -0.0040, -0.0020, 0.002), "better")

    def test_candidates_must_hold_the_frames_of_the_baseline(self):
        other = self.rows(self.truth)
        other["minute"] = other["minute"] + 1
        with self.assertRaises(SystemExit):
            compare.compare(self.rows(self.truth), {"seed1": other}, "raw", replicates=10)

    def test_the_report_names_the_verdict(self):
        result = compare.compare(self.rows(np.full(len(self.truth), 0.5)), {"seed1": self.rows(self.truth)}, "raw", replicates=50)
        self.assertIn("Verdict at margin 0.002: better", compare.markdown(result))
        json.dumps(result)


class BlendTest(unittest.TestCase):
    def inputs(self):
        rng = np.random.default_rng(42)
        baseline, candidates = {}, [{}, {}]
        minutes = np.array([2, 5, 10, 15, 20, 25, 30, 35])
        for split in blend.SPLITS:
            a, b = rng.normal(size=(2, 600))
            y = rng.random(600) < 1 / (1 + np.exp(-a - b))
            keys = {"match_id": np.repeat([f"{split}_{index}" for index in range(600)], len(minutes)),
                    "minute": np.tile(minutes, 600), "y": np.repeat(y.astype(np.int8), len(minutes)),
                    "split": np.full(600 * len(minutes), split)}
            v5 = np.repeat(1 / (1 + np.exp(-a)), len(minutes))
            raw = np.repeat(1 / (1 + np.exp(-b)), len(minutes))
            baseline[split] = {**keys, "raw": v5, "p": v5}
            for index, candidate in enumerate(candidates):
                candidate[split] = {**keys, "raw": raw + (index * 2 - 1) * .001, "p": raw}
        return baseline, candidates

    def test_blend_fits_on_early_stop_and_scores_paired_calibrate_losses(self):
        baseline, candidates = self.inputs()
        result = blend.blend(baseline, candidates, replicates=100)
        self.assertEqual(result["frames"], 4800)
        self.assertEqual(result["matches"], 600)
        self.assertEqual(sum(row["frames"] for row in result["byMinute"]), result["frames"])
        self.assertLess(result["scores"]["blend"]["high"], 0)
        self.assertAlmostEqual(result["scores"]["blend"]["difference"],
                               result["scores"]["blend"]["logLoss"] - result["scores"]["transformer"]["logLoss"])
        # Candidate probabilities are averaged before the logit, and calibrate labels never fit coefficients.
        averaged = {split: {**candidates[0][split], "raw": (candidates[0][split]["raw"] + candidates[1][split]["raw"]) / 2}
                    for split in blend.SPLITS}
        changed = {**baseline, "calibrate": {**baseline["calibrate"], "y": 1 - baseline["calibrate"]["y"]}}
        flipped = [{**averaged, "calibrate": {**averaged["calibrate"], "y": changed["calibrate"]["y"]}}]
        other = blend.blend(changed, flipped, replicates=10)
        self.assertEqual([row["coefficients"] for row in result["byMinute"]], [row["coefficients"] for row in other["byMinute"]])
        json.dumps(result)

    def test_blend_cli_loads_only_early_stop_and_calibrate(self):
        baseline, candidates = self.inputs()
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "blend.json"
            def read(path, split):
                self.assertIn(split, blend.SPLITS)
                return baseline[split] if path.name == "v5.npz" else candidates[int(path.stem)][split]
            with mock.patch.object(blend, "load_predictions", side_effect=read):
                blend.main(["--baseline", "v5.npz", "--candidate", "0.npz", "1.npz", "--out", str(out)])
            self.assertEqual(json.loads(out.read_text())["runs"], 2)
        with self.assertRaisesRegex(SystemExit, "only earlyStop and calibrate"):
            blend.blend({**baseline, "test": {}}, candidates, replicates=10)
        candidates[0]["earlyStop"]["minute"] = candidates[0]["earlyStop"]["minute"] + 1
        with self.assertRaisesRegex(SystemExit, "Predictions differ"):
            blend.blend(baseline, candidates, replicates=10)


if __name__ == "__main__":
    unittest.main()
