"""The Colab runner against a fake `colab` executable. No real session is ever started."""

import ast
from datetime import datetime
import fcntl
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import termios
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
home = Path(os.environ["HOME"])
store = home / "sessions.json"  # endpoint -> name, "?" when `colab` does not know the name
live = json.loads(store.read_text()) if store.exists() else {}
rules = home / "script.json"
script = json.loads(rules.read_text()) if rules.exists() else []
for rule in script:
    if rule["match"] in " ".join(args) and rule.get("times", 1) > 0:
        rule["times"] = rule.get("times", 1) - 1
        rules.write_text(json.dumps(script))
        if rule.get("real"):
            break
        if "adds" in rule:
            live[rule["adds"]] = "?"
            store.write_text(json.dumps(live))
        if rule.get("signal"):
            os.kill(os.getppid(), signal.SIGTERM)
            __import__("time").sleep(0.3)
        if rule.get("hang"):
            with open(home / "clock", "a") as clock:
                clock.write(f"{rule['hang']}\n")
            __import__("time").sleep(600)
        print(rule.get("stderr", ""), end="", file=sys.stderr)
        print(rule.get("stdout", ""), end="")
        if "exit" in rule:
            sys.exit(rule["exit"])
name = args[args.index("-s") + 1] if "-s" in args else None
if args[0] == "sessions":
    for endpoint, known in live.items():
        print(f"[{known}] {endpoint} | Hardware: T4 | Shape: STANDARD | Variant: GPU")
    if not live:
        print("[colab] No active sessions found on server.")
if args[0] == "new" and os.environ.get("FAKE_FAIL_NEW", "0") == "0":
    live[f"m-s-{name}"] = name
    store.write_text(json.dumps(live))
if args[0] == "stop":
    print("[colab] Stopping session...", flush=True)  # Like colab 0.8.1, before it releases anything.
    mine = [e for e, known in live.items() if name in (e, known)]
    if not mine:
        print(f"[colab] Session '{name}' not found.", file=sys.stderr)
        sys.exit(1)
    store.write_text(json.dumps({e: n for e, n in live.items() if e not in mine}))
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


@pytest.fixture(autouse=True)
def own_home(tmp_path, monkeypatch):
    """The lock and the switch-off time of this machine must not reach the tests, nor theirs it."""
    monkeypatch.setenv("HOME", str(tmp_path))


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
        HOME=str(tmp_path),  # Also holds the runner's lock.
    )
    return {"tmp": tmp_path, "remote": remote, "bundle": bundle, "env": environ}


def plan(tmp, stages, **more):
    path = tmp / "plan.json"
    path.write_text(json.dumps({"setup": ["true"], "stages": stages} | more))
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
        str(plan(env["tmp"], stages or [stage(n) for n in ORDER], **env.get("plan", {}))),
        "--session",
        "test-session",
        "--heartbeat-s",
        "0.1",
        "--poll-s",
        "0.05",
        "--large-mb",
        "1",
        "--min-free-gb",
        "0.001",
        *extra,
    ]


def calls(env, *, listings=False):
    path = env["tmp"] / "colab.log"
    log = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    return [c for c in log if listings or c["argv"][0] != "sessions"]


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
    assert any("bundled_files(Path(" in line and "lake" in line and "notes.txt" in line for line in lines)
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


FORMAT = re.search(
    r"^_VERSION = (\d+)$",
    (RUNNER.parents[1] / "rift_ml/choices/gpu_solve.py").read_text(),
    re.M,
)[1]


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
        (binaries / name).write_text(f"#!/bin/sh\necho {FORMAT}\n")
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
    if "--attach" in extra:
        (env["tmp"] / "sessions.json").write_text('{"m-1": "test-session"}')
    else:  # Stop right after the preflight.
        rule = {"match": "mkdir -p", "exit": 1}
        (env["tmp"] / "script.json").write_text(json.dumps([rule]))
    return subprocess.run(
        command, env=env["env"], capture_output=True, text=True, timeout=60, check=False
    )


def test_a_complete_bundle_reaches_session_creation(env, bundle):
    default_run(env, bundle)
    subs = [c["argv"][0] for c in calls(env)]
    assert subs[0] == "new" and subs[-1] == "stop"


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
    (env["tmp"] / "sessions.json").write_text('{"m-1": "test-session"}')
    command = argv(dict(env, bundle=bundle), *QUIET, "--attach", *extra)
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
    # Saved, but without its inputs nothing shows that it belongs to this run.
    assert result.returncode == 1 and "lake/events.parquet" in result.stderr, result.stderr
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


@pytest.mark.parametrize("extra", [(), ("--resume",)])  # Never a second copy of it.
def test_a_running_stage_is_awaited_and_saved_before_the_checks(env, bundle, extra):
    weights = finished(env, bundle, exit_file=None)
    end = env["remote"] / ".runner/c2.exit"
    process = subprocess.Popen(["sh", "-c", f"sleep 1; echo 0 > {end}.tmp; mv {end}.tmp {end}"])
    (env["remote"] / ".runner/c2.pid").write_text(str(process.pid))
    result = attach(env, *extra)
    process.wait()
    assert result.returncode == 1 and "lake/events.parquet" in result.stderr, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1
    assert not any("setsid nohup" in line for line in ssh_lines(env))


@pytest.mark.parametrize("fault", ["a check fails", "the launch fails"])
@pytest.mark.parametrize("asked", ["c2", "c3"])
def test_without_resume_a_finished_stage_is_saved_and_never_run_again(env, bundle, fault, asked):
    weights = finished(env, bundle)
    if fault == "the launch fails":
        shutil.copy(bundle / "lake/events.parquet", env["remote"] / "lake")
        (env["tmp"] / "bin/pip").write_text("#!/bin/sh\n")
        (env["tmp"] / "bin/python").write_text("#!/bin/sh\n")
        (env["tmp"] / "bin/python").chmod(0o755)
        env["env"]["FAKE_BREAKS"] = "setsid nohup"
    result = attach(env, "--stages", asked)
    assert result.returncode == 1 and len(stops(env)) == 1, result.stderr
    assert weights.read_text() == "trained" and (env["tmp"] / "out/c2.tar.gz.sha256").exists()
    launched = [line for line in ssh_lines(env) if "setsid nohup" in line]
    assert not any("c2.log" in line for line in launched)
    if asked == "c2":
        assert not launched and "is saved now. Pass --resume" in result.stderr
    else:
        assert fault == "a check fails" or launched


@pytest.mark.parametrize("digest", ["", "zz", "\udcff"])
@pytest.mark.parametrize("extra", [(), ("--resume",)])
def test_a_broken_digest_never_costs_a_finished_stage(env, bundle, digest, extra):
    weights = finished(env, bundle)
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/c2.tar.gz").write_bytes(b"old")
    (env["tmp"] / "out/c2.tar.gz.sha256").write_bytes(digest.encode(errors="surrogateescape"))
    result = attach(env, "--stages", "c2", *extra, bundle=bundle)
    assert result.returncode == 1, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1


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


# How a session ends. Rows: launch by this runner, copy in --out, state of the VM.
#   none: no copy. broken: an unreadable digest. unknown: a verified copy without a run ID.
#   old: a verified copy of another run. verified: the copy of the run on the VM.
#   stop: at once. save: only after trying for 30 minutes to save the result or reach the VM.
#   "-" cannot happen:
#   (1) A launch removes the old digest first, so only a later download can make a verified copy.
#       It needs a launch that worked and a finished stage.
#   (2) "failed" means the VM confirmed that nothing started. The exit file was removed just before,
#       so nothing runs, finished or failed there.
DECISIONS = """
launch     copy      running  finished  failed  absent  no-answer
not-tried  none      stop     save      stop    stop    save
not-tried  broken    stop     save      stop    stop    save
not-tried  unknown   stop     save      stop    stop    save
not-tried  old       stop     save      stop    stop    save
not-tried  verified  stop     stop      stop    stop    save
failed     none      -2       -2        -2      stop    save
failed     broken    -2       -2        -2      stop    save
failed     unknown   -2       -2        -2      stop    save
failed     old       -2       -2        -2      stop    save
failed     verified  -1       -1        -1      -1      -1
lost       none      stop     save      stop    stop    save
lost       broken    stop     save      stop    stop    save
lost       unknown   stop     save      stop    stop    save
lost       old       stop     save      stop    stop    save
lost       verified  -1       stop      -1      -1      save
"""


def decisions():
    head, *rows = [line.split() for line in DECISIONS.strip().splitlines()]
    for launch, copy, *cells in rows:
        for vm, cell in zip(head[2:], cells, strict=True):
            marks = [pytest.mark.skip(reason=f"cannot happen, note {cell[1]}")] if cell[0] == "-" else []
            yield pytest.param(launch, copy, vm, cell, marks=marks, id=f"{launch}-{copy}-{vm}")


def direct(tmp_path, *extra):
    """A runner attached to a session, on a clock that only its own sleeps move."""
    module = load_runner()
    path = plan(tmp_path, [stage("c1")])
    out = tmp_path / "out"
    out.mkdir()
    args = module.parse(
        ["--out", str(out), "--attach", "--session", "s", "--plan", str(path), *extra]
    )
    now = [0.0]

    def sleep(seconds):
        now[0] += seconds

    runner = module.Runner(args, module.load_plan(path), clock=lambda: now[0], sleep=sleep)
    runner.start_session()
    runner.stops = []
    runner.sessions = lambda: {} if runner.stops else {"m-1": "s"}
    return module, runner, out


@pytest.mark.parametrize(("launch", "copy", "vm", "expected"), list(decisions()))
def test_how_a_session_ends(tmp_path, capfd, launch, copy, vm, expected):
    """The decision itself, with the VM's answers given. No download ever works here."""
    module, runner, out = direct(tmp_path)

    on_vm = "2" * 16

    def save(run):
        digest = hashlib.sha256(b"archive").hexdigest()
        (out / "c1.tar.gz").write_bytes(b"archive")
        (out / "c1.tar.gz.sha256").write_text(f"{digest}  c1.tar.gz")
        if run:
            (out / "c1.tar.gz.run.json").write_text(json.dumps({"run": run, "sha256": digest}))

    if copy != "none":
        save({"old": "1" * 16, "unknown": None}.get(copy, on_vm))
    if copy == "broken":
        (out / "c1.tar.gz.sha256").write_text("")
    answers = {"running": "RUNNING 5", "finished": "EXIT 0", "failed": "EXIT 3", "absent": "ABSENT"}
    now, launches = "ABSENT", []

    def call(argv, limit, **_):
        nonlocal now
        line = argv[-1]
        code, text = 0, ""
        if argv[1] == "stop":
            runner.stops.append(runner.clock())
        elif "setsid" in line:
            launches.append(line)
            code = 1 if launch == "failed" else 255
            now = "ABSENT" if launch == "failed" else "RUNNING 5"
        elif "echo RUNNING" in line:
            about = "" if now == "ABSENT" else f" 0 {'a' * 64} {runner.runs.get('c1', on_vm)}"
            code, text = (1, "") if now is None else (0, f"{now}{about}\n")
        elif "du -sk" in line:
            code = 1
        if code and _.get("check", True):
            raise module.StageFailed("no")
        return subprocess.CompletedProcess(argv, code, text, "")

    runner.call = call
    if launch == "failed":
        with pytest.raises(module.StageFailed, match="could not be launched"):
            runner.launch(runner.stages[0])
    elif launch == "lost":
        runner.launch(runner.stages[0])
        assert len(launches) == 1
    if launch == "lost" and copy == "verified":
        save(runner.runs["c1"])  # Downloaded after it finished.
    now = answers.get(vm)
    capfd.readouterr()  # Only what the end of the session says counts.
    began = runner.clock()
    runner.stop_session()
    err = capfd.readouterr().err
    assert len(runner.stops) == 1 and not runner.stop_failed  # Never left open.
    if expected == "stop":
        assert runner.stops[0] == began and "WARNING" not in err
    else:
        assert 1800 <= runner.stops[0] - began <= 1920
        assert "end with the session: " + ("c1" if vm == "finished" else "unknown") in err


