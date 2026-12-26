#!/usr/bin/env python3
"""Run Coach training stages on a Colab GPU from a local bundle, keeping finished work safe.

Usage (from the repo root; always start with --dry-run, which prints the command plan):

    python tools/ml/colab/runner.py --bundle .agents/artifacts/colab-bundle \
        --out .agents/artifacts/colab-runs/coach --gpu A100 --dry-run
    python tools/ml/colab/runner.py --bundle ... --out ... --resume   # spends compute

Lessons encoded here:

* Transfer: the bundle and resumed stage outputs stream as `tar -cf - | colab ssh -- tar -xf -`
  and downloads as `colab ssh -- tar -czf - ... > stage.tar.gz`. `colab upload` and
  `colab download` are never used; they are unreliable above about 20 MB. Remote SHA-256 is
  checked for every bundled file larger than --large-mb.
* Liveness: SSH traffic does not reset Colab's idle reaper (about 3 hours), so a background
  thread sends `colab exec` kernel heartbeats every --heartbeat-s seconds from session start
  until shutdown.
* Disconnects: each stage runs detached on the VM (`setsid nohup`, exit code written to
  `.runner/<stage>.exit`), so a dropped SSH connection does not kill it. The runner polls
  and tolerates --max-poll-failures consecutive failed polls.
* Incremental downloads: after each stage succeeds, its outputs are downloaded as
  `<out>/<stage>.tar.gz` with a `.sha256` sidecar, then extracted into `<out>/extracted`.
  --resume skips stages that have a verified tarball. If the VM lacks those outputs, it streams
  them back up. With --attach --resume, stages that already finished remotely are downloaded
  and one that is still running is awaited, before anything is checked, uploaded or launched.
* Native code: the default plan sets RIFT_ML_NATIVE=require. A missing binary fails the run
  instead of silently using the much slower Python path.
* Bundle check: a plan with `requires` compares the bundle with the file list and digests that
  `pipeline --colab-bundle` wrote, before a session starts. Before setup the VM must pass the
  same check, also when attaching without --bundle: it then uses the record on the VM.
* Cost: `colab stop -s <session>` runs on success, on any error and on SIGINT, SIGTERM or
  SIGHUP (try/finally plus signal handlers). --keep-session disables this. There is one more
  exception. A session that the runner attached to or launched a stage on is stopped only after
  the VM has just confirmed that every finished stage has a verified download in --out. If one
  has not, or the VM does not answer, the session keeps billing, and the last line gives the
  command that stops it.

Colab CLI assumptions (checked against colab 0.8.1 on this machine; override with --colab):
`colab new -s NAME --gpu GPU [--high-mem]`, `colab stop -s NAME`, `colab exec -s NAME
--timeout SECONDS` reading Python from stdin, and `colab ssh -s NAME [-i KEY] -- LINE`. The last
runs one remote shell line in /content and exits with its status. `colab ssh` only finds default
key names in ~/.ssh, so pass --ssh-identity (or COLAB_SSH_IDENTITY) for a dedicated key.

Stage commands, outputs and setup lines come from --plan (JSON with optional keys
`remote_root`, `setup`, `env`, `requires` and `stages`, a list of {name, command, outputs}).
Commands run in the remote root with PYTHONPATH and `env` set ("{root}" expands to the remote
root). A plan with its own `stages` inherits neither `env` nor `requires`. The default plan
expects the bundle of `pipeline --colab-bundle`: rift_ml/, lake/, c1_entities/, ddragon/ and bin/.
Stage c1 reuses the bundled c1_entities when present, because train_colab checks
lake/bundle.json against that manifest. Default order: c1, c2, oof, c4, c5, c3.
"""

import argparse
from hashlib import file_digest
import inspect
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tarfile
import threading
import time
import zlib


def _py(code):
    return "python -c " + shlex.quote(code)


_SPECIALIST = (
    "from pathlib import Path; import pyarrow.parquet as pq; from rift_ml import entities; "
    "from rift_ml import specialists as s; r = Path('models'); lake = Path('lake'); "
    "dd = Path('ddragon'); oof = Path('work/oof_c2.parquet'); "
)
_MATCHES = "m = pq.read_table(lake / 'matches.parquet', columns=s.SPECIALIST_COLUMNS); "
_DATA = "d = entities.load(r / 'c1_entities'); "

