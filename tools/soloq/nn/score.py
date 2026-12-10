#!/usr/bin/env python3
"""Score a trained timeline Transformer on the v5 splits and write its predictions.

Writes <run>/predictions.npz with one row per minute frame: the side-neutral V for blue (`raw`) and
P(blue wins) after the minute calibrator (`p`). The calibrator has the v5 form (a blue-side term
and a slope, both functions of the minute) and is fit on the calibrate split only. The test split
is left out unless --include-test is given; each time it is scored, a line goes to
<run>/test-scores.jsonl.

python3 tools/soloq/nn/score.py --packed <packed dir> --frozen <frozen v5 dir> --run <run dir> [--include-test]
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "analytics"))

import state_frames as sf  # noqa: E402

from batches import collate  # noqa: E402
from corpus import Corpus, load_corpus, load_history  # noqa: E402
from model import TimelineModel, load_model, neutral_probability  # noqa: E402
from views import SPLITS, assign_splits, check_complete, load_frozen, save_predictions  # noqa: E402

CALIBRATOR_DEGREE = 3
CALIBRATOR_LAMBDA = 1.0


@torch.no_grad()
def predict(model: TimelineModel, corpus: Corpus, matches: np.ndarray, device: torch.device | str,
            batch_size: int = 256) -> dict[str, np.ndarray]:
    """Side-neutral V for blue at every minute frame of `matches`, with the frame's match, minute and result."""
    model.eval()
    lengths = corpus.frame_count + corpus.event_count
    order = np.asarray(matches)[np.argsort(-lengths[matches], kind="stable")]
    columns: dict[str, list[np.ndarray]] = {"match": [], "minute": [], "y": [], "raw": []}
    for start in range(0, len(order), batch_size):
        chunk = order[start:start + batch_size]
        batch = collate(corpus, chunk, device)
        mask = batch["frame_mask"]
        columns["raw"].append(neutral_probability(model, batch)[mask].cpu().numpy())
        columns["minute"].append(batch["minute"][mask].cpu().numpy())
        columns["match"].append(np.repeat(chunk, corpus.frame_count[chunk]))
        columns["y"].append(np.repeat(corpus.blue_win[chunk], corpus.frame_count[chunk]))
    return {name: np.concatenate(values) for name, values in columns.items()}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--packed", required=True, help="Directory written by pack_shards.py")
    parser.add_argument("--frozen", required=True, help="Frozen game-state v5 directory (model-card.json, dataset-match-ids.txt)")
    parser.add_argument("--run", required=True, help="Run directory written by train.py")
    parser.add_argument("--history", type=Path, help="The pre-game player-history .npz used for training")
    parser.add_argument("--include-test", action="store_true", help="Also score the test split and record that it was scored")
    parser.add_argument("--partial", action="store_true", help="Allow a corpus that holds only part of the frozen splits")
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = parser.parse_args(argv)

    run_dir = Path(args.run)
    model = load_model(run_dir, args.device)
    if bool(model.config.history_features) != bool(args.history):
        raise SystemExit("--history must be supplied exactly when the saved model was trained with history")
    corpus, frozen = load_corpus(Path(args.packed), inactive=model.config.inactive), load_frozen(Path(args.frozen))
    if args.history:
        load_history(args.history, corpus)
        if corpus.history.shape[2] != model.config.history_features:
            raise SystemExit("The history feature width differs from the saved model")
    split = assign_splits(corpus.match_id, corpus.game_creation, corpus.platform_name, corpus.patch_name, frozen)
    if not args.partial:
        check_complete(split, corpus.frame_count, frozen)
    names = [name for name in SPLITS[1:] if name != "test" or args.include_test]
    scored = {name: predict(model, corpus, np.flatnonzero(split == SPLITS.index(name)), args.device) for name in names}
    fit = scored["calibrate"]
    calibrator = sf.fit_calibrator(fit["raw"], fit["minute"], fit["y"], CALIBRATOR_DEGREE, CALIBRATOR_LAMBDA, ())
    (run_dir / "calibrator.json").write_text(json.dumps(calibrator, indent=2) + "\n", encoding="utf8")

    summary = {}
    for name, rows in scored.items():
        rows["p"] = sf.apply_calibrator(calibrator, rows["raw"], rows["minute"])
        summary[name] = {"raw": sf.summarize(rows["y"], rows["raw"]), "calibrated": sf.summarize(rows["y"], rows["p"])}
    joined = {key: np.concatenate([rows[key] for rows in scored.values()]) for key in ("match", "minute", "y", "raw", "p")}
    save_predictions(run_dir / "predictions.npz", match_id=corpus.match_id[joined.pop("match")], **joined,
                     split=np.concatenate([np.full(len(rows["y"]), name) for name, rows in scored.items()]))
    if args.include_test:
        with (run_dir / "test-scores.jsonl").open("a", encoding="utf8") as handle:
            handle.write(json.dumps({"scoredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **summary["test"]}) + "\n")
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
