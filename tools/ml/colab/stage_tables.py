"""Stream the four frozen Coach inputs into a private Colab runtime.

No local preprocessing, scratch copy, recompression or second read. Only the
remote runtime hashes the files. A disconnected transfer can be continued on
the same runtime. No earlier weights, model outputs or credentials are sent.
"""

import argparse
import json
import os
import subprocess
import time
from pathlib import Path

# Independent input fingerprints from the frozen 214,247-game cohort.
TABLES = json.loads(Path(__file__).with_name("coach-tables.json").read_bytes())
DEST = "/content/rift-fit/tables"


def stream(source, sink, offset, size, rate):
    source.seek(offset)
    remaining = size - offset
    while remaining:
        start = time.monotonic()
        chunk = source.read(min(256 * 1024, remaining))
        if not chunk:
            raise OSError("Input truncated during transfer")
        sink.write(chunk)
        remaining -= len(chunk)
        # Never try to catch up with a burst following a network stall.
        delay = len(chunk) / rate - (time.monotonic() - start)
        if delay > 0:
            time.sleep(delay)


def stage(ssh, lake, table, rate):
    name = table + ".parquet"
    local = lake / name
    size, digest = TABLES[table]["bytes"], TABLES[table]["sha256"]
    if local.is_symlink() or not local.is_file() or local.stat().st_size != size:
        raise ValueError(f"Expected frozen input {name} ({size} bytes)")
    remote = f"set -eu; umask 077; mkdir -p {DEST}; cd {DEST}; "
    partial = f"../.{name}.partial"
    remote += f"test ! -L {name}; test ! -L {partial}; "
    verify = f"echo '{digest}  {name}' | sha256sum -c -"
    check = (
        f"if test -f {name}; then {verify} >/dev/null; echo done; "
        f"elif test -f {partial}; then stat -c %s {partial}; else echo 0; fi"
    )
    result = subprocess.check_output([*ssh, remote + check], text=True, timeout=300).strip()
    if result == "done":
        print(f"{name} already verified", flush=True)
        return
    offset = int(result)
    if not 0 <= offset <= size:
        raise ValueError(f"Invalid partial size for {name}")
    print(f"{name} starting at {offset} of {size} bytes", flush=True)
    command = (
        f"exec 9>../.{name}.lock; flock -n 9; test ! -e {name}; "
        f"touch {partial}; test $(stat -c %s {partial}) = {offset}; "
        f"cat >> {partial}; test $(stat -c %s {partial}) = {size}; "
        f"echo '{digest}  {partial}' | sha256sum -c -; chmod 400 {partial}; "
        f"mv -T {partial} {name}"
    )
    with local.open("rb") as src, subprocess.Popen(
        [*ssh, remote + command], stdin=subprocess.PIPE
    ) as proc:
        stream(src, proc.stdin, offset, size, rate)
        proc.stdin.close()
        if proc.wait(timeout=300):
            raise RuntimeError(f"Colab did not confirm {name}")
    print(f"{name} verified", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", required=True)
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--ssh-identity", default=os.environ.get("COLAB_SSH_IDENTITY"))
    parser.add_argument("--mib-per-sec", type=float, default=6)
    args = parser.parse_args()
    if not 0 < args.mib_per_sec <= 8:
        parser.error("Choose a positive transfer rate of at most 8 MiB/s")
    ssh = ["colab", "ssh", "-s", args.session]
    if args.ssh_identity:
        ssh.extend(["-i", args.ssh_identity])
    for table in sorted(TABLES, key=lambda k: TABLES[k]["bytes"]):
        stage([*ssh, "--"], args.lake, table, args.mib_per_sec * 1024**2)


if __name__ == "__main__":
    main()