DEFAULT_PLAN = {
    "remote_root": "/content/rift",
    # Only what selects the maintained native paths. Thread counts and torch.compile keep the
    # stages' own defaults, because they can change the fitted trees and weights.
    "env": {
        "RIFT_ML_NATIVE": "require",
        "RIFT_ML_NATIVE_DIR": "{root}/bin",
        "RIFT_ML_READ_GAMES": "native",
    },
    # Bundled path -> kind. Checked before a session starts.
    "requires": {
        "rift_ml/native.py": "file",
        "c1_entities/manifest.json": "file",
        "c1_entities/embeddings.npz": "file",
        "lake/matches.parquet": "file",
        "lake/history.parquet": "file",
        "lake/frames.parquet": "file",
        "lake/events.parquet": "file",
        "lake/structure.parquet": "file",
        "ddragon": "folder",
        "bin/rift-ml-encode": "program",
        "bin/rift-ml-choices": "program",
    },
    "setup": [
        "pip install -q lightgbm onnx onnxruntime pyarrow scipy orjson",
        _py(
            "import torch; assert torch.cuda.is_available(), 'GPU runtime required'; "
            "print(torch.cuda.get_device_name())"
        ),
        "bin/rift-ml-encode --help >/dev/null && bin/rift-ml-choices --help >/dev/null",
    ],
    "stages": [
        {
            "name": "c1",
            "command": "mkdir -p models && if [ -f c1_entities/manifest.json ]; then "
            "cp -r c1_entities models/; else python -m rift_ml.entities --lake lake "
            "--ddragon ddragon --output models/c1_entities; fi",
            "outputs": ["models/c1_entities"],
        },
        {
            "name": "c2",
            "command": "python -m rift_ml.world_model.train_colab --lake lake "
            "--entities models/c1_entities --output models/c2_world --width 128 --layers 4 "
            "--batch-size 32 --epochs 20 --trees 1000",
            "outputs": ["models/c2_world"],
        },
        {
            "name": "oof",
            "command": _py(
                "from pathlib import Path; from rift_ml.world_model import oof_predict; "
                "oof_predict(Path('lake'), Path('ddragon'), Path('work'), device='cuda')"
            ),
            "outputs": ["work/oof_c2.parquet"],
        },
        {
            "name": "c4",
            "command": _py(_SPECIALIST + _MATCHES + _DATA + "s.draft_model(m, dd, r, d)"),
            "outputs": ["models/c4_draft"],
        },
        {
            "name": "c5",
            "command": _py(_SPECIALIST + _MATCHES + _DATA + "s.ratings(lake, dd, r, oof, m, d)"),
            "outputs": ["models/c5_ratings"],
        },
        {
            "name": "c3",
            # Fit from shards on disk. Without decisions_parquet every decision becomes a Python
            # object and the slow in-memory fit runs.
            "command": _py(
                _SPECIALIST + "p = s.extract_native(lake, dd, oof, out=Path('work/c3_decisions.parquet'), "
                "sharded=True); s.choices(lake, dd, r, oof, decisions_parquet=p)"
            ),
            "outputs": ["models/c3_choices"],
        },
    ],
}


RUNNING, ABSENT = ("running", None), ("absent", None)


class Interrupted(Exception):
    def __init__(self, signum):
        super().__init__(f"received signal {signal.Signals(signum).name}")
        self.signum = signum


class StageFailed(Exception):
    pass


def log(message):
    print(time.strftime("[%H:%M:%S] ") + message, file=sys.stderr, flush=True)


def stage_script(plan, stage, root):
    """The shell text of one stage, exactly as it runs on the VM."""
    env = {"PYTHONPATH": root} | {
        k: v.replace("{root}", root) for k, v in plan.get("env", {}).items()
    }
    exports = "; ".join(f"export {k}={shlex.quote(v)}" for k, v in env.items())
    return f"{exports}; ( {stage['command']}\n)"


