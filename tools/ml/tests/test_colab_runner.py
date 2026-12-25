"""The Colab runner against a fake `colab` executable. No real session is ever started."""

import importlib.util
import json
import os
from pathlib import Path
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


QUIET = ("--heartbeat-s", "30")  # These tests do not look at heartbeats.


def quiet(env, *extra, **kw):
    return run(env, *QUIET, *extra, **kw)


def tagged(name, tag="v1", needs=None):
    """A stage whose output names its own version and copies what it read upstream."""
    read = f"cat models/{needs}/done;" if needs else ""
    out = f"models/{name}"
    return stage(name, f"mkdir -p {out} && ( {read} echo {name}-{tag} ) > {out}/done")


def launched(env):
    return [n for line in ssh_lines(env) for n in ORDER if f"> .runner/{n}.log" in line]


def result_of(env, name):
    return (env["tmp"] / f"out/extracted/models/{name}/done").read_text().split()


def chain(tag="v1"):
    return [tagged("c1"), tagged("c2", tag, "c1"), tagged("oof", needs="c2")]


def change_command(env):
    return chain("v2")


def change_code(env):
    (env["bundle"] / "notes.txt").write_text("other code")
    return chain()


def change_data(env):
    with open(env["bundle"] / "lake/frames.parquet", "r+b") as f:
        f.write(b"x")  # Same size, other content.
    return chain()


def forget_identity(env):
    (env["tmp"] / "out/c2.tar.gz.run.json").unlink()  # As written by older runners.
    return chain()


@pytest.mark.parametrize("fresh_vm", [True, False])
@pytest.mark.parametrize(
    ("change", "rerun"),
    [
        (change_command, ["c2", "oof"]),
        (change_code, ["c1", "c2", "oof"]),
        (change_data, ["c1", "c2", "oof"]),
        (forget_identity, ["c2", "oof"]),
        (lambda env: chain(), []),
    ],
)
def test_resume_reruns_stages_from_other_inputs_and_everything_after(env, change, rerun, fresh_vm):
    assert quiet(env, stages=chain()).returncode == 0
    if fresh_vm:
        shutil.rmtree(env["remote"])
    (env["tmp"] / "colab.log").unlink()
    stages = change(env)
    if not fresh_vm and change is forget_identity:
        rerun = []  # The VM still proves its own run, so only the download repeats.
    result = quiet(env, "--resume", "--attach", stages=stages)
    assert result.returncode == 0, result.stderr
    assert launched(env) == rerun
    tag = "v2" if change is change_command else "v1"
    assert result_of(env, "oof") == ["c1-v1", f"c2-{tag}", "oof-v1"]


def test_restore_replaces_outputs_of_another_run(env):
    assert quiet(env, stages=chain()).returncode == 0
    (env["remote"] / "models/c2/done").write_text("c1-v1 other-run")
    (env["remote"] / ".runner/c2.run").write_text("0 0")
    result = quiet(env, "--resume", stages=[*chain(), tagged("c4", needs="c2")])
    assert result.returncode == 0, result.stderr
    assert launched(env)[3:] == ["c4"]
    assert result_of(env, "c4") == ["c1-v1", "c2-v1", "c4-v1"]


def test_attached_resume_skips_an_unchanged_upload(env):
    assert quiet(env, "--keep-session", stages=[tagged("c1")]).returncode == 0
    (env["tmp"] / "colab.log").unlink()
    more = [tagged("c1"), tagged("c2", needs="c1")]
    assert quiet(env, "--attach", "--resume", stages=more).returncode == 0
    assert not any(line.endswith("tar -xf -") for line in ssh_lines(env))
    (env["bundle"] / "notes.txt").write_text("changed")
    (env["tmp"] / "colab.log").unlink()
    assert quiet(env, "--attach", "--resume", stages=more).returncode == 0
    assert any(line.endswith("tar -xf -") for line in ssh_lines(env))


