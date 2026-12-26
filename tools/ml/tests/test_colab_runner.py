"""The Colab runner against a fake `colab` executable. No real session is ever started."""

import ast
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import shlex
import shutil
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
    if os.environ.get("FAKE_BREAKS", "\0") in line:
        sys.exit(1)
    sys.stdout.flush()
    if "tar -czf" in line and "FAKE_CUTS" in os.environ:
        whole = subprocess.run(["bash", "-c", line], stdout=subprocess.PIPE).stdout
        sys.stdout.buffer.write(whole[: len(whole) // 2])
        sys.exit(0)
    code = subprocess.run(["bash", "-c", line]).returncode
    drop = Path(os.environ["FAKE_LOG"]).with_name("dropped")
    if os.environ.get("FAKE_DROPS", "\0") in line and not drop.exists():
        drop.touch()  # Once: the command ran, but the tunnel went down before the answer.
        sys.exit(255)
    if "tar -xf -" in line and "FAKE_LOSES" in os.environ:
        (Path(os.environ["FAKE_REMOTE"]) / os.environ["FAKE_LOSES"]).unlink()
    sys.exit(code)
sys.exit(int(os.environ.get("FAKE_FAIL_" + args[0].upper().replace("-", "_"), "0")))
"""


@pytest.fixture
def env(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake = bin_dir / "colab"
    fake.write_text(FAKE)
    fake.chmod(0o755)
    (bin_dir / "pip").write_text("#!/bin/sh\nexit 1\n")  # The default setup must install nothing here.
    (bin_dir / "pip").chmod(0o755)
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


QUIET = ("--heartbeat-s", "30")  # These tests do not look at heartbeats.


def load_runner():
    spec = importlib.util.spec_from_file_location("runner", RUNNER)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    return runner


def test_default_plan_recipe_and_native_environment():
    runner = load_runner()
    plan = runner.load_plan(None)
    text = {s["name"]: runner.stage_script(plan, s, "/r").replace("'\"'\"'", "'") for s in plan["stages"]}
    assert "--width 128 --layers 4 --batch-size 32 --epochs 20 --trees 1000" in text["c2"]
    assert "device='cuda')" in text["oof"]  # No recipe override: the defaults apply.
    assert "decisions_parquet=p" in text["c3"]
    for script in text.values():
        assert "export RIFT_ML_NATIVE=require;" in script
        assert "export RIFT_ML_NATIVE_DIR=/r/bin;" in script


def test_required_native_binary_fails_instead_of_falling_back(tmp_path, monkeypatch):
    from rift_ml import native

    monkeypatch.setenv("RIFT_ML_NATIVE_DIR", str(tmp_path))
    monkeypatch.setenv("RIFT_ML_NATIVE", "1")
    assert native.binary("ml-choices") is None
    monkeypatch.setenv("RIFT_ML_NATIVE", "require")
    with pytest.raises(FileNotFoundError, match="rift-ml-choices is required"):
        native.binary("ml-choices")



def events(ids):
    """One destroyed plate per match, which is structure code 0."""
    import pyarrow as pa

    n = len(ids)
    return pa.table(
        {
            "match_id": pa.array(ids, pa.string()),
            "timestamp_ms": pa.array([60_000] * n, pa.int64()),
            "event_idx": pa.array([0] * n, pa.int64()),
            "event_type": pa.array(["TURRET_PLATE_DESTROYED"] * n, pa.string()),
            "team_id": pa.array([100] * n, pa.int64()),
            "killer_id": pa.array([None] * n, pa.int64()),
            "lane_type": pa.array(["TOP_LANE"] * n, pa.string()),
            "building_type": pa.array([None] * n, pa.string()),
            "monster_subtype": pa.array([None] * n, pa.string()),
            "pos_x": pa.array([None] * n, pa.int64()),
            "pos_y": pa.array([None] * n, pa.int64()),
        }
    )


def structure(ids, code=0):
    import pyarrow as pa

    return pa.table(
        {
            "match_id": pa.array(ids, pa.string()),
            "timestamp_ms": pa.array([60_000] * len(ids), pa.int64()),
            "code": pa.array([code] * len(ids), pa.int8()),
        }
    )


def sources(tmp_path, monkeypatch):
    """Small stand-ins for everything `pipeline --colab-bundle` collects.

    M3 has frames but no structure events. M4 has no frames, and C1 does not know its patch.
    """
    import numpy as np
    import pyarrow as pa
    import pyarrow.parquet as pq
    from rift_ml import pipeline

    lake, root, dd, binaries = (tmp_path / n for n in ("lake", "models", "dd", "native"))
    for folder in (lake, root / "c1_entities", dd / "16.1.1", dd / "16.2.1", binaries):
        folder.mkdir(parents=True)
    matches = {"match_id": ["M1", "M2", "M3", "M4"], "patch": ["16.1", "16.1", "16.1", "16.2"]}
    pq.write_table(pa.table(matches), lake / "matches.parquet")
    pq.write_table(pa.table({"match_id": ["M1", "M2", "M3"]}), lake / "frames.parquet")
    pq.write_table(events(["M1", "M2"]), lake / "events.parquet")
    (lake / "history.parquet").write_bytes(b"history")
    for name in ("championFull.json", "item.json"):
        (dd / "16.1.1" / name).write_text("{}")
        (dd / "16.2.1" / name).write_text("{}")
    np.savez(root / "c1_entities/embeddings.npz", patches=np.array(["16.1"]))
    (root / "c1_entities/manifest.json").write_text('{"slot": "c1_entities"}')
    for name in ("rift-ml-encode", "rift-ml-choices"):
        (binaries / name).write_text("#!/bin/sh\n")
        (binaries / name).chmod(0o755)
    monkeypatch.setattr(pipeline, "verify_manifest", lambda *a: {"slot": "c1_entities"})
    monkeypatch.setenv("RIFT_ML_NATIVE_DIR", str(binaries))
    return lake, root, dd, binaries


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    pipeline.bundle(lake, root, tmp_path / "built", dd)
    return tmp_path / "built"


def default_run(env, bundle, *extra):
    """The default plan's own preflight. A session would show up in `calls`."""
    command = argv(dict(env, bundle=bundle), *QUIET, *extra)
    at = command.index("--plan")
    del command[at : at + 2]
    env["env"]["FAKE_FAIL_NEW"] = "1"  # Stop right after the preflight.
    return subprocess.run(
        command, env=env["env"], capture_output=True, text=True, timeout=60, check=False
    )


def test_a_complete_bundle_reaches_session_creation(env, bundle):
    default_run(env, bundle)
    assert [c["argv"][0] for c in calls(env)] == ["new", "stop"]


def empty_files(bundle):
    for path in bundle.rglob("*"):
        if path.is_file() and path.name != "bundle.json":
            path.write_bytes(b"")


def ddragon_file(bundle):
    shutil.rmtree(bundle / "ddragon")
    (bundle / "ddragon").write_text("not a folder")


def patch_dir_file(bundle):
    shutil.rmtree(bundle / "ddragon/16.1.1")
    (bundle / "ddragon/16.1.1").write_text("not a folder")


def change_table(bundle):
    path = bundle / "lake/frames.parquet"
    path.write_bytes(b"F" * path.stat().st_size)


def edit_record(bundle, change):
    path = bundle / "lake/bundle.json"
    spec = json.loads(path.read_text())
    change(spec)
    path.write_text(json.dumps(spec))


def drop_embeddings(bundle):
    """As built from a C1 folder whose own manifest never listed them."""
    (bundle / "c1_entities/embeddings.npz").unlink()
    edit_record(bundle, lambda spec: spec["files"].pop("c1_entities/embeddings.npz"))


@pytest.mark.parametrize(
    ("damage", "named"),
    [
        (drop_embeddings, "c1_entities/embeddings.npz"),
        # The C2 stage reads both sections, long after the upload.
        (lambda b: edit_record(b, lambda s: s.pop("lake")), "lake/bundle.json"),
        (lambda b: edit_record(b, lambda s: s.pop("entities")), "lake/bundle.json"),
        (lambda b: edit_record(b, lambda s: s["lake"].pop("structure.parquet")), "lake/bundle.json"),
        (lambda b: edit_record(b, lambda s: s.update(entities={"slot": "x"})), "lake/bundle.json"),
        (empty_files, "lake/frames.parquet"),
        (ddragon_file, "ddragon"),
        (patch_dir_file, "ddragon/16.1.1"),
        (lambda b: (b / "bin/rift-ml-choices").chmod(0o644), "bin/rift-ml-choices"),
        (lambda b: (b / "bin/rift-ml-encode").unlink(), "bin/rift-ml-encode"),
        (lambda b: (b / "ddragon/16.1.1/item.json").unlink(), "ddragon/16.1.1/item.json"),
        (lambda b: (b / "rift_ml/specialists.py").unlink(), "rift_ml/specialists.py"),
        (lambda b: (b / "c1_entities/manifest.json").unlink(), "c1_entities/manifest.json"),
        (lambda b: (b / "ddragon/16.1.2").mkdir() or shutil.copytree(
            b / "ddragon/16.1.1", b / "ddragon/16.1.2", dirs_exist_ok=True), "ddragon/16.1.2"),
        (change_table, "lake/frames.parquet"),
        (lambda b: (b / "lake/bundle.json").unlink(), "lake/bundle.json"),
        (lambda b: (b / "lake/bundle.json").write_text("{}"), "lake/bundle.json"),
        (lambda b: (b / "lake/bundle.json").write_text("not json"), "lake/bundle.json"),
    ],
)
def test_an_unusable_bundle_fails_before_a_session_opens(env, bundle, damage, named):
    damage(bundle)
    result = default_run(env, bundle)
    assert result.returncode == 1 and named in result.stderr, result.stderr
    assert calls(env) == []


def test_a_required_patch_missing_from_the_catalog_fails_first(env, bundle):
    spec = json.loads((bundle / "lake/bundle.json").read_text())
    spec["patches"].append("16.3")
    (bundle / "lake/bundle.json").write_text(json.dumps(spec))
    result = default_run(env, bundle)
    assert result.returncode == 1 and "16.3" in result.stderr and calls(env) == []


def test_the_default_plan_needs_a_bundle_on_a_new_session(env, bundle):
    command = argv(env, *QUIET)
    for flag in ("--plan", "--bundle"):
        at = command.index(flag)
        del command[at : at + 2]
    result = subprocess.run(command, env=env["env"], capture_output=True, text=True, check=False)
    assert result.returncode == 1 and "--bundle" in result.stderr and calls(env) == []


def test_files_left_on_the_vm_by_another_bundle_stop_the_run(env, bundle):
    """The resolver would pick a newer leftover patch folder over the bundled one."""
    left = env["remote"] / "ddragon/16.1.2"
    left.mkdir(parents=True)
    (left / "item.json").write_text("{}")
    result = default_run(env, bundle, "--attach")
    assert result.returncode == 1 and "ddragon/16.1.2/item.json" in result.stderr
    assert (left / "item.json").exists()  # Reported, never deleted.
    assert not any("pip install" in line for line in ssh_lines(env))


def test_a_file_that_did_not_arrive_stops_the_run(env, bundle):
    """`tar` can only be trusted as far as the listing afterwards agrees."""
    env["env"]["FAKE_LOSES"] = "rift_ml/specialists.py"
    result = default_run(env, bundle, "--attach")
    assert result.returncode == 1 and "rift_ml/specialists.py" in result.stderr, result.stderr
    assert not any("pip install" in line for line in ssh_lines(env))


def attach(env, *extra, bundle=None):
    """The default plan on an existing session, by default without a local bundle."""
    command = argv(dict(env, bundle=bundle), *QUIET, "--attach", "--max-poll-failures", "2", *extra)
    for flag in ("--plan", "--bundle")[: 1 if bundle else 2]:
        at = command.index(flag)
        del command[at : at + 2]
    return subprocess.run(
        command, env=env["env"], capture_output=True, text=True, timeout=60, check=False
    )


@pytest.mark.parametrize(
    ("damage", "named"),
    [
        (lambda b: (b / "lake/events.parquet").unlink(), "lake/events.parquet"),
        (lambda b: (b / "rift_ml/specialists.py").unlink(), "rift_ml/specialists.py"),
        (lambda b: (b / "rift_ml/specialists.py").write_text("old"), "rift_ml/specialists.py"),
        (lambda b: (b / "rift_ml/left.py").write_text(""), "rift_ml/left.py"),
        (lambda b: (b / "bin/rift-ml-choices").chmod(0o644), "bin/rift-ml-choices"),
        (lambda b: shutil.rmtree(b / "ddragon/16.1.1"), "ddragon/16.1.1/item.json"),
        (lambda b: (b / "lake/bundle.json").unlink(), "--bundle"),
        (shutil.rmtree, "--bundle"),
    ],
)
def test_attaching_without_a_bundle_checks_the_vm_against_its_own_record(
    env, bundle, damage, named
):
    shutil.copytree(bundle, env["remote"])
    damage(env["remote"])
    result = attach(env)
    assert result.returncode == 1 and named in result.stderr, result.stderr
    assert not any("pip install" in line for line in ssh_lines(env))
    assert calls(env)[-1]["argv"][0] == "stop"  # Nothing on it needs saving.


def test_attaching_without_a_bundle_accepts_a_complete_vm(env, bundle):
    shutil.copytree(bundle, env["remote"])
    (env["remote"] / "rift_ml/__pycache__").mkdir()  # What earlier stages leave behind.
    (env["remote"] / "rift_ml/__pycache__/native.pyc").write_text("")
    (env["remote"] / "work").mkdir()
    (env["remote"] / "work/oof_c2.parquet").write_text("")
    attach(env)
    assert any("pip install" in line for line in ssh_lines(env))  # The first setup line.


def finished(env, bundle, exit_file="0"):
    """A VM on which c2 finished and an input is gone since."""
    shutil.copytree(bundle, env["remote"])
    (env["remote"] / "lake/events.parquet").unlink()
    for folder in ("models/c2_world", ".runner"):
        (env["remote"] / folder).mkdir(parents=True)
    (env["remote"] / "models/c2_world/weights").write_text("trained")
    if exit_file:
        (env["remote"] / ".runner/c2.exit").write_text(exit_file)
    return env["tmp"] / "out/extracted/models/c2_world/weights"


def stops(env):
    return [c for c in calls(env) if c["argv"][0] == "stop"]


def test_a_finished_stage_needs_no_inputs_to_be_downloaded(env, bundle):
    weights = finished(env, bundle)
    result = attach(env, "--resume", "--stages", "c2")
    assert result.returncode == 0, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1
    assert not any("pip install" in line for line in ssh_lines(env))


@pytest.mark.parametrize("local", ["no bundle", "good bundle", "bad bundle"])
def test_a_finished_stage_is_saved_before_any_check_can_fail(env, bundle, local):
    weights = finished(env, bundle)
    if local == "bad bundle":
        (bundle / "lake/events.parquet").unlink()
    if local == "good bundle":  # Then the upload is what fails.
        env["env"]["FAKE_BREAKS"] = "tar -xf -"
    result = attach(env, "--resume", bundle=None if local == "no bundle" else bundle)
    assert result.returncode == 1 and weights.read_text() == "trained", result.stderr
    assert local == "good bundle" or "lake/events.parquet" in result.stderr
    assert len(stops(env)) == 1  # The result is safe, so nothing keeps the session.


def test_a_running_stage_is_awaited_and_saved_before_the_checks(env, bundle):
    weights = finished(env, bundle, exit_file=None)
    end = env["remote"] / ".runner/c2.exit"
    process = subprocess.Popen(["sh", "-c", f"sleep 1; echo 0 > {end}.tmp; mv {end}.tmp {end}"])
    (env["remote"] / ".runner/c2.pid").write_text(str(process.pid))
    result = attach(env, "--resume")
    process.wait()
    assert result.returncode == 1 and "lake/events.parquet" in result.stderr, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1


def kept(env, result):
    """The session was left alone, and the output says so and how to end it."""
    assert result.returncode == 1 and stops(env) == [], result.stderr
    assert "still" in result.stderr and "billing" in result.stderr
    assert "colab stop -s test-session" in result.stderr
    assert "session stopped" not in result.stderr
    return True


def untouched(env):
    """Nothing was uploaded, installed or launched, and the VM still has the finished stage."""
    lines = ssh_lines(env)
    assert not any(x in line for line in lines for x in ("tar -x", "pip install", "setsid nohup"))
    assert (env["remote"] / "models/c2_world/weights").read_text() == "trained"
    assert (env["remote"] / ".runner/c2.exit").read_text() == "0"
    return True


@pytest.mark.parametrize("local", ["bundle", "no bundle"])
def test_without_resume_a_finished_stage_is_never_run_again_unsaved(env, bundle, local):
    """Its launch would delete the only copy."""
    finished(env, bundle)
    shutil.copy(bundle / "lake/events.parquet", env["remote"] / "lake")
    env["env"]["FAKE_BREAKS"] = "setsid nohup"
    result = attach(env, "--stages", "c2", bundle=bundle if local == "bundle" else None)
    assert kept(env, result) and untouched(env), result.stderr
    assert "c2" in result.stderr and "--resume" in result.stderr
    assert "new session or another --remote-root" in result.stderr


def test_a_failed_check_leaves_a_finished_stage_nobody_asked_for(env, bundle):
    finished(env, bundle)
    result = attach(env, "--stages", "c3")
    assert kept(env, result) and untouched(env)
    assert "c2" in result.stderr and "lake/events.parquet" in result.stderr


@pytest.mark.parametrize("fault", ["the launch fails", "the stage fails", "the launch is never sent"])
def test_a_saved_stage_may_run_again_and_fail(env, fault):
    assert run(env, *QUIET, stages=[stage("c1")]).returncode == 0  # Finished and saved.
    before = (env["tmp"] / "out/c1.tar.gz").read_bytes()
    (env["tmp"] / "colab.log").unlink()
    again = stage("c1", "rm -r models/c1; exit 3")
    if fault == "the launch fails":
        env["env"]["FAKE_BREAKS"] = "setsid nohup"
    if fault == "the launch is never sent":  # The earlier result is still there and in --out.
        env["env"]["FAKE_BREAKS"] = "rm -rf .runner"
    result = run(env, *QUIET, "--attach", stages=[again])
    if fault == "the launch is never sent":
        assert kept(env, result)
    else:
        assert result.returncode == 1 and len(stops(env)) == 1, result.stderr
        assert any("setsid nohup" in line for line in ssh_lines(env))
    assert (env["tmp"] / "out/c1.tar.gz").read_bytes() == before


@pytest.mark.parametrize("digest", ["", "zz", "\udcff"])
@pytest.mark.parametrize("extra", [(), ("--resume",)])
def test_a_broken_digest_never_costs_a_finished_stage(env, bundle, digest, extra):
    weights = finished(env, bundle)
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/c2.tar.gz").write_bytes(b"old")
    (env["tmp"] / "out/c2.tar.gz.sha256").write_bytes(digest.encode(errors="surrogateescape"))
    result = attach(env, "--stages", "c2", *extra, bundle=bundle)
    if extra:
        assert result.returncode == 0 and weights.read_text() == "trained", result.stderr
    else:
        assert kept(env, result) and untouched(env)


def test_a_lost_answer_does_not_launch_a_stage_twice(env):
    """The stage starts, then the tunnel drops. An older copy of it is in --out."""
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/c1.tar.gz").write_bytes(b"old")
    digest = hashlib.sha256(b"old").hexdigest()
    (env["tmp"] / "out/c1.tar.gz.sha256").write_text(f"{digest}  c1.tar.gz\n")
    env["env"]["FAKE_DROPS"] = "setsid nohup"
    result = run(
        env, *QUIET,
        stages=[stage("c1", "echo x >> starts; sleep 0.3; mkdir -p models/c1; echo new > models/c1/done")],
    )
    assert result.returncode == 0 and len(stops(env)) == 1, result.stderr
    assert (env["remote"] / "starts").read_text() == "x\n"
    assert (env["tmp"] / "out/extracted/models/c1/done").read_text() == "new\n"


# Whether a session may be stopped. Rows: launch by this runner, copy in --out, state of the VM.
#   none: no copy. broken: an unreadable digest. old: a verified copy of an earlier result.
#   verified: the copy of this result.
#   "-" cannot happen:
#   (1) A launch removes the old digest first, so only a later download can make a verified copy.
#       It needs a launch that worked and a finished stage.
#   (2) "failed" means the VM confirmed that nothing started. The exit file was removed just before,
#       so nothing runs, finished or failed there.
#   (*) A verified copy from an earlier run looks the same as one of this result. Only a check of
#       the inputs could tell them apart, which this runner does not have.
DECISIONS = """
launch     copy      running  finished  failed  absent  no-answer
not-tried  none      stop     keep      stop    stop    keep
not-tried  broken    stop     keep      stop    stop    keep
not-tried  old       stop     stop*     stop    stop    keep
not-tried  verified  stop     stop      stop    stop    keep
failed     none      -2       -2        -2      stop    keep
failed     broken    -2       -2        -2      stop    keep
failed     old       -2       -2        -2      stop    keep
failed     verified  -1       -1        -1      -1      -1
lost       none      stop     keep      stop    stop    keep
lost       broken    stop     keep      stop    stop    keep
lost       old       stop     keep      stop    stop    keep
lost       verified  -1       stop      -1      -1      keep
"""


def decisions():
    head, *rows = [line.split() for line in DECISIONS.strip().splitlines()]
    for launch, copy, *cells in rows:
        for vm, cell in zip(head[2:], cells, strict=True):
            marks = [pytest.mark.skip(reason=f"cannot happen, note {cell[1]}")] if cell[0] == "-" else []
            yield pytest.param(launch, copy, vm, cell.strip("*"), marks=marks, id=f"{launch}-{copy}-{vm}")


@pytest.mark.parametrize(("launch", "copy", "vm", "expected"), list(decisions()))
def test_when_a_session_may_be_stopped(tmp_path, launch, copy, vm, expected):
    """The decision itself, on an attached session, with the VM's answers given."""
    module = load_runner()
    out = tmp_path / "out"
    out.mkdir()
    path = plan(tmp_path, [stage("c1")])
    args = module.parse(
        ["--out", str(out), "--attach", "--session", "s", "--poll-s", "0.001", "--plan", str(path)]
    )
    runner = module.Runner(args, module.load_plan(path))
    runner.start_session()

    def save():
        (out / "c1.tar.gz").write_bytes(b"archive")
        (out / "c1.tar.gz.sha256").write_text(f"{hashlib.sha256(b'archive').hexdigest()}  c1.tar.gz")

    if copy != "none":
        save()
    if copy == "broken":
        (out / "c1.tar.gz.sha256").write_text("")
    answers = {"running": "RUNNING", "finished": "EXIT 0", "failed": "EXIT 3", "absent": "ABSENT"}
    now, launches, stopped = "ABSENT", [], []

    def call(argv, **_):
        nonlocal now
        line = argv[-1]
        code, text = 0, ""
        if argv[1] == "stop":
            stopped.append(argv)
        elif "setsid" in line:
            launches.append(line)
            code = 1 if launch == "failed" else 255
            now = "ABSENT" if launch == "failed" else "RUNNING"
        elif "echo RUNNING" in line:
            code, text = (1, "") if now is None else (0, now + "\n")
        return subprocess.CompletedProcess(argv, code, text, "")

    runner.call = call
    if launch == "failed":
        with pytest.raises(module.StageFailed, match="could not be launched"):
            runner.launch(runner.stages[0])
    elif launch == "lost":
        runner.launch(runner.stages[0])
        assert len(launches) == 1
    if launch == "lost" and copy == "verified":
        save()  # Downloaded after it finished.
    now = answers.get(vm)
    runner.stop_session()
    assert ("stop" if stopped else "keep") == expected
    assert runner.ending == "session stopped" if stopped else "colab stop -s s" in runner.ending


@pytest.mark.parametrize("fault", ["states", "downloaded"])
def test_an_error_in_the_check_itself_keeps_the_session(tmp_path, fault):
    module = load_runner()
    path = plan(tmp_path, [stage("c1")])
    args = module.parse(["--out", str(tmp_path), "--attach", "--plan", str(path)])
    runner = module.Runner(args, module.load_plan(path))
    runner.start_session()
    runner.states = lambda names: {"c1": ("exit", 0)}

    def broken(*_):
        raise RuntimeError("anything")

    setattr(runner, fault, broken)
    runner.call = lambda argv, **_: pytest.fail("stopped")
    runner.stop_session()


def test_an_older_local_copy_does_not_stand_for_the_result_of_a_rerun(env):
    assert run(env, *QUIET, stages=[stage("c1")]).returncode == 0
    (env["tmp"] / "colab.log").unlink()
    again = stage("c1", "echo new > models/c1/done")
    env["env"]["FAKE_BREAKS"] = "tar -czf"
    assert kept(env, run(env, *QUIET, "--attach", stages=[again]))
    del env["env"]["FAKE_BREAKS"]
    result = run(env, *QUIET, "--attach", "--resume", stages=[again])
    assert result.returncode == 0, result.stderr
    assert (env["tmp"] / "out/extracted/models/c1/done").read_text() == "new\n"


def test_a_failed_vm_check_after_the_rescue_loses_nothing(env, bundle):
    weights = finished(env, bundle)
    env["env"]["FAKE_LOSES"] = "rift_ml/specialists.py"  # The upload seems to work.
    result = attach(env, "--resume", bundle=bundle)
    assert result.returncode == 1 and "rift_ml/specialists.py" in result.stderr, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1


@pytest.mark.parametrize("extra", [(), ("--resume",)])
def test_a_stage_that_finishes_just_before_a_signal_is_kept(env, extra):
    """The last poll still said "running"."""
    waits = (*QUIET, "--poll-s", "30")
    if extra:  # Awaited on an attached VM instead of launched.
        (env["remote"] / ".runner").mkdir(parents=True)
        sleeper = subprocess.Popen(["sleep", "30"], start_new_session=True)
        (env["remote"] / ".runner/c1.pid").write_text(str(sleeper.pid))
        waits += ("--attach", *extra)
    process = subprocess.Popen(
        argv(env, *waits, stages=[stage("c1")]), env=env["env"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    deadline = time.time() + 60
    if extra:
        while not any("c1.exit" in line for line in ssh_lines(env)):
            assert time.time() < deadline and process.poll() is None
            time.sleep(0.05)
        time.sleep(0.5)
        (env["remote"] / ".runner/c1.exit").write_text("0")
        sleeper.kill()
        sleeper.wait()
    else:
        while not (env["remote"] / ".runner/c1.exit").exists():
            assert time.time() < deadline and process.poll() is None
            time.sleep(0.05)
        time.sleep(0.2)
    process.send_signal(signal.SIGTERM)
    _, err = process.communicate(timeout=60)
    assert process.returncode == 128 + signal.SIGTERM, err
    assert stops(env) == [] and "colab stop -s test-session" in err


def test_without_resume_a_stage_still_at_work_is_not_started_twice(env, bundle):
    finished(env, bundle, exit_file=None)
    process = subprocess.Popen(["sleep", "30"])
    (env["remote"] / ".runner/c2.pid").write_text(str(process.pid))
    result = attach(env)
    running = process.poll() is None
    process.kill()
    process.wait()
    assert kept(env, result) and "c2 still runs there; pass --resume" in result.stderr and running


def test_lost_contact_leaves_the_session_reachable(env):
    """The stage may finish while nobody can ask."""
    env["env"]["FAKE_BREAKS"] = "c1.exit ]"
    assert kept(env, run(env, *QUIET, "--max-poll-failures", "2", stages=[stage("c1")]))


@pytest.mark.parametrize("extra", [(), ("--resume",)])
def test_a_session_that_cannot_be_asked_is_not_stopped(env, bundle, extra):
    finished(env, bundle)
    env["env"]["FAKE_BREAKS"] = ".runner/"
    assert kept(env, attach(env, *extra))


@pytest.mark.parametrize("fault", ["FAKE_BREAKS", "FAKE_CUTS"])  # An error, a short archive.
def test_a_failed_download_leaves_an_attached_session_reachable(env, bundle, fault):
    finished(env, bundle)
    env["env"][fault] = "tar -czf"
    assert kept(env, attach(env, "--resume", "--stages", "c2"))


def test_a_failed_download_leaves_a_new_session_reachable(env):
    env["env"]["FAKE_BREAKS"] = "tar -czf - -- models/c2"
    result = run(env, *QUIET, stages=[stage("c1"), stage("c2"), stage("oof")])
    assert kept(env, result)
    assert (env["tmp"] / "out/c1.tar.gz").exists() and (env["remote"] / "models/c2/done").exists()
    assert not any(".runner/oof.log" in line for line in ssh_lines(env))


def test_builder_needs_the_embeddings_not_only_a_valid_manifest(tmp_path, monkeypatch):
    from rift_ml import pipeline
    from rift_ml.contracts.manifest import verify_manifest, write_manifest

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    monkeypatch.setattr(pipeline, "verify_manifest", verify_manifest)
    shutil.rmtree(root / "c1_entities")
    (root / "c1_entities").mkdir()
    (root / "c1_entities/notes.json").write_text("{}")
    write_manifest(root / "c1_entities", "c1_entities")
    with pytest.raises(FileNotFoundError, match="embeddings.npz"):
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    assert not (tmp_path / "built").exists()


@pytest.mark.parametrize("sidecar", ["none", "stale", "null code", "wrong code", "empty"])
def test_the_bundled_structure_file_always_comes_from_the_bundled_events(
    tmp_path, monkeypatch, sidecar
):
    """The native encoder reads it and never looks at the events, so a stale one goes unnoticed."""
    import pyarrow.parquet as pq
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    old = {
        "stale": structure(["M1"]),
        "null code": structure(["M1", "M2"], None),
        "wrong code": structure(["M1", "M2"], 5),
        "empty": structure([]),
    }.get(sidecar)
    if old is not None:
        pq.write_table(old, lake / "structure.parquet")
    pipeline.bundle(lake, root, tmp_path / "built", dd)
    built = pq.read_table(tmp_path / "built/lake/structure.parquet")
    assert built.equals(structure(["M1", "M2"]))  # M3 has no such events and is no error.


def test_builder_refuses_a_checkpoint_that_lacks_a_needed_patch(tmp_path, monkeypatch):
    import numpy as np
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    np.savez(root / "c1_entities/embeddings.npz", patches=np.array(["16.0", "16.2"]))
    with pytest.raises(FileNotFoundError, match="c1_entities.*16.1"):
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    assert not (tmp_path / "built").exists()


@pytest.mark.parametrize("name", ["lake/events.parquet", "c1_entities/embeddings.npz"])
def test_builder_refuses_unreadable_inputs_before_copying(tmp_path, monkeypatch, name):
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    folder = lake if name.startswith("lake") else root / "c1_entities"
    (folder / Path(name).name).write_bytes(b"damaged")
    with pytest.raises(FileNotFoundError, match=Path(name).name):
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    assert not (tmp_path / "built").exists()


def test_builder_refuses_a_single_patch_folder_as_the_catalog(tmp_path, monkeypatch):
    """Copying it would lose the version in its name."""
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    with pytest.raises(FileNotFoundError, match="16.1.1"):
        pipeline.bundle(lake, root, tmp_path / "built", dd / "16.1.1")
    assert not (tmp_path / "built").exists()


def test_builder_names_every_missing_input_and_writes_nothing(tmp_path, monkeypatch):
    from rift_ml import pipeline

    lake, root, dd, binaries = sources(tmp_path, monkeypatch)
    (lake / "events.parquet").write_bytes(b"")
    (binaries / "rift-ml-encode").unlink()
    (binaries / "rift-ml-choices").chmod(0o644)
    (dd / "16.1.1/item.json").write_text("")
    with pytest.raises(FileNotFoundError) as error:
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    for name in ("events.parquet", "rift-ml-encode", "rift-ml-choices", "16.1.1/item.json"):
        assert name in str(error.value)
    assert not (tmp_path / "built").exists()


def test_builder_refuses_a_folder_that_holds_anything(tmp_path, monkeypatch):
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    left = tmp_path / "built/ddragon/16.1.2/item.json"
    left.parent.mkdir(parents=True)
    left.write_text("{}")
    with pytest.raises(FileExistsError, match="not empty"):
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    assert left.read_text() == "{}" and not (tmp_path / "built/lake").exists()


ML = RUNNER.parents[1]


def signature(module, name):
    """A function's real signature, read from its source: importing the stages needs torch."""
    path = ML / Path(*module.split("."))
    package = path.is_dir()
    path = path / "__init__.py" if package else path.with_suffix(".py")
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.FunctionDef) and node.name == name:
            a = node.args
            for arg in (*a.posonlyargs, *a.args, *a.kwonlyargs, a.vararg, a.kwarg):
                if arg is not None:
                    arg.annotation = None
            a.defaults = [ast.Constant(None) for _ in a.defaults]
            a.kw_defaults = [d and ast.Constant(None) for d in a.kw_defaults]
            space = {}
            exec(f"def f({ast.unparse(a)}): pass", space)
            return inspect.signature(space["f"])
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if (alias.asname or alias.name) == name:
                    parts = module.split(".")
                    base = parts[: len(parts) - node.level + package] if node.level else []
                    return signature(".".join([*base, *filter(None, [node.module])]), alias.name)
    raise AssertionError(f"{module} has no function {name}")


def check_calls(code):
    """Bind every call to a `rift_ml` function in ``code`` and return the names checked."""
    tree = ast.parse(code)
    names, checked = {}, []
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module.split(".")[0] == "rift_ml":
            for alias in node.names:
                names[alias.asname or alias.name] = node.module, alias.name
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        f = node.func
        if isinstance(f, ast.Name) and f.id in names:
            target = names[f.id]
        elif isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name) and f.value.id in names:
            target = ".".join(names[f.value.id]), f.attr
        else:
            continue
        signature(*target).bind(*node.args, **{k.arg: k.value for k in node.keywords})
        checked.append(target[1])
    return checked


def test_stage_commands_match_the_functions_they_call():
    checked = []
    for stage in load_runner().DEFAULT_PLAN["stages"]:
        words = shlex.split(stage["command"])
        for flag, code in zip(words, words[1:]):
            if flag == "-c":
                checked += check_calls(code)
    assert sorted(checked) == sorted([
        "oof_predict", "load", "draft_model", "load", "ratings", "extract_native", "choices"
    ])


def test_the_call_check_catches_an_argument_that_was_removed():
    start = "from rift_ml import specialists as s; s.extract_native(1, 2, 3, out=4, "
    assert check_calls(start + "sharded=True)") == ["extract_native"]
    with pytest.raises(TypeError, match="shards_dir"):
        check_calls(start + "shards_dir=5)")