def sha256(path):
    with open(path, "rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def bundle_problems(bundle, requires, on_vm=False):
    """Everything that would make this bundle fail or mislead a stage. Empty when it is usable.

    Its source also runs on the VM, so it may use only `sha256` and the imports in `check_vm`.
    There, stages add caches and their own top-level folders."""
    record = bundle / "lake/bundle.json"
    try:
        spec = json.loads(record.read_text())
        files, patches = dict(spec["files"]), list(spec["patches"])
        lake, entities = dict(spec["lake"]), spec["entities"]
    except (OSError, ValueError, TypeError, KeyError):
        return ["lake/bundle.json (missing or incomplete; build the bundle again)"]
    problems = []
    # Stage c2 compares both sections with the files, but only after the upload.
    if lake != {n.removeprefix("lake/"): d for n, d in files.items() if n.startswith("lake/")}:
        problems.append("lake/bundle.json (its table digests differ from its file list)")
    try:
        if entities != json.loads((bundle / "c1_entities/manifest.json").read_text()):
            problems.append("lake/bundle.json (written for another c1_entities)")
    except (OSError, ValueError):
        problems.append("c1_entities/manifest.json (missing or unreadable)")
    for name, kind in requires.items():
        path = bundle / name
        if kind == "folder":
            if not path.is_dir():
                problems.append(f"{name} (not a folder)")
        elif not path.is_file() or not path.stat().st_size:
            problems.append(f"{name} (missing or empty)")
        elif kind == "program" and not os.access(path, os.X_OK):
            problems.append(f"{name} (not executable)")
    for patch in patches or ["?"]:
        # Same rule as rift_ml.lake.ddragon.resolve_ddragon_patch_dir.
        if not any(
            Path(name).parts[0] == "ddragon"
            and Path(name).name == "championFull.json"
            and f"{Path(name).parts[1]}.".startswith(f"{patch}.")
            and f"ddragon/{Path(name).parts[1]}/item.json" in files
            for name in files
        ):
            problems.append(f"ddragon has no championFull.json and item.json for patch {patch}")
    present = {
        str(p.relative_to(bundle)): p for p in bundle.rglob("*") if p.is_symlink() or not p.is_dir()
    }
    present.pop("lake/bundle.json", None)
    if on_vm:
        own = {Path(name).parts[0] for name in files}
        present = {
            name: path
            for name, path in present.items()
            if Path(name).parts[0] in own and "__pycache__" not in Path(name).parts
        }
    problems += [f"{name} (listed but missing)" for name in sorted(files.keys() - present.keys())]
    problems += [f"{name} (not in the file list)" for name in sorted(present.keys() - files.keys())]
    if problems:
        return problems  # Do not hash gigabytes of a bundle that is already unusable.
    return [
        f"{name} (differs from the file list)"
        for name, path in sorted(present.items())
        if path.is_symlink() or sha256(path) != files[name]
    ]


def refuse(where, problems, advice=""):
    if problems:
        more = f" and {len(problems) - 20} more" if len(problems) > 20 else ""
        raise StageFailed(f"{where}: {'; '.join(problems[:20])}{more}{advice}")


class Heartbeat:
    """Send `colab exec` kernel heartbeats from a background thread until stopped."""

    def __init__(self, argv, interval, timeout):
        self.argv, self.interval, self.timeout = argv, interval, timeout
        self.stopped = threading.Event()
        self.lock = threading.Lock()
        self.process = None
        self.thread = threading.Thread(target=self._loop, name="colab-heartbeat", daemon=True)
        self.sent = 0

    def start(self):
        self.thread.start()
        return self

    def _beat(self):
        with self.lock:
            if self.stopped.is_set():
                return
            self.process = subprocess.Popen(
                self.argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                text=True,
            )
        try:
            self.process.communicate(f"print('rift-heartbeat {time.time():.0f}')\n", self.timeout)
            if self.process.returncode:
                log(f"heartbeat exited {self.process.returncode}")
            self.sent += 1
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            log("heartbeat timed out")
        except OSError as error:
            log(f"heartbeat failed: {error}")

    def _loop(self):
        while not self.stopped.is_set():
            self._beat()
            if self.stopped.wait(self.interval):
                break

    def stop(self):
        self.stopped.set()
        with self.lock:
            if self.process is not None and self.process.poll() is None:
                self.process.kill()
        if self.thread.is_alive():
            self.thread.join(self.timeout + 5)


class Runner:
    def __init__(self, args, plan):
        self.args = args
        self.plan = plan
        self.root = args.remote_root or plan["remote_root"]
        self.dry = args.dry_run
        self.out = args.out
        self.started = False
        self.stopped = False
        self.heartbeat = None
        self.in_use = args.attach  # Or a launch was tried: the VM may hold results.
        self.leave = False
        self.ending = "no session was opened"
        if args.attach:  # Until `run` attaches.
            self.ending = f"session {args.session} was not touched; if it still runs, it is billing"
        self.state_path = self.out / "runner-state.json"
        names = [s["name"] for s in plan["stages"]]
        wanted = args.stages.split(",") if args.stages else names
        unknown = set(wanted) - set(names)
        if unknown:
            raise SystemExit(f"Unknown stages: {sorted(unknown)}")
        self.stages = [s for s in plan["stages"] if s["name"] in wanted]

    def check_bundle(self):
        """Fail on an unusable local bundle before anything is uploaded."""
        requires = self.plan.get("requires")
        if requires and self.args.bundle is not None:
            refuse(f"bundle {self.args.bundle}", bundle_problems(self.args.bundle, requires))
        elif requires and not self.args.attach:
            raise StageFailed("this plan needs --bundle: a new session starts empty")

    def check_vm(self):
        """Run `bundle_problems` on the VM, against the record there. An upload can lose a file and
        removes no leftovers of another bundle, and an attached VM may have changed since."""
        code = "\n".join(
            [
                "import json, os",
                "from hashlib import file_digest",
                "from pathlib import Path",
                inspect.getsource(sha256),
                inspect.getsource(bundle_problems),
                f"found = bundle_problems(Path('.'), {self.plan['requires']!r}, on_vm=True)",
                "print(json.dumps(found))",
            ]
        )
        self.show(f"check the files in {self.root} against lake/bundle.json there")
        if self.dry:
            return
        # A folder that does not exist yet is an empty one, not a failed connection.
        root = shlex.quote(self.root)
        line = f"mkdir -p {root} && cd {root} && python3 -c {shlex.quote(code)}"
        result = self.call(self.ssh(line), check=False, capture=True, quiet=True)
        if result.returncode or not result.stdout:
            raise StageFailed(f"could not check {self.root}: {result.stderr[-2000:]}")
        advice = (
            "Use a new session or another --remote-root"
            if self.args.bundle
            else "Pass --bundle, or use a new session"
        )
        refuse(self.root, json.loads(result.stdout), f". {advice}")

    # Command construction ------------------------------------------------------------------

    def colab(self, sub, *rest):
        return [self.args.colab, sub, "-s", self.args.session, *rest]

    def ssh(self, line):
        identity = ["-i", str(self.args.ssh_identity)] if self.args.ssh_identity else []
        return self.colab("ssh", *identity, "--", line)

    def in_root(self, line):
        return f"cd {shlex.quote(self.root)} && {line}"

    # Execution ----------------------------------------------------------------------------

    def show(self, text):
        print(text, flush=True) if self.dry else log("$ " + text)

    def call(self, argv, *, check=True, capture=False, stdin=None, timeout=None, quiet=False, retry=True):
        if not quiet:
            self.show(shlex.join(argv) + (f" < {stdin}" if stdin else ""))
        if self.dry:
            return subprocess.CompletedProcess(argv, 0, "", "")
        is_ssh = len(argv) >= 2 and argv[0] == self.args.colab and argv[1] == "ssh"
        attempts = 3 if is_ssh and stdin is None and retry else 1
        for attempt in range(attempts):
            with open(stdin or os.devnull, "rb") as source:
                result = subprocess.run(
                    argv, stdin=source, capture_output=capture, timeout=timeout, check=False
                )
            if capture:
                result.stdout = result.stdout.decode(errors="replace")
                result.stderr = result.stderr.decode(errors="replace")
            if result.returncode == 0 or attempt + 1 >= attempts:
                break
            if is_ssh and result.returncode == 255:
                log("colab ssh exited 255; retrying after tunnel teardown")
                time.sleep(min(5 * (attempt + 1), self.args.poll_s))
                continue
            break
        if check and result.returncode:
            detail = result.stderr[-2000:] if capture else ""
            raise StageFailed(f"{shlex.join(argv)} exited {result.returncode} {detail}".strip())
        return result

    def pipe(self, producer, consumer):
        """Run `producer | consumer`, failing if either side fails."""
        self.show(f"{shlex.join(producer)} | {shlex.join(consumer)}")
        if self.dry:
            return
        first = subprocess.Popen(producer, stdout=subprocess.PIPE)
        try:
            second = subprocess.Popen(consumer, stdin=first.stdout)
            first.stdout.close()
            try:
                codes = second.wait(), first.wait()
            finally:
                for p in (first, second):
                    if p.poll() is None:
                        p.kill()
                        p.wait()
        finally:
            if first.poll() is None:
                first.kill()
                first.wait()
        if any(codes):
            raise StageFailed(f"transfer failed with exit codes {codes}")
        time.sleep(min(3, self.args.poll_s))

    def stream_to_file(self, argv, path):
        self.show(f"{shlex.join(argv)} > {shlex.quote(str(path))}")
        if self.dry:
            return
        with open(path, "wb") as sink:
            result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=sink, check=False)
        if result.returncode:
            raise StageFailed(f"download exited {result.returncode}")

    # Steps --------------------------------------------------------------------------------

    def start_session(self):
        # Holds from here on, until a stop is confirmed.
        self.ending = (
            f"session {self.args.session} is still running and billing; stop it with: "
            + shlex.join(self.colab("stop"))
        )
        if self.args.attach:
            log(f"attaching to existing session {self.args.session}")
            self.started = True
            return
        extra = ["--high-mem"] if self.args.high_mem else []
        self.started = True  # A partially created session must still be stopped.
        self.call(self.colab("new", "--gpu", self.args.gpu, *extra))

    def start_heartbeat(self):
        argv = self.colab("exec", "--timeout", str(self.args.heartbeat_timeout))
        if self.dry:
            self.show(
                f"every {self.args.heartbeat_s:g}s in background: "
                f"echo \"print('rift-heartbeat')\" | {shlex.join(argv)}"
            )
            return
        self.heartbeat = Heartbeat(argv, self.args.heartbeat_s, self.args.heartbeat_timeout)
        self.heartbeat.start()

    def upload_bundle(self):
        bundle = self.args.bundle
        if bundle is None:
            log("no --bundle given; the remote root must be populated already")
            if self.plan.get("requires"):
                self.check_vm()
            return
        entries = sorted(p.name for p in bundle.iterdir())
        consumer = self.ssh(f"mkdir -p {shlex.quote(self.root)} && " + self.in_root("tar -xf -"))
        self.pipe(["tar", "-C", str(bundle), "-cf", "-", "--", *entries], consumer)
        if self.plan.get("requires"):
            return self.check_vm()  # Covers every file, so the large ones too.
        large = sorted(
            p
            for p in bundle.rglob("*")
            if p.is_file() and p.stat().st_size > self.args.large_mb * 1_000_000
        )
        if not large:
            return
        names = [str(p.relative_to(bundle)) for p in large]
        result = self.call(
            self.ssh(self.in_root("sha256sum -- " + shlex.join(names))), capture=True
        )
        if self.dry:
            return
        remote = dict(
            reversed(line.split(maxsplit=1)) for line in result.stdout.splitlines() if line.strip()
        )
        for name, path in zip(names, large):
            if remote.get(name, "").strip() != sha256(path):
                raise StageFailed(f"remote digest mismatch for {name}")
        log(f"verified {len(large)} large files remotely")

    def setup(self):
        for line in self.plan.get("setup", []):
            self.call(self.ssh(self.in_root(line)))

    def tarball(self, stage):
        return self.out / f"{stage['name']}.tar.gz"

    def digest_path(self, stage):
        return self.out / f"{stage['name']}.tar.gz.sha256"

    def downloaded(self, stage):
        """Whether --out holds a verified copy. A digest that is missing, empty or unreadable means
        no; it never raises."""
        path = self.tarball(stage)
        try:
            if sha256(path) == self.digest_path(stage).read_text().split()[0]:
                return True
        except FileNotFoundError:
            return False
        except (OSError, ValueError, IndexError):
            pass
        log(f"{path.name} fails its digest; it does not count as downloaded")
        return False

    def restore(self, stage):
        """Stream a previously downloaded stage back to a VM that lacks its outputs."""
        test = " && ".join(f"test -e {shlex.quote(o)}" for o in stage["outputs"])
        present = self.call(self.ssh(self.in_root(test)), check=False, capture=True)
        if not self.dry and present.returncode == 0:
            return
        consumer = self.ssh(f"mkdir -p {shlex.quote(self.root)} && " + self.in_root("tar -xzf -"))
        self.show(f"{shlex.join(consumer)} < {self.tarball(stage)}")
        if self.dry:
            return
        with open(self.tarball(stage), "rb") as source:
            if subprocess.run(consumer, stdin=source, check=False).returncode:
                raise StageFailed(f"could not restore {stage['name']} outputs")

    def states(self, names):
        """{name: ("exit", code), RUNNING or ABSENT} as the VM reports it now; None if it gave no
        full answer."""
        tests = []
        for name in names:
            exit_file, pid_file = (shlex.quote(f".runner/{name}.{x}") for x in ("exit", "pid"))
            tests.append(
                f"if [ -f {exit_file} ]; then echo EXIT $(cat {exit_file}); "
                f'elif [ -f {pid_file} ] && kill -0 "$(cat {pid_file})" 2>/dev/null; '
                "then echo RUNNING; else echo ABSENT; fi"
            )
        line = f"cd {shlex.quote(self.root)} 2>/dev/null || {{ echo NOTHING; exit 0; }}; "
        try:
            result = self.call(
                self.ssh(line + "; ".join(tests)),
                check=False,
                capture=True,
                timeout=self.args.poll_timeout,
            )
        except subprocess.TimeoutExpired:
            return None
        lines = [x.split() for x in result.stdout.splitlines()]
        if result.returncode == 0 and lines == [["NOTHING"]]:
            return dict.fromkeys(names, ABSENT)
        if result.returncode or len(lines) != len(names):
            return None
        found = {}
        for name, words in zip(names, lines):
            if words in (["RUNNING"], ["ABSENT"]):
                found[name] = (words[0].lower(), None)
            elif len(words) == 2 and words[0] == "EXIT" and words[1].isdigit():
                found[name] = ("exit", int(words[1]))
            else:
                return None
        return found

    def ask(self, names, tries, pause=None):
        """`states`, asked again while the VM does not answer."""
        for failures in range(1, tries + 1):
            found = self.states(names)
            if found is not None:
                return found
            log(f"no answer from the VM ({failures}/{tries})")
            if failures < tries:
                time.sleep(pause or self.args.poll_s)
        raise StageFailed("lost contact with the session")

    def launch(self, stage):
        """Start a stage exactly once, also when the answer of the VM gets lost."""
        name = stage["name"]
        runner_dir = ".runner"
        if not self.dry:
            self.in_use = True
            self.digest_path(stage).unlink(missing_ok=True)  # It belongs to an earlier result.
            self.record(name, "launching")
        body = (
            f"{stage_script(self.plan, stage, self.root)}; "
            f"echo $? > {runner_dir}/{name}.exit.tmp && "
            f"mv {runner_dir}/{name}.exit.tmp {runner_dir}/{name}.exit"
        )
        # First and separately: after this, whatever the VM reports comes from the launch below.
        old = " ".join(f"{runner_dir}/{name}.{x}" for x in ("exit", "pid", "once"))
        self.call(self.ssh(self.in_root(f"mkdir -p {runner_dir} && rm -rf {old}")))
        line = self.in_root(
            f"mkdir {runner_dir}/{name}.once && "  # Fails for a second launch.
            f"(setsid nohup bash -c {shlex.quote(body)} > {runner_dir}/{name}.log 2>&1 "
            f"< /dev/null & echo $! > {runner_dir}/{name}.pid)"
        )
        for _ in range(3):
            if self.call(self.ssh(line), check=False, retry=False).returncode == 0:
                return
            log(f"{name}: the launch was not confirmed; asking the VM")
            if self.ask([name], self.args.max_poll_failures)[name] != ABSENT:
                return
            time.sleep(min(5, self.args.poll_s))
        raise StageFailed(f"{name} could not be launched")

    def wait(self, stage):
        name = stage["name"]
        failures, began = 0, time.monotonic()
        absent = 0
        while True:
            state = self.states([name])
            if state is None:
                failures += 1
                log(f"{name}: poll failed ({failures}/{self.args.max_poll_failures})")
                if failures >= self.args.max_poll_failures:
                    raise StageFailed(f"{name}: lost contact with the session")
            else:
                failures = 0
                kind, code = state[name]
                if kind == "exit":
                    if code:
                        self.call(
                            self.ssh(self.in_root(f"tail -n 60 .runner/{name}.log")), check=False
                        )
                        raise StageFailed(f"{name} exited {code}")
                    return
                absent = absent + 1 if kind == "absent" else 0
                if absent >= 2:
                    raise StageFailed(f"{name} stopped without an exit code (killed?)")
            limit = self.args.stage_timeout_h
            if limit and time.monotonic() - began > limit * 3600:
                raise StageFailed(f"{name} exceeded {limit} hours")
            time.sleep(self.args.poll_s)

    def fetch_finished(self, todo):
        """Save what an attached VM already finished. Returns the stages left to launch.

        This comes before every check, upload and setup line: none of them is needed to download
        a result. Without --resume nothing is downloaded, and a requested stage that is at work or
        finished but not saved ends the run here."""
        if self.dry:
            if self.args.resume:
                self.show("download each stage the VM has finished; wait for one still running")
            return todo
        states = self.ask([s["name"] for s in todo], self.args.max_poll_failures)
        if not self.args.resume:
            for stage in todo:
                name = stage["name"]
                if states[name] == RUNNING:
                    self.leave = True
                    raise StageFailed(f"{name} still runs there; pass --resume to await it")
                if states[name] == ("exit", 0) and not self.downloaded(stage):
                    raise StageFailed(
                        f"{name} is finished there, and running it again would delete the only copy. "
                        "Pass --resume to download it. To run it again on purpose, use a new session "
                        "or another --remote-root"
                    )
            return todo
        for state in (("exit", 0), RUNNING):  # Finished work first; a running stage takes hours.
            for stage in [s for s in todo if states[s["name"]] == state]:
                name = stage["name"]
                if state == RUNNING:
                    log(f"{name}: already running on the VM; waiting")
                    self.record(name, "running")
                    self.wait(stage)
                else:
                    log(f"{name}: already finished on the VM; downloading")
                self.download(stage)
                todo = [s for s in todo if s is not stage]
        return todo

    def run_stage(self, stage):
        name = stage["name"]
        log(f"{name}: launching")
        self.launch(stage)
        self.record(name, "running")
        if self.dry:
            self.show(
                f"every {self.args.poll_s:g}s until .runner/{name}.exit exists: "
                + shlex.join(self.ssh(f"cd {self.root} && cat .runner/{name}.exit"))
            )
        else:
            self.wait(stage)
        self.download(stage)

    def download(self, stage):
        path = self.tarball(stage)
        part = path.with_name(path.name + ".part")
        argv = self.ssh(self.in_root("tar -czf - -- " + shlex.join(stage["outputs"])))
        for attempt in range(1, 4):
            try:
                self.stream_to_file(argv, part)
                if self.dry:
                    return
                with tarfile.open(part, "r:gz") as archive:
                    names = archive.getnames()
                    missing = [o for o in stage["outputs"] if o.rstrip("/") not in names]
                    if missing:
                        raise StageFailed(f"{stage['name']} archive lacks {missing}")
                    archive.extractall(self.out / "extracted", filter="data")
                break
            except (StageFailed, tarfile.TarError, zlib.error, EOFError, OSError) as error:
                log(f"{stage['name']}: download attempt {attempt} failed: {error}")
                if attempt == 3:
                    raise StageFailed(f"{stage['name']}: download failed: {error}") from error
                time.sleep(min(30, self.args.poll_s))
        os.replace(part, path)
        digest = self.digest_path(stage)
        new = digest.with_name(digest.name + ".tmp")
        new.write_text(f"{sha256(path)}  {path.name}\n")
        os.replace(new, digest)
        self.record(stage["name"], "downloaded")
        log(f"{stage['name']}: saved {path} ({path.stat().st_size} bytes)")

    def record(self, name, status):
        if self.dry:
            return
        state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {}
        state[name] = {"status": status, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        self.state_path.write_text(json.dumps(state, indent=2) + "\n")

    def results_at_risk(self, tries=3):
        """Finished stages of the plan that exist only on the VM, as it reports them now. Raises if
        it does not answer. Nothing else decides whether a session may be stopped."""
        names = [s["name"] for s in self.plan["stages"]]
        states = self.ask(names, tries, min(10, self.args.poll_s))
        return [
            s["name"]
            for s in self.plan["stages"]
            if states[s["name"]] == ("exit", 0) and not self.downloaded(s)
        ]

    def stop_session(self):
        if self.stopped or not self.started:
            return
        self.stopped = True
        if self.args.keep_session or self.leave:
            return
        if self.in_use and not self.dry:
            try:
                risk = ", ".join(self.results_at_risk())
            except Exception as error:  # Whatever went wrong, the results are not confirmed.
                risk = f"unknown, because the check failed: {error}"
            if risk:
                log(f"finished stages that are not saved in {self.out}: {risk}")
                log("fetch them with --attach --resume, before Colab reclaims the idle session")
                return
        for attempt in range(3):
            try:
                if self.call(self.colab("stop"), check=False, timeout=120).returncode == 0:
                    self.ending = "session stopped"
                    return
            except (subprocess.TimeoutExpired, OSError) as error:
                log(f"colab stop failed: {error}")
        self.ending = f"WARNING: colab stop failed, so probably {self.ending}"

    # Driver -------------------------------------------------------------------------------

    def run(self):
        def handler(signum, frame):
            raise Interrupted(signum)

        watched = [signal.SIGINT, signal.SIGTERM, signal.SIGHUP]
        previous = {s: signal.signal(s, handler) for s in watched}
        try:
            if not self.dry:
                self.out.mkdir(parents=True, exist_ok=True)
            todo = [s for s in self.stages if not (self.args.resume and self.downloaded(s))]
            if not self.args.attach and todo:
                self.check_bundle()  # Before a session costs anything.
            if todo:
                self.start_session()
                self.start_heartbeat()
            if self.args.attach and todo:
                todo = self.fetch_finished(todo)
                if todo:
                    self.check_bundle()
            if not todo:
                log("every requested stage is downloaded")
                return 0
            self.upload_bundle()
            self.setup()
            for stage in self.stages:
                if stage in todo:
                    self.run_stage(stage)
                else:
                    log(f"{stage['name']}: already downloaded; skipping")
                    self.restore(stage)
            log("all stages complete")
            return 0
        finally:
            # Block further signals from interrupting cleanup.
            for s in watched:
                signal.signal(s, signal.SIG_IGN)
            try:
                if self.heartbeat is not None:
                    self.heartbeat.stop()
                self.stop_session()
            finally:
                for s, h in previous.items():
                    signal.signal(s, h)


def load_plan(path):
    plan = json.loads(json.dumps(DEFAULT_PLAN))
    if path:
        custom = json.loads(Path(path).read_text())
        if "stages" in custom:  # Its stages need not share the default plan's inputs.
            plan.pop("env"), plan.pop("requires")
        plan.update(custom)
    names = [s["name"] for s in plan["stages"]]
    if len(names) != len(set(names)) or not all(s.get("outputs") for s in plan["stages"]):
        raise SystemExit("Each stage needs a unique name and at least one output")
    return plan


def parse(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--bundle", type=Path, help="local bundle directory to stream to the VM")
    p.add_argument("--out", type=Path, required=True, help="local directory for stage tarballs")
    p.add_argument("--session", default="rift-coach")
    p.add_argument("--gpu", default="A100")
    p.add_argument("--high-mem", action="store_true")
    p.add_argument("--attach", action="store_true", help="use an existing session")
    p.add_argument("--keep-session", action="store_true", help="do not stop the session")
    p.add_argument("--resume", action="store_true", help="skip stages already downloaded")
    p.add_argument("--stages", help="comma-separated subset, run in plan order")
    p.add_argument("--plan", type=Path, help="JSON overriding remote_root, setup or stages")
    p.add_argument("--colab", default="colab", help="colab executable")
    p.add_argument(
        "--ssh-identity",
        type=Path,
        default=os.getenv("COLAB_SSH_IDENTITY"),
        help="SSH key for `colab ssh -i` when it is not a default ~/.ssh name",
    )
    p.add_argument("--remote-root")
    p.add_argument("--heartbeat-s", type=float, default=600)
    p.add_argument("--heartbeat-timeout", type=float, default=90)
    p.add_argument("--poll-s", type=float, default=60)
    p.add_argument("--poll-timeout", type=float, default=120)
    p.add_argument("--max-poll-failures", type=int, default=10)
    p.add_argument("--stage-timeout-h", type=float)
    p.add_argument("--large-mb", type=float, default=20)
    p.add_argument("--dry-run", action="store_true", help="print the command plan only")
    return p.parse_args(argv)


def main(argv=None):
    args = parse(argv)
    runner = Runner(args, load_plan(args.plan))
    try:
        return runner.run()
    except Interrupted as error:
        log(f"aborted: {error}")
        return 128 + error.signum
    except (StageFailed, subprocess.SubprocessError, OSError) as error:
        log(f"failed: {error}")
        return 1
    finally:
        if not runner.dry:
            log(runner.ending)


if __name__ == "__main__":
    sys.exit(main())