@pytest.mark.parametrize("fault", ["states", "downloaded", "download"])
def test_an_error_while_saving_still_ends_the_session(tmp_path, fault):
    _, runner, _ = direct(tmp_path)
    runner.states = lambda names: {"c1": ("exit", 0)}

    def broken(*_, **__):
        raise RuntimeError("anything")

    setattr(runner, fault, broken)

    def call(argv, limit, **_):
        runner.stops.append(runner.clock())
        return subprocess.CompletedProcess(argv, 0, "", "")

    runner.call = call
    runner.stop_session()
    assert len(runner.stops) == 1 and 1800 <= runner.stops[0] <= 1920


OPEN = {"m-1": "test-session"}


@pytest.mark.parametrize("fault", ["the launch fails", "the stage fails", "the launch is never sent"])
def test_a_saved_stage_may_run_again_and_fail(env, drive, fault):
    assert drive()[0] == 0  # Finished and saved. The fake VM keeps its files.
    before = (env["tmp"] / "out/c1.tar.gz").read_bytes()
    match = {"the launch fails": "setsid nohup", "the launch is never sent": "rm -rf .runner"}.get(fault)
    fails = [{"match": match, "exit": 1, "times": 9}] if match else []
    again = [stage("c1", "rm -r models/c1; exit 3")]
    code, err = drive("--attach", stages=again, script=fails, live=OPEN)
    assert code == 1 and live(env) == {}, err
    if fault == "the launch is never sent":  # Then the VM still has the earlier result: saved anew.
        assert (env["tmp"] / "out/c1.tar.gz.sha256").exists()
    else:
        assert (env["tmp"] / "out/c1.tar.gz").read_bytes() == before


def test_an_older_local_copy_does_not_stand_for_the_result_of_a_rerun(env, drive):
    assert drive()[0] == 0
    again = [stage("c1", "mkdir -p models/c1 && echo new > models/c1/done")]
    broken = [{"match": "tar -czf", "exit": 1, "times": 9999}]
    code, err = drive("--attach", stages=again, script=broken, live=OPEN)
    assert code == 1 and "not saved and end with the session: c1" in err and live(env) == {}
    code, err = drive("--attach", "--resume", stages=again, live=OPEN)
    assert code == 0, err
    assert (env["tmp"] / "out/extracted/models/c1/done").read_text() == "new\n"


def test_a_failed_vm_check_after_the_rescue_loses_nothing(env, bundle):
    weights = finished(env, bundle)
    env["env"]["FAKE_LOSES"] = "rift_ml/specialists.py"  # The upload seems to work.
    result = attach(env, "--stages", "c3", bundle=bundle)
    assert result.returncode == 1 and "rift_ml/specialists.py" in result.stderr, result.stderr
    assert weights.read_text() == "trained" and len(stops(env)) == 1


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


# Paid-run limits. The runner runs in this process with an injected clock and sleep: a hanging fake
# `colab` moves the clock forward, and a sleep only moves it. Nothing waits for real time.


class Time:
    def __init__(self, home):
        self.file, self.slept, self.on_sleep = home / "clock", 0.0, None

    def now(self):
        jumps = self.file.read_text().split() if self.file.exists() else []
        return time.monotonic() + self.slept + sum(map(float, jumps))

    def sleep(self, seconds):
        self.slept += seconds
        time.sleep(0.01)
        if self.on_sleep:
            self.on_sleep()


@pytest.fixture
def drive(env, monkeypatch, capfd):
    for key, value in env["env"].items():
        monkeypatch.setenv(key, value)
    fake_time = Time(env["tmp"])

    def go(*extra, script=(), stages=None, prepare=None, live=None):
        (env["tmp"] / "script.json").write_text(json.dumps(list(script)))
        if live is not None:
            (env["tmp"] / "sessions.json").write_text(json.dumps(live))
        module = load_runner()
        args = module.parse(argv(env, *QUIET, "--poll-s", "1", *extra, stages=stages or [stage("c1")])[2:])
        runner = module.Runner(
            args, module.load_plan(args.plan), clock=fake_time.now, sleep=fake_time.sleep
        )
        if prepare:
            prepare(module, runner)
        began = time.monotonic()
        code = module.execute(runner)
        assert time.monotonic() - began < 45, "the test waited for real time"
        return code, capfd.readouterr().err

    go.time = fake_time
    return go


def live(env):
    return json.loads((env["tmp"] / "sessions.json").read_text())


HANG = 10**6  # Seconds, far past every limit.
SLOW_POLLS = ("--poll-s", "900")  # Few polls on the way to a limit of hours.


@pytest.mark.parametrize(
    "match",
    [
        "tar -xf -",  # upload
        "bundled_files",
        "&& true",  # setup
        "setsid nohup",  # launch
        "du -sk",
        "tar -czf",  # download
    ],
)
def test_a_hanging_call_is_cut_off_and_the_session_ends(env, drive, match):
    code, err = drive(script=[{"match": match, "hang": HANG, "times": 99}])
    assert code == 1, err
    assert live(env) == {} and "no longer listed" in err


def test_a_hanging_restore_is_cut_off(env, drive):
    assert drive(stages=[stage("c1"), stage("c2")], script=[])[0] == 0
    (env["tmp"] / "out/c2.tar.gz").unlink()
    shutil.rmtree(env["remote"])
    code, err = drive(
        "--resume", stages=[stage("c1"), stage("c2")], script=[{"match": "tar -xzf -", "hang": HANG}]
    )
    assert code == 1 and "restoring c1 took longer" in err and live(env) == {}


def test_a_stage_has_a_limit_without_any_option_and_its_whole_log_is_saved_first(env, drive):
    hung = stage("c1", "seq 1 500; exec sleep 600")
    code, err = drive("--keep-session", *SLOW_POLLS, stages=[hung])  # A stage limit ends it at once.
    assert code == 1 and "c1 exceeded its limit of 2 hours" in err, err
    lines = (env["tmp"] / "out/c1.log").read_text().split()
    assert lines[0] == "1" and lines[-1] == "500"
    kinds = [" ".join(c["argv"]) for c in calls(env)]
    copied = next(i for i, k in enumerate(kinds) if "cat .runner/c1.log" in k)
    assert copied < next(i for i, k in enumerate(kinds) if k.startswith("stop"))
    assert live(env) == {}


def test_a_hanging_log_copy_does_not_delay_the_end(env, drive):
    code, _ = drive(
        stages=[stage("c1", "exit 3")], script=[{"match": "cat .runner/c1.log", "hang": HANG}]
    )
    assert code == 1 and live(env) == {}


def test_stage_and_plan_limits(env):
    module = load_runner()
    plan_ = module.load_plan(None)
    assert all(s["limit_h"] <= module.TOTAL_LIMIT_H for s in plan_["stages"])
    base = ["--out", str(env["tmp"] / "out")]
    c3 = next(s for s in plan_["stages"] if s["name"] == "c3")
    assert module.Runner(module.parse(base), plan_).stage_limit(c3) == 3600
    args = module.parse([*base, "--stage-timeout-h", "0.5"])
    assert module.Runner(args, plan_).stage_limit(c3) == 1800
    for bad in ("0", "-1", "nan", "inf"):
        with pytest.raises(SystemExit):
            module.parse([*base, "--stage-timeout-h", bad])


def test_the_whole_run_has_a_limit(env, drive):
    code, err = drive("--total-limit-h", "1", *SLOW_POLLS, stages=[stage("c1", "exec sleep 600")])
    assert code == 1 and "the whole run reached its limit" in err and live(env) == {}


def test_a_resumed_stage_keeps_its_start_time(env, drive):
    # Launched 3 hours ago by a runner that is gone, on a session that is still open.
    folder = env["remote"] / ".runner"
    folder.mkdir(parents=True)
    process = subprocess.Popen(["sleep", "600"], start_new_session=True)
    try:
        (folder / "c1.pid").write_text(str(process.pid))
        (folder / "c1.start").write_text(str(int(time.time()) - 3 * 3600))
        code, err = drive("--attach", "--resume", live={"m-1": "test-session"})
        assert code == 1 and "c1 exceeded its limit" in err
        assert drive.time.slept < 600  # At once, not after two more hours.
    finally:
        process.kill()
        process.wait()


def test_the_clock_also_runs_during_sleep(monkeypatch):
    module = load_runner()
    asked = []
    monkeypatch.setattr(module.time, "clock_gettime", lambda c: asked.append(c) or 1.0)
    module.awake_clock()
    assert asked == [getattr(time, "CLOCK_BOOTTIME", time.CLOCK_MONOTONIC)]


def test_the_heartbeat_ends_when_the_runner_is_stuck(tmp_path):
    module = load_runner()
    beats, stuck = tmp_path / "beats", []
    heart = module.Heartbeat(
        ["bash", "-c", f"echo x >> {beats}"], 0.01, 5, overdue=lambda: bool(stuck)
    ).start()
    deadline = time.time() + 20
    while not beats.exists():
        assert time.time() < deadline
        time.sleep(0.01)
    stuck.append(1)
    heart.thread.join(20)
    assert not heart.thread.is_alive()


def test_a_step_past_its_limit_counts_as_stuck(env, drive):
    seen = []

    def prepare(module, runner):
        start = runner.start_heartbeat

        def started():
            start()
            overdue = runner.heartbeat.overdue
            seen.append(overdue())
            drive.time.slept += module.GRACE + module.DIGEST_LIMIT + HANG
            seen.append(overdue())

        runner.start_heartbeat = started

    drive(prepare=prepare)
    assert seen == [False, True]


