"""Stream small Coach timing records from a supervised Colab job to private storage.

Pipe --emit on Colab into --save on the controller. Neither side starts a fit,
edits its work directory, or transfers training data. See pipeline-fit.md.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

from train_check import check_run, positive
from train_directory import encoded, fingerprint


def sealed(report, marker):
    # The last Clock.save adds these two fields after sealing the browser stage.
    stage = {k: v for k, v in report.items() if k not in ("totalSec", "peakRssKiB")}
    return marker["timings"] == fingerprint(stage)


def emit(work, pid):
    """Wait for matching atomic writes. Send each observed state at most once."""
    last = None
    retries = 0
    while True:
        running = pid is not None and Path(f"/proc/{pid}").exists()
        try:
            marker = json.loads((work / ".continuity.json").read_bytes())
            report = json.loads((work / "timings.json").read_bytes())
            matched = sealed(report, marker)
        except FileNotFoundError:
            matched = False
        if matched:
            retries = 0
            current = (marker["timings"], "totalSec" in report)
            if current != last:
                print(json.dumps([report, marker], separators=(",", ":"), allow_nan=False), flush=True)
                last = current
            if "totalSec" in report:
                return
        else:
            retries += 1
            if retries >= 10:
                raise SystemExit("No coherent timing and continuity records")
        if not running:
            raise SystemExit("No completed Coach timing record")
        time.sleep(2)


def save(lines, out):
    """Keep earlier records even when SSH ends in the middle of the next one."""
    out.mkdir(mode=0o700)
    previous = None
    finished = False
    for i, line in enumerate(lines, 1):
        if finished or not line.endswith(b"\n"):
            raise ValueError("Unexpected or truncated timing record")
        report, marker = json.loads(line)
        assert report["product"] == "coach" and report["stages"]
        positive(marker["start"])
        assert marker["inputs"]["boot"] and sealed(report, marker)
        assert ("totalSec" in report) == ("peakRssKiB" in report)
        if previous is not None:
            earlier, origin = previous
            assert marker["start"] == origin["start"] and marker["inputs"] == origin["inputs"]
            assert report["stages"][:len(earlier["stages"])] == earlier["stages"]
            assert earlier.get("choiceShards", {}).items() <= report.get("choiceShards", {}).items()
        finished = "totalSec" in report
        if finished:
            check_run(report)
        # Both files become visible as a pair, in their original serialized form.
        staging = out / f".{i}.pending"
        staging.mkdir(mode=0o700)
        for name, value in (("timings.json", report), (".continuity.json", marker)):
            with (staging / name).open("xb") as file:
                file.write(encoded(value))
                file.flush()
                os.fsync(file.fileno())
        staging.rename(out / f"{i:04d}")
        previous = report, marker
        print("Saved", i, report["stages"][-1]["name"], len(report.get("choiceShards", {})),
              "item groups", flush=True)
    if not finished:
        raise SystemExit("Capture ended before a complete Coach timing record")
    print("Complete timing record saved. Private model and prediction audit still required.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--emit", type=Path, metavar="WORK", help="Colab Coach work directory")
    mode.add_argument("--save", type=Path, metavar="NEW_DIR", help="private controller directory")
    parser.add_argument("--pid", type=int, help="follow this running Colab driver process")
    args = parser.parse_args()
    if not __debug__ or (args.pid is not None and (not args.emit or args.pid <= 0)):
        parser.error("Enable assertions and use a positive --pid only with --emit")
    os.umask(0o077)
    if args.emit:
        if sys.stdout.isatty():
            parser.error("Pipe the private records directly into --save")
        from rift_ml.compute import require_colab

        require_colab()
        emit(args.emit, args.pid)
    else:
        save(sys.stdin.buffer, args.save)


if __name__ == "__main__":
    main()
