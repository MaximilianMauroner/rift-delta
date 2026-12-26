"""The Colab runner against a fake `colab` executable. No real session is ever started."""

import ast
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
    sys.stdout.flush()
    code = subprocess.run(["bash", "-c", line]).returncode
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



def structure(ids):
    import pyarrow as pa

    return pa.table(
        {
            "match_id": pa.array(ids, pa.string()),
            "timestamp_ms": pa.array(range(len(ids)), pa.int64()),
            "code": pa.array([0] * len(ids), pa.int8()),
        }
    )


def sources(tmp_path, monkeypatch):
    """Small stand-ins for everything `pipeline --colab-bundle` collects."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    from rift_ml import pipeline

    lake, root, dd, binaries = (tmp_path / n for n in ("lake", "models", "dd", "native"))
    for folder in (lake, root / "c1_entities", dd / "16.1.1", binaries):
        folder.mkdir(parents=True)
    pq.write_table(
        pa.table({"match_id": ["M1", "M2"], "patch": ["16.1", "16.1"]}), lake / "matches.parquet"
    )
    pq.write_table(structure(["M1", "M2"]), lake / "structure.parquet")
    for t in ("history", "frames", "events"):
        (lake / f"{t}.parquet").write_bytes(t.encode())
    for name in ("championFull.json", "item.json"):
        (dd / "16.1.1" / name).write_text("{}")
    (root / "c1_entities/embeddings.npz").write_bytes(b"embeddings")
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
    spec["patches"].append("16.2")
    (bundle / "lake/bundle.json").write_text(json.dumps(spec))
    result = default_run(env, bundle)
    assert result.returncode == 1 and "16.2" in result.stderr and calls(env) == []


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


def test_attaching_without_a_bundle_checks_what_the_vm_holds(env, bundle):
    shutil.copytree(bundle, env["remote"])
    (env["remote"] / "lake/events.parquet").unlink()
    command = argv(env, *QUIET, "--attach")
    for flag in ("--plan", "--bundle"):
        at = command.index(flag)
        del command[at : at + 2]
    result = subprocess.run(command, env=env["env"], capture_output=True, text=True, check=False)
    assert result.returncode == 1 and "lake/events.parquet" in result.stderr
    assert not any("pip install" in line for line in ssh_lines(env))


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


@pytest.mark.parametrize("content", ["empty", "damaged", "no rows", "other matches"])
def test_builder_refuses_an_unusable_structure_file(tmp_path, monkeypatch, content):
    import pyarrow.parquet as pq
    from rift_ml import pipeline

    lake, root, dd, _ = sources(tmp_path, monkeypatch)
    path = lake / "structure.parquet"
    if content in ("empty", "damaged"):
        path.write_bytes(b"" if content == "empty" else path.read_bytes()[:-9])
    else:
        pq.write_table(structure([] if content == "no rows" else ["M1", "M9"]), path)
    with pytest.raises(FileNotFoundError, match="structure.parquet"):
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