def test_every_run_gets_its_own_session_name(env):
    module = load_runner()
    args = module.parse(["--out", str(env["tmp"] / "out")])
    names = {module.Runner(args, module.load_plan(None)).session for _ in range(5)}
    assert len(names) == 5 and all(n.startswith("rift-coach-") for n in names)


def test_no_second_session_while_one_is_open(env, drive):
    code, err = drive(live={"m-old": "rift-coach", "m-tab": "?"})
    assert code == 1
    for text in ("m-old (rift-coach)", "colab stop -s m-old", "m-tab (opened elsewhere", "colab stop -s m-tab"):
        assert text in err
    assert "loses whatever" in err
    assert live(env) == {"m-old": "rift-coach", "m-tab": "?"}
    assert [c["argv"][0] for c in calls(env)] == []


@pytest.mark.parametrize(
    "rule",
    [
        {"exit": 1},
        # What `colab sessions` does when the sign-in fails and it knows no session.
        {"stdout": "[colab] No active sessions found on server.\n", "stderr": "sign in\n", "exit": 0},
    ],
)
def test_no_session_when_the_open_ones_are_unknown(env, drive, rule):
    code, err = drive(script=[{"match": "sessions", "times": 99} | rule])
    assert code == 1 and "none was started" in err
    assert calls(env) == []


def test_two_runners_cannot_run_at_once(env, drive):
    def prepare(module, runner):
        other = module.Runner(runner.args, runner.plan)
        lock = other.one_at_a_time()
        lock.__enter__()
        runner.other = lock

    code, err = drive(prepare=prepare)
    assert code == 1 and "another runner on this machine is managing" in err and calls(env) == []


@pytest.mark.parametrize("rule", [{"exit": 1}, {"hang": HANG}])
def test_a_session_that_colab_new_lost_is_still_stopped(env, drive, rule):
    code, err = drive(script=[{"match": "new -s", "adds": "m-lost"} | rule])
    assert code == 1 and live(env) == {}, err
    assert ["stop", "-s", "m-lost"] in [c["argv"] for c in calls(env)]


def test_nothing_is_left_when_session_creation_fails(env, drive):
    code, err = drive(script=[{"match": "new -s", "exit": 1}])
    assert code == 1 and "no longer listed" in err
    assert [c["argv"][0] for c in calls(env)] == ["new", "stop"]


def test_a_lost_session_that_appears_late_is_stopped(env, drive):
    late = [{"match": "new -s", "exit": 1}]

    def prepare(module, runner):
        def appear():
            if drive.time.slept > 15 and not (env["tmp"] / "late").exists():
                (env["tmp"] / "late").touch()
                (env["tmp"] / "sessions.json").write_text(json.dumps({"m-late": "?"}))

        drive.time.on_sleep = appear

    code, err = drive(script=late, prepare=prepare)
    assert code == 1 and (env["tmp"] / "late").exists() and live(env) == {}, err


def test_a_signal_during_colab_new_waits_for_the_session_and_stops_it(env, drive):
    code, err = drive(script=[{"match": "new -s", "signal": True}])
    assert code == 128 + signal.SIGTERM, err
    assert [c["argv"][0] for c in calls(env)] == ["new", "stop"]
    assert live(env) == {}


def test_a_signal_while_a_process_starts_leaves_none_behind(env, drive, monkeypatch):
    module, started = load_runner(), []
    args = module.parse(["--out", str(env["tmp"] / "out")])
    runner = module.Runner(args, module.load_plan(None))
    real = subprocess.Popen

    def popen(*a, **k):
        started.append(real(*a, **k))
        os.kill(os.getpid(), signal.SIGTERM)  # Before the caller has the handle.
        return started[-1]

    monkeypatch.setattr(module.subprocess, "Popen", popen)
    before = signal.signal(signal.SIGTERM, runner.on_signal)
    try:
        with pytest.raises(module.Interrupted):
            runner.call(["sleep", "600"], 1000)
    finally:
        signal.signal(signal.SIGTERM, before)
    assert started[0].poll() is not None


def test_a_failed_stop_is_retried_until_the_session_is_gone(env, drive):
    code, err = drive(script=[{"match": "stop -s", "exit": 1, "times": 3}])
    assert code == 0 and live(env) == {}, err


@pytest.mark.parametrize("rule", [{"exit": 1}, {"exit": 0}, {"hang": HANG}])
def test_an_unconfirmed_stop_is_an_error_that_names_the_command(env, drive, rule):
    code, err = drive(script=[{"match": "stop -s", "times": 99} | rule])
    assert code == 3
    assert "MAY STILL BE RUNNING" in err and "colab stop -s m-s-test-session" in err
    assert "session stopped" not in err and "test-session stopped" not in err


@pytest.mark.parametrize("command", [None, "exit 3"])
def test_a_kept_session_ends_at_the_limit_of_the_run(env, drive, command):
    code, err = drive("--keep-session", *SLOW_POLLS, stages=[stage("c1", command)])
    assert code == (1 if command else 0) and re.search(r"stays open and billing for up to [4-8][.]. more hours", err)
    assert live(env) == {} and 7.9 * 3600 < drive.time.slept < 8.1 * 3600


def test_a_signal_ends_a_kept_session(env, drive):
    def prepare(module, runner):
        hold = runner.hold

        def held():
            drive.time.on_sleep = lambda: os.kill(os.getpid(), signal.SIGTERM)
            hold()

        runner.hold = held

    code, err = drive("--keep-session", prepare=prepare)
    assert code == 128 + signal.SIGTERM and live(env) == {}, err
    assert drive.time.slept < 600


def test_a_kept_session_saves_first(env, drive):
    """Hours of holding would be a risk for a result that is only on the VM."""
    saves = []

    def prepare(module, runner):
        save = runner.save_the_rest
        runner.save_the_rest = lambda: (saves.append(drive.time.slept), save())

    code, _ = drive("--keep-session", *SLOW_POLLS, prepare=prepare)
    assert code == 0 and len(saves) == 2 and saves[0] < 6 * 3600 < saves[1]


def test_a_failed_download_is_retried_for_half_an_hour(env, drive):
    code, err = drive(script=[{"match": "tar -czf", "exit": 1, "times": 12}])
    assert code == 0, err
    assert (env["tmp"] / "out/extracted/models/c1/done").exists()


def test_download_retries_end(env, drive):
    began = drive.time.now()
    code, err = drive(script=[{"match": "tar -czf", "exit": 1, "times": 9999}])
    assert code == 1 and "finished but could not be downloaded" in err
    # The runner's own clock, because the real seconds of its calls count too. The sleeps alone add
    # up to a little less than 30 minutes.
    assert drive.time.now() - began >= 1800
    assert drive.time.slept < 2700 and live(env) == {}


def test_a_stage_without_its_outputs_is_not_retried(env, drive):
    code, err = drive(stages=[stage("c1", "true")])
    assert code == 1 and "did not write ['models/c1']" in err
    assert drive.time.slept < 300


def test_no_session_without_free_disk(env, drive):
    code, err = drive("--min-free-gb", "1e9")
    assert code == 1 and "GB free" in err and calls(env) == []


def test_a_download_waits_for_free_disk(env, drive, monkeypatch):
    def prepare(module, runner):
        real = module.shutil.disk_usage

        class Full:
            free = 1000

        # The first look, before the session, sees space. The next two do not.
        looks = iter([None, Full, Full])
        monkeypatch.setattr(
            module.shutil, "disk_usage", lambda path: next(looks, None) or real(path)
        )

    code, err = drive(prepare=prepare)
    assert code == 0 and err.count("GB free") == 2, err
    assert (env["tmp"] / "out/c1.tar.gz").exists()


def test_attaching_leaves_a_working_vm_alone(env, drive):
    """A failing setup line on an attached session used to stop it, with its finished stage."""
    (env["remote"] / ".runner").mkdir(parents=True)
    (env["remote"] / "models/c1").mkdir(parents=True)
    (env["remote"] / "models/c1/done").write_text("c1")
    (env["remote"] / ".runner/c1.exit").write_text("0\n")
    code, err = drive(
        "--attach", "--resume", live={"m-1": "test-session"},
        script=[{"match": "&& true", "exit": 1, "times": 99}],
    )
    assert code == 1 and "nothing recorded what it was made from" in err  # An older runner's.
    assert (env["tmp"] / "out/c1.tar.gz").exists()
    assert not any(line.endswith("tar -xf -") for line in ssh_lines(env))


def test_a_finished_stage_is_saved_even_after_the_whole_run_limit(env, drive):
    (env["remote"] / ".runner").mkdir(parents=True)
    (env["remote"] / "models/c1").mkdir(parents=True)
    (env["remote"] / "models/c1/done").write_text("c1")
    (env["remote"] / ".runner/c1.exit").write_text("0\n")
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/session.json").write_text(
        json.dumps({"name": "test-session", "endpoint": "m-1", "started": time.time() - 9 * 3600})
    )
    code, err = drive(
        "--attach", "--resume", stages=[stage("c1"), stage("c2")], live={"m-1": "test-session"}
    )
    assert code == 1 and "the whole run reached its limit" in err
    assert (env["tmp"] / "out/c1.tar.gz").exists() and live(env) == {}
    assert not any("setsid nohup" in line for line in ssh_lines(env))


def test_one_failed_poll_does_not_start_a_running_stage_again(env, drive):
    (env["remote"] / ".runner").mkdir(parents=True)
    process = subprocess.Popen(["sleep", "600"], start_new_session=True)
    try:
        (env["remote"] / ".runner/c1.pid").write_text(str(process.pid))
        drive(
            "--attach", "--resume", *SLOW_POLLS, live={"m-1": "test-session"},
            script=[{"match": "RUNNING", "exit": 1, "times": 2}],
        )
        assert not any("setsid nohup" in line for line in ssh_lines(env))
    finally:
        process.kill()
        process.wait()


OLD_BINARIES = {
    "no such flag": "echo 'Error: unknown flag --format-version' >&2; exit 1",
    "another format": "echo 999",
}


@pytest.mark.parametrize("body", OLD_BINARIES.values(), ids=OLD_BINARIES)
def test_a_binary_from_other_code_is_refused(tmp_path, monkeypatch, body):
    from rift_ml import pipeline

    lake, root, dd, binaries = sources(tmp_path, monkeypatch)
    old = binaries / "rift-ml-choices"
    old.write_text(f"#!/bin/sh\n{body}\n")
    with pytest.raises(RuntimeError, match="does not match this code"):
        pipeline.bundle(lake, root, tmp_path / "built", dd)
    assert not (tmp_path / "built").exists()
    # The setup line of the default plan, as it runs on the VM.
    line = next(x for x in load_runner().DEFAULT_PLAN["setup"] if "check_choices" in x)
    (tmp_path / "vm").mkdir()
    (tmp_path / "vm/rift_ml").symlink_to(RUNNER.parents[1] / "rift_ml")
    (tmp_path / "vm/bin").symlink_to(binaries)
    line = line.replace("python -c", f"{shlex.quote(sys.executable)} -c", 1)
    assert subprocess.run(line, shell=True, cwd=tmp_path / "vm", capture_output=True).returncode
    old.write_text(f"#!/bin/sh\necho {FORMAT}\n")
    assert not subprocess.run(line, shell=True, cwd=tmp_path / "vm").returncode


