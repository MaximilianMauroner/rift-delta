import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from test_serve import fixture

from tools.serve import trajectory
from tools.serve.map_state import FIELDS, pressure
from tools.serve.review_alignment import (
    file_hash,
    fingerprint,
    validate_alignment,
    validate_forecasts,
)
from tools.serve.review_features import WIDTH


class TrajectoryTests(unittest.TestCase):
    def test_features_use_only_observable_events_and_expire_buffs(self):
        record = fixture()
        players = record["match"]["info"]["participants"]
        frames = record["timeline"]["info"]["frames"]
        kill = {
            "type": "ELITE_MONSTER_KILL",
            "killerTeamId": 100,
            "monsterType": "DRAGON",
        }
        frames[1]["events"] = [kill] * 3
        frames[2]["events"] = [kill]
        frames[3]["events"] = [dict(kill, monsterSubType="ELDER_DRAGON")]
        frames[4]["events"] = [{"type": "CHAMPION_KILL", "victimId": 1}]
        frames[6]["events"] = [
            {"type": "BUILDING_KILL", "towerType": "NEXUS_TURRET", "teamId": 200}
        ]
        features = pressure(players, frames)

        def value(i, name):
            return features[i, FIELDS.index(name)]

        self.assertEqual(value(1, "soulPoint"), 1)
        self.assertEqual(value(1, "soul"), 0)
        self.assertEqual(value(2, "soul"), 1)
        self.assertEqual(value(3, "elderSeconds"), 150)
        self.assertEqual(value(4, "elderPlayers"), 4)
        self.assertEqual(value(6, "elderSeconds"), 0)
        self.assertEqual(value(6, "NEXUS_TURRET"), 1)
        frames[6]["events"].clear()
        np.testing.assert_array_equal(features[:6], pressure(players, frames)[:6])
        frames[6]["events"].append(dict(kill, timestamp=999999))
        with self.assertRaisesRegex(ValueError, "Future"):
            pressure(players, frames)

    def test_positions_rotate_with_team_and_do_not_use_roster_order(self):
        record = fixture()
        players = record["match"]["info"]["participants"]
        frame = record["timeline"]["info"]["frames"][2]
        for i, p in enumerate(frame["participantFrames"].values()):
            p.update(
                championStats={"health": 400 + i, "healthMax": 500},
                position={"x": 1200 * i, "y": 1100 * i},
            )
        original = pressure(players, [frame])
        for player in players:
            player["teamId"] = 300 - player["teamId"]
        for p in frame["participantFrames"].values():
            p["position"] = {k: 15000 - v for k, v in p["position"].items()}
        np.testing.assert_allclose(
            pressure(players[::-1], [frame]), -original, atol=1e-6
        )

    def test_adjustment_is_causal_and_antisymmetric_across_game_boundaries(self):
        counts = np.array([5, 0, 5])
        p = np.linspace(0.25, 0.68, 10)
        raw = np.arange(10 * (WIDTH + 1), dtype=np.float32).reshape(10, -1)
        t = raw[:, 0] = np.tile(np.arange(5), 2)
        x = trajectory.design(raw, None, p, counts)
        train = np.array([True, False, False])
        weights = trajectory.fit(x, t, p, counts, np.array([1, 1, 1]), train)
        alt = trajectory.fit(x, t, p, counts, np.array([1, 0, 0]), train)
        np.testing.assert_array_equal(weights, alt)
        np.testing.assert_allclose(
            x[5:], trajectory.design(raw[5:], None, p[5:], np.array([5]))
        )
        y = trajectory.adjust(p, t, x, weights)
        np.testing.assert_allclose(y + trajectory.adjust(1 - p, t, -x, weights), 1)
        self.assertEqual(y[5], p[5])
        p[7:] = 0.96
        changed = trajectory.design(raw, None, p, counts)
        np.testing.assert_array_equal(
            y[:7], trajectory.adjust(p, t, changed, weights)[:7]
        )

    def test_pressure_interactions_are_side_odd_and_ignore_recorded_roles(self):
        rng = np.random.default_rng(42)
        counts = np.array([4, 3])
        raw = rng.normal(size=(7, WIDTH + 1))
        raw[:, 0] = [0, 1, 2, 3, 0, 1, 2]
        state = rng.normal(size=(7, len(FIELDS)))
        p = rng.uniform(0.01, 0.99, 7)
        x = trajectory.design(raw, state, p, counts)
        mirror = -raw
        mirror[:, 0] = raw[:, 0]
        mirror[:, 31:41] = 1000000
        np.testing.assert_allclose(
            x, -trajectory.design(mirror, -state, 1 - p, counts), atol=1e-6
        )

    def test_alignment_rejects_stale_frames_with_identical_counts(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            for name in ("frames.npy", "games.npz", "changes.jsonl"):
                (path / name).write_bytes(b"fixture")
            np.savez(path / "alignment.npz", corpus=fingerprint(path))
            validate_alignment(path, path)
            (path / "frames.npy").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "original review features"):
                validate_alignment(path, path)

    def test_partial_rerun_cannot_mix_prediction_stages(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            for name in ("frames.npy", "games.npz", "changes.jsonl"):
                (path / name).write_bytes(b"fixture")
            corpus = fingerprint(path)
            np.savez(path / "alignment.npz", corpus=corpus)
            hashes = {}
            for name in ("oof.npy", "pregame.npy", "calibrated.npy", "adjusted.npy"):
                np.save(path / name, [0.6])
                hashes[name] = file_hash(path / name)
            (path / "adjusted.json").write_text(
                json.dumps({"corpus": corpus, "predictions": hashes})
            )
            self.assertEqual(validate_forecasts(path, path / "adjusted.npy"), corpus)
            with self.assertRaisesRegex(ValueError, "Expected adjusted.npy"):
                validate_forecasts(path, path / "calibrated.npy")
            np.save(path / "pregame.npy", [0.4])
            with self.assertRaisesRegex(ValueError, "pregame.npy"):
                validate_forecasts(path, path / "adjusted.npy")
