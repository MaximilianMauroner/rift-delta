"""The side swap, the causal mask and the loss of the timeline Transformer, in float32.

These tests need PyTorch and are skipped without it (CI installs only NumPy). train.py runs the
same leakage and symmetry checks on real matches before and after every training run.

Run with: python3 -m unittest discover -s tools/soloq/nn -p "test_*.py"
"""

import hashlib
import json
import tempfile
from dataclasses import asdict, replace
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
    import score
    import train
    from batches import collate, swap_sides
    from corpus import fit_scales, load_corpus
    from model import Block, ModelConfig, TimelineModel, neutral_probability, save_model, load_model


@unittest.skipIf(torch is None, "PyTorch is not installed")
class ModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.corpus = testing.synthetic_corpus(Path(cls.enterClassContext(tempfile.TemporaryDirectory())))
        cls.batch = collate(cls.corpus, np.arange(6))
        cls.history_batch = {**cls.batch, "history": torch.arange(360, dtype=torch.float32).reshape(6, 10, 6) + 20}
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
        if config.history_features:
            scales.update(history_mean=np.arange(config.history_features, dtype=np.float32) + 5,
                          history_std=np.arange(config.history_features, dtype=np.float32) + 2)
        model = TimelineModel(config, scales, corpus.champion_stats).eval()
        with torch.no_grad():
            model.head.weight.normal_()  # an untrained head is near zero; this makes every difference visible
        return model

    def test_default_model_matches_the_baseline_parameter_names_shapes_and_config(self):
        model = self.models["aware"]
        # Signatures of the same small model at baseline commit 60b6aa80c.
        signature = lambda pairs: hashlib.sha256(json.dumps([(name, list(value.shape)) for name, value in pairs]).encode()).hexdigest()
        self.assertEqual(signature(model.named_parameters()), "72666188ebe41dcbbdabf9dace4bf42bfe5910f75fb108b1758718ea13e501d0")
        self.assertEqual(signature(model.state_dict().items()), "732515acdba89ac0921a8eebde930ae88bd0b9ec405049918f306a63ebe78076")
        required = {name: getattr(model.config, name) for name in ("champions", "keystones", "spells", "items", "champion_stats",
                                                                  "player_width", "team_width", "soul_width")}
        default = ModelConfig(**required)
        self.assertEqual(asdict(default), {**required, "champion_aware": True, "width": 128, "heads": 4, "player_layers": 1,
                                          "temporal_layers": 4, "dropout": .1, "time_frequencies": 16, "platforms": 0,
                                          "patches": 0, "v5_features": 0, "auxiliary": False, "history_features": 0,
                                          "history_dropout": 0.0, "inactive": False})
        explicit = TimelineModel(replace(model.config, history_features=0, inactive=False)).eval()
        explicit.load_state_dict(model.state_dict())
        extra = {**self.batch, "history": torch.randn(6, 10, 6)}
        with torch.no_grad():
            self.assertTrue(torch.equal(explicit(extra), model(self.batch)))

    def test_old_checkpoints_load_without_the_new_config_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            model = self.models["aware"]
            config = {name: value for name, value in asdict(model.config).items()
                      if name not in ("history_features", "history_dropout", "inactive")}
            torch.save({"config": config, "state": model.state_dict()}, path / "model.pt")
            loaded = load_model(path, "cpu").eval()
            with torch.no_grad():
                self.assertTrue(torch.equal(loaded(self.batch), model(self.batch)))

    def test_history_and_inactive_options_pass_both_checks_and_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            testing.synthetic_corpus(path)
            for history, inactive in ((6, False), (0, True), (6, True), (30, False), (30, True)):
                with self.subTest(history=history, inactive=inactive):
                    corpus = load_corpus(path / "packed", inactive=inactive)
                    if history:
                        corpus.history = np.random.default_rng(42).normal(size=(len(corpus.match_id), 10, history)).astype(np.float32)
                    config = replace(self.models["aware"].config, player_width=corpus.players.shape[2],
                                     history_features=history, history_dropout=0.4, inactive=inactive)
                    model = TimelineModel(config, fit_scales(corpus, np.arange(4)), corpus.champion_stats).eval()
                    batch = collate(corpus, np.arange(6))
                    result = checks.run_checks(model, batch)
                    self.assertEqual(result["leakage"], 0)
                    self.assertTrue(result["swapIsInvolution"])
                    if history:
                        self.assertTrue(torch.equal(swap_sides(batch)["history"][:, 5:], batch["history"][:, :5]))
                        other = {**batch, "history": batch["history"] + 2}
                        with torch.no_grad():
                            self.assertFalse(torch.equal(model(batch), model(other)))
                    save_model(path, model)
                    loaded = load_model(path, "cpu").eval()
                    self.assertEqual(loaded.config, config)
                    with torch.no_grad():
                        self.assertTrue(torch.equal(loaded(batch), model(batch)))

    def test_zero_history_dropout_matches_the_original_history_path_bit_for_bit(self):
        model = self.model(True, history_features=6, history_dropout=0.0, dropout=0.0)
        batch = {**self.history_batch, "history_mask": torch.ones(6, 10, dtype=torch.bool)}
        with torch.no_grad():
            champion = batch["champion"]
            slots = model.slot + model.has_role(batch["has_role"][..., None])
            slots = (slots + model.champion(champion) + model.champion_stats_in(model.champion_stats[champion])
                     + model.keystone(batch["keystone"]) + model.spell(batch["spells"]).sum(dim=2))
            slots = slots + model.history_in((batch["history"] - model.history_mean) / model.history_std)
            for training in (True, False):
                with self.subTest(training=training):
                    model.train(training)
                    rng = torch.get_rng_state()
                    actual = model(batch)
                    self.assertTrue(torch.equal(rng, torch.get_rng_state()))
                    with mock.patch.object(model, "slot_tokens", return_value=slots):
                        self.assertTrue(torch.equal(actual, model(batch)))

    def test_history_dropout_is_a_no_op_in_eval_even_with_a_supplied_mask(self):
        model = self.model(True, history_features=6, history_dropout=1.0, dropout=0.0)
        batch = {**self.history_batch, "history_mask": torch.ones(6, 10, dtype=torch.bool)}
        with torch.no_grad():
            rng = torch.get_rng_state()
            actual = model(batch)
            self.assertTrue(torch.equal(rng, torch.get_rng_state()))
            model.config = replace(model.config, history_dropout=0.0)
            self.assertTrue(torch.equal(actual, model(self.history_batch)))

    def test_history_dropout_masks_whole_standardised_players_at_the_expected_rate(self):
        batch = {name: self.history_batch[name].repeat((200,) + (1,) * (self.history_batch[name].ndim - 1))
                 for name in ("champion", "keystone", "spells", "has_role", "history")}
        for probability in (0.35, 1.0):
            with self.subTest(probability=probability):
                model = self.model(True, history_features=6, history_dropout=probability).train()
                seen = []
                with torch.no_grad(), model.history_in.register_forward_pre_hook(lambda module, args: seen.append(args[0])):
                    model.slot_tokens(batch)
                history = seen[0]
                dropped = (history == 0).all(dim=-1)
                self.assertTrue(torch.equal(dropped, (history == 0).any(dim=-1)))
                self.assertAlmostEqual(float(dropped.float().mean()), probability, delta=0.02)
                expected = (batch["history"] - model.history_mean) / model.history_std
                self.assertTrue(torch.equal(history[~dropped], expected[~dropped]))
                for slot in range(10):
                    self.assertAlmostEqual(float(dropped[:, slot].float().mean()), probability, delta=0.05)
                if probability < 1:
                    self.assertFalse(torch.equal(dropped, dropped[:, :1].expand_as(dropped)))
                    self.assertFalse(torch.equal(dropped, dropped[:1].expand_as(dropped)))

    def test_history_dropout_keeps_the_same_players_masked_in_both_training_views(self):
        model = self.model(True, history_features=6, history_dropout=0.5, dropout=0.0).train()
        seen = []
        original = self.history_batch["history"].clone()
        with torch.no_grad(), model.history_in.register_forward_pre_hook(lambda module, args: seen.append(args[0])):
            train.frame_loss(model, self.history_batch, autocast=None)
        own, other = seen[0].chunk(2)
        self.assertTrue(torch.equal(other, own.roll(5, dims=1)))
        dropped = (own == 0).all(dim=-1)
        self.assertTrue(dropped.any() and (~dropped).any())
        self.assertFalse(torch.equal(dropped, dropped.roll(5, dims=1)))
        self.assertTrue(checks.swap_is_involution({**self.history_batch, "history_mask": dropped}))
        self.assertTrue(torch.equal(self.history_batch["history"], original))
        self.assertNotIn("history_mask", self.history_batch)

    def test_history_checkpoint_without_dropout_loads_with_zero_dropout(self):
        model = self.model(True, history_features=6)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            config = {name: value for name, value in asdict(model.config).items() if name != "history_dropout"}
            torch.save({"config": config, "state": model.state_dict()}, path / "model.pt")
            loaded = load_model(path, "cpu").eval()
            self.assertEqual(loaded.config.history_dropout, 0.0)
            with torch.no_grad():
                self.assertTrue(torch.equal(loaded(self.history_batch), model(self.history_batch)))

    def test_history_dropout_flag_rejects_invalid_probabilities_before_reading_data(self):
        for probability in ("-0.1", "1.1", "nan", "inf"):
            with self.subTest(probability=probability), self.assertRaisesRegex(SystemExit, "2"):
                train.main(["--packed", "unused", "--frozen", "unused", "--out", "unused", "--seed", "1",
                            f"--history-dropout={probability}"])

    def test_score_requires_history_exactly_when_the_model_does(self):
        model = self.models["aware"]
        for trained, supplied in ((False, True), (True, False)):
            configured = mock.Mock(config=replace(model.config, history_features=6 if trained else 0))
            args = ["--packed", "unused", "--frozen", "unused", "--run", "unused"]
            if supplied:
                args += ["--history", "unused.npz"]
            with mock.patch.object(score, "load_model", return_value=configured), self.assertRaisesRegex(SystemExit, "--history"):
                score.main(args)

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
        parts = train.frame_loss(model, self.batch, None, 0.1, self.columns)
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
            loss = float(train.frame_loss(model, batch, autocast=None)["win"])
            terms = []
            for side in (batch, swap_sides(batch)):
                logits, mask = model(side), side["frame_mask"]
                target = side["win"][:, None].expand_as(logits)
                terms.append(torch.nn.functional.binary_cross_entropy_with_logits(logits[mask], target[mask], reduction="sum"))
        frames = int(batch["frame_mask"].sum())
        self.assertEqual(frames, int(self.corpus.frame_count[:6].sum()))
        self.assertAlmostEqual(loss, float(sum(terms)) / (2 * frames), places=5)

    def test_pooled_v5_scales_match_both_views_and_preserve_checks(self):
        corpus, matches = self.corpus, np.array([0, 1, 2])
        original = fit_scales(corpus, matches)
        explicit = fit_scales(corpus, matches, pooled_v5=False)
        for name in original:
            np.testing.assert_array_equal(original[name], explicit[name])
        pooled = fit_scales(corpus, matches, pooled_v5=True)
        rows = corpus.v5[corpus.frame_rows(matches)]
        both = np.concatenate((rows, sf.swap_features(rows))).astype(np.float64)
        np.testing.assert_allclose(pooled["v5_mean"], both.mean(axis=0), rtol=1e-6, atol=1e-5)
        np.testing.assert_allclose(pooled["v5_std"], np.maximum(both.std(axis=0), 1e-6), rtol=1e-6, atol=1e-5)
        for name in original:
            if not name.startswith("v5_"):
                np.testing.assert_array_equal(original[name], pooled[name])
        model = TimelineModel(self.models["options"].config, pooled, corpus.champion_stats).eval()
        result = checks.run_checks(model, self.batch)
        self.assertEqual(result["leakage"], 0)
        self.assertLess(result["symmetry"], checks.SYMMETRY_TOLERANCE)

    def test_ema_warmup_and_fixed_decay(self):
        model = torch.nn.Linear(1, 1, bias=False)
        with torch.no_grad():
            model.weight.fill_(1)
        warm = torch.optim.swa_utils.AveragedModel(model, multi_avg_fn=train.ema_warmup(0.998))
        fixed = torch.optim.swa_utils.AveragedModel(model, multi_avg_fn=torch.optim.swa_utils.get_ema_multi_avg_fn(0.998))
        warm.update_parameters(model)
        fixed.update_parameters(model)
        with torch.no_grad():
            model.weight.fill_(3)
        warm.update_parameters(model)
        fixed.update_parameters(model)
        self.assertAlmostEqual(float(warm.module.weight.item()), 1 * (2 / 11) + 3 * (9 / 11), places=6)
        self.assertAlmostEqual(float(fixed.module.weight.item()), 1 * .998 + 3 * .002, places=6)
        values = [torch.tensor([1.0])]
        train.ema_warmup(.998)(values, [torch.tensor([3.0])], torch.tensor(10000))
        self.assertAlmostEqual(values[0].item(), 1 * .998 + 3 * .002, places=6)
        self.assertEqual(checks.run_checks(self.models["options"], self.batch)["leakage"], 0)

    def test_neutral_loss_matches_scoring_and_has_gradients(self):
        model, batch = self.models["options"], self.batch
        default = train.frame_loss(model, batch, None)["win"]
        explicit = train.frame_loss(model, batch, None, neutral_loss=False)["win"]
        self.assertTrue(torch.equal(default, explicit))
        loss = train.frame_loss(model, batch, None, neutral_loss=True)["win"]
        probability = neutral_probability(model, batch)
        mask = batch["frame_mask"]
        target = batch["win"][:, None].expand_as(probability)
        expected = torch.nn.functional.binary_cross_entropy(probability[mask], target[mask].double())
        self.assertAlmostEqual(loss.item(), expected.item(), places=6)
        model.zero_grad(set_to_none=True)
        loss.backward()
        self.assertTrue(torch.isfinite(model.head.weight.grad).all())
        self.assertGreater(model.head.weight.grad.abs().sum().item(), 0)
        result = checks.run_checks(model, batch)
        self.assertEqual(result["leakage"], 0)
        self.assertLess(result["symmetry"], checks.SYMMETRY_TOLERANCE)


if __name__ == "__main__":
    unittest.main()