@pytest.mark.parametrize("body", OLD_BINARIES.values(), ids=OLD_BINARIES)
def test_a_bundled_binary_from_other_code_fails_before_a_session_opens(env, bundle, body):
    path = bundle / "bin/rift-ml-choices"
    path.write_text(f"#!/bin/sh\n{body}\n")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    edit_record(bundle, lambda spec: spec["files"].update({"bin/rift-ml-choices": digest}))
    result = default_run(env, bundle)
    assert result.returncode == 1 and "does not match this code" in result.stderr, result.stderr
    assert calls(env) == [] and not list(bundle.rglob("__pycache__"))


def test_the_binary_and_the_python_code_name_the_same_format():
    source = (RUNNER.parents[3] / "worker/ml-choices/src/c3_fit.rs").read_text()
    assert re.search(r"GPU_PROBS_VERSION: u32 = (\d+);", source)[1] == FORMAT


def test_after_a_signal_a_finished_stage_is_saved_and_the_session_ends(env, drive):
    code, err = drive(script=[{"match": "tar -czf", "signal": True, "exit": 1}])
    assert code == 128 + signal.SIGTERM and live(env) == {}, err
    assert (env["tmp"] / "out/c1.tar.gz").exists()


@pytest.mark.parametrize(("gap", "saved"), [(60, False), (1, True)])
def test_a_second_signal_skips_the_saving(env, drive, gap, saved):
    """Unless it belongs to the first: a shutdown sends SIGTERM and SIGHUP together."""

    def prepare(module, runner):
        save = runner.save_the_rest

        def second():
            drive.time.slept += gap
            os.kill(os.getpid(), signal.SIGHUP)
            save()

        runner.save_the_rest = second

    code, err = drive(
        script=[{"match": "tar -czf", "signal": True, "exit": 1}],
        prepare=prepare,
    )
    assert code == 128 + signal.SIGTERM and live(env) == {}, err
    assert (env["tmp"] / "out/c1.tar.gz").exists() == saved
    assert ("without saving more" in err) != saved


SIGNAL_POINTS = [
    "new -s", "mkdir -p", "tar -xf -", "&& true", "rm -rf .runner", "setsid nohup",
    "echo RUNNING", "du -sk", "tar -czf", "stop -s",
]


@pytest.mark.parametrize("match", SIGNAL_POINTS)
def test_no_signal_leaves_a_session_open(env, drive, match):
    code, err = drive(script=[{"match": match, "signal": True}])
    assert live(env) == {} and code in (0, 128 + signal.SIGTERM), err
    assert code == 0 or match != "stop -s"
    subs = [c["argv"][0] for c in calls(env)]
    assert subs[0] == "new" and subs[-1] == "stop"


@pytest.mark.parametrize("line", ["finally", "close"])
def test_a_signal_between_the_run_and_its_closing_changes_nothing(env, drive, line):
    def prepare(module, runner):
        if line == "finally":  # The last moment at which a signal still raises.
            work = runner.work

            def then_signal():
                work()
                os.kill(os.getpid(), signal.SIGTERM)

            runner.work = then_signal
        else:
            stop = runner.stop_session

            def stopping():
                os.kill(os.getpid(), signal.SIGTERM)
                stop()

            runner.stop_session = stopping

    code, err = drive(prepare=prepare)
    assert live(env) == {} and code == (128 + signal.SIGTERM if line == "finally" else 0), err


def test_a_broken_heartbeat_does_not_keep_the_session(env, drive):
    def prepare(module, runner):
        start = runner.start_heartbeat

        def started():
            start()
            stop = runner.heartbeat.stop

            def broken():
                stop()
                raise OSError("anything")

            runner.heartbeat.stop = broken

        runner.start_heartbeat = started

    assert drive(prepare=prepare)[0] == 1 and live(env) == {}


@pytest.mark.parametrize("signum", [None, signal.SIGTERM])
def test_a_stage_that_finishes_after_the_last_poll_is_not_lost(env, drive, signum):
    """The last poll still said "running". Then the limit passes, or a signal arrives."""
    folder = env["remote"] / ".runner"
    folder.mkdir(parents=True)
    process = subprocess.Popen(["sleep", "600"], start_new_session=True)
    (folder / "c1.pid").write_text(str(process.pid))
    (env["remote"] / "models/c1").mkdir(parents=True)

    def prepare(module, runner):
        nap = runner.nap

        def finishes(seconds):
            if not (folder / "c1.exit").exists():
                (folder / "c1.exit").write_text("0")
                if signum:
                    os.kill(os.getpid(), signum)
                raise module.LimitReached("the whole run reached its limit")
            nap(seconds)

        runner.nap = finishes

    try:
        code, err = drive("--attach", "--resume", live=OPEN, prepare=prepare)
    finally:
        process.kill()
        process.wait()
    assert code == (128 + signum if signum else 1) and live(env) == {}, err
    assert (env["tmp"] / "out/c1.tar.gz").exists()


def test_a_cut_off_archive_is_a_failed_download(env, drive, monkeypatch):
    monkeypatch.setenv("FAKE_CUTS", "1")
    code, err = drive()
    assert code == 1 and "finished but could not be downloaded" in err and live(env) == {}


def test_when_one_download_fails_for_good_the_others_are_still_saved(env, drive):
    for name in ("c1", "c2"):
        (env["remote"] / f"models/{name}").mkdir(parents=True)
        (env["remote"] / f"models/{name}/done").write_text(name)
        (env["remote"] / ".runner").mkdir(exist_ok=True)
        (env["remote"] / f".runner/{name}.exit").write_text("0")
    code, err = drive(
        "--attach", "--resume", stages=[stage("c1"), stage("c2")], live={"m-1": "test-session"},
        script=[{"match": "tar -czf - -- models/c1", "exit": 1, "times": 999}],
    )
    assert code == 1 and "c1 finished but could not be downloaded" in err and live(env) == {}
    assert (env["tmp"] / "out/c2.tar.gz").exists()


POLL = "echo RUNNING"


def test_a_healthy_stage_survives_a_long_silence(env, drive):
    # 20 polls in a row fail, for 20 minutes. Ten used to end the stage.
    code, err = drive("--poll-s", "60", script=[{"match": POLL, "exit": 1, "times": 20}])
    assert code == 0 and (env["tmp"] / "out/c1.tar.gz").exists(), err


@pytest.mark.parametrize("poll_s", ["60", "600"])
def test_silence_ends_the_run_after_half_an_hour(env, drive, poll_s):
    began = drive.time.now()
    code, err = drive("--poll-s", poll_s, script=[{"match": POLL, "exit": 1, "times": 9999}])
    assert code == 1 and "lost contact: no answer for" in err and live(env) == {}, err
    # The runner's own clock, because the real seconds of its calls count as silence too. The sleeps
    # alone add up to a little less than 30 minutes, the more so on a busy machine.
    assert drive.time.now() - began >= 1800
    assert drive.time.slept < 3300  # Not another 30 minutes for the closing.


def test_silence_is_counted_from_the_last_answer(env, drive):
    """Two silences of 20 minutes with one answer between them are not one of 40."""
    drive.time.on_sleep = lambda: drive.time.slept > 2400 and (env["remote"] / "go").touch()
    code, err = drive(
        "--poll-s", "60",
        stages=[stage("c1", "until [ -f go ]; do sleep 0.05; done; mkdir -p models/c1; echo > models/c1/done")],
        script=[
            {"match": POLL, "exit": 1, "times": 20},
            {"match": POLL, "real": True},  # The VM itself answers.
            {"match": POLL, "exit": 1, "times": 20},
        ],
    )
    assert code == 0 and drive.time.slept >= 2400, err


@pytest.mark.parametrize(
    ("extra", "said"),
    [
        (("--stage-timeout-h", "0.2"), "c1 exceeded its limit"),
        (("--total-limit-h", "0.2"), "the whole run reached its limit"),
    ],
)
def test_the_limits_also_hold_during_silence(env, drive, extra, said):
    code, err = drive("--poll-s", "60", *extra, script=[{"match": POLL, "exit": 1, "times": 9999}])
    assert code == 1 and said in err and live(env) == {}
    assert drive.time.slept < 2100  # 30 minutes of silence in all, the closing included.


def test_an_attached_vm_gets_the_same_patience(env, drive):
    (env["remote"] / ".runner").mkdir(parents=True)
    (env["remote"] / "models/c1").mkdir(parents=True)
    (env["remote"] / "models/c1/done").write_text("c1")
    (env["remote"] / ".runner/c1.exit").write_text("0")
    code, err = drive(
        "--attach", "--resume", "--poll-s", "60", live={"m-1": "test-session"},
        script=[{"match": POLL, "exit": 1, "times": 20}],
    )
    assert code == 1 and "nothing recorded what it was made from" in err  # An older runner's.
    assert (env["tmp"] / "out/c1.tar.gz").exists()


def test_saving_has_an_upper_limit_too(env, drive):
    """Each of three downloads may retry for 30 minutes. Together they may not."""
    names = ("c1", "c2", "c4", "c5")
    (env["remote"] / ".runner").mkdir(parents=True)
    for name in names:
        (env["remote"] / f"models/{name}").mkdir(parents=True)
        (env["remote"] / f".runner/{name}.exit").write_text("0")
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/session.json").write_text(
        json.dumps({"name": "test-session", "endpoint": "m-1", "started": time.time() - 9 * 3600})
    )
    spent = [{"match": "tar -czf", "hang": 1700, "times": 99}]  # Slow, not over its own limit yet.
    code, err = drive(
        "--attach", "--resume", stages=[stage(n) for n in names], live={"m-1": "test-session"},
        script=spent,
    )
    assert code == 1 and live(env) == {}, err
    jumps = sum(map(float, (env["tmp"] / "clock").read_text().split()))
    assert drive.time.slept + jumps < 3600 + 1700 + 900  # One hour, the hang that crosses it, the stop.


# The runner's own output. Whoever reads it can be gone, and the session must end all the same.


def open_terminal():
    """This process gets the terminal on its stdin, so closing the terminal sends it SIGHUP."""
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


