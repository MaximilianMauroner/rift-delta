"""Regression tests for the shared raw-match training and serving boundary."""

import gzip
import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

import numpy as np
from test_serve import fixture

from tools.serve import archive_index, prepare_review, review_corpus
from tools.serve.inference_server import simulate
from tools.serve.raw_hybrid import (
    RawHybrid,
    calibrate,
    draft_features,
    history_contrast,
    item_features,
    mirror,
    player_key,
    state_features,
    timeline_history,
)
from tools.serve.review_features import loadout, roster, timeline_features


def match_inputs(record):
    players = roster(record["match"]["info"])
    frames = record["timeline"]["info"]["frames"]
    raw, changes = timeline_features(players, frames)
    times = [frame["timestamp"] / 60000 for frame in frames]
    item_table = np.arange(3200, dtype=np.float32)[:, None]
    items = item_features(item_table, changes, len(frames))
    return state_features(np.column_stack([times, raw]), items)


class ReviewInputTests(unittest.TestCase):
    def test_history_lookup_uses_the_full_binary_key_and_resets_swapped_mastery(self):
        record = fixture()
        info = record["match"]["info"]
        players = roster(info)
        player = players[1]
        player["puuid"] = "19"  # This player's 16-byte digest ends in a NUL byte.
        key = player_key(
            record["match"]["metadata"]["matchId"],
            info["gameCreation"],
            player["puuid"],
        )
        model = RawHybrid.__new__(RawHybrid)
        model.prior = np.array(
            [(key, np.ones(18), player["championId"])],
            dtype=[("key", "S16"), ("history", "f4", 18), ("champion", "i4")],
        )
        np.testing.assert_array_equal(model.histories(record, players)[1], np.ones(18))
        player["championId"] = 122
        swapped = model.histories(record, players)[1]
        np.testing.assert_array_equal(swapped[:4], [1, 1, 0, 0])
        info["gameCreation"] += 1
        np.testing.assert_array_equal(model.histories(record, players)[1], np.zeros(18))

    def test_archive_sparsity_matches_training_and_partial_input_uses_dropout(self):
        params = {"inferred_roles": True, "one_side": np.ones(19)}
        history = np.zeros((10, 18))
        history[0, 0] = 2
        expected = history_contrast(history[None], True)
        np.testing.assert_array_equal(timeline_history(history, params, False), expected)
        np.testing.assert_array_equal(timeline_history(history, params, True), 0)
        history[5, 0] = 1
        np.testing.assert_array_equal(
            timeline_history(history, params, True), history_contrast(history[None], True)
        )

    def test_exact_cutoff_excludes_unfinished_matches_and_same_time_ranks(self):
        rows = [
            {"creation": 100, "end": 200},
            {"creation": 200, "end": 350},
            {"creation": 201, "end": 360},
        ]
        ids = [[f"player-{i}" for i in range(10)]] * 3
        loadouts = np.ones((3, 10, 12), dtype=int)
        performance = np.zeros((3, 10, 4))
        ranks = {"player-0": [(199, 2100), (200, 2900)]}
        hist = review_corpus.history_arrays(
            rows, ids, loadouts, performance, [1, 0, 0], ranks
        )
        names = review_corpus.HISTORY
        np.testing.assert_allclose(hist[:, 0, names.index("rank")], [0, 0.1, 0.9])
        np.testing.assert_allclose(hist[:, 0, names.index("games")], [0, 0, np.log(2)])
        self.assertGreater(hist[2, 0, names.index("winResidual")], 0)
        self.assertLess(hist[2, 5, names.index("winResidual")], 0)

    def test_later_state_and_postgame_inventory_cannot_change_earlier_inputs(self):
        record = fixture()
        observed = match_inputs(record)
        info = record["match"]["info"]
        page = loadout(info["participants"][0])
        info["participants"][0].update(item0=3111, win=False, goldEarned=99999)
        self.assertEqual(loadout(info["participants"][0]), page)
        np.testing.assert_array_equal(observed, match_inputs(record))
        last = record["timeline"]["info"]["frames"][-1]
        last["participantFrames"]["1"]["totalGold"] += 2000
        last["events"].append(
            {"type": "ITEM_PURCHASED", "participantId": 1, "itemId": 3006}
        )
        altered = match_inputs(record)
        np.testing.assert_array_equal(observed[:-1], altered[:-1])
        self.assertFalse(np.array_equal(observed[-1], altered[-1]))

    def test_side_reversal_negates_inputs_and_complements_calibration(self):
        record = fixture()
        observed = match_inputs(record)
        players = record["match"]["info"]["participants"]
        for p in players:
            p["teamId"] = 300 - p["teamId"]
        np.testing.assert_allclose(match_inputs(record), mirror(observed))
        tables = {
            k: np.arange(300, dtype=np.float32)[:, None]
            for k in ("champion", "rune", "item", "spell")
        }
        lineup = np.array([[loadout(p) for p in players]])
        bans = np.array([[[1, 3], [4, 5]]])
        draft = draft_features(tables, lineup, bans)
        swapped = draft_features(tables, np.roll(lineup, 5, axis=1), bans[:, ::-1])
        np.testing.assert_allclose(draft, -swapped)
        history = np.arange(180, dtype=np.float32).reshape(1, 10, 18)
        np.testing.assert_allclose(
            history_contrast(history), -history_contrast(np.roll(history, 5, axis=1))
        )
        logits = np.array([0, 0.1, 0.5, 1, 6])
        knots = [[0, 0.5, 1], [0.5, 0.6, 0.9]]
        np.testing.assert_allclose(
            calibrate(logits, knots) + calibrate(-logits, knots), 1
        )

    def test_simulations_preserve_other_players_and_end_at_recorded_removal(self):
        for kind, field in (
            ("ITEM_SOLD", "itemId"),
            ("ITEM_DESTROYED", "itemId"),
            ("ITEM_UNDO", "beforeId"),
        ):
            with self.subTest(kind=kind):
                record = fixture()
                frames = record["timeline"]["info"]["frames"]
                frames[4]["events"] = [
                    {"type": "ITEM_PURCHASED", "participantId": 2, "itemId": 3047}
                ]
                frames[6]["events"] = [
                    {"type": kind, "participantId": pid, field: 3047} for pid in (2, 1)
                ]
                original = deepcopy(record)
                observed = match_inputs(record)
                swap = {"participantId": 1, "minute": 3, "itemId": 3111}
                changed = simulate({**record, "whatIf": swap})
                self.assertEqual(record, original)
                self.assertEqual(
                    changed["timeline"]["info"]["frames"][6]["events"][0][field], 3047
                )
                actual = match_inputs(changed)
                np.testing.assert_array_equal(actual[:3], observed[:3])
                self.assertFalse(np.array_equal(actual[3:6], observed[3:6]))
                np.testing.assert_array_equal(actual[6:], observed[6:])
                noop = simulate({**record, "whatIf": {**swap, "itemId": 3047}})
                np.testing.assert_array_equal(match_inputs(noop), observed)

    def test_simulation_uses_patch_stats_only_while_item_is_held(self):
        record = fixture()
        frames = record["timeline"]["info"]["frames"]
        stats = {"armor": 60, "magicResist": 30, "health": 400, "healthMax": 800}
        for frame in frames:
            frame["participantFrames"]["1"]["championStats"] = stats
        frames[6]["events"] = [
            {"type": "ITEM_SOLD", "participantId": 1, "itemId": 3047}
        ]
        swap = {"participantId": 1, "minute": 3, "itemId": 3111}
        table = {3047: {"armor": 20}, 3111: {"mr": 25, "hp": 100}}
        changed = simulate({**record, "whatIf": swap}, table)
        for i, frame in enumerate(changed["timeline"]["info"]["frames"]):
            observed = frame["participantFrames"]["1"]["championStats"]
            expected = {"armor": 40, "magicResist": 55, "health": 450, "healthMax": 900}
            self.assertEqual(observed, expected if 3 <= i < 6 else stats)
            self.assertEqual(
                frames[i]["participantFrames"]["1"]["championStats"], stats
            )

    def test_index_to_cache_prefers_timeline_and_excludes_reserved_games(self):
        record = fixture()
        record["match"]["info"].update(mapId=11, gameEndTimestamp=124116789)
        reserved = deepcopy(record)
        reserved["match"]["metadata"]["matchId"] = "EUW1_234"
        reserved["match"]["info"]["gameVersion"] = "16.24.1"
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            out = data / "cache"
            matches = data / "raw/riot-archive-kr/matches"
            matches.mkdir(parents=True)
            (matches / "reserved.json").write_text(json.dumps(reserved))
            (matches / "bare.json").write_text(json.dumps(record["match"]))
            path = matches / "complete.json.gz"
            path.write_bytes(gzip.compress(json.dumps(record).encode()))
            archive_index.index(data, out, 1)
            rows = json.loads((out / "index.json").read_bytes())
            self.assertEqual([row["path"] for row in rows], [str(path)])
            prepare_review.prepare(out, 1)
            review_corpus.assemble(out, data)
            with np.load(out / "games.npz") as games:
                self.assertEqual(games["match_id"].tolist(), ["KR_123"])
                self.assertEqual(
                    games["loadouts"][0, 0].tolist(),
                    loadout(record["match"]["info"]["participants"][0]),
                )
                self.assertEqual(games["final_items"][0, 0, 0], 3047)
                self.assertEqual(
                    games["counts"][0], len(record["timeline"]["info"]["frames"]) - 1
                )
            packed = np.load(out / "frames.npy", mmap_mode="r")
            np.testing.assert_allclose(packed[:, 0], np.arange(11))
            np.testing.assert_allclose(packed[:, 1], match_inputs(record)[:-1, 1])