def test_resume_adopts_a_stage_still_running_from_the_same_inputs(env):
    slow = [stage("c1", "sleep 3; mkdir -p models/c1 && echo done > models/c1/done")]
    first = subprocess.Popen(
        argv(env, *QUIET, "--keep-session", stages=slow), env=env["env"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    deadline = time.time() + 30
    while not (env["remote"] / ".runner/c1.pid").exists():
        assert time.time() < deadline and first.poll() is None
        time.sleep(0.02)
    first.send_signal(signal.SIGTERM)
    first.wait(timeout=30)
    (env["tmp"] / "colab.log").unlink()
    result = quiet(env, "--attach", "--resume", stages=slow)
    assert result.returncode == 0, result.stderr
    assert "already running" in result.stderr and launched(env) == []


def test_resume_needs_the_bundle(env):
    command = argv(env, *QUIET, "--resume")
    at = command.index("--bundle")
    del command[at : at + 2]
    result = subprocess.run(command, env=env["env"], capture_output=True, text=True, check=False)
    assert result.returncode and "--resume needs --bundle" in result.stderr
    assert calls(env) == []


def test_default_plan_needs_native_binaries_and_every_input(env):
    command = argv(env, *QUIET)
    at = command.index("--plan")
    del command[at : at + 2]
    result = subprocess.run(command, env=env["env"], capture_output=True, text=True, check=False)
    assert result.returncode == 1 and calls(env) == []  # Fails before a session is billed.
    for name in ("bin/rift-ml-choices", "lake/events.parquet", "ddragon"):
        assert name in result.stderr


def test_default_plan_recipe_and_native_environment():
    spec = importlib.util.spec_from_file_location("runner", RUNNER)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    plan = runner.load_plan(None)
    text = {s["name"]: runner.stage_script(plan, s, "/r").replace("'\"'\"'", "'") for s in plan["stages"]}
    assert "--width 128 --layers 4 --batch-size 32 --epochs 20 --trees 1000" in text["c2"]
    assert "device='cuda')" in text["oof"]  # No recipe override: the defaults apply.
    assert "decisions_parquet=p" in text["c3"]
    for script in text.values():
        assert "export RIFT_ML_NATIVE=require;" in script
        assert "export RIFT_ML_NATIVE_DIR=/r/bin;" in script


@pytest.mark.parametrize("output", ["/etc", "../other", "."])
def test_outputs_stay_inside_the_remote_root(env, output):
    bad = dict(stage("c1"), outputs=[output])
    assert "inside the remote root" in quiet(env, stages=[bad]).stderr


def test_required_native_binary_fails_instead_of_falling_back(tmp_path, monkeypatch):
    from rift_ml import native

    monkeypatch.setenv("RIFT_ML_NATIVE_DIR", str(tmp_path))
    monkeypatch.setenv("RIFT_ML_NATIVE", "1")
    assert native.binary("ml-choices") is None
    monkeypatch.setenv("RIFT_ML_NATIVE", "require")
    with pytest.raises(FileNotFoundError, match="rift-ml-choices is required"):
        native.binary("ml-choices")


def test_bundle_holds_every_input_the_default_plan_requires(tmp_path, monkeypatch):
    from rift_ml import pipeline
    from rift_ml.world_model import features

    lake, root, dd, binaries = (tmp_path / n for n in ("lake", "models", "dd", "native"))
    for folder in (lake, root / "c1_entities", dd / "16.1.1", binaries):
        folder.mkdir(parents=True)
    (dd / "16.1.1/item.json").write_text("{}")
    for t in ("matches", "history", "frames"):
        (lake / f"{t}.parquet").write_bytes(t.encode())
    monkeypatch.setattr(pipeline, "verify_manifest", lambda *a: {"slot": "c1_entities"})
    monkeypatch.setattr(features, "write_structure", lambda lake, path: path.write_bytes(b"s"))
    monkeypatch.setenv("RIFT_ML_NATIVE_DIR", str(binaries))
    target = tmp_path / "bundle"
    with pytest.raises(FileNotFoundError, match="events.parquet.*rift-ml-encode.*rift-ml-choices"):
        pipeline.bundle(lake, root, target, dd)
    assert not target.exists()
    (lake / "events.parquet").write_bytes(b"events")
    for name in ("rift-ml-encode", "rift-ml-choices"):
        (binaries / name).write_text("#!/bin/sh")
        (binaries / name).chmod(0o755)
    pipeline.bundle(lake, root, target, dd)
    spec = importlib.util.spec_from_file_location("runner", RUNNER)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    for name in runner.DEFAULT_PLAN["requires"]:
        assert (target / name).exists(), name
    assert os.access(target / "bin/rift-ml-choices", os.X_OK)
    hashes = json.loads((target / "lake/bundle.json").read_text())["lake"]
    assert set(hashes) == {
        f"{t}.parquet" for t in ("matches", "history", "frames", "events", "structure")
    }