@pytest.mark.parametrize(
    ("end", "expected"),
    [
        ("tee and the runner get Ctrl-C", 128 + signal.SIGINT),
        ("the log reader is killed", 0),
        ("the log reader hangs", 128 + signal.SIGTERM),
        ("the terminal is closed", 128 + signal.SIGHUP),
        ("the disk of the log is full", 0),
    ],
)
def test_the_session_ends_although_nobody_can_read_the_log(env, end, expected):
    go = env["remote"] / "go"
    stages = [stage("c1"), stage("c2", f"until [ -e {go} ]; do sleep 0.05; done; mkdir -p models/c2; date > models/c2/done")]
    tee, extra = None, {}
    if end == "the terminal is closed":
        reads, writes = os.openpty()
        extra = {"stdin": writes, "preexec_fn": open_terminal}
    elif end == "the disk of the log is full":
        reads, writes = os.open(os.devnull, os.O_RDONLY), os.open("/dev/full", os.O_WRONLY)
    else:
        reads, writes = os.pipe()
        if end == "the log reader hangs":
            fcntl.fcntl(writes, fcntl.F_SETPIPE_SZ, 4096)
        else:
            tee = subprocess.Popen(["cat"], stdin=reads, stdout=subprocess.DEVNULL)
    process = subprocess.Popen(
        argv(env, *QUIET, stages=stages), env=env["env"], stdout=writes, stderr=writes,
        start_new_session=True, **extra,
    )
    os.close(writes)
    try:
        if end == "the terminal is closed":
            os.set_blocking(reads, False)
        deadline = time.time() + 30
        while not any("> .runner/c2.log" in line for line in ssh_lines(env)):
            assert time.time() < deadline and process.poll() is None
            time.sleep(0.05)
            if end == "the terminal is closed":
                try:
                    os.read(reads, 1 << 20)
                except BlockingIOError:
                    pass
        time.sleep(0.3)
        if tee:
            tee.kill()
            tee.wait()
        if end != "the log reader hangs":
            os.close(reads)
        if end.endswith("Ctrl-C"):
            process.send_signal(signal.SIGINT)
        elif end == "the log reader hangs":
            process.send_signal(signal.SIGTERM)
        elif expected == 0:
            go.touch()
        code = process.wait(40)
    finally:
        process.kill()
    assert live(env) == {} and len([c for c in calls(env) if c["argv"][0] == "stop"]) == 1
    assert code == expected
    saved = {p.name for p in (env["tmp"] / "out").glob("*.sha256")}
    assert saved == {"c1.tar.gz.sha256"} | ({"c2.tar.gz.sha256"} if expected == 0 else set())
    assert "no longer listed" in (env["tmp"] / "out/runner.log").read_text()


def test_a_runner_started_without_any_output_writes_into_no_other_file(env):
    """With stderr closed, the next file to be opened would get its number."""
    command = ["sh", "-c", 'exec "$@" >&- 2>&-', "sh", *argv(env, *QUIET, stages=[stage("c1")])]
    assert subprocess.run(command, env=env["env"], timeout=60, check=False).returncode == 0
    assert (env["tmp"] / "out/extracted/models/c1/done").read_text() == "c1\n" and live(env) == {}
    assert (env["tmp"] / ".cache/rift-colab-runner.lock").read_text() == ""


def test_the_log_copy_holds_what_the_commands_print_and_may_fail(env, drive):
    code, err = drive()
    copy = (env["tmp"] / "out/runner.log").read_text()
    assert code == 0 and "Stopping session..." in err and "Stopping session..." in copy
    (env["tmp"] / "out/runner.log").unlink()
    (env["tmp"] / "out/runner.log").mkdir()
    code, err = drive()
    assert code == 0 and live(env) == {} and "no longer listed" in err


def test_a_failing_command_shows_its_output(env, drive):
    code, err = drive(script=[{"match": "&& true", "stdout": "why it failed\n", "exit": 1}])
    assert code == 1 and "why it failed" in err and live(env) == {}


@pytest.mark.parametrize("step", ["call", "sessions", "nap", "save_the_rest"])
def test_no_error_while_stopping_skips_the_other_attempts(env, drive, step):
    def prepare(module, runner):
        real, failures = getattr(runner, step), []

        def broken(*args, **kw):
            now = runner.closing if step == "save_the_rest" else runner.stopping
            if now and len(failures) < 2:
                failures.append(1)
                raise RuntimeError("reentrant call")
            return real(*args, **kw)

        setattr(runner, step, broken)

    script = [{"match": "stop -s", "exit": 1, "times": 2}] if step == "nap" else []
    code, err = drive(script=script, prepare=prepare)
    assert live(env) == {} and code == 0, err


def test_an_unconfirmed_stop_is_reported_after_any_error(env, drive):
    def prepare(module, runner):
        def broken():
            raise RuntimeError("a mistake in the runner")

        runner.setup = broken

    code, err = drive(script=[{"match": "stop -s", "exit": 1, "times": 99}], prepare=prepare)
    assert code == 3 and "a mistake in the runner" in err and "MAY STILL BE RUNNING" in err


def test_a_signal_ends_a_kept_session_while_it_saves(env, drive):
    def prepare(module, runner):
        real = runner.results_at_risk

        def signalled():
            if not runner.closing:
                os.kill(os.getpid(), signal.SIGTERM)
                time.sleep(0.1)
            return real()

        runner.results_at_risk = signalled

    code, err = drive("--keep-session", "--total-limit-h", "0.2", prepare=prepare)
    assert code == 128 + signal.SIGTERM and drive.time.slept < 300 and live(env) == {}, err


@pytest.mark.parametrize("option", ["--total-limit-h", "--stage-timeout-h"])
@pytest.mark.parametrize("silent", [False, True])
def test_no_wait_goes_past_a_limit(env, drive, option, silent):
    script = [{"match": "echo RUNNING", "exit": 1, "times": 99}] if silent else []
    began = drive.time.now()
    code, err = drive(
        option, "0.2", "--poll-s", "3000", stages=[stage("c1", "exec sleep 600")], script=script
    )
    assert code == 1 and "limit" in err and live(env) == {}, err
    assert drive.time.now() - began >= 720  # Its own clock: real time counts too.
    # A silent VM is asked for another 30 minutes in all before the session ends.
    assert drive.time.slept < (1900 if silent else 760)


@pytest.mark.parametrize("option", ["--poll-s", "--poll-timeout", "--heartbeat-s", "--heartbeat-timeout"])
@pytest.mark.parametrize("value", ["0", "-1", "nan", "inf", "36000", "x"])
def test_intervals_have_sensible_bounds(option, value, capsys):
    with pytest.raises(SystemExit):
        load_runner().parse(["--out", "o", option, value])
    assert option in capsys.readouterr().err


def test_one_failed_heartbeat_does_not_end_the_others(tmp_path):
    beat = tmp_path / "beat"
    heart = load_runner().Heartbeat([str(beat)], 0.05, 5).start()
    time.sleep(0.3)
    assert heart.sent == 0
    ready = tmp_path / "ready"
    ready.write_text("#!/bin/sh\ncat > /dev/null\n")
    ready.chmod(0o755)
    ready.rename(beat)
    deadline = time.time() + 10
    while heart.sent < 2:
        assert time.time() < deadline, "no heartbeat after the failed ones"
        time.sleep(0.02)
    heart.stop()


@pytest.mark.parametrize("ignored", [True, False])
def test_nohup_protects_the_run(env, ignored):
    process = subprocess.Popen(
        argv(env, *QUIET, stages=[stage("c1", "sleep 1.5; mkdir -p models/c1; date > models/c1/done")]),
        env=env["env"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
        preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN if ignored else signal.SIG_DFL),
    )
    deadline = time.time() + 30
    while not any(".runner/c1.log" in line for line in ssh_lines(env)):
        assert time.time() < deadline and process.poll() is None
        time.sleep(0.05)
    process.send_signal(signal.SIGHUP)
    _, err = process.communicate(timeout=40)
    assert process.returncode == (0 if ignored else 128 + signal.SIGHUP) and live(env) == {}, err


@pytest.mark.parametrize("extra", [(), ("--keep-session",)])
def test_a_new_session_without_a_name_ends_the_run_at_once(env, drive, extra):
    never_for_long(drive)
    code, err = drive(*extra, script=[{"match": "new -s", "adds": "m-lost", "exit": 0}])
    assert code == 3 and drive.time.slept == 0, err
    last = err[err.index("] failed: ") :]
    assert last.startswith("] failed: still open and costs money: ")
    assert "`colab sessions`" in last and "`colab stop -s m-lost`" in last
    assert "--keep-session:" not in err and "no longer listed" not in err
    assert [c["argv"][0] for c in calls(env)] == ["new"]
    assert live(env) == {"m-lost": "?"}  # It may be a notebook tab, so it is not stopped unasked.


def test_a_session_that_turns_out_nameless_later_is_not_held(env, drive):
    """The list was unreadable right after `colab new`, so the run went on."""
    never_for_long(drive)

    def prepare(module, runner):
        real, asked = runner.sessions, []

        def sessions():
            asked.append(1)
            return None if len(asked) == 2 else real()

        runner.sessions = sessions

    # The commands work by name, but the list shows none.
    code, err = drive(
        "--keep-session", prepare=prepare, script=[{"match": "setsid nohup", "adds": "m-lost"}]
    )
    assert code == 3 and "--keep-session:" not in err and "colab stop -s m-lost" in err, err
    assert (env["tmp"] / "out/c1.tar.gz").exists()


def test_a_notebook_opened_during_the_run_raises_no_alarm(env, drive):
    code, err = drive(script=[{"match": "setsid nohup", "adds": "m-tab"}])
    assert code == 0 and live(env) == {"m-tab": "?"}, err


def test_a_cpu_runtime_can_be_asked_for(env):
    result = run(env, "--dry-run", "--gpu", "none", "--high-mem")
    assert result.stdout.splitlines()[0] == "colab new -s test-session --high-mem"


# The nightly switch-off of the machine that runs the runner.


def at(text):
    return datetime.fromisoformat(text).timestamp()


@pytest.mark.parametrize(
    ("now", "left"),
    [
        ("2026-12-26T18:00+00:00", 7),  # 19:00 CET
        ("2026-07-01T17:00+00:00", 7),  # 19:00 CEST
        ("2026-12-26T23:30+00:00", 1.5),  # 00:30 CET, the same day
        ("2026-12-27T01:00+00:00", 24),  # At 02:00 sharp the next one counts.
        ("2026-03-28T22:00+00:00", 3),  # The night to CEST has no 02:00. It is 03:00 then.
        ("2026-10-24T21:00+00:00", 3),  # The night to CET has two. The first counts,
        ("2026-10-25T00:30+00:00", 0.5),  # and after it the second.
    ],
)
def test_the_time_to_the_switch_off_is_vienna_time(now, left):
    assert load_runner().until_switch_off("02:00", at(now)) == left * 3600


def switch_off(env, text="02:00\n"):
    path = env["tmp"] / ".config/rift-colab-runner-switch-off"
    path.parent.mkdir(exist_ok=True)
    path.write_text(text)


def clock_at(text):
    return lambda module, runner: setattr(runner, "wall", lambda: at(text))


