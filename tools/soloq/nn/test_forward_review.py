import unittest

import numpy as np

try:
    import torch
    from forward_review import folds
    from train_review import Timeline, competing_risks
except ModuleNotFoundError as e:
    if e.name not in {"torch", "lightgbm", "orjson", "scipy", "sklearn"}:
        raise
    torch = None


@unittest.skipIf(torch is None, "Requires the local review training environment")
class ForwardTests(unittest.TestCase):
    def test_purge_and_disjoint_predictions(self):
        starts = np.arange(1200)
        ends = starts + 4
        used = np.zeros(len(starts), int)
        for train, tune, cal, test in folds(starts, ends):
            for a, b in [(train, tune), (tune, cal), (cal, test)]:
                self.assertLess(ends[a].max(), starts[b].min())
            used[test] += 1
        self.assertEqual(used.max(), 1)
        self.assertEqual(used[0], 0)

    def test_champion_prior_shrinks_noise_and_is_side_symmetric(self):
        from scipy import sparse
        from train_review import champion_variance

        design = sparse.csr_matrix(np.tile([1.0, -1.0], (100, 1)))
        balanced = np.tile([0, 1], 50)
        wins = np.ones(100)
        noise = champion_variance(design, balanced)
        signal = champion_variance(design, wins)
        self.assertGreater(signal, noise)
        self.assertGreater(noise, 0)
        self.assertEqual(champion_variance(-design, 1 - wins), signal)

    def test_risk_censoring_symmetry_and_prefix(self):
        elder = torch.zeros((1, 4, 76))
        elder[0, 1:3, 60] = 1
        self.assertEqual(competing_risks(elder).tolist(), [[3, 0, 0]])
        self.assertEqual(competing_risks(-elder).tolist(), [[4, 0, 0]])
        x = torch.zeros((1, 5, 40))
        x[:, 1:, 31] = 1
        x[:, 2:, 32] = -1
        x[:, 3:, 37] = 1
        x[:, 3:, 31] = 2
        self.assertEqual(competing_risks(x).tolist(), [[1, 4, 7, 0]])
        self.assertEqual(competing_risks(-x).tolist(), [[2, 3, 7, 0]])
        model = Timeline(np.ones(40)).eval()
        with torch.no_grad():
            torch.testing.assert_close(model(x[:, :3]), model(x)[:, :3])

    def test_out_of_fold_calibration_never_reads_test_outcomes(self):
        import tempfile
        from pathlib import Path

        from train_review import reliability

        from tools.serve.raw_hybrid import calibrated_timeline

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "oof.npy"
            games = {
                "counts": np.array([3, 3, 3]),
                "match_id": np.arange(3),
                "wins": np.array([1.0, 0.0, 1.0]),
            }
            np.savez(path.with_name("alignment.npz"), **games)
            np.save(path, np.linspace(0.1, 0.9, 9))
            minutes = np.tile([0.0, 20.0, 40.0], 3)
            fit = np.array([True, True, False])
            base = [[0.0, 1.0, 2.0], [0.5, 0.75, 0.9]]
            knots = reliability(path, games, fit, minutes, base)
            games["wins"][2] = 0
            self.assertEqual(knots, reliability(path, games, fit, minutes, base))
            logits = np.linspace(-2, 2, 9)
            np.testing.assert_allclose(
                calibrated_timeline(logits, minutes, knots)
                + calibrated_timeline(-logits, minutes, knots),
                1,
            )
            games["match_id"][1] = 4
            with self.assertRaisesRegex(ValueError, "Mismatched"):
                reliability(path, games, fit, minutes, base)
