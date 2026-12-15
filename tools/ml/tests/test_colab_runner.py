"""The Colab runner against a fake `colab` executable. No real session is ever started."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tarfile
import time

import pytest

RUNNER = Path(__file__).resolve().parents[1] / "colab/runner.py"

FAKE = r"""#!/usr/bin/env python3
import json, os, signal, subprocess, sys
from pathlib import Path
args = sys.argv[1:]
stdin = b""
if args[0] in ("exec", "ssh") and not sys.stdin.isatty():
    stdin = sys.stdin.buffer.read() if args[0] == "exec" else b""
entry = {"argv": args, "t": __import__("time").time()}
if args[0] == "exec":
    entry["stdin"] = stdin.decode()
with open(os.environ["FAKE_LOG"], "a") as log:
    log.write(json.dumps(entry) + "\n")
if args[0] == "stop":
    root = Path(os.environ["FAKE_REMOTE"])
    for pid in root.glob(".runner/*.pid"):
        try:
            os.killpg(int(pid.read_text()), signal.SIGKILL)
        except (ProcessLookupError, ValueError):
            pass
if args[0] == "ssh":
    line = " ".join(args[args.index("--") + 1:])
    sys.stdout.flush()
    sys.exit(subprocess.run(["bash", "-c", line]).returncode)
