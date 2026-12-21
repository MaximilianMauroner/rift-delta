"""Revalidate a reassigned overlay directory number after the last Coach training stage.

Run only on a stopped fit that failed the linked input check after prepareIndex.
The normal resume checks remain in force. The private backup includes both
continuity records and the exact timing file from before recovery.
"""

import argparse
import hashlib
import json
import os
import time
from pathlib import Path

from train_check import DEFAULT, check_table_digests, digest, positive, sha

TABLES = Path(__file__).resolve().parents[1] / "colab/coach-tables.json"
REPORT = DEFAULT.with_name("pipeline-directory.json")


def encoded(value):
    return (json.dumps(value, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()


def fingerprint(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def check_finished(receipt, run):
    """Bind the public recovery receipt to the timed run and all four inputs."""
    assert receipt["directoryInodeOnly"] is True and receipt["sameBoot"] is True
    for key in ("originalRecordSha256", "updatedRecordSha256", "partialTimingSha256"):
        digest(receipt[key])
    assert receipt["originalRecordSha256"] != receipt["updatedRecordSha256"]
    for field in ("inputFiles", "sourceFiles", "outputs", "rehashSec"):
        positive(receipt[field])
    reference = json.loads(TABLES.read_bytes())
    assert receipt["inputBytes"] == sum(t["bytes"] for t in reference.values())
    assert receipt["inputsSha256"] == run["inputsSha256"] == {
        table: row["sha256"] for table, row in reference.items()
    }
    assert receipt["indexReceipt"] == run["index"]["receipt"]
    assert run["product"] == "coach" and run["tableStorage"] == "linked"
    stages = run["stages"]
    assert [s["name"] for s in stages[-3:]] == [
        "prepareIndex", "interruptionAndRecovery", "authenticatedChromium",
    ]
    assert receipt["stagesSha256"] == fingerprint(stages[:-2])
    assert stages[-2]["wallSec"] >= receipt["rehashSec"]


def migrate(work, retained, reference):
    """Rehash all four tables and check every file identity before and after the read."""
    from train_to_client import Clock, machine

    start = time.monotonic()
    timing = work / "timings.json"
    record = work / ".continuity.json"
    original = record.read_bytes()
    marker = json.loads(original)
    partial = timing.read_bytes()
    run = json.loads(partial)
    assert marker["timings"] == hashlib.sha256(partial).hexdigest()
    assert original == encoded(marker)
    assert "totalSec" not in run and "browser" not in run
    assert run["product"] == "coach" and run["tableStorage"] == "linked"
    assert run["stages"][-1]["name"] == "prepareIndex"
    assert marker["start"] + run["stages"][-1]["elapsedSec"] <= start
    assert run["hardware"] == machine()
    inputs = marker["inputs"]
    assert inputs["linkTables"] is True
    assert inputs["boot"] == Path("/proc/sys/kernel/random/boot_id").read_text()
    assert inputs["sources"] and marker["artifacts"]
    assert set(reference) == {"matches", "frames", "events", "history"}
    expected = {name: row["sha256"] for name, row in reference.items()}
    assert run["inputsSha256"] == expected
    files = inputs["files"]
    previous = files[str(retained)]
    current = Clock.signature(retained)
    assert [i for i, (a, b) in enumerate(zip(previous, current, strict=True)) if a != b] == [1]
    lake = work / "soloq"

    def unchanged():
        assert record.read_bytes() == original and timing.read_bytes() == partial
        assert lake.is_symlink() and lake.readlink() == retained
        assert retained.is_dir() and not retained.is_symlink()
        assert Clock.signature(retained) == current
        assert {p.name for p in retained.iterdir()} == {f"{name}.parquet" for name in reference}
        for name, row in reference.items():
            path = retained / f"{name}.parquet"
            assert not path.is_symlink() and path.is_file() and path.stat().st_size == row["bytes"]
            assert files[str(path)] == Clock.signature(path)
        for name, signature in files.items():
            if name != str(retained):
                assert Clock.signature(Path(name)) == signature
        for name, value in inputs["sources"].items():
            assert sha(Path(name)) == value
        for name, signature in marker["artifacts"].items():
            assert Clock.signature(work / name) == signature

    # Hold the directory open so the overlay cannot evict this entry mid-check.
    fd = os.open(retained, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        unchanged()
        check_table_digests(retained, expected)
        unchanged()
        assert os.path.samestat(retained.stat(), os.fstat(fd))
        files[str(retained)] = current
        updated = encoded(marker)
        receipt = {
            "directoryInodeOnly": True, "sameBoot": True,
            "originalRecordSha256": hashlib.sha256(original).hexdigest(),
            "updatedRecordSha256": hashlib.sha256(updated).hexdigest(),
            "partialTimingSha256": marker["timings"],
            "indexReceipt": run["index"]["receipt"],
            "stagesSha256": fingerprint(run["stages"]),
            "inputsSha256": expected,
            "inputBytes": sum(row["bytes"] for row in reference.values()),
            "inputFiles": len(files) - 1, "sourceFiles": len(inputs["sources"]),
            "outputs": len(marker["artifacts"]), "rehashSec": time.monotonic() - start,
        }
        backup = work.with_name(work.name + "-directory")
        backup.mkdir(mode=0o700)
        for filename, raw in (
            ("original.json", original), ("updated.json", updated),
            ("partial.json", partial), ("receipt.json", encoded(receipt)),
        ):
            with (backup / filename).open("xb") as out:
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
        # Install the verified replacement atomically. The separate backup
        # survives the normal clock's first save during --resume.
        pending = backup / "pending.json"
        os.link(backup / "updated.json", pending)
        assert record.read_bytes() == original and timing.read_bytes() == partial
        pending.replace(record)
        return receipt
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--migrate", type=Path, metavar="WORK")
    parser.add_argument("--retained", type=Path)
    args = parser.parse_args()
    if not __debug__ or bool(args.migrate) != bool(args.retained):
        parser.error("Enable assertions and supply both --migrate and --retained, or neither")
    if args.migrate:
        from rift_ml.compute import require_colab

        require_colab()
        os.umask(0o077)
        receipt = migrate(args.migrate.absolute(), args.retained.absolute(), json.loads(TABLES.read_bytes()))
    else:
        receipt = json.loads(REPORT.read_bytes())
        run, = json.loads(DEFAULT.read_bytes())["coach"]
        check_finished(receipt, run)
        ledger = (DEFAULT.parents[1] / "model-program.md").read_text().splitlines()
        row, = [line for line in ledger if line.startswith("| pipeline-directory |")]
        assert REPORT.name in row and row.endswith(f"| {sha(REPORT)} |")
    print("Checked directory recovery, SHA-256", fingerprint(receipt))


if __name__ == "__main__":
    main()