def test_no_start_that_reaches_past_the_switch_off(env, drive):
    evening = clock_at("2026-12-26T18:00+00:00")
    assert drive(prepare=evening)[0] == 0  # Off unless the machine says so.
    switch_off(env)
    (env["tmp"] / "colab.log").unlink()
    code, err = drive(prepare=evening)
    assert code == 1 and calls(env) == [], err
    assert "switches off at 02:00" in err and "--total-limit-h 6.0" in err
    assert "--ignore-switch-off" in err
    assert drive("--total-limit-h", "6.1", prepare=evening)[0] == 1 and calls(env) == []
    assert drive("--total-limit-h", "6.0", prepare=evening)[0] == 0  # The named limit works.
    assert drive("--ignore-switch-off", prepare=evening)[0] == 0


def test_shortly_before_the_switch_off_no_limit_fits(env, drive):
    switch_off(env)
    code, err = drive("--total-limit-h", "0.1", prepare=clock_at("2026-12-27T00:01+00:00"))
    assert code == 1 and "no limit fits" in err and calls(env) == []


@pytest.mark.parametrize("text", ["", "2 am", "25:00"])
def test_an_unreadable_switch_off_time_refuses_the_start(env, drive, text):
    switch_off(env, text)
    code, err = drive()
    assert code == 1 and "rift-colab-runner-switch-off" in err and calls(env) == []


def test_attaching_counts_the_time_the_session_already_ran(env, drive):
    switch_off(env)
    now = "2026-12-26T18:00+00:00"
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/session.json").write_text(
        json.dumps({"name": "test-session", "endpoint": "m-1", "started": at(now) - 3 * 3600})
    )
    code, err = drive("--attach", "--total-limit-h", "9.5", live=OPEN, prepare=clock_at(now))
    assert code == 3 and "--attach --total-limit-h 9.0" in err and stops(env) == [], err
    assert drive("--attach", live=OPEN, prepare=clock_at(now))[0] == 0  # 8 h, of which 5 are left.


def never_for_long(drive):
    """Ends a test that would otherwise hold a session for ever."""

    def check():
        assert drive.time.slept < 900, "still holding"

    drive.time.on_sleep = check


@pytest.mark.parametrize("extra", [(), ("--keep-session",)])
@pytest.mark.parametrize(
    ("file", "now"),
    [
        ("01:15", "2026-12-26T18:00+00:00"),  # A shorter limit fits.
        ("01:15", "2026-12-26T23:30+00:00"),  # None fits.
        ("soon", "2026-12-26T18:00+00:00"),
    ],
)
def test_a_refused_attach_says_first_that_the_session_costs_money(env, drive, extra, file, now):
    never_for_long(drive)
    switch_off(env, file)
    code, err = drive("--attach", *extra, live=OPEN, prepare=clock_at(now))
    assert code == 3 and drive.time.slept == 0 and calls(env) == [], err[-600:]
    assert "] failed: still open and costs money: " in err and "`colab stop -s test-session`" in err
    assert "back on" not in err and "--keep-session:" not in err


def test_any_attach_that_fails_before_it_starts_says_so(env, drive):
    (env["tmp"] / "out").write_text("a file where the folder should be")
    code, err = drive("--attach", live=OPEN)
    assert code == 3 and "failed: still open and costs money: " in err and live(env) == OPEN


def test_the_advice_to_save_and_stop_late_at_night_works(env, drive):
    assert drive(stages=[stage("c1")])[0] == 0
    shutil.rmtree(env["tmp"] / "out")
    switch_off(env, "01:15")
    late = clock_at("2026-12-26T23:30+00:00")
    stages = [stage("c1"), stage("c2")]
    code, err = drive("--attach", live=OPEN, stages=stages, prepare=late)
    advice = "--attach --ignore-switch-off --total-limit-h 0.01"
    assert code == 3 and advice in err
    code, err = drive(*advice.split(), live=OPEN, stages=stages, prepare=late)
    assert code == 1 and live(env) == {} and (env["tmp"] / "out/c1.tar.gz").exists(), err


@pytest.mark.parametrize("deadline", [float("inf"), float("nan"), None])
def test_a_session_is_never_held_without_a_limit(env, drive, deadline):
    never_for_long(drive)

    def prepare(module, runner):
        real = runner.hold

        def hold():
            runner.deadline = deadline
            real()

        runner.hold = hold

    code, err = drive("--keep-session", prepare=prepare)
    assert code == 1 and "has no limit" in err and drive.time.slept < 600 and live(env) == {}, err[-600:]


@pytest.mark.parametrize("seconds", [float("inf"), float("nan"), float("-inf")])
def test_a_limit_must_be_a_real_number_of_seconds(tmp_path, seconds):
    module = load_runner()
    runner = module.Runner(module.parse(["--out", str(tmp_path)]), module.load_plan(None))
    with pytest.raises(module.StageFailed, match="limit"):
        runner.set_deadline(seconds)
    with pytest.raises(SystemExit):
        module.parse(["--out", "o", "--total-limit-h", "1e306"])  # Infinite once it is in seconds.


@pytest.mark.parametrize("extra", [(), ("--attach",)])
def test_the_limit_is_set_before_the_session_counts_as_started(env, drive, extra):
    seen = []

    def prepare(module, runner):
        real = runner.set_deadline
        runner.set_deadline = lambda seconds: (seen.append(runner.started), real(seconds))

    drive(*extra, live=OPEN if extra else None, prepare=prepare)
    assert seen == [False]


def test_a_missing_switch_off_time_is_mentioned_once(env, drive):
    said = "no switch-off time is set"
    assert drive()[1].count(said) == 1
    assert drive("--attach", live=OPEN)[1].count(said) == 1
    assert said not in drive("--ignore-switch-off")[1]
    switch_off(env)
    assert said not in drive("--total-limit-h", "0.5")[1]


@pytest.mark.parametrize("extra", [(), ("--attach", "--keep-session")])
@pytest.mark.parametrize("hours", ["24.1", "1e6"])
def test_a_run_is_limited_to_a_day(env, drive, extra, hours):
    never_for_long(drive)
    code, err = drive("--total-limit-h", hours, *extra, live=OPEN if extra else None)
    assert code == (3 if extra else 1) and "at most 24" in err and calls(env) == [], err[-600:]
    assert ("still open and costs money" in err) == bool(extra)
    code, err = drive("--total-limit-h", "24", *extra[:1], live=OPEN if extra else {})
    assert code == 0, err


def test_no_code_path_can_set_a_deadline_beyond_a_day(tmp_path):
    module = load_runner()
    runner = module.Runner(module.parse(["--out", str(tmp_path)]), module.load_plan(None))
    runner.set_deadline(24 * 3600)
    with pytest.raises(module.StageFailed, match="at most 24"):
        runner.set_deadline(24 * 3600 + 1)


@pytest.mark.parametrize("limit", ["NaN", "Infinity", "-Infinity", "1e308", "0", "-1", '"2"', "true", "null"])
def test_a_plan_with_an_unusable_stage_limit_is_refused(tmp_path, limit):
    path = tmp_path / "plan.json"
    path.write_text('{"stages": [{"name": "c1", "command": "true", "outputs": ["o"], "limit_h": %s}]}' % limit)
    with pytest.raises(SystemExit, match="c1.*limit_h"):
        load_runner().load_plan(path)


@pytest.mark.parametrize("extra", [("--attach",), ("--attach", "--keep-session"), ()])
def test_beside_a_healthy_runner_nobody_is_told_to_stop_its_session(env, drive, extra):
    locks = []

    def prepare(module, runner):
        locks.append(module.Runner(runner.args, runner.plan).one_at_a_time())
        locks[0].__enter__()

    code, err = drive(*extra, live=OPEN, prepare=prepare)
    locks[0].__exit__(None, None, None)
    assert code == 1 and "] failed: another runner on this machine is managing " in err, err
    assert "colab stop" not in err and "costs money" not in err
    assert calls(env, listings=True) == [] and live(env) == OPEN


@pytest.mark.parametrize("extra", [("--attach",), ()])
def test_advice_to_stop_a_session_mentions_runners_elsewhere(env, drive, extra):
    """The lock knows only the runners of this machine."""
    switch_off(env, "soon" if extra else "01:15")
    code, err = drive(*extra, live=OPEN, prepare=clock_at("2026-12-26T08:00+00:00"))
    assert code == (3 if extra else 1) and "colab stop -s " in err
    assert "on another computer" in err[: err.index("colab stop -s ")], err


# Strict resume. A saved stage stands in for a run only if it was made from the same inputs, code and
# settings. Otherwise the runner says what differs and stops; it never picks a result by itself.


def quiet(env, *extra, **kw):
    return run(env, *QUIET, *extra, **kw)


def tagged(name, tag="v1", needs=None):
    """A stage whose output names its own version and holds a copy of what it read."""
    read = f"cat models/{needs}/done;" if needs else ""
    out = f"models/{name}"
    return stage(name, f"mkdir -p {out} && ( {read} echo {name}-{tag} ) > {out}/done")


def chain(tag="v1", first="v1"):
    return [tagged("c1", first), tagged("c2", tag, "c1"), tagged("oof", needs="c2")]


def launched(env):
    return [n for line in ssh_lines(env) for n in ORDER if f"> .runner/{n}.log" in line]


def result_of(env, name, out="out"):
    return (env["tmp"] / out / f"extracted/models/{name}/done").read_text().split()


def forget_calls(env):
    (env["tmp"] / "colab.log").unlink(missing_ok=True)


def reopen(env):
    """The fake VM keeps its files. This lists its session again, as if it had never been stopped."""
    (env["tmp"] / "sessions.json").write_text(json.dumps(OPEN))
    forget_calls(env)


def contents(folder):
    return {
        str(p.relative_to(folder)): p.read_bytes()
        for p in folder.rglob("*")
        if p.is_file() and p.name not in ("session.json", "runner-state.json", "runner.log", "launched-runs")
    }


def other_command(env):
    return chain("v2")


def other_outputs(env):
    stages = chain()
    stages[1]["outputs"] = ["models/c2/done"]
    return stages


def other_code(env):
    (env["bundle"] / "notes.txt").write_text("other code")


def other_data(env):
    with open(env["bundle"] / "lake/frames.parquet", "r+b") as f:
        f.write(b"x")  # Same size, other content.


def another_file(env):
    (env["bundle"] / "new.py").write_text("")


def other_environment(env):
    env["plan"] = {"env": {"RIFT_ML_WORKERS": "3"}}


def other_setup(env):
    env["plan"] = {"setup": ["true", "true"]}


def no_record(env):
    (env["tmp"] / "out/c1.tar.gz.run.json").unlink()  # As older runners left it.


def damaged_record(env):
    (env["tmp"] / "out/c1.tar.gz.run.json").write_text('{"run": ')


def record_of_another_archive(env):
    shutil.copy(env["tmp"] / "out/c2.tar.gz.run.json", env["tmp"] / "out/c1.tar.gz.run.json")


