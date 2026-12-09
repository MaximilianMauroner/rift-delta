"""Properties of the state-model benchmark that its verdicts depend on.

Run with: python3 -m unittest discover -s tools/analytics -p "test_*.py"
"""

import unittest

import numpy as np

import benchmark_state_models as bm
import state_frames as sf


def simulated(matches=300, frames=25, seed=0):
    """Matches whose frames share one outcome; the true win probability drifts within a match."""
    rng = np.random.default_rng(seed)
    match = np.repeat(np.arange(matches), frames)
    minute = np.tile(np.arange(2, 2 + frames), matches).astype(np.float64)
    strength = rng.normal(0, 1, matches)
    truth = sf.sigmoid(strength[match] * minute / 10)
    y = (rng.random(matches) < sf.sigmoid(strength * 2.7)).astype(np.float64)[match]
    return y, minute, match, truth


class BucketTest(unittest.TestCase):
    def test_four_minute_buckets_end_with_forty_plus(self):
        labels = bm.bucket_labels(bm.FOUR_MINUTE_EDGES)
        index = bm.bucket_index(np.array([2, 3.9, 4, 39, 40, 55]), bm.FOUR_MINUTE_EDGES)
        self.assertEqual([labels[i] for i in index], ["0-4", "0-4", "4-8", "36-40", "40+", "40+"])
        self.assertEqual(bm.bucket_labels(bm.TEN_MINUTE_EDGES), ["0-10", "10-20", "20-30", "30-40", "40+"])


class MetricTest(unittest.TestCase):
    def test_ece_is_the_frame_weighted_bin_gap(self):
        y = np.array([1, 0, 1, 1], dtype=float)
        p = np.array([0.15, 0.15, 0.85, 0.85])
        # Bin 1: observed 0.5 vs 0.15 (2 frames); bin 8: observed 1.0 vs 0.85 (2 frames).
        self.assertAlmostEqual(bm.ece(y, p, 10), (2 * 0.35 + 2 * 0.15) / 4)

    def test_calibration_slope_reads_overconfidence(self):
        rng = np.random.default_rng(1)
        truth = sf.sigmoid(rng.normal(0, 1.5, 60_000))
        y = (rng.random(len(truth)) < truth).astype(float)
        (intercept, slope), _ = bm.calibration_fit(y, sf.sigmoid(2 * sf.logit(truth)))
        self.assertAlmostEqual(slope, 0.5, delta=0.03)
        self.assertAlmostEqual(intercept, 0.0, delta=0.03)
        (_, calibrated), _ = bm.calibration_fit(y, truth)
        self.assertAlmostEqual(calibrated, 1.0, delta=0.05)


class PairedBootstrapTest(unittest.TestCase):
    def test_identical_candidates_differ_by_exactly_zero(self):
        y, minute, match, truth = simulated()
        result = bm.benchmark(y, minute, match, {"a": truth, "b": truth.copy()}, replicates=100)
        for metric in bm.INTERVAL_METRICS:
            diff = result["overall"]["differences"][0][metric]
            self.assertEqual((diff["difference"], diff["low"], diff["high"]), (0.0, 0.0, 0.0), metric)

    def test_ece_has_no_interval(self):
        """ECE sums absolute gaps, so bootstrap noise only raises it: its replicates would not centre on the estimate."""
        y, minute, match, truth = simulated()
        result = bm.benchmark(y, minute, match, {"a": truth, "b": truth.copy()}, replicates=50)
        self.assertNotIn("ece20Low", result["overall"]["candidates"]["a"])
        self.assertEqual(result["overall"]["differences"][0]["ece20"], {"difference": 0.0})

    def test_a_better_candidate_gets_an_interval_below_zero(self):
        y, minute, match, truth = simulated(seed=2)
        noisy = sf.sigmoid(sf.logit(truth) + np.random.default_rng(3).normal(0, 0.8, len(truth)))
        result = bm.benchmark(y, minute, match, {"truth": truth, "noisy": noisy}, replicates=200)
        diff = result["overall"]["differences"][0]
        self.assertLess(diff["logLoss"]["high"], 0)
        self.assertEqual(bm.verdict(diff["logLoss"], "logLoss"), "better")
        self.assertEqual(bm.verdict(diff["accuracy"], "accuracy"), "better")

    def test_match_clustering_widens_intervals_when_frames_share_an_outcome(self):
        y, minute, match, truth = simulated(matches=120, seed=4)
        shifted = sf.sigmoid(sf.logit(truth) + 0.3)
        clustered = bm.benchmark(y, minute, match, {"a": truth, "b": shifted}, replicates=200)
        frames = bm.benchmark(y, minute, np.arange(len(y)), {"a": truth, "b": shifted}, replicates=200)
        width = lambda result: result["overall"]["differences"][0]["logLoss"]["high"] - result["overall"]["differences"][0]["logLoss"]["low"]
        self.assertGreater(width(clustered), 2 * width(frames))

    def test_score_bootstrap_slope_spread_matches_exact_refits(self):
        y, _, match, truth = simulated(matches=300, seed=5)
        p = sf.sigmoid(1.4 * sf.logit(truth))
        boot = bm.ClusterBootstrap(match, replicates=150, seed=9)
        one_step = boot.replicate_calibration(y, p)[:, 1]
        exact = []
        z = sf.logit(p)
        design = np.stack([np.ones(len(z)), z], axis=1)
        for weights in boot.draws[:, boot.group]:
            beta = np.array([0.0, 1.0])
            for _ in range(8):
                q = sf.sigmoid(design @ beta)
                hessian = (design * (weights * q * (1 - q))[:, None]).T @ design
                beta -= np.linalg.solve(hessian, design.T @ (weights * (q - y)))
            exact.append(beta[1])
        self.assertAlmostEqual(np.std(one_step) / np.std(exact), 1.0, delta=0.1)
        np.testing.assert_allclose(boot.refit_calibration(y, p, batch=40)[:, 1], exact, atol=1e-6)

    def test_bucket_cells_use_only_their_frames(self):
        y, minute, match, truth = simulated(frames=45, seed=6)
        result = bm.benchmark(y, minute, match, {"a": truth, "b": truth * 0.9 + 0.05}, replicates=50)
        late = result["fourMinute"]["40+"]
        self.assertEqual(late["frames"], int(np.sum(minute >= 40)))
        self.assertAlmostEqual(late["candidates"]["a"]["logLoss"],
                               float(bm.frame_losses(y[minute >= 40], truth[minute >= 40])["logLoss"].mean()))


if __name__ == "__main__":
    unittest.main()
