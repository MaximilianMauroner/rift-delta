"""Packing, the split view and the comparison rule. These tests need only NumPy.

Run with: python3 -m unittest discover -s tools/soloq/nn -p "test_*.py"
"""

import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

import compare
import testing
import views
from corpus import E_HAS_POSITION, E_ITEM, E_TIME, E_TYPE, EVENT_CODES, EVENT_TYPES, FIRST_ITEM_EVENT, fit_scales, load_corpus
from pack_shards import pack


class PackTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.records = testing.synthetic_records(12)
        testing.write_champions(self.directory / "championFull.json")

    def pack(self, name: str, workers: int = 1) -> dict:
        testing.write_export(self.directory / name, self.records, workers)
        return pack(self.directory / name, self.directory / "championFull.json", self.directory / f"{name}-packed")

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
            events = corpus.events[corpus.event_start[index]:corpus.event_start[index + 1]]
            np.testing.assert_array_equal(events[:, :len(record["events"][0])], record["events"])

    def test_pack_does_not_depend_on_the_number_of_export_workers(self):
        hashes = lambda manifest: [shard["contentSha256"] for shard in manifest["shards"]]
        self.assertEqual(hashes(self.pack("one")), hashes(self.pack("three", workers=3)))

    def test_pack_refuses_a_part_that_differs_from_the_export_manifest(self):
        testing.write_export(self.directory / "export", self.records)
        part = next((self.directory / "export").glob("matches-*.ndjson.gz"))
        part.write_bytes(part.read_bytes() + b"\n")
        with self.assertRaises(SystemExit):
            pack(self.directory / "export", self.directory / "championFull.json", self.directory / "packed")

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
        self.assertEqual(corpus.sizes(), {"champions": len(vocabulary["champions"]) + 1, "keystones": 3, "spells": 5, "items": 5})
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

    def test_matches_take_the_split_of_their_creation_time(self):
        frozen = self.frozen()
        split = views.assign_splits(self.ids, self.created, frozen)
        self.assertEqual(split.tolist(), [0] * 5 + [1] * 3 + [2] * 2 + [3] * 2)
        views.check_complete(split, self.frames, frozen)

    def test_a_match_the_frozen_model_never_saw_is_refused(self):
        frozen = self.frozen()
        with self.assertRaises(SystemExit):
            views.assign_splits(np.append(self.ids, "EUW1_9999999"), np.append(self.created, self.created[3]), frozen)
        with self.assertRaises(SystemExit):
            views.assign_splits(self.ids[:1], self.created[-1:] + 1, frozen)

    def test_an_incomplete_corpus_is_refused(self):
        frozen = self.frozen()
        split = views.assign_splits(self.ids[1:], self.created[1:], frozen)
        with self.assertRaises(SystemExit):
            views.check_complete(split, self.frames[1:], frozen)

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


if __name__ == "__main__":
    unittest.main()