@pytest.mark.parametrize(
    ("change", "said"),
    [
        (other_command, "the saved c2 in {out} is not usable for this run, because it was made with other command."),
        (other_outputs, "the saved c2 in {out} is not usable for this run, because it was made with other outputs."),
        (other_code, "the saved c1 in {out} is not usable for this run, because it was made with other bundle (notes.txt)."),
        (other_data, "because it was made with other bundle (lake/frames.parquet)."),
        (another_file, "because it was made with other bundle (new.py)."),
        (other_environment, "because it was made with other environment (RIFT_ML_WORKERS)."),
        (other_setup, "because it was made with other setup."),
        (no_record, "the saved c1 in {out} is not usable for this run, because nothing recorded what it was made from"),
        (damaged_record, "because nothing recorded what it was made from"),
        (record_of_another_archive, "because nothing recorded what it was made from"),
    ],
)
def test_resume_refuses_a_saved_stage_made_from_anything_else(env, change, said):
    """Before a session starts, and without touching the saved stages."""
    assert quiet(env, stages=chain()).returncode == 0
    stages = change(env) or chain()
    before = contents(env["tmp"] / "out")
    forget_calls(env)
    result = quiet(env, "--resume", stages=stages)
    assert result.returncode == 1 and said.format(out=env["tmp"] / "out") in result.stderr, result.stderr
    assert "use a new --out" in result.stderr
    assert calls(env) == [] and contents(env["tmp"] / "out") == before


@pytest.mark.parametrize("what", ["lightgbm", "OMP_NUM_THREADS"])
def test_resume_refuses_another_package_or_setting_on_the_vm(env, what):
    """Only the VM knows them, so this needs a session. It ends before the upload."""
    package = env["tmp"] / "site/lightgbm-1.0.dist-info/METADATA"
    package.parent.mkdir(parents=True)
    package.write_text("Name: lightgbm\nVersion: 1.0\n")
    env["env"]["PYTHONPATH"] = str(env["tmp"] / "site")
    assert quiet(env, stages=chain()[:2]).returncode == 0
    if what == "lightgbm":
        package.write_text("Name: lightgbm\nVersion: 2.0\n")
    else:
        env["env"][what] = "3"
    before = contents(env["tmp"] / "out")
    shutil.rmtree(env["remote"])
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain())
    assert result.returncode == 1 and f"made with other runtime ({what})" in result.stderr, result.stderr
    assert launched(env) == [] and not any("tar -x" in line for line in ssh_lines(env))
    assert len(stops(env)) == 1 and contents(env["tmp"] / "out") == before


def test_the_result_a_later_stage_was_made_from_stays_usable(env):
    assert quiet(env, stages=chain()[:2]).returncode == 0
    old = contents(env["tmp"] / "out")
    assert quiet(env, "--stages", "c1", stages=chain()[:2]).returncode == 0  # Same text, new run.
    assert contents(env["tmp"] / "out")["c1.tar.gz.run.json"] != old["c1.tar.gz.run.json"]
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain()[:2])
    assert result.returncode == 0 and calls(env) == [], result.stderr
    now = contents(env["tmp"] / "out")  # The two that belong together are in front again.
    assert all(now[n] == old[n] for n in old if n.startswith("c"))


def test_a_partial_resume_needs_the_earlier_stages(env):
    result = quiet(env, "--resume", "--stages", "c2", stages=chain())
    assert result.returncode == 1 and calls(env) == []
    assert "c1 comes before c2, but it is not in --stages and has no usable copy" in result.stderr
    assert quiet(env, "--stages", "c1", stages=chain()).returncode == 0
    shutil.rmtree(env["remote"])
    forget_calls(env)
    result = quiet(env, "--resume", "--stages", "c2", stages=chain())
    assert result.returncode == 0 and launched(env) == ["c2"], result.stderr
    assert result_of(env, "c2") == ["c1-v1", "c2-v1"]


@pytest.mark.parametrize("extra", [(), ("--resume",)])
def test_a_newer_result_of_another_run_is_saved_apart_and_refused(env, extra):
    out = env["tmp"] / "out"
    assert quiet(env, stages=chain()[:1]).returncode == 0
    ours = contents(out)
    assert quiet(env, "--out", str(env["tmp"] / "other"), stages=chain(first="v2")[:1]).returncode == 0
    reopen(env)
    result = quiet(env, "--attach", *extra, stages=chain())
    assert result.returncode == 1 and len(stops(env)) == 1 and launched(env) == [], result.stderr
    assert "the VM holds another result of c1 (run " in result.stderr
    (apart,) = (out / "apart").glob("c1-*.tar.gz")
    assert f"saved as {apart}" in result.stderr
    with tarfile.open(apart) as archive:
        assert archive.extractfile("models/c1/done").read() == b"c1-v2\n"
    now = contents(out)
    assert {n: now[n] for n in ours} == ours and result_of(env, "c1") == ["c1-v1"]
    reopen(env)  # Asked again: the same answer, and no second download.
    assert "another result of c1" in quiet(env, "--attach", *extra, stages=chain()).stderr
    assert not any("tar -czf" in line for line in ssh_lines(env)) and contents(out) == now
    reopen(env)  # The way on that the message names.
    shutil.rmtree(env["remote"])  # A new session.
    (env["tmp"] / "sessions.json").write_text("{}")
    assert f"--resume --out {out}/apart" in result.stderr
    result = quiet(env, "--resume", "--out", str(out / "apart"), stages=chain(first="v2"))
    assert result.returncode == 0 and launched(env) == ["c2", "oof"], result.stderr
    assert result_of(env, "oof", "out/apart") == ["c1-v2", "c2-v1", "oof-v1"]


def test_resume_replaces_changed_outputs_on_the_vm(env):
    assert quiet(env, stages=chain()[:1]).returncode == 0
    (env["remote"] / "models/c1/done").write_text("WRONG")
    (env["remote"] / "models/c1/left").write_text("over")
    reopen(env)
    result = quiet(env, "--attach", "--resume", stages=chain()[:2])
    assert result.returncode == 0 and launched(env) == ["c2"], result.stderr
    assert result_of(env, "c2") == ["c1-v1", "c2-v1"]
    assert not (env["remote"] / "models/c1/left").exists()


def test_a_stage_that_read_changed_files_is_never_reused(env):
    """Without --resume, c2 reads what the VM has. The record then names no run for c1."""
    assert quiet(env, stages=chain()[:1]).returncode == 0
    (env["remote"] / "models/c1/done").write_text("WRONG")
    reopen(env)
    assert quiet(env, "--attach", "--stages", "c2", stages=chain()[:2]).returncode == 0
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain())
    assert result.returncode == 1 and "other earlier stages (c1)" in result.stderr and calls(env) == []


def test_resume_repairs_the_extracted_folder(env):
    assert quiet(env, stages=chain()[:2]).returncode == 0
    shutil.rmtree(env["tmp"] / "out/extracted/models/c2")
    (env["tmp"] / "out/extracted/models/c1/done").write_text("WRONG")
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain()[:2])
    assert result.returncode == 0 and calls(env) == [], result.stderr
    assert result_of(env, "c1") == ["c1-v1"] and result_of(env, "c2") == ["c1-v1", "c2-v1"]


def test_an_empty_output_folder_is_not_success(env):
    result = quiet(env, stages=[stage("c1", "mkdir -p models/c1"), tagged("c2")])
    assert result.returncode == 1 and "it wrote no files" in result.stderr, result.stderr
    assert launched(env) == ["c1"] and len(stops(env)) == 1


def test_files_that_changed_after_the_stage_ended_are_saved_but_not_used(env):
    late = (
        "mkdir -p models/c1 && echo good > models/c1/done && "
        "(until [ -s .runner/c1.files ]; do sleep 0.02; done; echo bad > models/c1/done) &"
    )
    result = quiet(env, "--poll-s", "1", stages=[stage("c1", late), tagged("c2")])
    assert result.returncode == 1 and launched(env) == ["c1"], result.stderr
    assert "its files changed after the stage had finished" in result.stderr
    assert (env["tmp"] / "out/c1.tar.gz").exists()
    result = quiet(env, "--resume", stages=[stage("c1", late), tagged("c2")])
    assert result.returncode == 1 and "its files changed after" in result.stderr


def background(env, *extra, stages):
    return subprocess.Popen(
        argv(env, *QUIET, *extra, stages=stages), env=env["env"],
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
    )


def wait_for(path, process):
    deadline = time.time() + 60
    while not path.exists():
        assert time.time() < deadline and process.poll() is None
        time.sleep(0.02)


def test_a_run_replaced_on_the_vm_is_not_taken_as_ours(env):
    slow = [stage("c1", "until [ -e go ]; do sleep 0.02; done; mkdir -p models/c1; echo A > models/c1/done")]
    process = background(env, stages=slow)
    wait_for(env["remote"] / ".runner/c1.pid", process)
    (env["remote"] / ".runner/c1.run").write_text(f"{'a' * 64} {'b' * 16}\n")
    _, stderr = process.communicate(timeout=60)
    assert process.returncode == 1 and "another runner replaced this run on the VM" in stderr


@pytest.mark.parametrize("same", [True, False])
def test_a_stage_that_outlived_its_runner_is_used_only_for_the_same_inputs(env, same):
    slow = "until [ -e go ]; do sleep 0.02; done; "
    stages = [stage("c1", slow + chain()[0]["command"]), *chain()[1:]]
    first = background(env, stages=stages)
    wait_for(env["remote"] / ".runner/c1.pid", first)
    first.send_signal(signal.SIGKILL)  # This machine died; the VM goes on.
    first.communicate(timeout=30)
    forget_calls(env)
    if not same:
        other_code(env)
    timer = subprocess.Popen(["sh", "-c", f"sleep 1; touch {env['remote']}/go"])
    result = quiet(env, "--attach", "--resume", stages=stages)
    timer.wait()
    assert "already running on the VM" in result.stderr and len(stops(env)) == 1
    assert result_of(env, "c1") == ["c1-v1"]  # Saved either way.
    if same:
        assert result.returncode == 0 and launched(env) == ["c2", "oof"], result.stderr
    else:
        assert result.returncode == 1 and launched(env) == [], result.stderr
        assert "the saved c1" in result.stderr and "made with other bundle" in result.stderr


@pytest.mark.parametrize("left", ["", "half", "a b c d"])
def test_a_damaged_run_id_on_the_vm_costs_no_result(env, left):
    assert quiet(env, stages=chain()[:1]).returncode == 0
    (env["remote"] / ".runner/c1.run").write_text(left)
    shutil.rmtree(env["tmp"] / "out")
    reopen(env)
    result = quiet(env, "--attach", "--resume", stages=chain())
    assert result.returncode == 1 and "is not usable for this run" in result.stderr, result.stderr
    assert result_of(env, "c1") == ["c1-v1"] and launched(env) == [] and len(stops(env)) == 1


