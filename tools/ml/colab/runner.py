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
  checked for every bundled file.
* Liveness: SSH traffic does not reset Colab's idle reaper (about 3 hours), so a background
  thread sends `colab exec` kernel heartbeats every --heartbeat-s seconds from session start
  until shutdown.
* Disconnects: each stage runs detached on the VM (`setsid nohup`, exit code written to
  `.runner/<stage>.exit`), so a dropped SSH connection does not kill it. The runner polls
  and tolerates 30 minutes without an answer, within the limits of the stage and the run.
* Incremental downloads: after each stage succeeds, its outputs are downloaded as
  `<out>/<stage>.tar.gz` with a `.sha256` sidecar, then extracted into `<out>/extracted`.
  With --attach, stages that already finished remotely are downloaded and one that is still
  running is awaited, before anything is checked, uploaded or launched. Without --resume, a
  requested stage that was finished there then ends the run instead of running again.
* Reuse: every launch has a run ID and a key: command, outputs, environment, setup, digests of all
  bundled files, package versions, machine, and the run IDs of all earlier stages. A stage also
  records the digest of each output file. --resume uses a saved stage only if its key and files
  match, and puts exactly those files on the VM. If anything differs it says what, and stops. To
  run a saved stage again, use a new --out or leave out --resume.
* Earlier results: a new run replaces a saved result only once its own is complete, and moves the
  old one with its record to <out>/earlier. --resume picks the results that belong together, from
  both. Nothing there is ever deleted.
* Results of another run: if the VM holds a result that was not launched for this --out, it is
  saved in <out>/apart and the run stops. That folder can be used as --out for a --resume.
* Native code: the default plan sets RIFT_ML_NATIVE=require. A missing binary fails the run
  instead of silently using the much slower Python path.
* Bundle check: a plan with `requires` compares the bundle with the file list and digests that
  `pipeline --colab-bundle` wrote, before a session starts. Before setup the VM must pass the
  same check, also when attaching without --bundle: it then uses the record on the VM.
* Limits: every `colab` call, every stage and the whole run have a time limit, measured with a
  clock that also runs while this machine sleeps. The heartbeat ends when the current step is far
  past its own limit, so a stuck runner cannot keep a session alive.
* Cost: whatever ends the run, the session ends with it. Before that, the VM has to confirm that
  every finished stage has a verified download in --out. If one has not, it is saved now; if the
  VM does not answer, it is asked again. This may take 30 minutes, and never goes further past
  the limit of the whole run than one hour. Then the session is stopped even if a result is lost,
  and the log names it. SIGINT, SIGTERM and SIGHUP end a run the same way (SIGHUP not under
  nohup); another one 5 seconds or more later skips the saving. The stop is retried and then checked against `colab sessions`.
  Exit code 3 means the session may still be running; the message names the command that stops it.
  What no runner can handle is its own sudden death (SIGKILL, power, the machine switching off).
  Then the heartbeat is gone too, and only Colab can reclaim the idle session.
* Output: the log also goes to `<out>/runner.log`. A run ends the same way if nobody can read its
  output any more, because its log and its commands never depend on it.
* Switch-off: on a machine that is switched off every night, `~/.config/rift-colab-runner-switch-off`
  holds the time, such as 01:15 (Europe/Vienna). A run that could last longer is then refused. Set it
  45 minutes early: if every stop command hangs, stopping alone takes 30. Without the file, the
  log warns that nothing is checked.
* An --attach that is refused, or fails before it starts, leaves the session as it was. The message
  says so first, and the exit code is 3. If another runner on this machine is active, that one looks
  after the session: the message says so, and the exit code is 1.
* --keep-session: the runner stays and holds the session after success or an error, until the limit
  of the whole run or a signal.
* One run at a time: the runner holds a lock on this machine and refuses to start while the
  account has any session. --attach continues an open one.

Colab CLI assumptions (checked against colab 0.8.1 on this machine; override with --colab):
`colab new -s NAME --gpu GPU [--high-mem]`, `colab stop -s NAME-OR-ENDPOINT`, `colab sessions`
printing one `[NAME] ENDPOINT | ...` line each with NAME `?` for unknown ones, `colab exec -s NAME
--timeout SECONDS` reading Python from stdin, and `colab ssh -s NAME [-i KEY] -- LINE`. The last
runs one remote shell line in /content and exits with its status. `colab ssh` only finds default
key names in ~/.ssh, so pass --ssh-identity (or COLAB_SSH_IDENTITY) for a dedicated key.

Stage commands, outputs and setup lines come from --plan (JSON with optional keys
`remote_root`, `install`, `setup`, `env`, `requires` and `stages`, a list of {name, command, outputs}
and an optional `limit_h`). `install` lines run before the upload, `setup` lines after it.
Commands run in the remote root with PYTHONPATH and `env` set ("{root}" expands to the remote
root). A plan with its own `stages` inherits neither `env`, `install` nor `requires`. The default plan
expects the bundle of `pipeline --colab-bundle`: rift_ml/, lake/, c1_entities/, ddragon/ and bin/.
Stage c1 reuses the bundled c1_entities when present, because train_colab checks
lake/bundle.json against that manifest. Default order: c1, c2, oof, c4, c5, c3.
"""

import argparse
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timedelta
import fcntl
from hashlib import file_digest, sha256 as sha256_of
import inspect
import json
import math
import os
from pathlib import Path
import queue
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import traceback
import zlib
from zoneinfo import ZoneInfo


MINUTE, HOUR = 60, 3600
# Limits in seconds. Where a time was measured it is written next to the limit. The others were
# never measured and are deliberately generous.
NEW_LIMIT = 10 * MINUTE
CONTROL_LIMIT = 2 * MINUTE  # `colab sessions` and `colab stop`
COMMAND_LIMIT = 5 * MINUTE  # a short remote command
SETUP_LIMIT = 20 * MINUTE  # one setup line; pip is the slow one
DIGEST_LIMIT = 30 * MINUTE  # sha256 of the large files, 11.7 GB in a full bundle
TRANSFER_START, TRANSFER_RATE = 10 * MINUTE, 2_000_000  # plus one second per 2 MB
LOG_LIMIT = 1 * MINUTE  # copying a stage log out before the session ends
PATIENCE = 30 * MINUTE  # keep asking a silent VM, or retrying a failed download, this long
SIGNAL_GAP = 5  # seconds; signals closer together count as one
SAVE_LIMIT = 1 * HOUR  # how far saving finished stages may pass the limit of the whole run
# A stage without `limit_h` in the plan.
STAGE_LIMIT_H = 2
# Whole run, from session start. Complete Coach fits outside this runner took 1,624-1,780 s. This
# plan has no complete run; stretching its 8,192-game slice gives about 4.5 h.
TOTAL_LIMIT_H = 8
LONGEST_LIMIT_H = 24  # A longer limit is a typing error, or no limit at all.
# Time the runner may spend between two calls (hashing, unpacking) before the heartbeat ends.
GRACE = 30 * MINUTE
STOP_WAITS = (0, 5, 15, 30, 60, 120)
FREE_MARGIN = 1_000_000_000


def awake_clock():
    """Seconds that also pass while this machine sleeps. macOS counts sleep in CLOCK_MONOTONIC;
    Linux only does so in CLOCK_BOOTTIME."""
    return time.clock_gettime(getattr(time, "CLOCK_BOOTTIME", time.CLOCK_MONOTONIC))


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
    # Needs no bundle, so a resume can compare package versions before the long upload.
    "install": ["pip install -q lightgbm onnx onnxruntime pyarrow scipy orjson"],
    "setup": [
        _py(
            "import torch; assert torch.cuda.is_available(), 'GPU runtime required'; "
            "print(torch.cuda.get_device_name())"
        ),
        "bin/rift-ml-encode --help >/dev/null",
        _py("from rift_ml import native; native.check_choices('bin/rift-ml-choices')"),
    ],
    "stages": [
        {
            "name": "c1",
            # Copies the bundled entities, or builds them: 19 s for 8,192 games, not measured in full.
            "limit_h": 1,
            "command": "mkdir -p models && if [ -f c1_entities/manifest.json ]; then "
            "cp -r c1_entities models/; else python -m rift_ml.entities --lake lake "
            "--ddragon ddragon --output models/c1_entities; fi",
            "outputs": ["models/c1_entities"],
        },
        {
            "name": "c2",
            # Not measured in full. 8,192 games took 112-130 s, about 1 h when stretched to all games.
            # Outside this runner, primary model and folds together took 377-545 s.
            "limit_h": 3,
            "command": "python -m rift_ml.world_model.train_colab --lake lake "
            "--entities models/c1_entities --output models/c2_world --width 128 --layers 4 "
            "--batch-size 32 --epochs 20 --trees 1000",
            "outputs": ["models/c2_world"],
        },
        {
            "name": "oof",
            # Not measured in full. 8,192 games took 350-389 s, about 2.8 h when stretched.
            "limit_h": 6,
            "command": _py(
                "from pathlib import Path; from rift_ml.world_model import oof_predict; "
                "oof_predict(Path('lake'), Path('ddragon'), Path('work'), device='cuda')"
            ),
            "outputs": ["work/oof_c2.parquet"],
        },
        {
            "name": "c4",
            # c4 and c5 together took about 120 s on the full tables.
            "limit_h": 0.5,
            "command": _py(_SPECIALIST + _MATCHES + _DATA + "s.draft_model(m, dd, r, d)"),
            "outputs": ["models/c4_draft"],
        },
        {
            "name": "c5",
            # See c4.
            "limit_h": 0.5,
            "command": _py(_SPECIALIST + _MATCHES + _DATA + "s.ratings(lake, dd, r, oof, m, d)"),
            "outputs": ["models/c5_ratings"],
        },
        {
            "name": "c3",
            # Decisions 211-235 s plus item choices 716-756 s: at most 991 s.
            "limit_h": 1,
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


RUNNING, ABSENT = "running", ("absent", None)


class Interrupted(BaseException):
    """A signal. Not an Exception, so that no `except Exception` can swallow it."""

    def __init__(self, signum):
        super().__init__(f"received signal {signal.Signals(signum).name}")
        self.signum = signum


class StageFailed(Exception):
    pass


class NothingWritten(StageFailed):
    """A stage reported success without its outputs. There is nothing to save."""


class LimitReached(StageFailed):
    """A time limit passed. The session ends, whatever --keep-session says."""


def end_processes(processes):
    """Kill each process with everything it started, such as the ssh below `colab ssh`."""
    for process in processes:
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()


class Output:
    """The runner's log. Writing to it never raises and never blocks for long: the steps that end a
    session write here too, and by then the terminal or the reader of a pipe may be gone.

    A thread writes to stderr, because a reader that hangs would block the write for ever."""

    def __init__(self):
        self.lines = queue.SimpleQueue()  # Its `put` may be called again from a signal handler.
        self.thread = None
        self.late = None  # The first line that was not written in time.
        self.copy = None

    def open_copy(self, path):
        self.close_copy()
        try:
            self.copy = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o666)
        except OSError as error:
            log(f"there will be no copy of this log: {error}")

    def close_copy(self):
        copy, self.copy = self.copy, None
        if copy is not None:
            try:
                os.close(copy)
            except OSError:
                pass

    @staticmethod
    def _send(target, data):
        try:
            while data:
                data = data[os.write(target, data) :]
        except OSError:
            pass

    def _loop(self):
        while True:
            data, done = self.lines.get()
            self._send(2, data)
            done.set()

    def write(self, text):
        data = text.encode(errors="replace")
        if self.copy is not None:
            self._send(self.copy, data)
        try:
            if self.thread is None:
                self.thread = threading.Thread(target=self._loop, name="log", daemon=True)
                self.thread.start()
            done = threading.Event()
            self.lines.put((data, done))
            if (self.late is None or self.late.is_set()) and not done.wait(1):
                self.late = done
        except (RuntimeError, MemoryError):  # No thread could be started.
            pass


OUTPUT = Output()


def log(message):
    OUTPUT.write(time.strftime("[%H:%M:%S] ") + message + "\n")


def scratch():
    """A file for what a command prints. In memory where possible: `colab stop` prints before it
    stops anything, so a full disk could keep the session open."""
    try:
        return os.fdopen(os.memfd_create("output"), "w+b")
    except (AttributeError, OSError):
        pass
    try:
        return tempfile.TemporaryFile()
    except OSError:
        return open(os.devnull, "w+b")


def text_of(stream):
    stream.seek(0)
    return stream.read().decode(errors="replace")


def log_output(*texts):
    """Show what a command printed. Never give it the runner's own stdout or stderr instead: when
    those are gone, printing makes the command fail."""
    for text in texts:
        if text.strip():
            log("  " + text.strip()[-4000:].replace("\n", "\n  "))


def until_switch_off(at, now):
    """Seconds from the timestamp ``now`` until the clock in Vienna next shows ``at`` (HH:MM)."""
    zone, clock = ZoneInfo("Europe/Vienna"), datetime.strptime(at, "%H:%M").time()
    today = datetime.fromtimestamp(now, zone).date()
    moments = []
    for day in (today, today + timedelta(days=1)):
        first, second = (
            datetime.combine(day, clock.replace(fold=fold), zone).timestamp() for fold in (0, 1)
        )
        moments += [first, max(first, second)]  # `second` is later only when an hour repeats.
    return min(m for m in moments if m > now) - now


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


def output_files(root, outputs):
    """{file: [size, SHA-256]} of some stage outputs, or None if one has no files. Also runs on the
    VM."""
    found = {}
    for output in outputs:
        top = root / output
        names = [top] if top.is_file() else [p for p in top.rglob("*") if p.is_file()]
        if not names:
            return None
        found |= {str(p.relative_to(root)): [p.stat().st_size, sha256(p)] for p in names}
    return found


def bundled_files(root, tops):
    """{file: SHA-256} below the given top-level names, without Python's caches. Also runs on the VM."""
    found = {}
    for top in tops:
        names = [root / top] if (root / top).is_file() else (root / top).rglob("*")
        for path in names:
            name = path.relative_to(root)
            if path.is_file() and "__pycache__" not in name.parts:
                found[str(name)] = sha256(path)
    return found


