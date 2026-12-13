import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from test_serve import fixture

from tools.serve.prepare_review import pack
from tools.serve.ratings_corpus import extract, player_metrics
from tools.serve.ratings_train import fit_curve_changes
from tools.serve.review_features import WIDTH, roster


class RatingCorpusTests(unittest.TestCase):
    def test_curve_changes_exclude_cutoff_games_and_reset_at_boundaries(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            frames = np.zeros((12, WIDTH + 1), dtype=np.float32)
            frames[:, 0] = np.tile([0, 1, 2, 15, 25, 30], 2)
            frames[:, 1] = np.tile(np.arange(6) * 1000, 2)
            counts = np.array([6, 6])
            train = np.array([True, False])
            for name in ("alignment", "games"):
                np.savez(path / name, match_id=["A", "B"], counts=counts)
            np.save(path / "frames.npy", frames)
            probs = np.linspace(0.2, 0.8, 12)
            oof = path / "oof.npy"
            np.save(oof, probs)
            result = fit_curve_changes(path, oof, counts, train)
            self.assertTrue(all(stage["totalGold"] > 0 for stage in result))
            probs[6:] = 0.01
            np.save(oof, probs)
            self.assertEqual(result, fit_curve_changes(path, oof, counts, train))
            np.savez(path / "alignment.npz", match_id=["B", "A"], counts=counts)
            with self.assertRaisesRegex(ValueError, "disagree"):
                fit_curve_changes(path, oof, counts, train)

    def test_packed_rows_match_raw_without_reopening_archive(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "chunks").mkdir()
            record = fixture()
            info = record["match"]["info"]
            info["participants"].reverse()
            source = root / "match.json"
            source.write_text(json.dumps(record))
            mid = record["match"]["metadata"]["matchId"]
            path = root / "chunks" / "test.parquet"
            pack((path, [(mid, str(source))]))
            source.unlink()
            (root / "index.json").write_text(
                json.dumps([{"match_id": mid, "path": str(source), "timeline": True}])
            )
            (root / "chunks.json").write_text(json.dumps({str(source): [path.name, 0]}))
            players = roster(info)
            loadouts = np.array([[[p["championId"]] for p in players]])
            np.savez(root / "games.npz", match_id=[mid], loadouts=loadouts)
            extract(root, root / "ratings.npy")
            np.testing.assert_array_equal(
                np.load(root / "ratings.npy")[0], player_metrics(record, players)
            )
            np.testing.assert_array_equal(np.load(root / "ratings.ids.npy"), [mid])