@pytest.mark.parametrize("lost", ["c1.tar.gz.sha256", "c1.tar.gz.run.json", "c1.tar.gz"])
def test_a_download_cut_short_by_a_crash_is_done_again(env, lost):
    """The digest is written last. Without it, or without the archive, nothing counts as saved."""
    assert quiet(env, stages=chain()[:1]).returncode == 0
    (env["tmp"] / "out" / lost).unlink()
    (env["tmp"] / "out/c1.tar.gz.sha256").unlink(missing_ok=True)
    reopen(env)
    result = quiet(env, "--attach", "--resume", stages=chain()[:2])
    assert result.returncode == 0 and launched(env) == ["c2"], result.stderr
    assert not (env["tmp"] / "out/apart").exists()


def test_resume_without_the_bundle_cannot_compare_anything(env):
    assert quiet(env, stages=chain()[:1]).returncode == 0
    forget_calls(env)
    command = argv(env, *QUIET, "--resume", stages=chain()[:1])
    at = command.index("--bundle")
    del command[at : at + 2]
    result = subprocess.run(command, env=env["env"], capture_output=True, text=True, check=False)
    assert result.returncode == 1 and "without --bundle" in result.stderr and calls(env) == []


@pytest.mark.parametrize("output", ["/etc", "../other", "models/../../x", "."])
def test_outputs_stay_inside_the_remote_root(env, output):
    result = quiet(env, stages=[dict(stage("c1"), outputs=[output])])
    assert result.returncode and "inside the remote root" in result.stderr and calls(env) == []


def test_the_vm_reads_quotes_and_newlines_in_a_command_unchanged(env):
    odd = "mkdir -p models/c1\nprintf '%s\\n' \"it's \\\\ é\" > models/c1/done"
    assert quiet(env, stages=[stage("c1", odd)]).returncode == 0
    forget_calls(env)
    assert quiet(env, "--resume", stages=[stage("c1", odd)]).returncode == 0 and calls(env) == []


def test_a_dry_resume_prints_the_plan_only(env):
    result = quiet(env, "--dry-run", "--resume", stages=chain())
    assert result.returncode == 0 and calls(env) == [] and not (env["tmp"] / "out").exists()


# A new run never takes an earlier result away.


def interrupted(env, stages, at, signum=signal.SIGINT):
    """The same command without --resume, stopped once the VM shows ``at``."""
    shutil.rmtree(env["remote"], ignore_errors=True)
    forget_calls(env)
    process = background(env, stages=stages)
    wait_for(env["remote"] / at, process)
    process.send_signal(signum)
    _, stderr = process.communicate(timeout=60)
    assert process.returncode == 128 + signum, stderr
    return stderr


def reused_whole(env, stages, old):
    """--resume needs no session, and the results in --out are those of the first run."""
    forget_calls(env)
    result = quiet(env, "--resume", stages=stages)
    assert result.returncode == 0 and calls(env) == [], result.stderr
    now = contents(env["tmp"] / "out")
    assert {n: now.get(n) for n in old} == old


def test_a_forgotten_resume_costs_no_saved_stage(env):
    """Full run, the same command again without --resume, stopped after c1 was launched."""
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    err = interrupted(env, stages, ".runner/c1.run", signal.SIGTERM)
    assert "already saved" in err and "--resume" in err  # Said before it costs anything.
    reused_whole(env, stages, old)


def test_a_forgotten_resume_costs_nothing_after_the_first_stage_was_saved_again(env):
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    shutil.rmtree(env["remote"])
    process = background(env, stages=stages)
    wait_for(env["remote"] / ".runner/c2.run", process)
    process.send_signal(signal.SIGINT)
    process.communicate(timeout=60)
    assert contents(env["tmp"] / "out")["c1.tar.gz.run.json"] != old["c1.tar.gz.run.json"]
    reused_whole(env, stages, old)


def test_a_stage_that_fails_in_a_new_run_leaves_the_saved_one(env):
    trap = env["tmp"] / "trap"
    stages = chain()
    stages[0]["command"] = f"[ ! -e {trap} ] && {stages[0]['command']}"
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    trap.touch()
    assert quiet(env, stages=stages).returncode == 1
    (env["tmp"] / "out/c1.log").unlink()
    reused_whole(env, stages, old)


def test_a_second_full_run_becomes_the_result_and_keeps_the_first(env):
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    assert quiet(env, stages=stages).returncode == 0
    new = contents(env["tmp"] / "out")
    for name in ("c1", "c2", "oof"):
        assert new[f"{name}.tar.gz.run.json"] != old[f"{name}.tar.gz.run.json"]
        run = json.loads(old[f"{name}.tar.gz.run.json"])["run"]
        for end in ("", ".run.json"):
            assert new[f"earlier/{name}-{run}.tar.gz{end}"] == old[f"{name}.tar.gz{end}"]
    reused_whole(env, stages, {n: b for n, b in new.items()})


def test_a_new_run_with_other_code_goes_on_after_an_interruption(env):
    """Its own stages are reused, those of the old code are not, and the old set stays usable."""
    note = env["bundle"] / "notes.txt"
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    note.write_text("other code")
    result = quiet(env, "--resume", stages=stages)
    assert result.returncode == 1 and "other bundle (notes.txt)" in result.stderr
    assert quiet(env, "--stages", "c1,c2", stages=stages).returncode == 0
    forget_calls(env)
    result = quiet(env, "--resume", stages=stages)
    assert result.returncode == 0 and launched(env) == ["oof"], result.stderr
    note.write_text("small")  # The first code again.
    reused_whole(env, stages, old)


def test_a_mismatch_is_still_refused_after_a_new_run(env):
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    assert quiet(env, stages=stages).returncode == 0
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain("v2"))
    assert result.returncode == 1 and "other command" in result.stderr and calls(env) == []


def test_a_run_whose_runner_died_replaces_the_saved_result_when_attached(env):
    """The VM holds a newer c1, but this --out launched it. So it is no foreign result."""
    stages = chain()
    assert quiet(env, stages=stages).returncode == 0
    old = contents(env["tmp"] / "out")
    shutil.rmtree(env["remote"])
    process = background(env, stages=stages)
    wait_for(env["remote"] / ".runner/c1.exit", process)
    process.send_signal(signal.SIGKILL)
    process.communicate(timeout=30)
    result = quiet(env, "--attach", "--resume", stages=stages)
    assert result.returncode == 0 and "another result" not in result.stderr, result.stderr
    reused_whole(env, stages, old)


def test_an_archive_without_a_valid_digest_is_reported_and_kept(env):
    stages = chain()[:1]
    assert quiet(env, stages=stages).returncode == 0
    (env["tmp"] / "out/c1.tar.gz.sha256").unlink()
    before = (env["tmp"] / "out/c1.tar.gz").read_bytes()
    shutil.rmtree(env["remote"])
    result = quiet(env, "--resume", stages=stages)
    assert result.returncode == 0 and "c1.tar.gz has no valid digest" in result.stderr, result.stderr
    (kept,) = (env["tmp"] / "out/earlier").glob("c1-unverified-*.tar.gz")
    assert kept.read_bytes() == before


def test_a_result_that_cannot_be_unpacked_is_saved_all_the_same(env, drive):
    (env["tmp"] / "out").mkdir()
    (env["tmp"] / "out/extracted").write_text("a file in the way")
    code, err = drive(stages=chain()[:2])
    assert code == 0 and "could not unpack" in err and live(env) == {}, err
    (env["tmp"] / "out/extracted").unlink()
    code, err = drive("--resume", stages=chain()[:2])
    assert code == 0 and result_of(env, "c2") == ["c1-v1", "c2-v1"], err


@pytest.mark.parametrize("moment", range(1, 9))
def test_a_crash_while_a_result_is_replaced_loses_neither(env, drive, moment):
    """The runner dies at each single step of putting files in place."""
    assert drive(stages=chain()[:1])[0] == 0
    old = json.loads((env["tmp"] / "out/c1.tar.gz.run.json").read_text())["run"]

    class Died(BaseException):
        pass

    real, steps = os.replace, []

    def replace(a, b):
        steps.append(b)
        if len(steps) >= moment:  # Also in the closing: a dead runner does not close anything.
            raise Died
        return real(a, b)

    os.replace = replace
    try:
        drive(stages=chain()[:1])
    except Died:
        pass
    finally:
        os.replace = real
    assert len(steps) >= min(moment, 7)  # 7 steps in all.
    module = load_runner()
    args = module.parse(argv(env, stages=chain()[:1])[2:])
    runner = module.Runner(args, module.load_plan(args.plan))
    assert old in [record["run"] for _, record in runner.copies(runner.stages[0])]


def test_a_bundle_that_changes_before_the_upload_is_refused(env, drive):
    def prepare(module, runner):
        real = runner.upload_bundle

        def upload():
            (env["bundle"] / "notes.txt").write_text("changed meanwhile")
            real()

        runner.upload_bundle = upload

    code, err = drive(prepare=prepare)
    assert code == 1 and "notes.txt" in err and live(env) == {}, err
    assert not any("setsid nohup" in line for line in ssh_lines(env))


def test_the_default_bundle_rebuilt_before_the_upload_is_refused(env, bundle):
    module = load_runner()
    args = module.parse(["--out", str(env["tmp"] / "out"), "--bundle", str(bundle)])
    runner = module.Runner(args, module.load_plan(None))
    runner.read_inputs()
    record = json.loads((bundle / "lake/bundle.json").read_text())
    runner.pipe = lambda *_: None
    runner.check_vm = lambda: None  # The rebuilt bundle is whole, so this check passes.
    record["files"]["rift_ml/native.py"] = "0" * 64
    runner.call = lambda argv, *_, **__: subprocess.CompletedProcess(argv, 0, json.dumps(record), "")
    with pytest.raises(module.StageFailed, match="rift_ml/native.py"):
        runner.upload_bundle()


def test_a_file_that_left_the_bundle_is_not_read_on_an_attached_vm(env, drive):
    (env["bundle"] / "lake/old.txt").write_text("old")
    assert drive()[0] == 0
    (env["bundle"] / "lake/old.txt").unlink()
    shutil.rmtree(env["remote"] / ".runner")
    code, err = drive("--attach", live=OPEN)
    assert code == 1 and "lake/old.txt" in err, err


def test_a_plan_that_installs_packages_in_its_setup_can_resume(env):
    package = env["tmp"] / "site/lightgbm-1.0.dist-info/METADATA"
    env["env"]["PYTHONPATH"] = str(env["tmp"] / "site")
    text = "Name: lightgbm\\nVersion: 1.0\\n"
    env["plan"] = {
        "setup": [f"mkdir -p {package.parent} && printf '{text}' > {package} # pip install lightgbm"]
    }
    assert quiet(env, stages=chain()[:1]).returncode == 0
    shutil.rmtree(package.parent)  # A new VM comes without it.
    shutil.rmtree(env["remote"])
    forget_calls(env)
    result = quiet(env, "--resume", stages=chain()[:2])
    assert result.returncode == 0 and launched(env) == ["c2"], result.stderr