def runtime():
    """What can change a fitted model although bundle and command stay the same. Runs on the VM."""
    import importlib.metadata
    import platform
    import subprocess

    query = ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"]
    try:
        gpu = subprocess.run(query, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        gpu = None
    names = (
        "numpy scipy scikit-learn threadpoolctl lightgbm torch pyarrow duckdb orjson onnx onnxruntime"
    )
    prefixes = ("RIFT_", "OMP_", "MKL_", "OPENBLAS_", "NUMEXPR_", "RAYON_", "CUDA_", "TORCH_", "PYTORCH_")
    found = {"python": platform.python_version(), "machine": platform.machine(), "GPU": gpu}
    found["CPU count"] = os.cpu_count()
    for name in names.split():
        try:
            found[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            found[name] = None
    return found | {k: v for k, v in os.environ.items() if k.startswith(prefixes)}


def vm_python(functions, expression):
    """A shell command that prints ``expression`` as JSON, with ``functions`` defined."""
    code = ["import json, os", "from hashlib import file_digest", "from pathlib import Path"]
    code += [inspect.getsource(f) for f in functions]
    return f"python3 -c {shlex.quote(chr(10).join([*code, f'print(json.dumps({expression}))']))}"


def key_of(parts):
    return sha256_of(json.dumps(parts, sort_keys=True).encode()).hexdigest()


def differences(old, new):
    """What two sets of key parts disagree on, in words."""
    found = []
    for name in sorted(old.keys() | new.keys()):
        a, b = old.get(name), new.get(name)
        if a == b:
            continue
        if isinstance(a, dict) and isinstance(b, dict):
            inner = [k for k in sorted(a.keys() | b.keys()) if a.get(k) != b.get(k)]
            name = f"{name} ({', '.join(inner[:5])}{', ...' if len(inner) > 5 else ''})"
        found.append(name)
    return ", ".join(found)


def same_file(source, target):
    """Make ``target`` the same file as ``source`` in one step, without a second copy if possible."""
    new = target.with_name(target.name + ".tmp")
    new.unlink(missing_ok=True)
    try:
        os.link(source, new)
    except OSError:
        shutil.copyfile(source, new)
    os.replace(new, target)
    new.unlink(missing_ok=True)  # Still there if both were one file already.


def write_whole(path, text):
    """Replace a file in one step, so that a crash leaves the old or the new one."""
    new = path.with_name(path.name + ".tmp")
    new.write_text(text)
    os.replace(new, path)


def bundle_problems(bundle, requires, on_vm=False):
    """Everything that would make this bundle fail or mislead a stage. Empty when it is usable.

    Its source also runs on the VM, so it may use only `sha256` and the imports in `vm_python`.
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
    """Send `colab exec` kernel heartbeats from a background thread until stopped.

    ``overdue`` tells whether the runner is stuck. Then the beats end for good, and Colab
    reclaims the idle session.
    """

    def __init__(self, argv, interval, timeout, overdue=lambda: False):
        self.argv, self.interval, self.timeout, self.overdue = argv, interval, timeout, overdue
        self.stopped = threading.Event()
        self.lock = threading.Lock()
        self.process = None
        self.thread = threading.Thread(target=self._loop, name="colab-heartbeat", daemon=True)
        self.sent = 0

    def start(self):
        self.thread.start()
        return self

    def _beat(self):
        try:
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
            self.process.communicate(f"print('rift-heartbeat {time.time():.0f}')\n", self.timeout)
            if self.process.returncode:
                log(f"heartbeat exited {self.process.returncode}")
            self.sent += 1
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            log("heartbeat timed out")
        except Exception as error:  # The next one may work.
            log(f"heartbeat failed: {error}")

    def _loop(self):
        while not self.stopped.is_set():
            if self.overdue():
                log("the runner makes no progress; the heartbeat ends so Colab can reclaim the session")
                return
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
    def __init__(self, args, plan, clock=awake_clock, sleep=time.sleep):
        self.args = args
        self.clock, self.sleep, self.wall = clock, sleep, time.time
        self.plan = plan
        self.root = args.remote_root or plan["remote_root"]
        self.dry = args.dry_run
        self.out = args.out
        self.started = False
        self.stopped = False
        self.heartbeat = None
        self.state_path = self.out / "runner-state.json"
        self.session_path = self.out / "session.json"
        self.session = args.session or self.session_name()
        self.endpoint = None
        self.before = {}
        self.created = args.attach
        self.deadline = self.save_deadline = math.inf  # End of the whole run, and of saving.
        self.saving = False  # Rescuing results: `save_deadline` applies instead of `deadline`.
        self.stopping = False  # Ending the session: neither applies, only each call's own limit.
        self.in_use = args.attach  # Or a launch was tried: the VM may hold results.
        self.closing = False  # The run is over. From then on a signal does not raise.
        self.hurry = False  # A signal while closing: stop without saving more.
        self.signalled = -math.inf
        self.trouble = None  # Since when the VM is silent or a download fails, while that lasts.
        self.inputs = None  # Bundled file -> SHA-256.
        self.runtime = None  # Read on the VM once its packages are installed.
        self.installed = False
        self.runs = {}  # Stage -> run ID of the result that later stages read.
        self.chosen = {}  # Stage -> the saved copy that stands in for it, see `copies`.
        self.hashed = {}  # (inode, size, time) of an archive -> SHA-256.
        self.on_vm = {}  # Stage -> (key, run ID) of its latest launch, as the VM reports it.
        self.empty = set()  # Stages that finished without writing their outputs.
        self.stop_failed = False
        self.step_ends = clock() + GRACE
        self.unnamed = []  # New sessions listed without a name, one of them probably ours.
        self.other_runner = False  # One is active on this machine.
        self.warned = False  # That no switch-off time is set.
        self.holding, self.held = 0, None
        names = [s["name"] for s in plan["stages"]]
        wanted = args.stages.split(",") if args.stages else names
        unknown = set(wanted) - set(names)
        if unknown:
            raise SystemExit(f"Unknown stages: {sorted(unknown)}")
        self.stages = [s for s in plan["stages"] if s["name"] in wanted]

    def session_name(self):
        """A name no other run uses, because `colab new` silently replaces one of the same name."""
        if not self.args.attach:
            return f"rift-coach-{time.strftime('%Y%m%d-%H%M%S')}-{os.urandom(2).hex()}"
        try:
            return json.loads(self.session_path.read_text())["name"]
        except (OSError, ValueError, TypeError, KeyError):
            raise SystemExit(f"--attach needs --session: {self.session_path} names none") from None

    def check_bundle(self):
        """Fail on an unusable local bundle before anything is uploaded."""
        requires = self.plan.get("requires")
        if requires and self.args.bundle is not None:
            refuse(f"bundle {self.args.bundle}", bundle_problems(self.args.bundle, requires))
            if "bin/rift-ml-choices" in requires:
                self.check_binary()
        elif requires and not self.args.attach:
            raise StageFailed("this plan needs --bundle: a new session starts empty")

    def check_binary(self):
        """The bundled rift-ml-choices must write the format that the bundled Python code reads."""
        code = "from rift_ml import native; print(native.check_choices('bin/rift-ml-choices'))"
        result = subprocess.run(
            [sys.executable, "-B", "-c", code],  # -B: a cache file would not be in the file list.
            cwd=self.args.bundle, capture_output=True, text=True, timeout=CONTROL_LIMIT, check=False,
        )
        if result.returncode:
            reason = (result.stderr.strip().splitlines() or ["no output"])[-1]
            raise StageFailed(f"bundle {self.args.bundle}: rift-ml-choices: {reason}")
        if result.stdout.strip() != "True":
            log("rift-ml-choices cannot run on this machine; the setup checks it on the VM")

    def check_vm(self):
        """Run `bundle_problems` on the VM, against the record there. An upload can lose a file and
        removes no leftovers of another bundle, and an attached VM may have changed since."""
        check = f"bundle_problems(Path('.'), {self.plan['requires']!r}, on_vm=True)"
        self.show(f"check the files in {self.root} against lake/bundle.json there")
        if self.dry:
            return
        # A folder that does not exist yet is an empty one, not a failed connection.
        root = shlex.quote(self.root)
        line = f"mkdir -p {root} && cd {root} && {vm_python([sha256, bundle_problems], check)}"
        result = self.call(self.ssh(line), DIGEST_LIMIT, check=False, capture=True, quiet=True)
        if result.returncode or not result.stdout:
            raise StageFailed(f"could not check {self.root}: {result.stderr[-2000:]}")
        advice = (
            "Use a new session or another --remote-root"
            if self.args.bundle
            else "Pass --bundle, or use a new session"
        )
        refuse(self.root, json.loads(result.stdout), f". {advice}")

    # Identity of a result -------------------------------------------------------------------

    def read_inputs(self):
        """Digests of all bundled files. Runs after the bundle check, which compared the record."""
        bundle = self.args.bundle
        if self.dry:
            return
        if self.plan.get("requires"):
            if bundle is None:
                line = self.ssh(self.in_root("cat lake/bundle.json"))
                text = self.call(line, COMMAND_LIMIT, capture=True).stdout
            else:
                text = (bundle / "lake/bundle.json").read_text()
            self.inputs = json.loads(text)["files"]
        elif bundle is not None:
            files = (p for p in sorted(bundle.rglob("*")) if p.is_file())
            self.inputs = {str(p.relative_to(bundle)): sha256(p) for p in files}

    def read_runtime(self):
        self.show("read the package versions and settings of the VM")
        if self.dry:
            return
        line = self.ssh(self.in_root(vm_python([runtime], "runtime()")))
        self.runtime = json.loads(self.call(line, COMMAND_LIMIT, capture=True, quiet=True).stdout)

    def key_parts(self, stage, runtime, runs=None):
        runs = self.runs if runs is None else runs
        names = [s["name"] for s in self.plan["stages"]]
        return {
            "command": stage["command"],
            "outputs": stage["outputs"],
            "environment": self.plan.get("env", {}),
            "setup": [*self.plan.get("install", []), *self.plan.get("setup", [])],
            "bundle": key_of(self.inputs),
            "runtime": runtime,
            "earlier stages": {n: runs.get(n) for n in names[: names.index(stage["name"])]},
        }

    def copy_path(self, stage):
        return self.out / f"{stage['name']}.tar.gz.run.json"

    def copy(self, stage):
        """The record of the verified copy in --out, or None. Never raises."""
        try:
            found = json.loads(self.copy_path(stage).read_text())
            known = self.digest_path(stage).read_text().split()[0] == found["sha256"]
            if known and isinstance(found["run"], str) and self.downloaded(stage):
                return found
        except (OSError, ValueError, TypeError, KeyError, IndexError):
            pass
        return None

    def version(self, stage, folder, run):
        """The place of one certain result. All functions for a stage's archive take it too."""
        return {"name": f"{folder}/{stage['name']}-{run}", "outputs": stage["outputs"]}

    def copies(self, stage):
        """Every verified copy in --out as (place, record): the current one, then the others, newest
        first. A folder `apart` holds only the others, so it can serve as --out itself."""
        name = re.escape(stage["name"])
        places = [stage]
        for folder in (self.out, self.out / "earlier"):
            for path in sorted(folder.glob("*.tar.gz")):
                if re.fullmatch(name + r"-([0-9a-f]{16}|(old|unrecorded)-[0-9a-f]+)\.tar\.gz", path.name):
                    place = str(path.relative_to(self.out)).removesuffix(".tar.gz")
                    places.append({"name": place, "outputs": stage["outputs"]})
        found = []
        for place in places:
            if self.downloaded(place):
                at = self.tarball(place).stat().st_mtime
                unknown = {"run": None, "key": None, "why": "nothing recorded what it was made from"}
                found.append((place, {"at": at} | (self.copy(place) or unknown)))
        current = [c for c in found if c[0] is stage]
        others = sorted((c for c in found if c[0] is not stage), key=lambda c: -c[1]["at"])
        return current + others

    def of_run(self, stage, run):
        return next(((p, record) for p, record in self.copies(stage) if record["run"] == run), None)

    def place(self, source, target):
        """Make one place hold the result of another. The digest comes last: only with it a copy
        counts, so a crash in between leaves an incomplete target and an intact source."""
        self.tarball(target).parent.mkdir(exist_ok=True)
        self.digest_path(target).unlink(missing_ok=True)
        same_file(self.tarball(source), self.tarball(target))
        self.copy_path(target).unlink(missing_ok=True)
        if self.copy_path(source).exists():
            same_file(self.copy_path(source), self.copy_path(target))
        digest = self.digest_path(source).read_text().split()[0]
        write_whole(self.digest_path(target), f"{digest}  {self.tarball(target).name}\n")

    def keep(self, stage):
        """Before the current copy is replaced: save it under `earlier`, whatever its state."""
        path = self.tarball(stage)
        if not path.exists():
            return
        if self.downloaded(stage):
            run = (self.copy(stage) or {}).get("run") or f"unrecorded-{sha256(path)[:16]}"
            version = self.version(stage, "earlier", run)
            if not self.downloaded(version):
                self.place(stage, version)
        else:
            time_ns = path.stat().st_mtime_ns
            version = self.version(stage, "earlier", f"unverified-{time_ns}")
            self.tarball(version).parent.mkdir(exist_ok=True)
            same_file(path, self.tarball(version))
        log(f"{stage['name']}: the saved result is kept as {self.tarball(version)}")

    def launches(self):
        """IDs of all runs that were launched for this --out, also by a runner that has died."""
        try:
            return set((self.out / "launched-runs").read_text().split())
        except (OSError, ValueError):
            return set()

    def settle(self, stage):
        """Make the chosen copy the current one, in the archive and in the extracted folder."""
        place, record = self.chosen[stage["name"]]
        if place is not stage:
            self.keep(stage)
            self.place(place, stage)
        if output_files(self.out / "extracted", stage["outputs"]) != record["files"]:
            log(f"{stage['name']}: unpacking its archive again")
            if self.unpack(stage, self.tarball(stage)) != record["files"]:
                self.refuse_copy(stage["name"], "its archive differs from the record of the stage")

    def saved(self, stage):
        """Whether --out holds a verified copy of the very result that the VM has."""
        run = self.on_vm[stage["name"]][1]
        apart = self.version(stage, "apart", run)
        return bool(self.of_run(stage, run)) or self.downloaded(apart)

    def longest_chain(self, stages, saved):
        """The saved copies that fit this run and each other, for as many stages as possible. Every
        copy names the runs of all stages before it, so none can fit after a gap."""
        best = []

        def follow(runs, chain):
            nonlocal best
            if len(chain) > len(best):
                best = chain
            if len(chain) == len(stages):
                return
            stage = stages[len(chain)]
            for place, record in saved[stage["name"]]:
                if record["key"] and len(best) < len(stages):
                    now = self.key_parts(stage, self.runtime or record["parts"]["runtime"], runs)
                    if key_of(now) == record["key"]:
                        follow(runs | {stage["name"]: record["run"]}, [*chain, (place, record)])

        follow({}, [])
        return best

    def reusable(self):
        """The saved stages that stand in for a run. Raises if one was made from anything else, or
        if a stage that is not in --stages has none. Call it again once the runtime is known."""
        wanted = [s["name"] for s in self.stages]
        last = max(i for i, s in enumerate(self.plan["stages"]) if s["name"] in wanted)
        stages = self.plan["stages"][: last + 1]
        saved = {s["name"]: self.copies(s) for s in stages}
        if self.inputs is None:
            for name in (n for n, copies in saved.items() if copies):
                self.refuse_copy(name, "without --bundle its input files cannot be compared")
        chain = self.longest_chain(stages, saved)
        self.chosen = {s["name"]: c for s, c in zip(stages, chain)}
        self.runs = {name: record["run"] for name, (_, record) in self.chosen.items()}
        newest = max((record["at"] for _, record in chain), default=-math.inf)
        for stage in stages[len(chain) :]:
            name = stage["name"]
            if saved[name]:
                record = saved[name][0][1]
                if record["at"] >= newest:
                    self.refuse_copy(name, self.why_not(stage, record))
                # Somebody has started again since, on purpose. This one belongs to the earlier run.
                log(f"{name}: the saved result is older than those it would need; it is kept, not used")
            elif self.tarball(stage).exists():
                log(f"{self.tarball(stage).name} has no valid digest, so it is not used; it is kept")
            if name not in wanted:
                raise StageFailed(
                    f"cannot resume: {name} comes before {wanted[-1]}, but it is not in --stages "
                    f"and has no usable copy in {self.out}"
                )
            self.runs[name] = "a run that is still to come"
        return stages[: len(chain)]

    def why_not(self, stage, record):
        if not record["key"]:
            return record["why"]
        old, now = dict(record["parts"]), self.key_parts(stage, self.runtime or record["parts"]["runtime"])
        if record.get("inputs"):
            old["bundle"], now["bundle"] = record["inputs"], self.inputs
        return f"it was made with other {differences(old, now)}"

    def refuse_copy(self, name, why):
        raise StageFailed(
            f"cannot resume: the saved {name} in {self.out} is not usable for this run, because {why}. "
            "It was left as it is. To run everything with the present inputs, use a new --out"
        )

    # Command construction ------------------------------------------------------------------

    def colab(self, sub, *rest):
        return [self.args.colab, sub, "-s", self.session, *rest]

    def ssh(self, line):
        identity = ["-i", str(self.args.ssh_identity)] if self.args.ssh_identity else []
        return self.colab("ssh", *identity, "--", line)

    def in_root(self, line):
        return f"cd {shlex.quote(self.root)} && {line}"

    # Execution ----------------------------------------------------------------------------

    def show(self, text):
        print(text, flush=True) if self.dry else log("$ " + text)

    @contextmanager
    def hold_signals(self):
        """Delay a stop signal to the end of the block, then act on it.

        Raising while a process starts would lose the handle to a process that keeps running.
        """
        self.holding += 1
        try:
            yield
        finally:
            self.holding -= 1
        if self.held is not None and not self.holding:
            signum, self.held = self.held, None
            if not self.closing:
                self.closing = True
                raise Interrupted(signum)

    def on_signal(self, signum, frame):
        """Raises at most once per run, so nothing can cut the closing short."""
        since, self.signalled = self.clock() - self.signalled, self.clock()
        name = signal.Signals(signum).name
        if self.closing:
            if since >= SIGNAL_GAP and not self.hurry:  # A shutdown sends several at once.
                self.hurry = True
                log(f"received {name} again; stopping the session without saving more")
        elif self.holding:
            self.held = signum
            log(f"received {name}; stopping after the current step")
        else:
            self.closing = True
            raise Interrupted(signum)

    def launch_process(self, processes, argv, **streams):
        # In its own process group: Ctrl-C reaches only the runner, which then ends its children.
        with self.hold_signals():
            processes.append(subprocess.Popen(argv, start_new_session=True, **streams))
        return processes[-1]

    def finish(self, processes, limit, what):
        """Wait for all processes, but no longer than the limit or the end of the whole run."""
        ends = self.clock() + limit
        self.step_ends = min(ends, max(self.run_ends(), self.clock())) + GRACE
        for process in processes:
            while True:
                try:
                    process.wait(0.5)
                    break
                except subprocess.TimeoutExpired:
                    if self.clock() >= ends:
                        raise LimitReached(f"{what} took longer than {limit:.0f} s") from None
                    self.check_whole_run()
        self.step_ends = self.clock() + GRACE
        return [p.returncode for p in processes]

    def nap(self, seconds):
        """Sleep, but not past the end of the run."""
        seconds = max(0, min(seconds, self.run_ends() - self.clock()))
        self.step_ends = self.clock() + seconds + GRACE
        self.sleep(seconds)

    def run_ends(self):
        if self.stopping:
            return math.inf
        if self.hurry:
            return -math.inf
        return self.save_deadline if self.saving else self.deadline

    def set_deadline(self, seconds):
        """Before this, the deadlines are infinite. So it comes before `started`."""
        self.check_limit(seconds)
        self.deadline = self.clock() + seconds
        self.save_deadline = max(self.clock(), self.deadline) + SAVE_LIMIT

    @staticmethod
    def check_limit(seconds):
        if not (math.isfinite(seconds) and seconds <= LONGEST_LIMIT_H * HOUR):
            raise StageFailed(
                f"the limit of the whole run may be at most {LONGEST_LIMIT_H} hours, "
                f"not {seconds / HOUR:g}"
            )

    def check_whole_run(self):
        if self.clock() >= self.run_ends():
            raise LimitReached(
                "stopped by a signal" if self.hurry else "the whole run reached its limit"
            )

    def call(self, argv, limit, *, check=True, capture=False, stdin=None, what=None, quiet=False,
             retry=True):
        """Run one command within ``limit`` seconds."""
        if not quiet:
            self.show(shlex.join(argv) + (f" < {stdin}" if stdin else ""))
        if self.dry:
            return subprocess.CompletedProcess(argv, 0, "", "")
        is_ssh = len(argv) >= 2 and argv[0] == self.args.colab and argv[1] == "ssh"
        for attempt in range(3):
            processes = []
            with (
                open(stdin or os.devnull, "rb") as source,
                scratch() as out,
                scratch() as err,
            ):
                try:
                    self.launch_process(
                        processes,
                        argv,
                        stdin=source,
                        stdout=out,
                        stderr=err,
                    )
                    code = self.finish(processes, limit, what or shlex.join(argv[:2]))[0]
                finally:
                    end_processes(processes)
                    texts = [text_of(out), text_of(err)]
                    if not capture:
                        log_output(*texts)
            if code != 255 or not is_ssh or not retry or attempt == 2:
                break
            log("colab ssh exited 255; retrying after tunnel teardown")
            self.nap(min(5 * (attempt + 1), self.args.poll_s))
        if check and code:
            reason = texts[1][-2000:] if capture else ""  # Otherwise it is in the log already.
            raise StageFailed(f"{shlex.join(argv)} exited {code} {reason}".strip())
        return subprocess.CompletedProcess(argv, code, *texts)

    def pipe(self, producer, consumer, limit):
        """Run `producer | consumer`, failing if either side fails."""
        self.show(f"{shlex.join(producer)} | {shlex.join(consumer)}")
        if self.dry:
            return
        processes = []
        with scratch() as out:
            try:
                first = self.launch_process(processes, producer, stdout=subprocess.PIPE, stderr=out)
                self.launch_process(processes, consumer, stdin=first.stdout, stdout=out, stderr=out)
                first.stdout.close()
                codes = self.finish(processes[::-1], limit, "the upload")
            finally:
                end_processes(processes)
                log_output(text_of(out))
        if any(codes):
            raise StageFailed(f"transfer failed with exit codes {codes}")
        self.nap(min(3, self.args.poll_s))

    def stream_to_file(self, argv, path, limit, what="the download"):
        self.show(f"{shlex.join(argv)} > {shlex.quote(str(path))}")
        if self.dry:
            return
        processes = []
        with open(path, "wb") as sink, scratch() as err:
            try:
                self.launch_process(
                    processes, argv, stdin=subprocess.DEVNULL, stdout=sink, stderr=err
                )
                code = self.finish(processes, limit, what)[0]
            finally:
                end_processes(processes)
                log_output(text_of(err))
        if code:
            raise StageFailed(f"{what} exited {code}")

    # Steps --------------------------------------------------------------------------------

    def sessions(self):
        """{endpoint: name} of every session the account has now, or None if that is unknown."""
        try:
            result = self.call(
                [self.args.colab, "sessions"], CONTROL_LIMIT, check=False, capture=True
            )
        except (LimitReached, OSError) as error:
            log(f"could not list the sessions: {error}")
            return None
        found = re.findall(r"^\[(.+?)\] (\S+) \|", result.stdout, re.M)
        # Without a stored session, `colab sessions` reports a failed sign-in as "No active
        # sessions" with exit code 0. Only its error output tells the two apart.
        empty = "No active sessions" in result.stdout and not result.stderr.strip()
        if result.returncode or not (found or empty):
            log(f"could not list the sessions: {(result.stderr or result.stdout).strip()[-500:]}")
            return None
        return {endpoint: name for name, endpoint in found}

    def stop_command(self, target):
        return shlex.join([self.args.colab, "stop", "-s", target])

    def check_switch_off(self, ran=0):
        """Refuse a run that could still be going when this machine is switched off for the night.
        Nothing would be left to stop its session. ``ran``: seconds of its limit already used."""
        path = Path.home() / ".config/rift-colab-runner-switch-off"
        if self.dry or self.args.ignore_switch_off:
            return
        try:
            at = path.read_text().strip()
            left = until_switch_off(at, self.wall())
        except FileNotFoundError:
            if not self.warned:
                self.warned = True
                log(
                    f"WARNING: no switch-off time is set in {path}. If this machine switches off "
                    "during the run, nothing stops the session"
                )
            return
        except (OSError, ValueError, KeyError) as error:
            raise StageFailed(
                f"{path} must hold the time at which this machine switches off, such as 01:15: {error}"
            ) from None
        if self.args.total_limit_h * HOUR - ran + SAVE_LIMIT <= left:
            return
        longest = math.floor((left - SAVE_LIMIT + ran) / HOUR * 10) / 10
        fits = longest > 0 and longest * HOUR > ran
        if self.args.attach:
            advice = f"To go on, use --attach --total-limit-h {longest:.1f}. " if fits else ""
            advice += (
                "To save what is finished and then stop it, use "
                "--attach --ignore-switch-off --total-limit-h 0.01"
            )
        else:
            advice = (
                f"The longest that fits now is --total-limit-h {longest:.1f}"
                if fits
                else "Now no limit fits"
            ) + ". --ignore-switch-off starts anyway"
        raise StageFailed(
            f"this machine switches off at {at} Vienna time, in {left / HOUR:.1f} hours, and could not "
            f"stop the session after that. A limit of {self.args.total_limit_h:g} hours plus "
            f"{SAVE_LIMIT / HOUR:g} for saving results goes past it. {advice}"
        )

    def left_open(self):
        """What to say first when the run ends beside a session that it cannot manage: a refused
        --attach, or a new session without a name."""
        if self.unnamed:
            return (
                "still open and costs money: a new session without a name. List the sessions with "
                f"`{shlex.join([self.args.colab, 'sessions'])}` and stop this one with "
                f"`{'; '.join(map(self.stop_command, self.unnamed))}`. Reason: "
            )
        if self.started or self.dry or not self.args.attach or self.other_runner:
            return ""
        return (
            f"still open and costs money: {self.session}. Unless a runner on another computer is "
            f"working on it, stop it now with `{self.stop_command(self.session)}`; results that are "
            "not saved are lost. Reason: "
        )

    def start_session(self):
        total = self.args.total_limit_h * HOUR
        if self.args.attach:
            ran = None
            try:
                saved = json.loads(self.session_path.read_text())
                if saved["name"] == self.session:
                    self.endpoint = saved["endpoint"]
                    ran = max(0, self.wall() - saved["started"])  # Across runs: wall clock.
            except (OSError, ValueError, TypeError, KeyError):
                pass
            self.check_switch_off(ran or 0)
            log(f"attaching to existing session {self.session}")
            if ran is None:
                log("no record of when this session started; its whole-run limit starts now")
            self.set_deadline(total - (ran or 0))
            self.started = True
            return
        extra = ["--high-mem"] if self.args.high_mem else []
        gpu = [] if self.args.gpu == "none" else ["--gpu", self.args.gpu]
        new = self.colab("new", *gpu, *extra)
        if self.dry:
            self.started = True
            self.show(shlex.join(new))
            return
        self.before = self.sessions()
        if self.before is None:
            raise StageFailed("cannot tell whether a session is already running; none was started")
        if self.before:
            listed = "".join(
                f"\n  {endpoint} ({'opened elsewhere, such as a notebook tab' if name == '?' else name})"
                f": {self.stop_command(endpoint)}"
                for endpoint, name in self.before.items()
            )
            raise StageFailed(
                "this Colab account has open sessions, so none was started. Continue one of this "
                "runner with --attach, or close each first: in Colab under Runtime > Manage "
                "sessions, or with the command next to it. Closing loses whatever is not saved, so "
                "first make sure that no runner on another computer is working on one."
                f"{listed}"
            )
        self.check_switch_off()
        # A signal has to wait for `colab new`. Cut short, it could leave a session nobody knows.
        with self.hold_signals():
            self.set_deadline(total)
            self.started = True
            self.session_path.write_text(
                json.dumps({"name": self.session, "endpoint": None, "started": self.wall()}) + "\n"
            )
            self.call(new, NEW_LIMIT)
            self.created = True
            live = self.sessions() or {}
            self.endpoint = {name: endpoint for endpoint, name in live.items()}.get(self.session)
            saved = json.loads(self.session_path.read_text())
            self.session_path.write_text(json.dumps(saved | {"endpoint": self.endpoint}) + "\n")
        self.unnamed = self.nameless(live)
        if self.unnamed:
            raise StageFailed(
                f"`colab new` reported success, but the list shows no {self.session}, only a new "
                "session without a name. It is not stopped automatically, because it could be a "
                "notebook tab"
            )

    def nameless(self, live):
        """New sessions without a name, while the one of this run was never listed by its name. One
        may be ours, or a notebook tab opened meanwhile."""
        if not self.created or self.args.attach or self.endpoint:
            return []
        return [e for e, name in live.items() if name == "?" and e not in self.before]

    def ours(self, live):
        """Endpoints in ``live`` that belong to this run."""
        return [
            endpoint
            for endpoint, name in live.items()
            if name == self.session
            or endpoint == self.endpoint
            # `colab new` failed, but Google may have opened the session. It then has no name.
            or (not self.created and name == "?" and endpoint not in self.before)
        ]

    def start_heartbeat(self):
        argv = self.colab("exec", "--timeout", str(self.args.heartbeat_timeout))
        if self.dry:
            self.show(
                f"every {self.args.heartbeat_s:g}s in background: "
                f"echo \"print('rift-heartbeat')\" | {shlex.join(argv)}"
            )
            return
        self.heartbeat = Heartbeat(
            argv, self.args.heartbeat_s, self.args.heartbeat_timeout,
            overdue=lambda: self.clock() > self.step_ends,
        )
        self.heartbeat.start()

    @staticmethod
    def transfer_limit(size):
        return TRANSFER_START + size / TRANSFER_RATE

    def check_disk(self, need, purpose):
        free = shutil.disk_usage(self.out).free
        if free < need:
            raise StageFailed(
                f"{purpose} needs {need / 1e9:.1f} GB free in {self.out}, but only "
                f"{free / 1e9:.1f} GB are"
            )

    def upload_bundle(self):
        bundle = self.args.bundle
        if bundle is None:
            log("no --bundle given; the remote root must be populated already")
            return
        entries = sorted(p.name for p in bundle.iterdir())
        size = sum(p.stat().st_size for p in bundle.rglob("*") if p.is_file())
        consumer = self.ssh(f"mkdir -p {shlex.quote(self.root)} && " + self.in_root("tar -xf -"))
        self.pipe(["tar", "-C", str(bundle), "-cf", "-", "--", *entries], consumer, self.transfer_limit(size))
        if self.plan.get("requires"):
            self.check_vm()  # Covers every file, so the large ones too.
            line = self.ssh(self.in_root("cat lake/bundle.json"))
            text = self.call(line, COMMAND_LIMIT, capture=True).stdout
            found = {} if self.dry else json.loads(text)["files"]
        else:
            line = vm_python([sha256, bundled_files], f"bundled_files(Path('.'), {entries!r})")
            self.show("compare the bundled files on the VM with the digests")
            if self.dry:
                return
            line = self.ssh(self.in_root(line))
            found = json.loads(self.call(line, DIGEST_LIMIT, capture=True, quiet=True).stdout)
        if self.dry:
            return
        # The digests were read before the session. They must describe what the stages will read.
        outputs = [o for s in self.plan["stages"] for o in s["outputs"]]
        inputs = {n: d for n, d in self.inputs.items() if "__pycache__" not in Path(n).parts}
        other = [
            n
            for n in sorted(found.keys() | inputs.keys())
            if found.get(n) != inputs.get(n)
            and not (n not in inputs and any(Path(n).is_relative_to(o) for o in outputs))
        ]
        refuse(
            "the bundle changed after it was read, or the VM holds files of another one",
            other,
            ". Use a new session",
        )
        log(f"verified {len(inputs)} bundled files remotely")

    def install(self):
        if self.installed:
            return
        self.call(self.ssh(f"mkdir -p {shlex.quote(self.root)}"), COMMAND_LIMIT)
        for line in self.plan.get("install", []):
            self.call(self.ssh(self.in_root(line)), SETUP_LIMIT, what="an install line")
        self.installed = True

    def setup(self):
        self.install()
        for line in self.plan.get("setup", []):
            self.call(self.ssh(self.in_root(line)), SETUP_LIMIT, what="a setup line")

    def tarball(self, stage):
        return self.out / f"{stage['name']}.tar.gz"

    def digest_path(self, stage):
        return self.out / f"{stage['name']}.tar.gz.sha256"

    def downloaded(self, stage):
        """Whether --out holds a verified copy. A digest that is missing, empty or unreadable means
        no; it never raises."""
        path = self.tarball(stage)
        try:
            state = path.stat()
            state = (state.st_ino, state.st_size, state.st_mtime_ns)
            if state not in self.hashed:
                self.hashed[state] = sha256(path)
            if self.hashed[state] == self.digest_path(stage).read_text().split()[0]:
                return True
        except FileNotFoundError:
            return False
        except (OSError, ValueError, IndexError):
            pass
        log(f"{path.name} fails its digest; it does not count as downloaded")
        return False

    def remote_files(self, stage):
        line = vm_python([sha256, output_files], f"output_files(Path('.'), {stage['outputs']!r})")
        self.show(f"compare the files of {stage['name']} on the VM with its record")
        if self.dry:
            return None
        result = self.call(self.ssh(self.in_root(line)), DIGEST_LIMIT, capture=True, quiet=True)
        return json.loads(result.stdout)

    def restore(self, stage):
        """Make the VM hold exactly the saved files of a stage."""
        files = self.copy(stage)["files"]
        if self.remote_files(stage) == files:
            return
        line = self.in_root(f"rm -rf -- {shlex.join(stage['outputs'])} && tar -xzf -")
        path = self.tarball(stage)
        limit = self.transfer_limit(path.stat().st_size)
        self.call(self.ssh(line), limit, stdin=path, what=f"restoring {stage['name']}")
        if self.remote_files(stage) != files:
            raise StageFailed(f"the VM did not get the saved files of {stage['name']}")

    def states(self, names):
        """{name: ("exit", code), (RUNNING, seconds since its launch) or ABSENT} as the VM reports
        it now; None if it gave no full answer."""
        tests = []
        for name in names:
            exit_file, pid_file = (shlex.quote(f".runner/{name}.{x}") for x in ("exit", "pid"))
            start_file, run_file = (shlex.quote(f".runner/{name}.{x}") for x in ("start", "run"))
            tests.append(
                # Without a readable run ID, the time of the result has to do.
                f"R=\"$(stat -c %Y {exit_file} 2>/dev/null || echo 0) $(cat {run_file} 2>/dev/null)\"; "
                f"if [ -f {exit_file} ]; then echo EXIT $(cat {exit_file}) $R; "
                f'elif [ -f {pid_file} ] && kill -0 "$(cat {pid_file})" 2>/dev/null; '
                f"then echo RUNNING $(( $(date +%s) - $(cat {start_file} 2>/dev/null || date +%s) )) $R; "
                "else echo ABSENT; fi"
            )
        line = f"cd {shlex.quote(self.root)} 2>/dev/null || {{ echo NOTHING; exit 0; }}; "
        try:
            result = self.call(
                self.ssh(line + "; ".join(tests)), self.args.poll_timeout, check=False, capture=True
            )
        except LimitReached:
            self.check_whole_run()
            return None
        lines = [x.split() for x in result.stdout.splitlines()]
        if result.returncode == 0 and lines == [["NOTHING"]]:
            return dict.fromkeys(names, ABSENT)
        if result.returncode or len(lines) != len(names):
            return None
        found = {}
        for name, words in zip(names, lines):
            if words == ["ABSENT"]:
                found[name] = ABSENT
                self.on_vm.pop(name, None)
            elif len(words) >= 3 and words[0] in ("EXIT", "RUNNING") and words[1].lstrip("-").isdigit():
                found[name] = (words[0].lower(), int(words[1]))
                known = re.fullmatch(r"([0-9a-f]{64}) ([0-9a-f]{16})", " ".join(words[3:]))
                self.on_vm[name] = known.groups() if known else ("-", f"old-{words[2]}")
            else:
                return None
        self.trouble = None
        return found

    def ask(self, names, patience=PATIENCE):
        """`states`, asked again while the VM does not answer."""
        asked = self.clock()
        while True:
            found = self.states(names)
            if found is not None:
                return found
            self.check_silence(asked, patience)
            self.check_whole_run()
            self.nap(min(self.args.poll_s, asked + patience - self.clock()))

    def check_silence(self, since, patience=PATIENCE):
        silent = self.clock() - since
        log(f"no answer from the VM for {silent / MINUTE:.0f} minutes")
        if self.trouble is None:
            self.trouble = since
        if silent >= patience:
            raise StageFailed(f"lost contact: no answer for {silent / MINUTE:.0f} minutes")

    def launch(self, stage):
        """Start a stage exactly once, also when the answer of the VM gets lost."""
        name = stage["name"]
        runner_dir = ".runner"
        if not self.dry:
            self.in_use = True
            self.record(name, "launching")
        self.runs[name] = "RUN" if self.dry else os.urandom(8).hex()
        if not self.dry:  # An earlier result in --out stays until this one is complete.
            with open(self.out / "launched-runs", "a") as launches:
                launches.write(self.runs[name] + "\n")
        parts = {} if self.dry else self.key_parts(stage, self.runtime)
        files = vm_python([sha256, output_files], f"output_files(Path('.'), {stage['outputs']!r})")
        body = (
            f"{stage_script(self.plan, stage, self.root)}; code=$?; "
            f"[ $code = 0 ] && {files} > {runner_dir}/{name}.files; "
            f"echo $code > {runner_dir}/{name}.exit.tmp && "
            f"mv {runner_dir}/{name}.exit.tmp {runner_dir}/{name}.exit"
        )
        # First and separately: after this, whatever the VM reports comes from the launch below.
        old = " ".join(f"{runner_dir}/{name}.{x}" for x in ("exit", "pid", "once", "start"))
        old += f" {runner_dir}/{name}.files {runner_dir}/{name}.run {shlex.join(stage['outputs'])}"
        self.call(self.ssh(self.in_root(f"mkdir -p {runner_dir} && rm -rf {old}")), COMMAND_LIMIT)
        line = self.in_root(
            f"mkdir {runner_dir}/{name}.once && "  # Fails for a second launch.
            f"date +%s > {runner_dir}/{name}.start && "
            f"printf '%s\\n' {shlex.quote(json.dumps(parts))} > {runner_dir}/{name}.parts && "
            f"echo {key_of(parts)} {self.runs[name]} > {runner_dir}/{name}.run && "
            f"(setsid nohup bash -c {shlex.quote(body)} > {runner_dir}/{name}.log 2>&1 "
            f"< /dev/null & echo $! > {runner_dir}/{name}.pid)"
        )
        for _ in range(3):
            try:
                if self.call(self.ssh(line), COMMAND_LIMIT, check=False, retry=False).returncode == 0:
                    return
            except LimitReached:
                self.check_whole_run()
            log(f"{name}: the launch was not confirmed; asking the VM")
            if self.ask([name])[name] != ABSENT:
                return
            self.nap(min(5, self.args.poll_s))
        raise StageFailed(f"{name} could not be launched")

    def stage_limit(self, stage):
        return (self.args.stage_timeout_h or stage.get("limit_h", STAGE_LIMIT_H)) * HOUR

    def save_log(self, stage):
        """Copy a failed stage's whole log out before the session ends, and show its last lines."""
        path = self.out / f"{stage['name']}.log"
        saving, self.saving = self.saving, True
        try:
            self.stream_to_file(
                self.ssh(self.in_root(f"cat .runner/{stage['name']}.log")),
                path,
                LOG_LIMIT,
                "copying the log",
            )
            log(f"saved the whole log as {path}")
        except (StageFailed, OSError) as error:
            log(f"{path} is incomplete: {error}")
        finally:
            self.saving = saving
        if path.exists():
            with open(path, errors="replace") as lines:
                OUTPUT.write("".join(deque(lines, 60)))

    def wait(self, stage):
        name = stage["name"]
        limit = self.stage_limit(stage)
        began = answered = self.clock()
        ran = 0
        absent = 0
        while True:
            state = self.states([name])
            if state is None:
                self.check_silence(answered)
            else:
                answered = self.clock()
                kind, code = state[name]
                ours = self.runs.get(name)
                if kind != "absent" and ours and self.on_vm[name][1] != ours:
                    raise StageFailed(f"{name}: another runner replaced this run on the VM")
                if kind == "exit":
                    if code:
                        raise StageFailed(f"{name} exited {code}")
                    return
                ran = code if kind == RUNNING else ran
                absent = absent + 1 if kind == "absent" else 0
                if absent >= 2:
                    raise StageFailed(f"{name} stopped without an exit code (killed?)")
            self.check_whole_run()
            # The VM's own count also covers the time before a resumed runner attached.
            left = limit - max(self.clock() - began, ran)
            if left <= 0:
                raise LimitReached(f"{name} exceeded its limit of {limit / HOUR:g} hours")
            self.nap(min(self.args.poll_s, left, answered + PATIENCE - self.clock()))

    def save_finished(self, todo):
        """Save what an attached VM already finished. Returns the stages left to launch.

        This comes before every check, upload and setup line: none of them is needed to download
        a result. A stage still at work is awaited, also without --resume: a second copy would write
        into the same files."""
        if self.dry:
            self.show("download each stage the VM has finished; wait for one still running")
            return todo
        saving, self.saving = self.saving, True  # Also after the whole-run limit.
        try:
            states = self.ask([s["name"] for s in self.plan["stages"]])
        finally:
            self.saving = saving
        plan = self.plan["stages"]
        finished = [s for s in plan if states[s["name"]] == ("exit", 0) and not self.saved(s)]
        running = [s for s in plan if states[s["name"]][0] == RUNNING]
        for stage in finished:
            log(f"{stage['name']}: already finished on the VM; downloading")
            self.download(stage)
        for stage in running:
            log(f"{stage['name']}: already running on the VM; waiting")
            self.record(stage["name"], "running")
            self.finish_stage(stage)
        self.refuse_other_runs([s for s in plan if states[s["name"]] == ("exit", 0) or s in running])
        again = [s["name"] for s in finished if s in todo]
        if again and not self.args.resume:
            raise StageFailed(
                f"{', '.join(again)} was finished there and is saved now. Pass --resume to go on from "
                "it. To run it again on purpose, use a new session"
            )
        return [s for s in todo if s not in finished + running]

    def refuse_other_runs(self, finished):
        """--out and the VM hold different results of a stage. Which one is wanted is not ours to
        guess."""
        others = [s for s in finished if not self.of_run(s, self.on_vm[s["name"]][1])]
        if not others:
            return
        for stage in finished:  # So that `apart` holds all of them and can serve as --out.
            run = self.on_vm[stage["name"]][1]
            if stage not in others and not self.downloaded(self.version(stage, "apart", run)):
                self.place(self.of_run(stage, run)[0], self.version(stage, "apart", run))
        name, run = others[0]["name"], self.on_vm[others[0]["name"]][1]
        ours = self.copies(others[0])[0][1]["run"] or "unknown"
        path = self.tarball(self.version(others[0], "apart", run))
        raise StageFailed(
            f"the VM holds another result of {name} (run {run}) than {self.out} (run {ours}). Neither "
            f"was used. The one from the VM is saved as {path}. Go on in a new session, from the one "
            f"in {self.out} with --resume, or from the other with --resume --out {self.out}/apart"
        )

    def finish_stage(self, stage):
        try:
            self.wait(stage)
        except StageFailed:
            self.save_log(stage)
            raise
        self.download(stage)

    def run_stage(self, stage):
        name = stage["name"]
        self.check_whole_run()
        log(f"{name}: launching, limit {self.stage_limit(stage) / HOUR:g} hours")
        self.launch(stage)
        self.record(name, "running")
        if self.dry:
            self.show(
                f"every {self.args.poll_s:g}s until .runner/{name}.exit exists: "
                + shlex.join(self.ssh(f"cd {self.root} && cat .runner/{name}.exit"))
            )
            self.download(stage)
        else:
            self.finish_stage(stage)

    def fetch(self, stage, part):
        """One download attempt into ``part``."""
        outputs = shlex.join(stage["outputs"])
        exist = " && ".join(f"test -e {shlex.quote(o)}" for o in stage["outputs"])
        line = f"if {exist}; then du -sk -- {outputs}; else echo MISSING; fi"
        sizes = self.call(self.ssh(self.in_root(line)), COMMAND_LIMIT, capture=True).stdout
        if sizes.startswith("MISSING"):
            return [], []  # Trying again cannot help.
        size = 1024 * sum(int(x.split()[0]) for x in sizes.splitlines())
        if not self.dry:
            # The archive and its unpacked copy.
            self.check_disk(2 * size + FREE_MARGIN, f"downloading {stage['name']}")
        self.stream_to_file(
            self.ssh(self.in_root(f"tar -czf - -- {outputs}")), part, self.transfer_limit(size)
        )
        if self.dry:
            return None
        with tarfile.open(part, "r:gz") as archive:
            names = archive.getnames()
        base = f".runner/{stage['name']}"
        about = self.call(
            self.ssh(self.in_root(f"cat {base}.parts {base}.files 2>/dev/null; true")),
            COMMAND_LIMIT, capture=True, quiet=True,
        )
        return names, about.stdout.splitlines()

    def download(self, stage, window=PATIENCE):
        """Save a finished stage. The work is paid for, so a failure is retried for a while, even
        past the limit of the whole run."""
        name = stage["name"]
        part = self.out / f"{name}.tar.gz.part"
        first_failure, pause = None, 5
        saving, self.saving = self.saving, True
        try:
            while True:
                try:
                    fetched = self.fetch(stage, part)
                    break
                except (StageFailed, tarfile.TarError, zlib.error, EOFError, OSError, ValueError) as error:
                    part.unlink(missing_ok=True)
                    first_failure = first_failure or self.clock()
                    log(f"{stage['name']}: download failed: {error}")
                    if self.clock() - first_failure >= window or self.clock() >= self.run_ends():
                        if self.trouble is None:
                            self.trouble = first_failure
                        raise StageFailed(
                            f"{stage['name']} finished but could not be downloaded: {error}"
                        ) from error
                    self.nap(min(pause, first_failure + window - self.clock()))
                    pause = min(2 * pause, 2 * MINUTE)
        finally:
            self.saving = saving
        if self.dry:
            return
        names, about = fetched
        missing = [o for o in stage["outputs"] if str(Path(o)) not in names]
        if missing:
            self.empty.add(name)
            raise NothingWritten(f"{name} did not write {missing}")
        key, run = self.on_vm[name]
        ours = self.runs.get(name) == run or run in self.launches()
        target = stage
        if not ours and self.copies(stage):  # Keep both; `refuse_other_runs` explains it.
            target = self.version(stage, "apart", run)
        found = {"run": run, "key": None, "at": self.wall(), "sha256": sha256(part)}
        try:
            parts, files_there = map(json.loads, about)
        except ValueError:
            found["why"] = "nothing recorded what it was made from"
        else:
            files = self.archived_files(part)
            if not files:
                found["why"] = "it wrote no files"
            elif files_there != files:
                found["why"] = "its files changed after the stage had finished"
            elif key_of(parts) != key:
                found["why"] = "the record of what it was made from is damaged"
            else:
                found |= {"key": key, "parts": parts, "files": files}
                if self.runs.get(name) == run:  # Launched here, so these were its input files.
                    found["inputs"] = self.inputs
        self.keep(target)
        path = self.tarball(target)
        path.parent.mkdir(exist_ok=True)
        self.digest_path(target).unlink(missing_ok=True)  # Written last: only then it is a copy.
        os.replace(part, path)
        write_whole(self.copy_path(target), json.dumps(found) + "\n")
        write_whole(self.digest_path(target), f"{found['sha256']}  {path.name}\n")
        self.record(name, "downloaded")
        log(f"{name}: saved {path} ({path.stat().st_size} bytes)")
        if target is not stage:
            log(f"{name}: it is there because {self.out} holds a result of another run")
            return
        try:
            self.unpack(stage, path)
        except (OSError, tarfile.TarError) as error:  # The archive is what counts.
            log(f"{name}: could not unpack it into {self.out / 'extracted'}: {error}")
        if not found["key"] and self.runs.get(name) == run:
            raise StageFailed(f"{name} is saved, but later stages cannot use it: {found['why']}")

    @staticmethod
    def archived_files(path):
        """`output_files` of an archive."""
        found = {}
        with tarfile.open(path, "r:gz") as archive:
            for member in archive:
                stream = None if member.isdir() else archive.extractfile(member)
                if stream is not None:
                    data = file_digest(stream, "sha256").hexdigest()
                    found[str(Path(member.name))] = [stream.tell(), data]
        return found

    def unpack(self, stage, archive_path):
        """Replace the extracted outputs of a stage and return their digests."""
        fresh = self.out / ".unpack"
        shutil.rmtree(fresh, ignore_errors=True)
        try:
            with tarfile.open(archive_path, "r:gz") as archive:
                archive.extractall(fresh, filter="data")
            for output in stage["outputs"]:
                target = self.out / "extracted" / output
                if target.is_dir():
                    shutil.rmtree(target)
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(fresh / output, target)
        finally:
            shutil.rmtree(fresh, ignore_errors=True)
        return output_files(self.out / "extracted", stage["outputs"])

    def record(self, name, status):
        if self.dry:
            return
        try:
            state = dict(json.loads(self.state_path.read_text()))
        except (OSError, ValueError, TypeError):
            state = {}  # Only a note for the reader. Never stop a paid run over it.
        state[name] = {"status": status, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        try:
            self.state_path.write_text(json.dumps(state, indent=2) + "\n")
        except OSError as error:
            log(f"could not note that {name} is {status}: {error}")

    def results_at_risk(self):
        """Finished stages of the plan that exist only on the VM, as it reports them now. Raises if
        it does not answer. Nothing else decides whether a session may be stopped early."""
        states = self.ask([s["name"] for s in self.plan["stages"]], patience=0)
        return [
            s["name"]
            for s in self.plan["stages"]
            if states[s["name"]] == ("exit", 0) and not self.saved(s)
        ]

    def save_the_rest(self):
        """Before the session ends: save every result at risk, or run out of time.

        Every round asks the VM again. The rounds end 30 minutes after the trouble began, and each
        call in them ends at `save_deadline`."""
        self.saving = True
        since = self.clock() if self.trouble is None else self.trouble
        pause, risk = 5, None
        while True:
            try:
                self.check_whole_run()
                risk = [n for n in self.results_at_risk() if n not in self.empty]
                if not risk:
                    return
                log(f"not saved yet: {', '.join(risk)}")
                for stage in self.plan["stages"]:
                    if stage["name"] in list(risk):
                        self.check_whole_run()
                        try:
                            self.download(stage, window=0)
                        except NothingWritten as error:
                            log(str(error))
                        except StageFailed as error:
                            log(str(error))
                        else:
                            risk.remove(stage["name"])
                            pause = 0  # Look again at once.
            except Exception as error:  # Whatever it is, the session must still be stopped.
                log(f"could not check for unsaved results: {error}")
            if self.clock() >= min(since + PATIENCE, self.run_ends()):
                break
            self.nap(min(pause, since + PATIENCE - self.clock()))
            pause = min(2 * pause or 5, 2 * MINUTE)
        if risk == []:
            return
        lost = "unknown, the VM does not answer" if risk is None else ", ".join(risk)
        log(f"WARNING: out of time. Finished stages that are not saved and end with the session: {lost}")

    def stop_session(self):
        if self.stopped or not self.started:
            return
        self.stopped = True
        if self.dry:
            self.show(self.stop_command(self.session))
            return
        if self.unnamed:
            return  # Nothing ran on it, and no command reaches it by name. `left_open` reports it.
        # No error in here may skip the remaining attempts, whatever it is.
        try:
            if self.in_use:
                self.save_the_rest()
        except Exception as error:
            log(f"could not save the rest: {error!r}")
        self.stopping = True
        targets, accepted, absent = [self.session], False, 0
        for wait in STOP_WAITS:
            try:
                if wait:
                    self.nap(wait)
            except Exception as error:
                log(f"could not wait: {error!r}")
            for target in targets:
                try:
                    done = self.call(
                        [self.args.colab, "stop", "-s", target], CONTROL_LIMIT, check=False
                    )
                    accepted |= done.returncode == 0
                except Exception as error:
                    log(f"colab stop failed: {error!r}")
            try:
                live = self.sessions()
                if live is None:
                    continue
                targets = self.ours(live)
                unknown = self.nameless(live)
            except Exception as error:
                log(f"could not check the sessions: {error!r}")
                continue
            absent = 0 if targets else absent + 1
            # Colab accepted a stop only for a session it had. Without one, look again: a session
            # that `colab new` lost track of can appear late.
            if absent >= (1 if accepted else 4):
                if unknown:
                    self.stop_failed = True
                    log(
                        f"WARNING: the state of {self.session} is unknown. `colab new` reported "
                        "success, but the session never got its name. It MAY STILL BE RUNNING AND "
                        "BILLING without one, unless this is a notebook tab of yours: "
                        f"`{'; '.join(map(self.stop_command, unknown))}`. List the sessions with "
                        f"`{shlex.join([self.args.colab, 'sessions'])}`"
                    )
                    return
                log(f"session {self.session} stopped; it is no longer listed")
                return
        self.stop_failed = True
        targets = targets or [self.endpoint or self.session]
        log(
            f"WARNING: session {self.session} MAY STILL BE RUNNING AND BILLING. Run "
            f"`{shlex.join([self.args.colab, 'sessions'])}`, then "
            f"`{'; '.join(map(self.stop_command, targets))}`"
        )

    # Driver -------------------------------------------------------------------------------

    @contextmanager
    def one_at_a_time(self):
        """Two runners at once would replace or stop each other's session."""
        if self.dry:
            yield
            return
        path = Path.home() / ".cache/rift-colab-runner.lock"
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                self.other_runner = True
                which = f", probably {self.session}" if self.args.attach else ""
                raise StageFailed(
                    f"another runner on this machine is managing a session{which}. Leave it running, "
                    "or end it with Ctrl-C there; it then saves the finished stages first"
                ) from None
            yield

    def run(self):
        with self.one_at_a_time():
            return self._run()

    def _run(self):
        watched = [signal.SIGINT, signal.SIGTERM]
        if signal.getsignal(signal.SIGHUP) is not signal.SIG_IGN:  # Under nohup it stays ignored.
            watched.append(signal.SIGHUP)
        previous = {s: signal.signal(s, self.on_signal) for s in watched}
        try:
            try:
                return self.work()
            finally:
                self.closing = True
        finally:
            # `on_signal` raises only once, before `closing`. So this block always runs in full.
            try:
                if self.heartbeat is not None:
                    self.heartbeat.stop()
            finally:
                try:
                    self.stop_session()
                finally:
                    for s, h in previous.items():
                        signal.signal(s, h)

    def work(self):
        try:
            self.run_stages()
        except LimitReached:
            raise
        except StageFailed as error:
            if self.args.keep_session and self.created and self.started and not (
                self.dry or self.unnamed
            ):
                log(f"failed: {error}")
                self.hold()
            raise
        if self.args.keep_session and self.created and not self.dry:
            self.hold()
        return 0

    def hold(self):
        """--keep-session: stay with the session, so that its limit still applies."""
        ends = self.deadline
        if ends is None or not math.isfinite(ends):
            raise StageFailed(f"--keep-session: {self.session} has no limit, so it is not held")
        if self.in_use:
            self.save_the_rest()
            self.saving = False
        if not (self.args.attach or self.endpoint) and self.nameless(self.sessions() or {}):
            return  # Its state is unclear, so it is stopped now and reported, not held.
        left = max(0, ends - self.clock())
        log(
            f"--keep-session: {self.session} stays open and billing for up to {left / HOUR:.1f} more "
            "hours. End it earlier with Ctrl-C"
        )
        while self.clock() < ends:
            self.nap(min(self.args.poll_s, ends - self.clock()))
        log("--keep-session: the whole run reached its limit")

    def run_stages(self):
        if not self.dry:
            self.out.mkdir(parents=True, exist_ok=True)
            OUTPUT.open_copy(self.out / "runner.log")
        self.check_limit(self.args.total_limit_h * HOUR)
        resume, todo, reused = self.args.resume and not self.dry, list(self.stages), []
        if not self.args.attach:
            if not resume:  # With --resume perhaps no session is needed at all.
                self.check_switch_off()
            self.check_bundle()  # Before a session costs anything.
            self.read_inputs()
            if resume:
                reused = self.reusable()
                todo = [s for s in todo if s not in reused]
                if not todo:
                    for stage in reused:
                        self.settle(stage)
                    log("every requested stage is already saved")
                    return
            elif not self.dry:
                saved = [s["name"] for s in todo if self.copies(s)]
                if saved:
                    log(
                        f"WARNING: {', '.join(saved)}: already saved in {self.out}, and paid for again now, "
                        "because --resume was not given. The saved results are kept"
                    )
            if not self.dry:
                self.check_disk(self.args.min_free_gb * 1e9, "a run")
        self.start_session()
        self.start_heartbeat()
        if self.args.attach:
            todo = self.save_finished(todo)
            self.check_whole_run()
            self.check_bundle()
            if self.args.bundle is None and self.plan.get("requires"):
                self.check_vm()
            self.read_inputs()
            if resume:
                reused = self.reusable()
                todo = [s for s in self.stages if s not in reused]
            elif not self.dry:
                self.runs = self.runs_on_vm()
            if not todo:
                for stage in reused:
                    self.settle(stage)
                log("every requested stage is saved")
                return
        # Before the upload, which can take hours. Unless the setup after it installs packages too.
        if reused and not any("install" in line for line in self.plan.get("setup", [])):
            self.install()
            self.read_runtime()
            self.reusable()
        self.upload_bundle()
        self.setup()
        self.read_runtime()
        if reused:
            reused = self.reusable()
            todo = [s for s in self.stages if s not in reused]
        for stage in reused:
            log(f"{stage['name']}: using the saved result")
            self.settle(stage)
            self.restore(stage)
        for stage in todo:
            self.run_stage(stage)
        log("all stages complete")

    def runs_on_vm(self):
        """Without --resume, later stages read what the VM has. A result counts as a known run only
        if its files are still those that the stage wrote."""
        found = {}
        for stage in self.plan["stages"]:
            name = stage["name"]
            copy = self.of_run(stage, self.on_vm[name][1]) if name in self.on_vm else None
            if copy and copy[1]["key"] and self.remote_files(stage) == copy[1]["files"]:
                found[name] = copy[1]["run"]
        return found


def load_plan(path):
    plan = json.loads(json.dumps(DEFAULT_PLAN))
    if path:
        custom = json.loads(Path(path).read_text())
        if "stages" in custom:  # Its stages need not share the default plan's inputs.
            plan.pop("env"), plan.pop("requires"), plan.pop("install")
        plan.update(custom)
    names = [s["name"] for s in plan["stages"]]
    if len(names) != len(set(names)) or not all(s.get("outputs") for s in plan["stages"]):
        raise SystemExit("Each stage needs a unique name and at least one output")
    for stage in plan["stages"]:
        limit = stage.get("limit_h", STAGE_LIMIT_H)  # JSON also allows NaN and Infinity here.
        if type(limit) not in (int, float) or not (limit > 0 and math.isfinite(limit * HOUR)):
            raise SystemExit(f"Stage {stage['name']}: limit_h must be a positive number, not {limit!r}")
    for name in (o for s in plan["stages"] for o in s["outputs"]):
        # Old outputs are removed before a stage runs, so they must stay inside the remote root.
        if Path(name).is_absolute() or ".." in Path(name).parts or not Path(name).parts:
            raise SystemExit(f"Stage output {name!r} must be a path inside the remote root")
    return plan


def positive(text):
    value = float(text)
    if not (math.isfinite(value * HOUR) and value > 0):
        raise argparse.ArgumentTypeError("must be a positive number")
    return value


def seconds(most):
    """An option in seconds. Without an upper bound, one typing error could outlast the limits or
    leave the session without heartbeats."""

    def check(text):
        value = positive(text)
        if value > most:
            raise argparse.ArgumentTypeError(f"must be at most {most} seconds")
        return value

    return check


def parse(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--bundle", type=Path, help="local bundle directory to stream to the VM")
    p.add_argument("--out", type=Path, required=True, help="local directory for stage tarballs")
    p.add_argument(
        "--session", help="session name; default: a new one per run, or with --attach the last one"
    )
    p.add_argument("--gpu", default="A100", help='"none" for a CPU runtime')
    p.add_argument("--high-mem", action="store_true")
    p.add_argument("--attach", action="store_true", help="use an existing session")
    p.add_argument(
        "--keep-session",
        action="store_true",
        help="stay and hold the session, which keeps billing, until the limit of the whole run",
    )
    p.add_argument(
        "--resume",
        action="store_true",
        help="use saved stages; refused if their inputs, code or settings differ",
    )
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
    p.add_argument("--heartbeat-s", type=seconds(HOUR), default=600)
    p.add_argument("--heartbeat-timeout", type=seconds(10 * MINUTE), default=90)
    p.add_argument("--poll-s", type=seconds(HOUR), default=60)
    p.add_argument("--poll-timeout", type=seconds(10 * MINUTE), default=120)
    p.add_argument(
        "--stage-timeout-h", type=positive, help="limit for every stage, instead of its own limit"
    )
    p.add_argument(
        "--total-limit-h",
        type=positive,
        default=TOTAL_LIMIT_H,
        help="limit for the whole run from session start, at most 24; saving finished stages may pass it by an hour",
    )
    p.add_argument(
        "--ignore-switch-off",
        action="store_true",
        help="start although this machine will be switched off before the run has to end",
    )
    p.add_argument(
        "--min-free-gb",
        type=positive,
        default=10,
        help="free local disk needed before a session starts; every download checks its real size",
    )
    p.add_argument("--large-mb", type=positive, help="has no effect; every file is compared now")
    p.add_argument("--dry-run", action="store_true", help="print the command plan only")
    return p.parse_args(argv)


def main(argv=None):
    for number in range(3):  # A closed one would be given to the next file that is opened.
        try:
            os.fstat(number)
        except OSError:
            os.open(os.devnull, os.O_RDWR)
    args = parse(argv)
    return execute(Runner(args, load_plan(args.plan)))


def execute(runner):
    try:
        code = runner.run()
    except Interrupted as error:
        log(f"aborted: {runner.left_open()}{error}")
        code = 128 + error.signum
    except (StageFailed, subprocess.SubprocessError, OSError) as error:
        log(f"failed: {runner.left_open()}{error}")
        code = 1
    except Exception:  # A mistake in here must not hide that a session may still be open.
        log(f"failed: {runner.left_open()}{traceback.format_exc()}")
        code = 1
    finally:
        OUTPUT.close_copy()
    return 3 if runner.stop_failed or runner.left_open() else code


if __name__ == "__main__":
    sys.exit(main())
