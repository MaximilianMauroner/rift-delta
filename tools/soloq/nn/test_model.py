"""The side swap, the causal mask and the loss of the timeline Transformer, in float32.

These tests need PyTorch and are skipped without it (CI installs only NumPy). train.py runs the
same leakage and symmetry checks on real matches before and after every training run.

Run with: python3 -m unittest discover -s tools/soloq/nn -p "test_*.py"
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

import testing
from corpus import E_ACTOR, E_ARG, E_ASSIST, E_TARGET, E_TEAM, E_TIME, E_TYPE, E_X, E_Y, EVENT_TYPES, MAP_MAX
from pack_shards import sf

try:
    import torch
except ImportError:
    torch = None
else:
    import auxiliary
    import checks
    import train
    from batches import collate, swap_sides
    from corpus import fit_scales
    from model import Block, ModelConfig, TimelineModel, neutral_probability


@unittest.skipIf(torch is None, "PyTorch is not installed")
class ModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.corpus = testing.synthetic_corpus(Path(cls.enterClassContext(tempfile.TemporaryDirectory())))
        cls.batch = collate(cls.corpus, np.arange(6))
        cls.models = {variant: cls.model(variant == "aware") for variant in train.VARIANTS}
        sizes = cls.corpus.sizes()
        # Every option on: platform and patch, the v5 row and the auxiliary heads.
        cls.models["options"] = cls.model(True, platforms=sizes["platforms"], patches=sizes["patches"],
                                          v5_features=cls.corpus.v5.shape[1], auxiliary=True)
        cls.columns = tuple(testing.PLAYER_FIELDS.index(name) for name in ("totalGold", "xp"))

    @classmethod
    def model(cls, champion_aware: bool, **options) -> "TimelineModel":
        torch.manual_seed(5)
        corpus, sizes = cls.corpus, cls.corpus.sizes()
        config = ModelConfig(champions=sizes["champions"], keystones=sizes["keystones"], spells=sizes["spells"], items=sizes["items"],
                             champion_stats=corpus.champion_stats.shape[1], player_width=corpus.players.shape[2],
                             team_width=corpus.team.shape[2], soul_width=corpus.soul.shape[1], champion_aware=champion_aware,
                             width=32, heads=2, temporal_layers=2, **options)
        scales = {name: np.asarray(value) for name, value in fit_scales(corpus, np.arange(len(corpus.match_id))).items()}
        model = TimelineModel(config, scales, corpus.champion_stats).eval()
        with torch.no_grad():
            model.head.weight.normal_()  # an untrained head is near zero; this makes every difference visible
        return model

    def changed(self, **columns) -> dict:
        """The batch with some event columns of match 0 replaced: {row: {column: value}}."""
        events = self.batch["events"].clone()
        for row, values in columns["events"].items():
            for column, value in values.items():
                events[0, row, column] = value
        return {**self.batch, "events": events}

    def test_swapping_sides_twice_returns_the_batch(self):
        self.assertTrue(checks.swap_is_involution(self.batch))
        self.assertFalse(torch.equal(self.batch["players"], swap_sides(self.batch)["players"]))

    def test_swap_trades_teams_mirrors_positions_and_flips_the_result(self):
        batch, swapped = self.batch, swap_sides(self.batch)
        for name in ("champion", "keystone", "spells", "has_role"):
            self.assertTrue(torch.equal(swapped[name][:, 5:], batch[name][:, :5]) and torch.equal(swapped[name][:, :5], batch[name][:, 5:]))
        self.assertTrue(torch.equal(swapped["items"][:, :, 7], batch["items"][:, :, 2]))
        self.assertTrue(torch.equal(swapped["team"][:, :, 0], batch["team"][:, :, 1]))
        self.assertTrue(torch.equal(swapped["soul"], -batch["soul"]))
        self.assertTrue(torch.equal(swapped["win"], 1 - batch["win"]))
        mask = batch["frame_mask"]
        self.assertTrue(torch.equal(swapped["players"][mask][:, 7, 2:], batch["players"][mask][:, 2, 2:]))
        # Blue top in slot 0 becomes slot 5 at (MAP_MAX - y, MAP_MAX - x).
        self.assertTrue(torch.equal(swapped["players"][mask][:, 5, 0], MAP_MAX - batch["players"][mask][:, 0, 1]))
        self.assertTrue(torch.equal(swapped["players"][mask][:, 5, 1], MAP_MAX - batch["players"][mask][:, 0, 0]))
        # Frame 1 of match 0: slot 3 has no position and keeps (0, 0) in slot 8.
        self.assertEqual(swapped["players"][0, 1, 8, [0, 1, -1]].tolist(), [0, 0, 0])

        events, mirrored = batch["events"][batch["event_mask"]], swapped["events"][batch["event_mask"]]
        self.assertTrue(torch.equal(mirrored[:, E_TEAM], 1 - events[:, E_TEAM]))
        for column in (E_ACTOR, E_TARGET):
            self.assertTrue(torch.equal(mirrored[:, column], torch.where(events[:, column] < 0, -1, (events[:, column] + 5) % 10)))
        for slot in range(10):
            self.assertTrue(torch.equal((mirrored[:, E_ASSIST] >> (slot + 5) % 10) & 1, (events[:, E_ASSIST] >> slot) & 1))
        placed = (events[:, E_X] != 0) | (events[:, E_Y] != 0)
        self.assertTrue(torch.equal(mirrored[placed][:, E_X], MAP_MAX - events[placed][:, E_Y]))
        self.assertFalse(mirrored[~placed][:, [E_X, E_Y]].any())
        self.assertTrue(torch.equal(mirrored[:, [E_TIME, E_ARG]], events[:, [E_TIME, E_ARG]]))
        self.assertFalse(swapped["events"][~batch["event_mask"]].any())

    def test_v5_rows_swap_as_state_frames_swaps_them(self):
        mask = self.batch["frame_mask"]
        v5 = self.batch["v5"][mask]
        np.testing.assert_array_equal(swap_sides(self.batch)["v5"][mask].numpy(), sf.swap_features(v5.numpy()))
        # Frame 1 of each match puts the blue centroid at (0, 0); it stays there as the red centroid.
        swapped = swap_sides(self.batch)["v5"][0, 1]
        self.assertEqual(swapped[[sf.FEATURE_INDEX["redMeanX"], sf.FEATURE_INDEX["redMeanY"]]].tolist(), [0, 0])

    def test_platform_patch_and_v5_row_reach_only_the_model_that_reads_them(self):
        other = {**self.batch, "platform": torch.zeros_like(self.batch["platform"]), "patch": torch.zeros_like(self.batch["patch"]),
                 "v5": self.batch["v5"] + 100}
        with torch.no_grad():
            self.assertTrue(torch.equal(self.models["aware"](self.batch), self.models["aware"](other)))
            for name in ("platform", "patch", "v5"):
                changed = {**self.batch, name: other[name]}
                self.assertFalse(torch.equal(self.models["options"](self.batch), self.models["options"](changed)), name)

    def test_auxiliary_targets_follow_the_next_frame_and_the_next_objective(self):
        batch = {name: value.clone() for name, value in self.batch.items()}
        elite = batch["event_mask"] & (batch["events"][..., E_TYPE] == EVENT_TYPES["ELITE_MONSTER_KILL"])
        self.assertTrue(elite.any())
        for swapped in (False, True):
            side = swap_sides(batch) if swapped else batch
            known = auxiliary.targets(side, *self.columns)
            for match in range(side["frame_mask"].shape[0]):
                frames = int(side["frame_mask"][match].sum())
                events = side["events"][match][side["event_mask"][match]]
                for frame in range(frames):
                    at = int(side["frame_ms"][match, frame])
                    following = frame + 1 < frames
                    self.assertEqual(bool(known["economy_mask"][match, frame]), following)
                    if following:
                        later = side["players"][match, frame + 1]
                        zone = (later[:, 0] / MAP_MAX * 8).long().clamp(0, 7) * 8 + (later[:, 1] / MAP_MAX * 8).long().clamp(0, 7)
                        self.assertTrue(torch.equal(known["zone"][match, frame], zone))
                        self.assertTrue(torch.equal(known["zone_mask"][match, frame], later[:, -1] > 0))
                        gold = (later[:, self.columns[0]] - side["players"][match, frame, :, self.columns[0]]) / auxiliary.ECONOMY_SCALE
                        self.assertTrue(torch.equal(known["economy"][match, frame, :, 0], gold))
                    taken = [int(event[E_TEAM]) for event in events
                             if event[E_TYPE] == EVENT_TYPES["ELITE_MONSTER_KILL"] and event[E_TEAM] >= 0
                             and at < event[E_TIME] <= at + auxiliary.OBJECTIVE_WINDOW_MS]
                    self.assertEqual(int(known["objective"][match, frame]), taken[0] if taken else auxiliary.NO_OBJECTIVE)
                    last = int(side["frame_ms"][match, frames - 1])
                    self.assertEqual(bool(known["objective_mask"][match, frame]), at + auxiliary.OBJECTIVE_WINDOW_MS <= last)
        own, other = auxiliary.targets(batch, *self.columns)["objective"], auxiliary.targets(swap_sides(batch), *self.columns)["objective"]
        self.assertTrue(torch.equal(torch.where(own < 2, 1 - own, own), other))

    def test_the_auxiliary_loss_trains_its_heads(self):
        model = self.models["options"]
        model.zero_grad()
        parts = train.frame_loss(model, self.batch, False, 0.1, self.columns)
        self.assertEqual(set(parts), {"win", "total", "zone", "economy", "objective"})
        expected = parts["win"] + 0.1 * (parts["zone"] + parts["economy"] + parts["objective"])
        self.assertAlmostEqual(float(parts["total"]), float(expected), places=5)
        parts["total"].backward()
        for head in (model.zone_head, model.economy_head, model.objective_head):
            self.assertGreater(float(head.weight.grad.abs().sum()), 0.0)
        model.zero_grad()

    def test_mirror_trades_the_bases_and_keeps_each_lane(self):
        batch = {name: value.clone() for name, value in self.batch.items()}
        # Blue base, a point on the top lane (x < y) and a point on the bot lane (x > y).
        for slot, point in enumerate(((500, 500), (1000, 13000), (13000, 1500))):
            batch["players"][0, 0, slot, 0], batch["players"][0, 0, slot, 1] = point
        mirrored = swap_sides(batch)["players"][0, 0, 5:8, :2].tolist()
        self.assertEqual(mirrored, [[14370, 14370], [1870, 13870], [13370, 1870]])

    def test_no_frame_output_depends_on_later_input(self):
        for variant, model in self.models.items():
            with self.subTest(variant=variant):
                leak, effect = checks.leakage_gap(model, self.batch)
                self.assertEqual(leak, 0.0)
                self.assertGreater(effect, 0.0)

    def test_the_leakage_check_catches_a_model_that_sees_the_future(self):
        causal = Block.forward
        with mock.patch.object(Block, "forward", lambda block, x, mask=None: causal(block, x, None)):
            leak, _ = checks.leakage_gap(self.models["aware"], self.batch)
        self.assertGreater(leak, 0.0)

    def test_an_event_on_a_frame_timestamp_counts_for_that_frame_and_a_later_one_does_not(self):
        """Frame state holds events up to and including the frame timestamp (the v5 rule)."""
        model, batch = self.models["aware"], self.batch
        frame_ms = int(batch["frame_ms"][0, 2])
        times = batch["events"][0, :, E_TIME].tolist()
        on_time, late = times.index(frame_ms), times.index(frame_ms + 1)
        with torch.no_grad():
            base = model(batch)[0]
            with_on_time = model(self.changed(events={on_time: {E_ARG: 3, E_ACTOR: 4, E_ASSIST: 77}}))[0]
            with_late = model(self.changed(events={late: {E_ARG: 3, E_ACTOR: 4, E_ASSIST: 77}}))[0]
        self.assertTrue(torch.equal(with_on_time[:2], base[:2]))
        self.assertNotEqual(float(with_on_time[2]), float(base[2]))
        self.assertTrue(torch.equal(with_late[:3], base[:3]))
        self.assertNotEqual(float(with_late[3]), float(base[3]))

    def test_both_sides_of_a_match_sum_to_one(self):
        for variant, model in self.models.items():
            with self.subTest(variant=variant):
                self.assertLess(checks.symmetry_gap(model, self.batch), checks.SYMMETRY_TOLERANCE)
                self.assertEqual(model(self.batch).dtype, torch.float32)
        # The raw model is not symmetric by itself: only the average over both orientations is.
        with torch.no_grad():
            raw = torch.sigmoid(self.models["aware"](self.batch)) + torch.sigmoid(self.models["aware"](swap_sides(self.batch)))
        self.assertGreater(float((raw - 1)[self.batch["frame_mask"]].abs().max()), checks.SYMMETRY_TOLERANCE)

    def test_run_checks_passes_on_a_causal_model_and_stops_on_a_leaking_one(self):
        result = checks.run_checks(self.models["blind"], self.batch)
        self.assertEqual((result["leakage"], result["swapIsInvolution"]), (0.0, True))
        causal = Block.forward
        with mock.patch.object(Block, "forward", lambda block, x, mask=None: causal(block, x, None)), self.assertRaises(SystemExit):
            checks.run_checks(self.models["blind"], self.batch)

    def test_only_the_champion_aware_model_reads_champion_keystone_and_spells(self):
        other = {**self.batch, **{name: self.batch[name].roll(1, dims=0) for name in ("champion", "keystone", "spells")}}
        with torch.no_grad():
            self.assertTrue(torch.equal(self.models["blind"](self.batch), self.models["blind"](other)))
            self.assertFalse(torch.equal(self.models["aware"](self.batch), self.models["aware"](other)))

    def test_a_match_scores_the_same_alone_and_next_to_longer_matches(self):
        model = self.models["aware"]
        with torch.no_grad():
            alone = model(collate(self.corpus, np.array([0])))[0]
            together = model(self.batch)[0, :alone.shape[0]]
            scored = neutral_probability(model, self.batch)
        self.assertLess(float((alone - together).abs().max()), 1e-5)
        self.assertTrue(bool(((scored > 0) & (scored < 1))[self.batch["frame_mask"]].all()))

    def test_every_frame_counts_once_in_the_loss(self):
        model, batch = self.models["aware"], self.batch
        with torch.no_grad():
            loss = float(train.frame_loss(model, batch, autocast=False)["win"])
            terms = []
            for side in (batch, swap_sides(batch)):
                logits, mask = model(side), side["frame_mask"]
                target = side["win"][:, None].expand_as(logits)
                terms.append(torch.nn.functional.binary_cross_entropy_with_logits(logits[mask], target[mask], reduction="sum"))
        frames = int(batch["frame_mask"].sum())
        self.assertEqual(frames, int(self.corpus.frame_count[:6].sum()))
        self.assertAlmostEqual(loss, float(sum(terms)) / (2 * frames), places=5)


if __name__ == "__main__":
    unittest.main()
