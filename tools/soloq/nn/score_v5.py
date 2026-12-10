#!/usr/bin/env python3
"""Score the frozen game-state v5 model on its own splits and write its predictions for compare.py.

The v5 run kept no early-stop or calibrate predictions, so this applies the frozen trees, minute
calibrator and Elder term to a dataset extracted again from the same matches. It exits with an
error unless every split has the frame count and the log loss recorded in the frozen model card.

python3 tools/soloq/nn/score_v5.py --dataset <dataset dir> --frozen <frozen v5 dir> --out <predictions.npz> [--threads 8]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "analytics"))

import state_frames as sf  # noqa: E402
import train_state_models as tsm  # noqa: E402

from views import save_predictions  # noqa: E402

# Largest accepted gap to a log loss in the model card. LightGBM sums its trees in float64, so a
# rerun on the same rows agrees far below this.
TOLERANCE = 1e-9


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", required=True, help="Directory written by extract-dataset.ts from the v5 match list")
    parser.add_argument("--frozen", required=True, help="Frozen game-state v5 directory")
    parser.add_argument("--out", required=True, help="Predictions file to write (.npz)")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args(argv)

    frozen_dir = Path(args.frozen)
    card = json.loads((frozen_dir / "model-card.json").read_text(encoding="utf8"))
    artifact = json.loads((frozen_dir / "state-model.json").read_text(encoding="utf8"))
    table = sf.load_frames(Path(args.dataset))
    loaded = tsm.load_fit({"dir": frozen_dir, "card": card}, "lightgbm", args.threads)
    if loaded is None:
        raise SystemExit(f"{frozen_dir} holds no selected LightGBM model")
    candidate = loaded[0]
    candidate.calibrator, candidate.elder = artifact["calibrator"], float(artifact["elderTerm"]["coefficient"])

    _, stop = tsm.time_forward_holdout(table, table.rows("train"), tsm.EARLY_STOP_SHARE)
    rows = {"earlyStop": stop, "calibrate": table.rows("calibrate"), "test": table.rows("test")}
    scored = {name: {"raw": candidate.neutral(table.x[index]), "p": candidate.score(table.x[index])} for name, index in rows.items()}
    recorded = card["candidates"]["lightgbm"]
    expected = {("earlyStop", "raw"): recorded["earlyStopUncalibrated"], ("earlyStop", "p"): recorded["earlyStop"],
                ("calibrate", "p"): recorded["calibrate"], ("test", "p"): recorded["test"]["overall"]}
    checks = []
    for (name, field), target in expected.items():
        got = sf.summarize(table.y[rows[name]], scored[name][field])
        checks.append({"split": name, "field": field, "frames": got["n"], "cardFrames": target["n"],
                       "logLoss": got["logLoss"], "cardLogLoss": target["logLoss"], "gap": abs(got["logLoss"] - target["logLoss"])})

    match_ids = np.asarray(table.match_ids)
    joined = np.concatenate(list(rows.values()))
    save_predictions(Path(args.out), match_id=match_ids[table.match[joined]], minute=table.minute[joined], y=table.y[joined],
                     split=np.concatenate([np.full(len(index), name) for name, index in rows.items()]),
                     raw=np.concatenate([scored[name]["raw"] for name in rows]), p=np.concatenate([scored[name]["p"] for name in rows]))
    reproduced = all(check["frames"] == check["cardFrames"] and check["gap"] <= TOLERANCE for check in checks)
    print(json.dumps({
        "out": args.out, "reproduced": reproduced,
        "sameFrameFile": table.manifest["files"]["minuteFramesSha256"] == card["datasetFramesSha256"],
        "checks": checks,
    }, indent=2))
    return 0 if reproduced else 1


if __name__ == "__main__":
    raise SystemExit(main())