sys.exit(int(os.environ.get("FAKE_FAIL_" + args[0].upper().replace("-", "_"), "0")))
"""


@pytest.fixture
def env(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake = bin_dir / "colab"
    fake.write_text(FAKE)
    fake.chmod(0o755)
    remote = tmp_path / "remote"
    bundle = tmp_path / "bundle"
    (bundle / "lake").mkdir(parents=True)
    with open(bundle / "lake/frames.parquet", "wb") as f:
        f.truncate(3_000_000)  # "large" with --large-mb 1
    (bundle / "notes.txt").write_text("small")
    environ = dict(
        os.environ,
        PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
        FAKE_LOG=str(tmp_path / "colab.log"),
        FAKE_REMOTE=str(remote),
    )
    return {"tmp": tmp_path, "remote": remote, "bundle": bundle, "env": environ}


def plan(tmp, stages):
    path = tmp / "plan.json"
    path.write_text(json.dumps({"setup": ["true"], "stages": stages}))
    return path


def stage(name, command=None):
    out = f"models/{name}"
    return {
        "name": name,
        "command": command or f"sleep 0.3 && mkdir -p {out} && echo {name} > {out}/done",
        "outputs": [out],
    }


ORDER = ["c1", "c2", "oof", "c4", "c5", "c3"]


def argv(env, *extra, stages=None):
    return [
        sys.executable,
        str(RUNNER),
        "--bundle",
        str(env["bundle"]),
        "--out",
        str(env["tmp"] / "out"),
        "--remote-root",
        str(env["remote"]),
        "--plan",
        str(plan(env["tmp"], stages or [stage(n) for n in ORDER])),
        "--session",
        "test-session",
        "--heartbeat-s",
        "0.1",
        "--poll-s",
        "0.05",
        "--large-mb",
        "1",
        *extra,
    ]


def calls(env):
    path = env["tmp"] / "colab.log"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def ssh_lines(env):
    return [
        " ".join(c["argv"][c["argv"].index("--") + 1 :])
        for c in calls(env)
        if c["argv"][0] == "ssh"
    ]


def run(env, *extra, **kw):
    return subprocess.run(
        argv(env, *extra, **kw),
        env=env["env"],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def test_success_order_heartbeats_transfers_downloads_and_stop(env):
    result = run(env)
    assert result.returncode == 0, result.stderr
    log = calls(env)
    subs = [c["argv"][0] for c in log]
    assert subs[0] == "new" and log[0]["argv"][:3] == ["new", "-s", "test-session"]
    assert subs[-1] == "stop" and subs.count("stop") == 1
    assert "upload" not in subs and "download" not in subs
    # The bundle, including the large file, streamed through tar over ssh and was verified.
    lines = ssh_lines(env)
    assert any(line.endswith("tar -xf -") for line in lines)
    assert (env["remote"] / "lake/frames.parquet").stat().st_size == 3_000_000
    assert any("sha256sum" in line and "lake/frames.parquet" in line for line in lines)
    # Heartbeats are kernel execs, issued repeatedly while stages run.
    beats = [c for c in log if c["argv"][0] == "exec"]
    assert len(beats) >= 3 and all("rift-heartbeat" in b["stdin"] for b in beats)
    # Stages launched in order, each downloaded right after it finished.
    launches = [n for line in lines for n in ORDER if f".runner/{n}.log" in line]
    downloads = [n for line in lines for n in ORDER if f"tar -czf - -- models/{n}" in line]
    assert launches == ORDER and downloads == ORDER
    events = [
        ("launch", n) if f".runner/{n}.log" in line else ("download", n)
        for line in lines
        for n in ORDER
        if f".runner/{n}.log" in line or f"tar -czf - -- models/{n}" in line
    ]
    assert events == [e for n in ORDER for e in (("launch", n), ("download", n))]
    out = env["tmp"] / "out"
    for n in ORDER:
        with tarfile.open(out / f"{n}.tar.gz") as archive:
            assert f"models/{n}/done" in archive.getnames()
        assert (out / f"{n}.tar.gz.sha256").exists()
        assert (out / f"extracted/models/{n}/done").read_text().strip() == n
    assert beats[-1]["t"] <= log[-1]["t"]


def test_resume_skips_downloaded_stages_and_restores_outputs(env):
    assert run(env, stages=[stage("c1"), stage("c2")]).returncode == 0
    (env["tmp"] / "colab.log").unlink()
    for path in sorted(env["remote"].rglob("*"), reverse=True):  # A fresh VM.
        path.unlink() if path.is_file() else path.rmdir()
    result = run(env, "--resume", stages=[stage("c1"), stage("c2"), stage("oof")])
    assert result.returncode == 0, result.stderr
    lines = ssh_lines(env)
    assert not any(".runner/c1.log" in line or ".runner/c2.log" in line for line in lines)
    assert any(".runner/oof.log" in line for line in lines)
    assert (env["remote"] / "models/c1/done").exists()  # Restored for later stages.
    assert (env["tmp"] / "out/oof.tar.gz").exists()
    (env["tmp"] / "colab.log").unlink()
    assert run(env, "--resume", stages=[stage("c1"), stage("c2"), stage("oof")]).returncode == 0
    assert calls(env) == []  # Nothing left to do: no session is created.


def test_stop_on_stage_failure(env):
    stages = [stage("c1"), stage("c2", "echo boom >&2; exit 3"), stage("oof")]
    result = run(env, stages=stages)
    assert result.returncode == 1 and "c2 exited 3" in result.stderr
    subs = [c["argv"][0] for c in calls(env)]
    assert subs[-1] == "stop" and subs.count("stop") == 1
    assert (env["tmp"] / "out/c1.tar.gz").exists()
    assert not (env["tmp"] / "out/c2.tar.gz").exists()
    assert not any(".runner/oof.log" in line for line in ssh_lines(env))


def test_stop_when_session_creation_fails(env):
    env["env"]["FAKE_FAIL_NEW"] = "1"
    result = run(env)
    assert result.returncode == 1
    assert [c["argv"][0] for c in calls(env)] == ["new", "stop"]


@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGINT])
def test_stop_on_signal(env, signum):
    stages = [stage("c1"), stage("c2", "sleep 60"), stage("oof")]
    process = subprocess.Popen(
        argv(env, stages=stages),
        env=env["env"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 60
    while not any(".runner/c2.log" in line for line in ssh_lines(env)):
        assert time.time() < deadline and process.poll() is None
        time.sleep(0.05)
    time.sleep(0.3)
    process.send_signal(signum)
    _, stderr = process.communicate(timeout=60)
    assert process.returncode == 128 + signum, stderr
    log = calls(env)
    subs = [c["argv"][0] for c in log]
    assert subs[-1] == "stop" and subs.count("stop") == 1
    beats_after = [c for c in log if c["argv"][0] == "exec" and c["t"] > log[-1]["t"]]
    time.sleep(0.4)
    assert beats_after == [] and [c["argv"][0] for c in calls(env)][-1] == "stop"


def test_dry_run_prints_plan_without_calling_colab(env):
    result = run(env, "--dry-run", "--gpu", "L4")
    assert result.returncode == 0, result.stderr
    assert calls(env) == [] and not (env["tmp"] / "out").exists()
    lines = result.stdout.splitlines()
    assert lines[0] == "colab new -s test-session --gpu L4"
    assert any(
        line.startswith("tar -C ") and "| colab ssh -s test-session --" in line for line in lines
    )
    assert any("colab exec -s test-session" in line for line in lines)
    downloads = [line for line in lines if "tar -czf -" in line]
    assert len(downloads) == len(ORDER) and all(".tar.gz" in line for line in downloads)
    assert lines[-1] == "colab stop -s test-session"


def test_ssh_identity_reaches_every_ssh_call(env):
    result = run(env, "--dry-run", "--ssh-identity", "/keys/colab")
    assert result.returncode == 0, result.stderr
    ssh = [line for line in result.stdout.splitlines() if "colab ssh" in line]
    assert ssh and all("colab ssh -s test-session -i /keys/colab --" in line for line in ssh)
