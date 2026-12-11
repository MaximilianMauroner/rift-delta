import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pressure import evaluate, prepare

try:
    import torch
except ModuleNotFoundError:
    torch = None
else:
    from pressure import train


class PressureTest(unittest.TestCase):
    def test_scoring_day_excludes_both_fit_and_extras_only_on_scoring_platform(self):
        code, cutoff = prepare.development_split(
            np.array([0, 0, 4, 4, 1, 2, 3]),
            prepare.DAY + np.array([-1, 0, 1, 1, 10, 20, 30]),
            np.array(["EUW1"] * 3 + ["NA1"] + ["EUW1"] * 3),
            "EUW1",
        )
        self.assertEqual(cutoff, prepare.DAY)
        np.testing.assert_array_equal(code, [0, -1, -1, 0, 1, 2, 3])

    def test_shared_match_pairs_count_multiple_teammates_once(self):
        players, pair = evaluate.shared_pairs([["a", "b"], ["a", "b"], ["b", "c"], ["d", "e"]])
        self.assertEqual(players, 5)
        self.assertEqual(set(map(tuple, pair.T)), {(0, 1), (0, 2), (1, 2)})

    def test_selective_baseline(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pred.npz"
            v = [1, 2, 3, 4]
            np.savez_compressed(
                path, minute=v, match_id=v, y=v, raw=v, split=["earlyStop", "test", "earlyStop", "calibrate"]
            )
            np.testing.assert_array_equal(evaluate.selected(path, "earlyStop")["raw"], [1, 3])
            with self.assertRaises(ValueError):
                evaluate.selected(path, "test")

    def test_history_does_not_read_current_or_unfinished_match(self):
        def game(mid, start, end):
            players = [(str(i), i, "TOP", True) for i in range(10)]
            return prepare.ph.Match(mid, "EUW1", "16.23", start, end, players, np.ones((10, 8)))

        games = [game("a", 1, 5), game("b", 2, 4), game("c", 4, 7)]
        split = {"a": 0, "b": 1, "c": 2}
        before = prepare.histories(games, split)
        np.testing.assert_allclose(before[:, 0, 0], [0, 0, np.log(2)])
        games[-1].performance *= 50
        games[-1].players[0] = ("0", 0, "JUNGLE", False)
        np.testing.assert_array_equal(before, prepare.histories(games, split))

    def test_event_window_excludes_future_and_other_games(self):
        events = np.array([[110000, 1, 0], [120000, 1, 0], [120001, 1, 1], [119999, 1, 1]])
        _, fight = prepare.frame_features(
            np.ones((2, 10, 25)),
            np.zeros((2, 2, 22)),
            np.array([2, 2]),
            {"eventTypes": {"CHAMPION_KILL": 1}},
            np.array([120000, 120000]),
            events,
            np.array([0, 1]),
            np.array([0, 0, 0, 1]),
        )
        np.testing.assert_array_equal(fight[:, :, -4], [[1, 0], [0, 1]])
        np.testing.assert_array_equal(fight[:, :, -3], [[2, 0], [0, 1]])

    def test_scaling_and_alignment(self):
        _, mean, std = prepare.encode(np.array([[1.0], [3.0], [200.0]]), np.array([True, True, False]))
        np.testing.assert_array_equal([mean, std], [[2], [1]])
        champ = np.arange(10)[None, :]
        other = champ[:, ::-1]
        _, aligned, _ = prepare.align(champ, other, other[:, :, None])
        np.testing.assert_array_equal(aligned[:, :, 0], champ)
        with self.assertRaises(ValueError):
            prepare.align(champ, other + 1, other[:, :, None])

    @unittest.skipIf(torch is None, "Needs PyTorch")
    def test_all_variants_are_causal_and_antisymmetric(self):
        torch.manual_seed(17)
        x = torch.randn(3, 5, 2, 73)
        h = torch.randn(3, 10, 34)
        champ = torch.arange(30).reshape(3, 10)
        m = torch.arange(2, 7).expand(3, 5)
        for name in ("base", "pressure", "memory", "regular", "prior", "trend", "steady"):
            with self.subTest(name=name), torch.no_grad():
                model = train.Model(name).eval()
                logits, _ = model(x, m, h, champ)
                prefix, _ = model(x[:, :2], m[:, :2], h, champ)
                flipped, _ = model(x.flip(2), m, h.roll(5, 1), champ.roll(5, 1))
                torch.testing.assert_close(prefix, logits[:, :2])
                torch.testing.assert_close(flipped, -logits)

    @unittest.skipIf(torch is None, "Needs PyTorch")
    def test_check_labels_and_test_rows_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.npz"
            for code in [[0, 1, 2], [0, 1, 3]]:
                np.savez(path, x=[], h=[], minute=[], champ=[], length=[], code=code, y=[1, 0, 1])
                with self.assertRaises(ValueError):
                    train.Data(path, "cpu")
