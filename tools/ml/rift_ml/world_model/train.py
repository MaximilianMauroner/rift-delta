import gc
import logging
import math
import os
import queue
import tempfile
import threading
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path

import lightgbm as lgb
import numpy as np
import torch
from scipy.special import expit
from torch.nn import functional as F
from torch.nn.utils.rnn import pad_sequence

from rift_ml.contracts.metrics import ece, log_loss

from .features import (
    DERIVED_PLAYER,
    DERIVED_TEAM,
    FIELDS,
    FORM_COLUMNS_X,
    HISTORY,
    IDX_LEGENDARIES,
    IDX_TOTAL_GOLD,
    IDX_TURRET0,
    INDEX,
    NEXUS_LOST_COLUMNS_X,
    ROLE_COLUMNS,
    SHARES,
    STRUCTURE_COLUMNS_X,
    Game,
    assign_roles,
    drop_sources,
    fit_role_prior,
    mask_history,
    sample_mask,
    swap,
    tree_features,
)
from .model import AUX, World
from .runtime import Runtime, _ml_threads, calibrate, calibrate_pregame, fit_blend

log = logging.getLogger(__name__)

# From this many training games on, a GPU fit boosts the trees beside the Transformer.
OVERLAP_GAMES = 5_000

# Contiguous column blocks for compact GPU-resident packing (exact partition of FIELDS).
_N_FIELDS = len(FIELDS)
_ROLE_START, _ROLE_STOP = ROLE_COLUMNS.start, ROLE_COLUMNS.stop
_N_ROLES = _ROLE_STOP - _ROLE_START
_N_HISTORY = _N_FIELDS - HISTORY
_N_STATIC = _N_ROLES + _N_HISTORY
_N_PLAYER_STATS = IDX_TURRET0 - IDX_TOTAL_GOLD
_IDX_DERIVED_TEAM = INDEX[DERIVED_TEAM[0]]
_N_LEG_AND_DP = _IDX_DERIVED_TEAM - IDX_LEGENDARIES
_N_PLAYER_DYN = 2 + _N_PLAYER_STATS + _N_LEG_AND_DP
_N_TEAM_EXTRA = IDX_LEGENDARIES - IDX_TURRET0
_N_DERIVED_TEAM = HISTORY - _IDX_DERIVED_TEAM
_N_SIDE_DYN = _N_TEAM_EXTRA + _N_DERIVED_TEAM
_OFF_ROLE_IDX = INDEX["off_role"]
_SC_OFF_ROLE = _N_ROLES + (_OFF_ROLE_IDX - HISTORY)
_SC_SHARES = slice(_N_ROLES + (SHARES.start - HISTORY), _N_ROLES + (SHARES.stop - HISTORY))
_SC_FORM_SLICE = slice(_N_ROLES + (FORM_COLUMNS_X.start - HISTORY), _N_ROLES + (FORM_COLUMNS_X.stop - HISTORY))
_SD_STRUCT_SLICE = slice(STRUCTURE_COLUMNS_X.start - IDX_TURRET0, STRUCTURE_COLUMNS_X.stop - IDX_TURRET0)
_SD_NEXUS_OWN = _N_TEAM_EXTRA + (NEXUS_LOST_COLUMNS_X[0] - _IDX_DERIVED_TEAM)
_SD_NEXUS_ENEMY = _N_TEAM_EXTRA + (NEXUS_LOST_COLUMNS_X[1] - _IDX_DERIVED_TEAM)

assert _ROLE_START == 9 and IDX_TOTAL_GOLD == _ROLE_STOP
assert _IDX_DERIVED_TEAM == IDX_LEGENDARIES + 1 + len(DERIVED_PLAYER)
assert HISTORY == _IDX_DERIVED_TEAM + len(DERIVED_TEAM)
assert 1 + 6 + _N_STATIC + _N_PLAYER_DYN + _N_SIDE_DYN == _N_FIELDS


def split_indices(games, fraction):
    i = int(len(games) * fraction)
    cutoff = games[i].match["creation_ms"]
    train = np.array(
        [k for k in range(i) if games[k].match["end_ms"] < cutoff], dtype=np.int64
    )
    if not len(train):
        raise ValueError("No completed games before cutoff")
    return train, np.arange(i, len(games), dtype=np.int64)


def split(games, fraction):
    train_idx, tail_idx = split_indices(games, fraction)
    return [games[int(k)] for k in train_idx], [games[int(k)] for k in tail_idx]


def labels(games):
    return np.concatenate([np.full(len(g.x), g.y) for g in games])


def score(runtime, games, device=None):
    y = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    p = np.concatenate(
        [q[1:] for q in runtime.probability_many([g.x for g in games], device=device, derived=True)]
    )
    return {"log_loss": log_loss(y, p), "ece": ece(y, p), "frames": len(y)}


HORIZON = 5
AUX_WEIGHT = 0.1
SOURCE_DROPOUT = 0.1


def aux_targets(x):
    """Blue-minus-red team gold change over the next HORIZON frames, and minutes left in the game.

    Training targets only: they read later rows, so they never enter model inputs.
    """
    gold = x[:, :5, INDEX["total_gold"]].sum(1) - x[:, 5:, INDEX["total_gold"]].sum(1)
    n = len(x)
    ahead = np.minimum(np.arange(n) + HORIZON, n - 1)
    delta = np.where(np.arange(n) + HORIZON < n, gold[ahead] - gold, np.nan)
    remaining = (x[-1, 0, INDEX["minute"]] - x[:, 0, INDEX["minute"]]) / 30
    return np.stack([delta, remaining], -1).astype(np.float32)


def augment(game, rng):
    a = mask_history(game.x, sample_mask(rng))
    return drop_sources(a, rng.random() < SOURCE_DROPOUT, rng.random() < SOURCE_DROPOUT)


def _use_bf16(gpu):
    """Use BF16 only on Ampere+ (sm_80+) with native Tensor Cores; T4 (sm_75) emulates BF16 slowly."""
    return bool(
        gpu
        and torch.cuda.is_available()
        and torch.cuda.get_device_capability()[0] >= 8
        and torch.cuda.is_bf16_supported()
    )


def _mem_available_bytes():
    try:
        with open("/proc/meminfo", "r", encoding="ascii") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        return None
    return None


def _cgroup_headroom(root="/sys/fs/cgroup", membership="/proc/self/cgroup"):
    """Bytes this process may still use under its container limits, or None without a limit.

    Unused file pages count as free, as they do in MemAvailable.
    """
    try:
        entries = [line.split(":", 2) for line in Path(membership).read_text().splitlines()]
    except OSError:
        return None
    room = []
    for _, controllers, path in (e for e in entries if len(e) == 3):
        if controllers == "":
            top, names = Path(root), ("memory.max", "memory.current", "inactive_file")
        elif "memory" in controllers.split(","):
            top = Path(root) / "memory"
            names = ("memory.limit_in_bytes", "memory.usage_in_bytes", "total_inactive_file")
        else:
            continue
        # A parent's limit binds too. Inside a container the listed path may not exist: use the top.
        here = top / path.lstrip("/")
        for folder in (here, *here.parents):
            if not folder.is_relative_to(top):
                break
            try:
                limit = (folder / names[0]).read_text().strip()
                if limit == "max":
                    continue
                used = int((folder / names[1]).read_text())
                stat = dict(line.split() for line in (folder / "memory.stat").read_text().splitlines())
                room.append(max(0, int(limit) - used + int(stat.get(names[2], 0))))
            except (OSError, ValueError):
                continue
    return min(room, default=None)


def _memory_headroom():
    """What the machine and this process's container both still allow, or None if unknown."""
    host = _mem_available_bytes()
    limit = _cgroup_headroom()
    return host if host is None or limit is None else min(host, limit)


def _workspace(shape, dtype):
    """Keep large training arrays in RAM when ample MemAvailable exists, else disk memmap."""
    directory = os.getenv("RIFT_ML_MMAP_DIR")
    n_elems = math.prod(shape)
    if not directory or not n_elems:
        return np.empty(shape, dtype=dtype)
    nbytes = n_elems * np.dtype(dtype).itemsize
    avail = _mem_available_bytes()
    if avail is not None and avail > 3 * nbytes + (4 * 1024**3):
        return np.empty(shape, dtype=dtype)
    with tempfile.TemporaryFile(dir=directory) as stream:
        return np.memmap(stream, dtype=dtype, shape=shape, mode="w+")


class _RowWarmer:
    """Read file-backed rows into the page cache from background threads.

    Scoring faults cold pages one small readahead at a time. Reading the same byte range in large
    blocks beforehand changes no value, only when the disk is read.
    """

    BLOCK = 8 * 1024 * 1024

    def __init__(self, arrays, ranges, *, workers=4):
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._threads = []
        spans = []
        for arr in arrays:
            path = getattr(arr, "filename", None)
            if not isinstance(arr, np.memmap) or path is None or not len(arr):
                continue
            row = arr.nbytes // len(arr)
            spans += [(path, arr.offset + int(lo) * row, arr.offset + int(hi) * row) for lo, hi in ranges]
        total = sum(max(0, stop - start) for _, start, stop in spans)
        room = _memory_headroom()
        # Without room to keep the pages this would only read them twice.
        if not total or room is None or 2 * total > room:
            return
        self._blocks = (
            (path, k, min(self.BLOCK, stop - k))
            for path, start, stop in spans for k in range(start, stop, self.BLOCK)
        )
        # Each thread takes one block at a time and ends with the last one, so nothing queues up.
        # Daemons, because a stuck disk must not keep the process alive.
        self._threads = [
            threading.Thread(target=self._work, name=f"warm_{k}", daemon=True) for k in range(workers)
        ]
        for thread in self._threads:
            thread.start()

    def _work(self):
        while not self._stop.is_set():
            with self._lock:
                block = next(self._blocks, None)
            if block is None:
                return
            self._read(*block)

    def _read(self, path, offset, size):
        try:
            with open(path, "rb", buffering=0) as stream:
                os.preadv(stream.fileno(), [bytearray(size)], offset)
        except OSError as exc:
            # The mapped read that follows reports any real fault.
            log.debug("page warm-up skipped: %s", exc)
            self._stop.set()

    def join(self, timeout=None):
        """Wait until every block is read. False if that takes longer than `timeout` seconds."""
        end = None if timeout is None else time.monotonic() + timeout
        for thread in self._threads:
            thread.join(None if end is None else max(0.0, end - time.monotonic()))
        return not any(thread.is_alive() for thread in self._threads)

    def close(self):
        """Stop after the blocks being read right now. Safe to call more than once."""
        self._stop.set()
        if not self.join(timeout=10.0):
            log.warning("a page warm-up read is stuck; leaving it behind")
        self._threads = []


class _Cancelled(Exception):
    """Ends background work whose result is no longer wanted."""


class _Beside:
    """Run `work(self)` on a background thread next to the `with` body; either failure ends both.

    The work calls `tick()` regularly, which raises once the body has failed. The body calls
    `check()` regularly, which raises the work's error. Whichever side fails first is the error the
    caller sees. After a failure, a thread stuck in native code is left behind rather than waited
    for. A side that hangs without failing is not detected.
    """

    GRACE = 30.0

    def __init__(self, work):
        self._ready, self._done, self._stop = (threading.Event() for _ in range(3))
        self._error = self._value = None
        self._thread = threading.Thread(target=self._run, args=(work,), name="beside", daemon=True)

    def _run(self, work):
        try:
            self._value = work(self)
        except _Cancelled:
            pass
        except BaseException as exc:
            self._error = exc
            if self._stop.is_set():
                log.warning("background work also failed: %r", exc)
        finally:
            self._done.set()
            self._ready.set()

    def tick(self):
        if self._stop.is_set():
            raise _Cancelled

    def ready(self):
        """The work says that the body may start."""
        self.tick()
        self._ready.set()

    def check(self):
        if self._error is not None:
            raise self._error

    def wait_ready(self):
        self._ready.wait()
        self.check()

    def result(self):
        self._done.wait()
        self.check()
        return self._value

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, kind, exc, trace):
        first = self._error
        self._stop.set()
        if exc is None:
            return
        if not self._done.wait(self.GRACE):
            log.warning("background work did not stop within %.0f s; leaving it behind", self.GRACE)
        if first is not None and first is not exc and isinstance(exc, Exception):
            raise first from exc


class _ScoredLogits:
    """Transformer logits, usable only for the model, store, roles and ordered games they came from."""

    def __init__(self, store, model, indices, values):
        self.values = values
        self._store, self._roles = weakref.ref(store), store.roles_version
        self._model = model
        self._indices = np.array(indices, dtype=np.int64)

    def matches(self, store, model, indices):
        return (
            self._store() is store and self._model is model and self._roles == store.roles_version
            and np.array_equal(self._indices, indices)
        )


def _store_packed_ids(dest, values, kind):
    # Check before narrowing: NumPy can wrap oversized float IDs into negative indices.
    if not ((values >= 0) & (values <= np.iinfo(np.int16).max) & (values == np.trunc(values))).all():
        raise ValueError(f"packed {kind} ID must be an integer in 0..32767")
    dest[:] = values


class _PackedGames:
    """Compact length-sorted tensor store that deduplicates static and team-level columns.

    Packs ~146k games into ~6.7 GB (int16 IDs + fp16/bf16 continuous values) so the entire
    corpus stays resident in GPU VRAM (or pinned CPU RAM if VRAM is smaller), eliminating
    per-game Python loops, disk page faults, and PCIe bottlenecks.
    """

    # Counts role changes: roles are model inputs, so earlier scores stop being valid.
    roles_version = 0

    def __init__(self, games, device="cpu", *, include_targets=False, compact_fp16=False):
        gpu = device == "cuda" and torch.cuda.is_available()
        if gpu:
            cont_dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
        elif compact_fp16 and not _use_bf16(True):
            cont_dtype = torch.float16
        else:
            # Keep float32 on CPU when bfloat16 would be used on GPU so NumPy views stay zero-copy
            # aliased with torch tensors (preventing stale apply_roles updates and 1.5x RAM duplication).
            cont_dtype = torch.float32
        np_cont = np.float16 if cont_dtype == torch.float16 else np.float32

        n_games = len(games)
        lengths = np.fromiter((len(g.x) for g in games), dtype=np.int64, count=n_games)
        offsets = np.empty(n_games, dtype=np.int64)
        if n_games:
            offsets[0] = 0
            if n_games > 1:
                np.cumsum(lengths[:-1], out=offsets[1:])
        total_rows = int(offsets[-1] + lengths[-1]) if n_games else 0
        ys = np.fromiter((g.y for g in games), dtype=np.float32, count=n_games)

        champ = np.empty((n_games, 10), dtype=np.int16)
        static_cont = _workspace((n_games, 10, _N_STATIC), np_cont)
        # Half-precision CPU staging for GPU folds must retain the original
        # votes until each fold has recomputed its role prior and assignments.
        full_votes = (
            np.empty((n_games, 10, _N_ROLES), np.float32)
            if np_cont == np.float16 and device == "cpu" else None
        )
        items = _workspace((total_rows, 10, 6), np.int16)
        player_dyn = _workspace((total_rows, 10, _N_PLAYER_DYN), np_cont)
        side_dyn = _workspace((total_rows, 2, _N_SIDE_DYN), np_cont)
        aux = _workspace((total_rows, len(AUX)), np_cont) if include_targets else None

        p_stat_end = 2 + _N_PLAYER_STATS
        gold_idx = INDEX["total_gold"]
        min_idx = INDEX["minute"]
        chunk_games = 512 if os.getenv("RIFT_ML_MMAP_DIR") else 2048
        for g0 in range(0, n_games, chunk_games):
            g1 = min(n_games, g0 + chunk_games)
            sub = games[g0:g1]
            c_lens = lengths[g0:g1]
            c_offs = offsets[g0:g1]
            r0 = int(c_offs[0])
            r1 = int(c_offs[-1] + c_lens[-1])
            buf = np.concatenate([g.x for g in sub], axis=0)
            local_offs = c_offs - r0
            first = buf[local_offs]
            _store_packed_ids(champ[g0:g1], first[:, :, 2], "champion")
            static_cont[g0:g1, :, :_N_ROLES] = first[:, :, _ROLE_START:_ROLE_STOP]
            static_cont[g0:g1, :, _N_ROLES:] = first[:, :, HISTORY:]
            if full_votes is not None:
                full_votes[g0:g1] = first[:, :, SHARES]
            _store_packed_ids(items[r0:r1], buf[:, :, 3:9], "item")
            player_dyn[r0:r1, :, :2] = buf[:, :, :2]
            player_dyn[r0:r1, :, 2:p_stat_end] = buf[:, :, IDX_TOTAL_GOLD:IDX_TURRET0]
            player_dyn[r0:r1, :, p_stat_end:] = buf[:, :, IDX_LEGENDARIES:_IDX_DERIVED_TEAM]
            side_dyn[r0:r1, :, :_N_TEAM_EXTRA] = buf[:, (0, 5), IDX_TURRET0:IDX_LEGENDARIES]
            side_dyn[r0:r1, :, _N_TEAM_EXTRA:] = buf[:, (0, 5), _IDX_DERIVED_TEAM:HISTORY]
            if aux is not None:
                gold = buf[:, :5, gold_idx].sum(1) - buf[:, 5:, gold_idx].sum(1)
                mins = buf[:, 0, min_idx]
                local_ends = local_offs + c_lens
                row_ends = np.repeat(local_ends, c_lens)
                row_pos = np.arange(len(buf), dtype=np.int64)
                ahead = np.minimum(row_pos + HORIZON, row_ends - 1)
                delta = np.where(row_pos + HORIZON < row_ends, gold[ahead] - gold, np.nan)
                last_mins = np.repeat(mins[local_ends - 1], c_lens)
                remaining = (last_mins - mins) / 30.0
                aux[r0:r1, 0] = delta
                aux[r0:r1, 1] = remaining

        self._init_from_arrays(
            lengths, offsets, ys, champ, static_cont, items, player_dyn, side_dyn, aux,
            cont_dtype=cont_dtype, device=device,
        )

        if full_votes is not None:
            self.role_votes = full_votes

    @classmethod
    def from_packed_dir(cls, directory, games, lengths, offsets, *, device="cpu"):
        """Load directly from `rift-ml-encode --packed` output without reading/repacking `games_x.f32`."""
        from pathlib import Path

        root = Path(directory)
        n_games = len(games)
        total_rows = int(offsets[-1] + lengths[-1]) if n_games else 0
        ys = np.fromiter((g.y for g in games), dtype=np.float32, count=n_games)
        # Keep small per-game arrays in RAM (writable for apply_roles) and large row arrays read-only mmap.
        champ = np.fromfile(root / "packed_champ.i16", dtype="<i2").reshape(n_games, 10)
        static_cont = np.fromfile(root / "packed_static.f32", dtype="<f4").reshape(n_games, 10, _N_STATIC)
        if total_rows:
            items = np.memmap(root / "packed_items.i16", dtype="<i2", mode="r", shape=(total_rows, 10, 6))
            player_dyn = np.memmap(
                root / "packed_player_dyn.f32", dtype="<f4", mode="r", shape=(total_rows, 10, _N_PLAYER_DYN)
            )
            side_dyn = np.memmap(
                root / "packed_side_dyn.f32", dtype="<f4", mode="r", shape=(total_rows, 2, _N_SIDE_DYN)
            )
            aux = np.memmap(root / "packed_aux.f32", dtype="<f4", mode="r", shape=(total_rows, len(AUX)))
        else:
            items = np.empty((0, 10, 6), dtype=np.int16)
            player_dyn = np.empty((0, 10, _N_PLAYER_DYN), dtype=np.float32)
            side_dyn = np.empty((0, 2, _N_SIDE_DYN), dtype=np.float32)
            aux = np.empty((0, len(AUX)), dtype=np.float32)
        return cls._from_arrays(
            lengths, offsets, ys, champ, static_cont, items, player_dyn, side_dyn, aux,
            cont_dtype=torch.float32, device=device,
        )

    @classmethod
    def _from_arrays(
        cls, lengths, offsets, ys, champ, static_cont, items, player_dyn, side_dyn, aux,
        *, cont_dtype, device,
    ):
        obj = cls.__new__(cls)
        obj._init_from_arrays(
            lengths, offsets, ys, champ, static_cont, items, player_dyn, side_dyn, aux,
            cont_dtype=cont_dtype, device=device,
        )
        return obj

    def _init_from_arrays(
        self, lengths, offsets, ys, champ, static_cont, items, player_dyn, side_dyn, aux,
        *, cont_dtype, device,
    ):
        gpu = device == "cuda" and torch.cuda.is_available()
        n_games = len(lengths)
        total_rows = len(items)
        elem = 2 if cont_dtype in (torch.float16, torch.bfloat16) else 4
        est_bytes = (
            champ.nbytes
            + n_games * 10 * _N_STATIC * elem
            + items.nbytes
            + total_rows * 10 * _N_PLAYER_DYN * elem
            + total_rows * 2 * _N_SIDE_DYN * elem
            + (total_rows * len(AUX) * elem if aux is not None else 0)
        )
        on_gpu = False
        if gpu:
            free_vram, _ = torch.cuda.mem_get_info()
            on_gpu = est_bytes < int(0.72 * free_vram)

        self.device = "cuda" if on_gpu else "cpu"
        self.on_gpu = on_gpu
        self.cont_dtype = cont_dtype
        self.n_games = n_games
        self.lengths_np = lengths
        self.offsets_np = offsets
        self.ys_np = ys
        self.role_votes = None if on_gpu else static_cont[:, :, _SC_SHARES]
        if not on_gpu:
            # Keep zero-copy NumPy views on CPU master stores for fast slicing & tree extraction.
            self.champ_np = champ
            self.static_cont_np = static_cont
            self.items_np = items
            self.player_dyn_np = player_dyn
            self.side_dyn_np = side_dyn
            self.aux_np = aux
        else:
            self.champ_np = self.static_cont_np = self.items_np = None
            self.player_dyn_np = self.side_dyn_np = self.aux_np = None

        def _move(arr, dtype=None):
            t = torch.from_numpy(np.asarray(arr))
            if on_gpu:
                target_dt = dtype if dtype is not None else t.dtype
                if t.dtype != target_dt and t.numel() > 2_000_000:
                    dst = torch.empty(t.shape, dtype=target_dt, device="cuda")
                    row_bytes = max(1, (t[0].numel() if t.ndim >= 2 else 1) * t.element_size())
                    step = max(1, (128 * 1024 * 1024) // row_bytes)
                    for lo in range(0, t.shape[0], step):
                        hi = min(t.shape[0], lo + step)
                        dst[lo:hi].copy_(t[lo:hi].to("cuda"), non_blocking=False)
                    return dst
                t_gpu = t.to("cuda", non_blocking=False)
                return t_gpu.to(dtype) if (dtype is not None and t_gpu.dtype != dtype) else t_gpu
            if dtype is not None and t.dtype != dtype:
                t = t.to(dtype)
            return t.pin_memory() if gpu else t

        self.lengths = _move(lengths)
        self.offsets = _move(offsets)
        self.ys = _move(ys)
        self.champ = _move(champ)
        self.static_cont = _move(static_cont, cont_dtype)
        self.items = _move(items)
        self.player_dyn = _move(player_dyn, cont_dtype)
        self.side_dyn = _move(side_dyn, cont_dtype)
        self.aux = _move(aux, cont_dtype) if aux is not None else None
        max_len = int(lengths.max()) if len(lengths) else 1
        self._t_grid = torch.arange(max_len + 32, device=self.device)
        self._sides_idx = {}
        self._gpu_mirror = None
        log.info(
            "packed %d games (%d rows, %.2f GiB) on %s (%s)",
            n_games,
            total_rows,
            est_bytes / (1024**3),
            self.device,
            str(cont_dtype).removeprefix("torch."),
        )

    def apply_roles(self, games, prior, indices=None):
        """Vectorized float32 equivalent of `assign_roles` on one row per game."""
        if self.on_gpu or self.static_cont_np is None:
            raise RuntimeError("apply_roles requires a CPU _PackedGames store")
        self.roles_version += 1
        from .features import ASSIGNMENTS, ROLE_PRIOR_FORMAT, role_prior_counts

        idxs = range(self.n_games) if indices is None else indices
        if len(idxs) == 0:
            return
        idx_arr = np.asarray(idxs, dtype=np.int64)
        n = len(idx_arr)
        votes = self.role_votes[idx_arr].astype(np.float32, copy=True)
        scores = votes * np.float32(5.0) + np.float32(0.5)

        if "format" in prior:
            if prior["format"] != ROLE_PRIOR_FORMAT:
                raise ValueError("Unsupported role prior format")
            bucket_ms = int(prior["bucket_ms"])
            champ_prior = {
                int(c): (
                    np.asarray(entry["days"], dtype=np.int64),
                    np.asarray(entry["counts"], dtype=np.float64) + 0.5,
                )
                for c, entry in prior["champions"].items()
            }
            if champ_prior:
                champs = np.array([games[int(gi)].match["champions"] for gi in idx_arr], dtype=np.int64)
                days = np.array([int(games[int(gi)].match["creation_ms"]) // bucket_ms for gi in idx_arr], dtype=np.int64)
                # Group by champion ID so searchsorted runs vectorized per champion (~170 calls total).
                flat_c = champs.ravel()
                order = np.argsort(flat_c, kind="mergesort")
                sorted_c = flat_c[order]
                cuts = np.flatnonzero(sorted_c[1:] != sorted_c[:-1]) + 1
                starts = np.r_[0, cuts]
                stops = np.r_[cuts, len(sorted_c)]
                flat_scores = scores.reshape(-1, 5)
                for lo, hi in zip(starts, stops):
                    cid = int(sorted_c[lo])
                    entry = champ_prior.get(cid)
                    if entry is None:
                        continue
                    p_days, p_counts = entry
                    pos = order[lo:hi]
                    g_days = days[pos // 10]
                    j = np.searchsorted(p_days, g_days, side="left")
                    valid = j > 0
                    if valid.any():
                        vp = pos[valid]
                        # Match `scores[i] *= np.asarray(counts) + 0.5` in-place float32 semantics.
                        flat_scores[vp] = (flat_scores[vp] * p_counts[j[valid] - 1]).astype(np.float32)
        else:
            for k, gi in enumerate(idx_arr):
                m = games[int(gi)].match
                cm = m["creation_ms"]
                for i, c in enumerate(m["champions"]):
                    counts = role_prior_counts(prior, c, cm)
                    if counts is not None:
                        scores[k, i] *= np.asarray(counts) + 0.5

        eye5 = np.eye(5, dtype=np.float32)
        slots = np.arange(5)
        has_hist_col = _N_ROLES + (INDEX["has_history"] - HISTORY)
        # Process in chunks to keep temporary (B, 2, 120) arrays inside L2 cache.
        for lo in range(0, n, 4096):
            hi = min(n, lo + 4096)
            sub_idx = idx_arr[lo:hi]
            logp = np.log(scores[lo:hi].reshape(-1, 2, 5, 5))
            # (B, 2, 120, 5) -> sum over 5 -> (B, 2, 120) in float32
            best = ASSIGNMENTS[logp[:, :, slots, ASSIGNMENTS].sum(axis=-1).argmax(axis=-1)]
            assigned = eye5[best].reshape(-1, 10, 5)
            self.static_cont_np[sub_idx, :, :_N_ROLES] = assigned
            has_hist = self.static_cont_np[sub_idx, :, has_hist_col].astype(np.float32)
            shares = self.role_votes[sub_idx]
            off_role = has_hist * assigned.sum(-1) * (1.0 - (shares * assigned).sum(-1))
            self.static_cont_np[sub_idx, :, _SC_OFF_ROLE] = off_role
            if self.static_cont.data_ptr() != self.static_cont_np.ctypes.data:
                sub_t = torch.from_numpy(sub_idx)
                self.static_cont[sub_t] = torch.from_numpy(self.static_cont_np[sub_idx]).to(self.static_cont.dtype)

    def release_gpu(self):
        """Release any persistent GPU mirror tensors held by this CPU store."""
        if getattr(self, "_gpu_mirror", None) is not None:
            self._gpu_mirror.clear()
            self._gpu_mirror = None
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

    def _ensure_gpu_mirror(self):
        """Upload immutable packed row tensors once when they fit comfortably in VRAM (<65% free)."""
        if getattr(self, "_gpu_mirror", None) is not None:
            return self._gpu_mirror
        if self.on_gpu or self.items_np is None or not torch.cuda.is_available():
            return None
        total_rows = len(self.items_np)
        if total_rows == 0:
            return None
        cont_dtype = torch.bfloat16 if _use_bf16(True) else torch.float16
        elem = 2
        est_bytes = (
            self.champ_np.nbytes
            + self.lengths_np.nbytes
            + self.offsets_np.nbytes
            + self.ys_np.nbytes
            + self.items_np.nbytes
            + total_rows * 10 * _N_PLAYER_DYN * elem
            + total_rows * 2 * _N_SIDE_DYN * elem
            + (total_rows * len(AUX) * elem if self.aux_np is not None else 0)
            + total_rows * 2 * 4
        )
        free_vram, _ = torch.cuda.mem_get_info()
        if est_bytes >= int(0.65 * free_vram):
            return None

        times = torch.empty((total_rows, 2), dtype=torch.float32, device="cuda")

        def _upload_chunked(src_np, dst_dtype, times=None):
            dst = torch.empty(src_np.shape, dtype=dst_dtype, device="cuda")
            row_bytes = max(1, int(np.prod(src_np.shape[1:])) * src_np.dtype.itemsize)
            step = max(1, (128 * 1024 * 1024) // row_bytes)
            for lo in range(0, src_np.shape[0], step):
                hi = min(src_np.shape[0], lo + step)
                part = torch.from_numpy(np.asarray(src_np[lo:hi])).to("cuda")
                dst[lo:hi].copy_(part)
                if times is not None:
                    times[lo:hi].copy_(part[:, 0, :2])
            return dst

        max_len = int(self.lengths_np.max()) if len(self.lengths_np) else 1
        mirror = {
            "cont_dtype": cont_dtype,
            "lengths": torch.from_numpy(np.ascontiguousarray(self.lengths_np)).to("cuda"),
            "offsets": torch.from_numpy(np.ascontiguousarray(self.offsets_np)).to("cuda"),
            "ys": torch.from_numpy(np.ascontiguousarray(self.ys_np)).to("cuda"),
            "champ": torch.from_numpy(np.ascontiguousarray(self.champ_np)).to("cuda"),
            "items": _upload_chunked(self.items_np, torch.int16),
            "player_dyn": _upload_chunked(self.player_dyn_np, cont_dtype, times),
            "times": times,
            "side_dyn": _upload_chunked(self.side_dyn_np, cont_dtype),
            "aux": _upload_chunked(self.aux_np, cont_dtype) if self.aux_np is not None else None,
            "t_grid": torch.arange(max_len + 32, device="cuda"),
        }
        self._gpu_mirror = mirror
        log.info(
            "cached persistent GPU mirror: %d games (%d rows, %.2f GiB, %s)",
            self.n_games,
            total_rows,
            est_bytes / (1024**3),
            str(cont_dtype).removeprefix("torch."),
        )
        return mirror

    def warm(self, *groups):
        """Start reading the float32 rows of each index group in the background, in this order."""
        self.stop_warming()
        ranges = []
        for group in groups:
            idx = np.asarray([] if group is None else group, dtype=np.int64)
            if len(idx):
                ends = self.offsets_np[idx] + self.lengths_np[idx]
                ranges.append((int(self.offsets_np[idx].min()), int(ends.max())))
        self._warmer = _RowWarmer(
            [a for a in (self.player_dyn_np, self.side_dyn_np, self.items_np) if a is not None], ranges
        )

    def stop_warming(self):
        if getattr(self, "_warmer", None) is not None:
            self._warmer.close()
            self._warmer = None

    def _rows(self, idx):
        """Row numbers of every frame of `idx`, game by game."""
        lens = self.lengths_np[idx]
        ends = np.cumsum(lens)
        return np.repeat(self.offsets_np[idx] - (ends - lens), lens) + np.arange(
            int(ends[-1]) if len(ends) else 0, dtype=np.int64
        )

    def slice(self, indices, device="cpu", *, include_targets=True):
        """Snapshot per-game values and share immutable frame storage on CPU."""
        if self.on_gpu or self.items_np is None:
            raise RuntimeError("slice requires a CPU _PackedGames store")
        idx = np.asarray(indices, dtype=np.int64)
        sub_lens = self.lengths_np[idx]
        sub_ys = self.ys_np[idx]
        sub_champ = self.champ_np[idx]
        sub_static = self.static_cont_np[idx]
        if device == "cpu":
            # Purging games that overlap the cutoff leaves gaps. Both gather
            # paths use absolute offsets, even for nested or reordered slices.
            part = _PackedGames._from_arrays(
                sub_lens, self.offsets_np[idx], sub_ys, sub_champ, sub_static,
                self.items_np, self.player_dyn_np, self.side_dyn_np,
                self.aux_np if include_targets else None, cont_dtype=self.cont_dtype, device=device,
            )
            if self.static_cont_np.dtype == np.float16:
                part.role_votes = self.role_votes[idx]
            return part
        sub_offs = np.empty(len(idx), dtype=np.int64)
        if len(idx):
            sub_offs[0] = 0
            if len(idx) > 1:
                np.cumsum(sub_lens[:-1], out=sub_offs[1:])
        total_rows = int(sub_offs[-1] + sub_lens[-1]) if len(idx) else 0
        gpu = device == "cuda" and torch.cuda.is_available()
        if gpu and total_rows > 0:
            mirror = self._ensure_gpu_mirror()
            if mirror is not None:
                cont_dtype = mirror["cont_dtype"]
                idx_t = torch.from_numpy(np.ascontiguousarray(idx)).to("cuda")
                obj = _PackedGames.__new__(_PackedGames)
                obj.device = "cuda"
                obj.on_gpu = True
                obj.cont_dtype = cont_dtype
                obj.n_games = len(idx)
                obj.lengths_np = sub_lens
                obj.offsets_np = self.offsets_np[idx]
                obj.ys_np = sub_ys
                obj.role_votes = None
                obj.champ_np = obj.static_cont_np = obj.items_np = None
                obj.player_dyn_np = obj.side_dyn_np = obj.aux_np = None
                obj.lengths = mirror["lengths"][idx_t]
                obj.offsets = mirror["offsets"][idx_t]
                obj.ys = mirror["ys"][idx_t]
                obj.champ = mirror["champ"][idx_t]
                obj.static_cont = (
                    torch.from_numpy(np.ascontiguousarray(sub_static)).to("cuda").to(cont_dtype)
                )
                obj.items = mirror["items"]
                obj.player_dyn = mirror["player_dyn"]
                obj.side_dyn = mirror["side_dyn"]
                obj.aux = mirror["aux"] if include_targets else None
                obj._t_grid = mirror["t_grid"]
                obj._sides_idx = {}
                obj._gpu_mirror = None
                return obj
        cont_dtype = (
            torch.bfloat16
            if _use_bf16(gpu)
            else (torch.float16 if (gpu or self.cont_dtype == torch.float16) else torch.float32)
        )
        elem = 2 if cont_dtype in (torch.float16, torch.bfloat16) else 4
        est_bytes = (
            sub_champ.nbytes
            + len(idx) * 10 * _N_STATIC * elem
            + total_rows * 10 * 6 * 2
            + total_rows * 10 * _N_PLAYER_DYN * elem
            + total_rows * 2 * _N_SIDE_DYN * elem
            + (total_rows * len(AUX) * elem if (include_targets and self.aux_np is not None) else 0)
        )
        contiguous = len(idx) > 0 and np.all(self.offsets_np[idx] - sub_offs == self.offsets_np[idx[0]])
        if gpu and total_rows > 0:
            free_vram, _ = torch.cuda.mem_get_info()
            if est_bytes < int(0.75 * free_vram):
                # Stream row slices directly from CPU mmap into pre-allocated CUDA tensors
                # with GPU-side fp32->fp16/bf16 cast (zero 10 GB CPU gather & zero CPU cast stall).
                obj = _PackedGames.__new__(_PackedGames)
                obj.device = "cuda"
                obj.on_gpu = True
                obj.cont_dtype = cont_dtype
                obj.n_games = len(idx)
                obj.lengths_np = sub_lens
                obj.offsets_np = sub_offs
                obj.ys_np = sub_ys
                obj.role_votes = None
                obj.champ_np = obj.static_cont_np = obj.items_np = None
                obj.player_dyn_np = obj.side_dyn_np = obj.aux_np = None
                obj.lengths = torch.from_numpy(sub_lens).to("cuda")
                obj.offsets = torch.from_numpy(sub_offs).to("cuda")
                obj.ys = torch.from_numpy(sub_ys).to("cuda")
                obj.champ = torch.from_numpy(np.ascontiguousarray(sub_champ)).to("cuda")
                obj.static_cont = torch.from_numpy(np.ascontiguousarray(sub_static)).to("cuda").to(cont_dtype)
                obj.items = torch.empty((total_rows, 10, 6), dtype=torch.int16, device="cuda")
                obj.player_dyn = torch.empty((total_rows, 10, _N_PLAYER_DYN), dtype=cont_dtype, device="cuda")
                obj.side_dyn = torch.empty((total_rows, 2, _N_SIDE_DYN), dtype=cont_dtype, device="cuda")
                has_aux = include_targets and self.aux_np is not None
                obj.aux = torch.empty((total_rows, len(AUX)), dtype=cont_dtype, device="cuda") if has_aux else None

                def _stream_to_gpu(src_np, dst_gpu, runs):
                    row_bytes = max(1, int(np.prod(src_np.shape[1:])) * src_np.dtype.itemsize)
                    step = max(1, (128 * 1024 * 1024) // row_bytes)
                    dst_pos = 0
                    for r_start, r_len in runs:
                        for off in range(0, r_len, step):
                            cnt = min(step, r_len - off)
                            dst_gpu[dst_pos : dst_pos + cnt].copy_(
                                torch.from_numpy(np.asarray(src_np[r_start + off : r_start + off + cnt])).to("cuda")
                            )
                            dst_pos += cnt

                # Coalesce contiguous row runs (purged train_idx is >99% contiguous, avoiding random mmap fancy indexing).
                if contiguous:
                    runs = [(int(self.offsets_np[idx[0]]), total_rows)]
                else:
                    src_offs = self.offsets_np[idx]
                    runs = []
                    cur_s = int(src_offs[0])
                    cur_l = int(sub_lens[0])
                    for k in range(1, len(idx)):
                        o_k = int(src_offs[k])
                        l_k = int(sub_lens[k])
                        if o_k == cur_s + cur_l:
                            cur_l += l_k
                        else:
                            runs.append((cur_s, cur_l))
                            cur_s, cur_l = o_k, l_k
                    runs.append((cur_s, cur_l))
                _stream_to_gpu(self.items_np, obj.items, runs)
                _stream_to_gpu(self.player_dyn_np, obj.player_dyn, runs)
                _stream_to_gpu(self.side_dyn_np, obj.side_dyn, runs)
                if has_aux:
                    _stream_to_gpu(self.aux_np, obj.aux, runs)
                max_len = int(sub_lens.max()) if len(sub_lens) else 1
                obj._t_grid = torch.arange(max_len + 32, device="cuda")
                obj._sides_idx = {}
                log.info(
                    "packed %d games (%d rows, %.2f GiB) on cuda (%s)",
                    len(idx),
                    total_rows,
                    est_bytes / (1024**3),
                    str(cont_dtype).removeprefix("torch."),
                )
                return obj

        if contiguous:
            r0 = int(self.offsets_np[idx[0]])
            r1 = r0 + total_rows
            sub_items = self.items_np[r0:r1]
            sub_pd = self.player_dyn_np[r0:r1]
            sub_sd = self.side_dyn_np[r0:r1]
            sub_aux = self.aux_np[r0:r1] if (include_targets and self.aux_np is not None) else None
        else:
            row_idx = np.repeat(self.offsets_np[idx] - sub_offs, sub_lens) + np.arange(
                total_rows, dtype=np.int64
            )
            sub_items = self.items_np[row_idx]
            sub_pd = self.player_dyn_np[row_idx]
            sub_sd = self.side_dyn_np[row_idx]
            sub_aux = (
                self.aux_np[row_idx] if (include_targets and self.aux_np is not None) else None
            )
        return _PackedGames._from_arrays(
            sub_lens, sub_offs, sub_ys, sub_champ, sub_static, sub_items, sub_pd, sub_sd, sub_aux,
            cont_dtype=cont_dtype, device=device,
        )

    def reconstruct_game_x(self, gi, frame_sel=None):
        """Reconstruct `(T, 10, F)` float32 array for game `gi` directly from CPU RAM."""
        gi = int(gi)
        o = int(self.offsets_np[gi])
        n = int(self.lengths_np[gi])
        rows = (o + np.asarray(frame_sel, dtype=np.int64)) if frame_sel is not None else slice(o, o + n)
        t = len(frame_sel) if frame_sel is not None else n
        p_stat_end = 2 + _N_PLAYER_STATS
        x = np.empty((t, 10, _N_FIELDS), dtype=np.float32)
        pd = self.player_dyn_np[rows]
        sd = self.side_dyn_np[rows]
        sc = self.static_cont_np[gi]
        x[:, :, :2] = pd[:, :, :2]
        x[:, :, 2] = self.champ_np[gi][None, :]
        x[:, :, 3:9] = self.items_np[rows]
        x[:, :, _ROLE_START:_ROLE_STOP] = sc[None, :, :_N_ROLES]
        x[:, :, IDX_TOTAL_GOLD:IDX_TURRET0] = pd[:, :, 2:p_stat_end]
        x[:, :5, IDX_TURRET0:IDX_LEGENDARIES] = sd[:, 0:1, :_N_TEAM_EXTRA]
        x[:, 5:, IDX_TURRET0:IDX_LEGENDARIES] = sd[:, 1:2, :_N_TEAM_EXTRA]
        x[:, :, IDX_LEGENDARIES:_IDX_DERIVED_TEAM] = pd[:, :, p_stat_end:]
        x[:, :5, _IDX_DERIVED_TEAM:HISTORY] = sd[:, 0:1, _N_TEAM_EXTRA:]
        x[:, 5:, _IDX_DERIVED_TEAM:HISTORY] = sd[:, 1:2, _N_TEAM_EXTRA:]
        x[:, :, HISTORY:] = sc[None, :, _N_ROLES:]
        return x

    def reconstruct_rows_bulk(self, game_ids, row_ids):
        """Vectorized reconstruction of `(M, 10, _N_FIELDS)` float32 rows from CPU packed store."""
        game_ids = np.asarray(game_ids, dtype=np.int64)
        row_ids = np.asarray(row_ids, dtype=np.int64)
        m = len(row_ids)
        p_stat_end = 2 + _N_PLAYER_STATS
        x = np.empty((m, 10, _N_FIELDS), dtype=np.float32)
        pd = self.player_dyn_np[row_ids]
        sd = self.side_dyn_np[row_ids]
        sc = self.static_cont_np[game_ids]
        x[:, :, :2] = pd[:, :, :2]
        x[:, :, 2] = self.champ_np[game_ids]
        x[:, :, 3:9] = self.items_np[row_ids]
        x[:, :, _ROLE_START:_ROLE_STOP] = sc[:, :, :_N_ROLES]
        x[:, :, IDX_TOTAL_GOLD:IDX_TURRET0] = pd[:, :, 2:p_stat_end]
        x[:, :5, IDX_TURRET0:IDX_LEGENDARIES] = sd[:, 0:1, :_N_TEAM_EXTRA]
        x[:, 5:, IDX_TURRET0:IDX_LEGENDARIES] = sd[:, 1:2, :_N_TEAM_EXTRA]
        x[:, :, IDX_LEGENDARIES:_IDX_DERIVED_TEAM] = pd[:, :, p_stat_end:]
        x[:, :5, _IDX_DERIVED_TEAM:HISTORY] = sd[:, 0:1, _N_TEAM_EXTRA:]
        x[:, 5:, _IDX_DERIVED_TEAM:HISTORY] = sd[:, 1:2, _N_TEAM_EXTRA:]
        x[:, :, HISTORY:] = sc[:, :, _N_ROLES:]
        return x

    def _score_batches(self, idx, batch):
        """Positions of `idx`, sorted by length inside sequential windows to keep reads local."""
        win = max(batch * 8, 4096)
        lens = self.lengths_np[idx]
        order = np.concatenate([
            np.argsort(lens[w : w + win], kind="stable") + w for w in range(0, len(idx), win)
        ])
        return [order[k : k + batch] for k in range(0, len(order), batch)]

    def _gather_scoring(self, gids, target, pad_multiple, max_t):
        """Model inputs for scoring, from GPU rows when the store has them there.

        Those rows went through the cast autocast applies before each projection, so widening them
        again loses nothing. Handing them over in half precision would: the projections then skip
        that cast and its copy, and round differently. The time encoding reads its two columns in
        full precision, so they are kept apart. Roles belong to the current fit and always come from
        this store, never from the shared rows.
        """
        mirror = self._gpu_mirror if target.type == "cuda" else None
        if mirror is None or self.cont_dtype != torch.float32:
            return self.gather_packed(gids, str(target), pad_multiple=pad_multiple, max_t=max_t)[0]
        pad_t = (max_t + pad_multiple - 1) // pad_multiple * pad_multiple
        lens, offs = self.lengths_np[gids], self.offsets_np[gids]
        rows = np.minimum(offs[:, None] + np.arange(pad_t), (offs + lens - 1)[:, None])
        row_t = torch.from_numpy(rows).to(target)
        player = mirror["player_dyn"][row_t].float()
        player[..., :2] = mirror["times"][row_t].unsqueeze(2)
        return (
            torch.from_numpy(self.champ_np[gids]).to(target),
            torch.from_numpy(self.static_cont_np[gids]).to(target),
            mirror["items"][row_t], player, mirror["side_dyn"][row_t].float(),
        )

    @torch.no_grad()
    def neural_neutral_packed(self, indices, model, *, device=None, batch=None, check=None):
        """Side-neutral Transformer logits of every frame of `indices`, game by game (float32).

        `check` runs before every batch and may raise to stop early."""
        idx = np.asarray(indices, dtype=np.int64)
        origin = next(model.parameters()).device
        target = torch.device(device) if device is not None else origin
        if origin != target:
            model.to(target)
        model.eval()
        use_cuda = target.type == "cuda" and torch.cuda.is_available()
        amp_dtype = torch.bfloat16 if _use_bf16(use_cuda) else torch.float16
        batch = batch or (512 if use_cuda else 64)
        lens = self.lengths_np[idx]
        ends = np.cumsum(lens)
        out = np.empty(int(ends[-1]) if len(ends) else 0, dtype=np.float32)
        try:
            for chunk in self._score_batches(idx, batch):
                if check is not None:
                    check()
                n = len(chunk)
                c, sc, it, pd, sd = self._gather_scoring(
                    idx[chunk], target, 8 if use_cuda else 1, int(lens[chunk[-1]])
                )
                # Blue and side-flipped views share one forward pass.
                both = (
                    torch.cat((c, torch.roll(c, 5, dims=-1)), dim=0),
                    torch.cat((sc, torch.roll(sc, 5, dims=-2)), dim=0),
                    torch.cat((it, torch.roll(it, 5, dims=-2)), dim=0),
                    torch.cat((pd, torch.roll(pd, 5, dims=-2)), dim=0),
                    torch.cat((sd, torch.flip(sd, dims=(-2,))), dim=0),
                )
                with torch.autocast("cuda", dtype=amp_dtype, enabled=use_cuda):
                    z = model.forward_packed(*both).float()[..., 0].cpu().numpy()
                z = (z[:n] - z[n:]) * 0.5
                valid = np.arange(z.shape[1]) < lens[chunk][:, None]
                rows = (ends[chunk] - lens[chunk])[:, None] + np.arange(z.shape[1])
                out[rows[valid]] = z[valid]
        finally:
            if origin != target:
                model.to(origin)
        return out

    @torch.no_grad()
    def tree_neutral_packed(self, indices, runtime, *, device=None):
        """Side-neutral LightGBM logits of every frame of `indices`, game by game (float64)."""
        idx = np.asarray(indices, dtype=np.int64)
        target = torch.device(device or "cpu")
        fast = (
            _get_fast_tree_eval(runtime, target)
            if target.type == "cuda" and torch.cuda.is_available() and self.cont_dtype == torch.float32
            else None
        )
        lens = self.lengths_np[idx]
        ends = np.cumsum(lens)
        out = np.empty(int(ends[-1]) if len(ends) else 0, dtype=np.float64)
        lo = 0
        while lo < len(idx):
            done = int(ends[lo] - lens[lo])
            hi = max(lo + 1, int(np.searchsorted(ends, done + (65_536 if fast else 16_384), side="right")))
            gids, n = idx[lo:hi], lens[lo:hi]
            rows = self._rows(gids)
            if fast is not None:
                # Only games stored back to back in this order can be read as one slice.
                offs = self.offsets_np[gids]
                span = (
                    slice(int(offs[0]), int(offs[0]) + len(rows))
                    if np.array_equal(offs[1:], offs[:-1] + n[:-1])
                    else rows
                )

                def up(a):
                    return torch.from_numpy(np.asarray(a[span])).to(target)

                game = torch.from_numpy(np.repeat(np.arange(len(gids)), n)).to(target)
                blue, red = fast.predict_rows_both(
                    game, torch.from_numpy(self.champ_np[gids]).to(target),
                    torch.from_numpy(self.static_cont_np[gids]).to(target),
                    up(self.items_np), up(self.player_dyn_np), up(self.side_dyn_np),
                )
            else:
                x = self.reconstruct_rows_bulk(np.repeat(gids, n), rows)
                pred = runtime.trees.predict(
                    tree_features(np.concatenate((x, swap(x)))), raw_score=True, num_threads=_ml_threads()
                )
                blue, red = pred[: len(x)], pred[len(x) :]
            out[done : done + len(rows)] = (blue - red) * 0.5
            lo = hi
        return out

    def neutral_columns_packed(self, indices, runtime, *, device=None, batch=None, neural=None):
        """Flat (neural, tree) side-neutral logits of `indices`.

        `neural` may hold `_ScoredLogits`; they are scored again unless they belong to exactly this
        model, store and list of games."""
        idx = np.asarray(indices, dtype=np.int64)
        if self.on_gpu or self.items_np is None or not isinstance(runtime.neural, torch.nn.Module):
            parts = self.predict_many(idx, runtime.neutral_parts_many, device=device, derived=True)
            return tuple(np.concatenate([p[k] for p in parts]) for k in range(2))
        device = device or next(runtime.neural.parameters()).device
        if neural is not None and neural.matches(self, runtime.neural, idx):
            logits = neural.values
        else:
            if neural is not None:
                log.warning("kept Transformer logits belong to other games or another fit; scoring again")
            logits = self.neural_neutral_packed(idx, runtime.neural, device=device, batch=batch)
        return logits, self.tree_neutral_packed(idx, runtime, device=device)

    def _per_game(self, idx, flat):
        return np.split(flat, np.cumsum(self.lengths_np[idx])[:-1])

    def neutral_parts_packed(self, indices, runtime, *, device=None, batch=None):
        """Per game (neural, tree) side-neutral logits without dense `(M, 10, F)` rows."""
        idx = np.asarray(indices, dtype=np.int64)
        if not len(idx):
            return []
        neural, tree = self.neutral_columns_packed(idx, runtime, device=device, batch=batch)
        return list(zip(self._per_game(idx, neural), self._per_game(idx, tree), strict=True))

    def _neutral_flat(self, idx, runtime, device, batch, neural=None):
        neural, tree = self.neutral_columns_packed(
            idx, runtime, device=device, batch=batch, neural=neural
        )
        return runtime.combine(neural, tree, in_game=self.time_column(idx, 1))

    def neutral_packed(self, indices, runtime, *, device=None, batch=None):
        idx = np.asarray(indices, dtype=np.int64)
        return self._per_game(idx, self._neutral_flat(idx, runtime, device, batch)) if len(idx) else []

    @torch.no_grad()
    def probability_packed_champ_only(self, indices, runtime, *, blue=True, device=None, batch=None):
        """Fast vectorized pregame champion-only probabilities (history & roles masked to zero)."""
        idx = np.asarray(indices, dtype=np.int64)
        if not len(idx):
            return np.empty(0, dtype=np.float64)
        if self.on_gpu or self.items_np is None or not isinstance(runtime.neural, torch.nn.Module):
            drafts = [self.reconstruct_game_x(int(i), [0]) for i in idx]
            probs = runtime.probability_many(
                [mask_history(x, np.zeros(10)) for x in drafts], device=device, derived=True
            )
            return np.array([float(p[0]) for p in probs], dtype=np.float64)

        target = torch.device(device) if device is not None else next(runtime.neural.parameters()).device
        orig_device = next(runtime.neural.parameters()).device
        if orig_device != target:
            runtime.neural.to(target)
        runtime.neural.eval()
        use_cuda = target.type == "cuda" and torch.cuda.is_available()
        amp_dtype = torch.bfloat16 if _use_bf16(use_cuda) else torch.float16
        if batch is None:
            batch = 2048 if use_cuda else 512
        threads = _ml_threads()

        n_games = len(idx)
        out = np.empty(n_games, dtype=np.float64)
        fast_trees = (
            _get_fast_tree_eval(runtime, target)
            if (use_cuda and self.cont_dtype == torch.float32)
            else None
        )
        try:
            for start in range(0, n_games, batch):
                gids = idx[start : start + batch]
                bsz = len(gids)
                row0 = self.offsets_np[gids]

                # Compact packed T=1 forward with static history/roles zeroed (exact mask_history(0)).
                c = torch.as_tensor(self.champ_np[gids], device=target)
                sc = torch.zeros((bsz, 10, _N_STATIC), dtype=self.cont_dtype, device=target)
                it = torch.as_tensor(self.items_np[row0], device=target).unsqueeze(1)
                pd = torch.as_tensor(self.player_dyn_np[row0], device=target).to(self.cont_dtype).unsqueeze(1)
                sd = torch.as_tensor(self.side_dyn_np[row0], device=target).to(self.cont_dtype).unsqueeze(1)

                c_both = torch.cat((c, torch.roll(c, 5, dims=-1)), dim=0)
                sc_both = torch.cat((sc, sc), dim=0)
                it_both = torch.cat((it, torch.roll(it, 5, dims=-2)), dim=0)
                pd_both = torch.cat((pd, torch.roll(pd, 5, dims=-2)), dim=0)
                sd_both = torch.cat((sd, torch.flip(sd, dims=(-2,))), dim=0)
                with torch.autocast("cuda", dtype=amp_dtype, enabled=use_cuda):
                    heads_both = runtime.neural.forward_packed(
                        c_both, sc_both, it_both, pd_both, sd_both
                    ).float()
                n_both = heads_both[:, 0, 0].cpu().numpy()
                n_neut = (n_both[:bsz] - n_both[bsz:]) * 0.5

                if fast_trees is not None:
                    vm1 = torch.ones((bsz, 1), dtype=torch.bool, device=target)
                    t_b, t_r = fast_trees.predict_packed_both(c, sc, it, pd, sd, vm1)
                    t_neut = (t_b - t_r) * 0.5
                else:
                    x_blue = self.reconstruct_rows_bulk(gids, row0)
                    x_blue[:, :, HISTORY:] = 0.0
                    x_blue[:, :, _ROLE_START:_ROLE_STOP] = 0.0
                    x_blue[:, :, _OFF_ROLE_IDX] = 0.0
                    x_both = np.concatenate((x_blue, swap(x_blue)), axis=0)
                    t_preds = runtime.trees.predict(tree_features(x_both), raw_score=True, num_threads=threads)
                    t_neut = (t_preds[:bsz] - t_preds[bsz:]) * 0.5

                mins = self.player_dyn_np[row0, 0, 0]
                in_game = self.player_dyn_np[row0, 0, 1]
                z = runtime.combine(n_neut, t_neut, in_game=in_game)
                out[start : start + bsz] = runtime._apply_calibrator(mins, in_game, z, blue=blue)
        finally:
            if orig_device != target:
                runtime.neural.to(orig_device)
        return out

    def probability_packed(self, indices, runtime, *, blue=True, device=None, batch=None, neural=None):
        idx = np.asarray(indices, dtype=np.int64)
        if not len(idx):
            return []
        z = self._neutral_flat(idx, runtime, device, batch, neural)
        return self._per_game(idx, runtime._apply_calibrator(
            self.time_column(idx, 0), self.time_column(idx, 1), z, blue=blue
        ))

    def predict_many(self, indices, predict, *, device=None, derived=True):
        """Reconstruct bounded batches in the runtime's stable length order.

        1024 is a multiple of both default inference batch sizes. Every
        forward pass therefore sees the original padding and match order.
        """
        idx = np.asarray(indices, dtype=np.int64)
        order = np.argsort(self.lengths_np[idx], kind="stable")
        result = [None] * len(idx)
        for start in range(0, len(order), 1024):
            chunk = order[start : start + 1024]
            xs = [self.reconstruct_game_x(i) for i in idx[chunk]]
            for pos, value in zip(chunk, predict(xs, device=device, derived=derived), strict=True):
                result[pos] = value
        return result

    def time_column(self, indices, column):
        return self.player_dyn_np[self._rows(np.asarray(indices, dtype=np.int64)), 0, column]

    def gather_batch(self, idx_np, target_device, *, pad_multiple=1, gen=None):
        """Reconstruct a `(B, T, 10, F)` float32 batch on `target_device`, optionally augmented."""
        lens_np = self.lengths_np[idx_np]
        max_t = int(lens_np.max())
        pad_t = ((max_t + pad_multiple - 1) // pad_multiple) * pad_multiple if pad_multiple > 1 else max_t
        idx = torch.as_tensor(idx_np, dtype=torch.long, device=self.device)
        lens = self.lengths[idx]
        offs = self.offsets[idx]
        if pad_t <= len(self._t_grid):
            t_grid = self._t_grid[:pad_t]
        else:
            t_grid = torch.arange(pad_t, device=self.device)
        valid_mask = t_grid.unsqueeze(0) < lens.unsqueeze(1)
        row_idx = torch.minimum(
            offs.unsqueeze(1) + t_grid.unsqueeze(0),
            (offs + lens - 1).unsqueeze(1),
        )

        nb = (not self.on_gpu) and (target_device == "cuda")
        c = self.champ[idx].to(target_device, non_blocking=nb)
        sc = self.static_cont[idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        it = self.items[row_idx].to(target_device, non_blocking=nb)
        pd = self.player_dyn[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        sd = self.side_dyn[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        y_g = self.ys[idx].to(target_device, non_blocking=nb)
        vm = valid_mask.to(target_device, non_blocking=nb)
        aux_b = (
            self.aux[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
            if self.aux is not None
            else None
        )

        bsz = len(idx_np)
        x = torch.empty((bsz, pad_t, 10, _N_FIELDS), dtype=torch.float32, device=target_device)
        p_stat_end = 2 + _N_PLAYER_STATS
        x[..., :2] = pd[..., :2]
        x[..., 2] = c.unsqueeze(1)
        x[..., 3:9] = it
        x[..., _ROLE_START:_ROLE_STOP] = sc[:, None, :, :_N_ROLES]
        x[..., IDX_TOTAL_GOLD:IDX_TURRET0] = pd[..., 2:p_stat_end]
        sd5 = sd.repeat_interleave(5, dim=2)
        x[..., IDX_TURRET0:IDX_LEGENDARIES] = sd5[..., :_N_TEAM_EXTRA]
        x[..., IDX_LEGENDARIES:_IDX_DERIVED_TEAM] = pd[..., p_stat_end:]
        x[..., _IDX_DERIVED_TEAM:HISTORY] = sd5[..., _N_TEAM_EXTRA:]
        x[..., HISTORY:] = sc[:, None, :, _N_ROLES:]

        if gen is not None:
            mode = torch.randint(0, 4, (bsz,), device=target_device, generator=gen)
            side_pick = torch.randint(0, 2, (bsz, 1), device=target_device, generator=gen)
            sides_idx = self._sides_idx.get(target_device)
            if sides_idx is None:
                sides_idx = (torch.arange(10, device=target_device) // 5).unsqueeze(0)
                self._sides_idx[target_device] = sides_idx
            known = torch.ones((bsz, 10), dtype=torch.bool, device=target_device)
            known = torch.where((mode == 0).unsqueeze(1), False, known)
            known = torch.where((mode == 1).unsqueeze(1), sides_idx == side_pick, known)
            rand_mask = torch.rand((bsz, 10), device=target_device, generator=gen) < 0.5
            known = torch.where((mode == 2).unsqueeze(1), rand_mask, known)
            x[..., HISTORY:] *= known[:, None, :, None]
            blue_all = known[:, :5].all(dim=1, keepdim=True).expand(bsz, 5)
            red_all = known[:, 5:].all(dim=1, keepdim=True).expand(bsz, 5)
            role_keep = torch.cat((blue_all, red_all), dim=1)[:, None, :, None]
            x[..., _ROLE_START:_ROLE_STOP] *= role_keep
            x[..., _OFF_ROLE_IDX : _OFF_ROLE_IDX + 1] *= role_keep

            keep_struct = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(x.dtype)
            keep_form = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(x.dtype)
            x[..., STRUCTURE_COLUMNS_X] *= keep_struct
            x[..., NEXUS_LOST_COLUMNS_X[0] : NEXUS_LOST_COLUMNS_X[0] + 1] *= keep_struct
            x[..., NEXUS_LOST_COLUMNS_X[1] : NEXUS_LOST_COLUMNS_X[1] + 1] *= keep_struct
            x[..., FORM_COLUMNS_X] *= keep_form

            flip = torch.rand((bsz,), device=target_device, generator=gen) < 0.5
            x = torch.where(flip[:, None, None, None], torch.roll(x, 5, dims=-2), x)
            y_g = torch.where(flip, 1.0 - y_g, y_g)
            if aux_b is not None:
                aux_b = aux_b.clone()
                aux_b[..., 0] = torch.where(flip[:, None], -aux_b[..., 0], aux_b[..., 0])

        y_seq = y_g.unsqueeze(1).expand(bsz, pad_t)
        return x, y_seq, aux_b, vm, lens_np

    def gather_packed(self, idx_np, target_device, *, pad_multiple=1, gen=None, idx_gpu=None, max_t=None):
        """Gather compact tensors directly for `World.forward_packed` with zero CPU-GPU syncs."""
        if max_t is None:
            lens_np = self.lengths_np[idx_np]
            max_t = int(lens_np.max())
        else:
            lens_np = None
        pad_t = ((max_t + pad_multiple - 1) // pad_multiple) * pad_multiple if pad_multiple > 1 else max_t
        idx = idx_gpu if idx_gpu is not None else torch.as_tensor(idx_np, dtype=torch.long, device=self.device)
        bsz = int(idx.shape[0])
        lens = self.lengths[idx]
        offs = self.offsets[idx]
        if pad_t <= len(self._t_grid):
            t_grid = self._t_grid[:pad_t]
        else:
            t_grid = torch.arange(pad_t, device=self.device)
        valid_mask = t_grid.unsqueeze(0) < lens.unsqueeze(1)
        row_idx = torch.minimum(
            offs.unsqueeze(1) + t_grid.unsqueeze(0),
            (offs + lens - 1).unsqueeze(1),
        )

        nb = (not self.on_gpu) and (target_device == "cuda")
        c = self.champ[idx].to(target_device, non_blocking=nb)
        sc = self.static_cont[idx].to(target_device, non_blocking=nb)
        it = self.items[row_idx].to(target_device, non_blocking=nb)
        pd = self.player_dyn[row_idx].to(target_device, non_blocking=nb)
        sd = self.side_dyn[row_idx].to(target_device, non_blocking=nb)
        y_g = self.ys[idx].to(target_device, non_blocking=nb)
        vm = valid_mask.to(target_device, non_blocking=nb)
        aux_b = (
            self.aux[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
            if self.aux is not None
            else None
        )

        if gen is not None:
            sc = sc.clone()
            sd = sd.clone()
            mode = torch.randint(0, 4, (bsz,), device=target_device, generator=gen)
            side_pick = torch.randint(0, 2, (bsz, 1), device=target_device, generator=gen)
            sides_idx = self._sides_idx.get(target_device)
            if sides_idx is None:
                sides_idx = (torch.arange(10, device=target_device) // 5).unsqueeze(0)
                self._sides_idx[target_device] = sides_idx
            known = torch.ones((bsz, 10), dtype=torch.bool, device=target_device)
            known = torch.where((mode == 0).unsqueeze(1), False, known)
            known = torch.where((mode == 1).unsqueeze(1), sides_idx == side_pick, known)
            rand_mask = torch.rand((bsz, 10), device=target_device, generator=gen) < 0.5
            known = torch.where((mode == 2).unsqueeze(1), rand_mask, known)
            sc[..., _N_ROLES:] *= known.unsqueeze(-1)
            blue_all = known[:, :5].all(dim=1, keepdim=True).expand(bsz, 5)
            red_all = known[:, 5:].all(dim=1, keepdim=True).expand(bsz, 5)
            role_keep = torch.cat((blue_all, red_all), dim=1).unsqueeze(-1)
            sc[..., :_N_ROLES] *= role_keep
            sc[..., _SC_OFF_ROLE : _SC_OFF_ROLE + 1] *= role_keep

            keep_struct = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(sd.dtype)
            keep_form = (
                torch.rand((bsz, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(sc.dtype)
            sd[..., _SD_STRUCT_SLICE] *= keep_struct
            sd[..., _SD_NEXUS_OWN : _SD_NEXUS_OWN + 1] *= keep_struct
            sd[..., _SD_NEXUS_ENEMY : _SD_NEXUS_ENEMY + 1] *= keep_struct
            sc[..., _SC_FORM_SLICE] *= keep_form

            flip = torch.rand((bsz,), device=target_device, generator=gen) < 0.5
            c = torch.where(flip[:, None], torch.roll(c, 5, dims=-1), c)
            sc = torch.where(flip[:, None, None], torch.roll(sc, 5, dims=-2), sc)
            it = torch.where(flip[:, None, None, None], torch.roll(it, 5, dims=-2), it)
            pd = torch.where(flip[:, None, None, None], torch.roll(pd, 5, dims=-2), pd)
            sd = torch.where(flip[:, None, None, None], torch.flip(sd, dims=(-2,)), sd)
            y_g = torch.where(flip, 1.0 - y_g, y_g)
            if aux_b is not None:
                aux_b = aux_b.clone()
                aux_b[..., 0] = torch.where(flip[:, None], -aux_b[..., 0], aux_b[..., 0])

        y_seq = y_g.unsqueeze(1).expand(bsz, pad_t)
        return (c, sc, it, pd, sd), y_seq, aux_b, vm, lens_np


class _PackedWorld(torch.nn.Module):
    """Thin nn.Module adapter so `torch.compile` compiles `World.forward_packed` cleanly."""

    def __init__(self, world):
        super().__init__()
        self.world = world

    def forward(self, c, sc, it, pd, sd):
        return self.world.forward_packed(c, sc, it, pd, sd)


class _FastTreeEval:
    """Exact GPU evaluator for shallow numeric LightGBM boosters directly from packed tensors."""

    def __init__(self, booster, device):
        dump = booster.dump_model()
        trees = dump.get("tree_info", [])
        expected_w = 10 * _N_FIELDS + _N_FIELDS - IDX_TOTAL_GOLD
        if not trees or booster.num_feature() != expected_w:
            raise ValueError("Unsupported booster for _FastTreeEval")

        used_set = set()

        def _collect(node):
            if "split_index" not in node:
                return 1, 0
            if node.get("decision_type", "<=") != "<=":
                raise ValueError("Non-numeric split")
            used_set.add(int(node["split_feature"]))
            ln, ld = _collect(node["left_child"])
            rn, rd = _collect(node["right_child"])
            return 1 + ln + rn, 1 + max(ld, rd)

        max_nodes = 1
        max_depth = 0
        for t in trees:
            n_nodes, depth = _collect(t["tree_structure"])
            max_nodes = max(max_nodes, n_nodes)
            max_depth = max(max_depth, depth)

        used_cols = sorted(used_set)
        col_to_u = {c: u for u, c in enumerate(used_cols)}
        n_trees = len(trees)
        feat_idx = np.zeros((n_trees, max_nodes), dtype=np.int64)
        thresh = np.zeros((n_trees, max_nodes), dtype=np.float64)
        left = np.zeros((n_trees, max_nodes), dtype=np.int64)
        right = np.zeros((n_trees, max_nodes), dtype=np.int64)
        nan_left = np.zeros((n_trees, max_nodes), dtype=bool)
        zero_missing = np.zeros_like(nan_left)
        leaf_val = np.zeros((n_trees, max_nodes), dtype=np.float64)

        for ti, t in enumerate(trees):
            cursor = [0]

            def _build(node):
                nid = cursor[0]
                cursor[0] += 1
                if "split_index" not in node:
                    left[ti, nid] = nid
                    right[ti, nid] = nid
                    leaf_val[ti, nid] = float(node["leaf_value"])
                    return nid
                feat_idx[ti, nid] = col_to_u[int(node["split_feature"])]
                thresh[ti, nid] = float(node["threshold"])
                # LightGBM substitutes zero for NaN on a split with no missing bin.
                missing = node["missing_type"]
                if missing not in ("None", "NaN", "Zero"):
                    raise ValueError(f"Unknown LightGBM missing type: {missing}")
                nan_left[ti, nid] = thresh[ti, nid] >= 0 if missing == "None" else node["default_left"]
                zero_missing[ti, nid] = missing == "Zero"
                left[ti, nid] = _build(node["left_child"])
                right[ti, nid] = _build(node["right_child"])
                return nid

            _build(t["tree_structure"])

        self.device = torch.device(device)
        self.n_trees = n_trees
        self.max_depth = max_depth
        self.n_used = len(used_cols)
        self.feat_idx = torch.as_tensor(feat_idx, dtype=torch.long, device=self.device)
        # Exact float32 floor threshold: for any float32 x, float64(x) <= t64 iff x <= floor_f32(t64).
        thr32 = thresh.astype(np.float32)
        too_hi = thr32.astype(np.float64) > thresh
        if too_hi.any():
            thr32 = np.where(too_hi, np.nextafter(thr32, np.float32(-np.inf)), thr32)
        self.thresh = torch.as_tensor(thr32, dtype=torch.float32, device=self.device)
        self.left = torch.as_tensor(left, dtype=torch.long, device=self.device)
        self.right = torch.as_tensor(right, dtype=torch.long, device=self.device)
        self.nan_left = torch.as_tensor(nan_left, device=self.device)
        # Ordinary C2 trees have no Zero splits. Keep those evaluations on the original fast path.
        self.zero_missing = torch.as_tensor(zero_missing, device=self.device) if zero_missing.any() else None
        self.leaf_val = torch.as_tensor(leaf_val, dtype=torch.float64, device=self.device)
        self.t_arange = torch.arange(n_trees, dtype=torch.long, device=self.device).unsqueeze(0)

        # Partition each used column into vectorized packed-tensor gather plans.
        pd_u, pd_pb, pd_pr, pd_k = [], [], [], []
        sd_u, sd_sb, sd_sr, sd_k = [], [], [], []
        sc_u, sc_pb, sc_pr, sc_k = [], [], [], []
        c_u, c_pb, c_pr = [], [], []
        it_u, it_pb, it_pr, it_s = [], [], [], []
        dpd_u, dpd_k = [], []
        dsd_u, dsd_k = [], []
        dsc_u, dsc_k = [], []

        p_stat_end = 2 + _N_PLAYER_STATS
        for u, col in enumerate(used_cols):
            if col < 10 * _N_FIELDS:
                p = col // _N_FIELDS
                f = col % _N_FIELDS
                pr = (p + 5) % 10
                sb = p // 5
                sr = 1 - sb
                if f < 2:
                    pd_u.append(u); pd_pb.append(p); pd_pr.append(pr); pd_k.append(f)
                elif f == 2:
                    c_u.append(u); c_pb.append(p); c_pr.append(pr)
                elif f < 9:
                    it_u.append(u); it_pb.append(p); it_pr.append(pr); it_s.append(f - 3)
                elif _ROLE_START <= f < _ROLE_STOP:
                    sc_u.append(u); sc_pb.append(p); sc_pr.append(pr); sc_k.append(f - _ROLE_START)
                elif IDX_TOTAL_GOLD <= f < IDX_TURRET0:
                    pd_u.append(u); pd_pb.append(p); pd_pr.append(pr); pd_k.append(2 + (f - IDX_TOTAL_GOLD))
                elif IDX_TURRET0 <= f < IDX_LEGENDARIES:
                    sd_u.append(u); sd_sb.append(sb); sd_sr.append(sr); sd_k.append(f - IDX_TURRET0)
                elif IDX_LEGENDARIES <= f < _IDX_DERIVED_TEAM:
                    pd_u.append(u); pd_pb.append(p); pd_pr.append(pr); pd_k.append(p_stat_end + (f - IDX_LEGENDARIES))
                elif _IDX_DERIVED_TEAM <= f < HISTORY:
                    sd_u.append(u); sd_sb.append(sb); sd_sr.append(sr); sd_k.append(_N_TEAM_EXTRA + (f - _IDX_DERIVED_TEAM))
                else:
                    sc_u.append(u); sc_pb.append(p); sc_pr.append(pr); sc_k.append(_N_ROLES + (f - HISTORY))
            else:
                f = IDX_TOTAL_GOLD + (col - 10 * _N_FIELDS)
                if IDX_TOTAL_GOLD <= f < IDX_TURRET0:
                    dpd_u.append(u); dpd_k.append(2 + (f - IDX_TOTAL_GOLD))
                elif IDX_TURRET0 <= f < IDX_LEGENDARIES:
                    dsd_u.append(u); dsd_k.append(f - IDX_TURRET0)
                elif IDX_LEGENDARIES <= f < _IDX_DERIVED_TEAM:
                    dpd_u.append(u); dpd_k.append(p_stat_end + (f - IDX_LEGENDARIES))
                elif _IDX_DERIVED_TEAM <= f < HISTORY:
                    dsd_u.append(u); dsd_k.append(_N_TEAM_EXTRA + (f - _IDX_DERIVED_TEAM))
                else:
                    dsc_u.append(u); dsc_k.append(_N_ROLES + (f - HISTORY))

        def _t(lst):
            return torch.as_tensor(lst, dtype=torch.long, device=self.device) if lst else None

        self.pd_plan = (_t(pd_u), _t(pd_pb), _t(pd_pr), _t(pd_k)) if pd_u else None
        self.sd_plan = (_t(sd_u), _t(sd_sb), _t(sd_sr), _t(sd_k)) if sd_u else None
        self.sc_plan = (_t(sc_u), _t(sc_pb), _t(sc_pr), _t(sc_k)) if sc_u else None
        self.c_plan = (_t(c_u), _t(c_pb), _t(c_pr)) if c_u else None
        self.it_plan = (_t(it_u), _t(it_pb), _t(it_pr), _t(it_s)) if it_u else None
        self.dpd_plan = (_t(dpd_u), _t(dpd_k)) if dpd_u else None
        self.dsd_plan = (_t(dsd_u), _t(dsd_k)) if dsd_u else None
        self.dsc_plan = (_t(dsc_u), _t(dsc_k)) if dsc_u else None

    @torch.no_grad()
    def predict_packed_both(self, c, sc, it, pd, sd, vm):
        """Return `(t_blue, t_red)` float64 NumPy arrays of length `vm.sum()`."""
        return self.predict_rows_both(vm.nonzero(as_tuple=False)[:, 0], c, sc, it[vm], pd[vm], sd[vm])

    @torch.no_grad()
    def predict_rows_both(self, g_idx, c, sc, it, pd, sd):
        """The same for flat rows. `g_idx` maps each row to its game in `c` and `sc`."""
        m = int(g_idx.shape[0])
        if self.n_used == 0:
            base = float(self.leaf_val[:, 0].sum().item())
            arr = np.full(m, base, dtype=np.float64)
            return arr, arr.copy()

        f_b = torch.empty((m, self.n_used), dtype=torch.float32, device=self.device)
        f_r = torch.empty((m, self.n_used), dtype=torch.float32, device=self.device)
        pd_m = pd.float() if (self.pd_plan or self.dpd_plan) else None
        sd_m = sd.float() if (self.sd_plan or self.dsd_plan) else None
        sc_m = sc[g_idx].float() if (self.sc_plan or self.dsc_plan) else None

        if self.pd_plan is not None:
            u, pb, pr, k = self.pd_plan
            f_b[:, u] = pd_m[:, pb, k]
            f_r[:, u] = pd_m[:, pr, k]
        if self.sd_plan is not None:
            u, sb, sr, k = self.sd_plan
            f_b[:, u] = sd_m[:, sb, k]
            f_r[:, u] = sd_m[:, sr, k]
        if self.sc_plan is not None:
            u, pb, pr, k = self.sc_plan
            f_b[:, u] = sc_m[:, pb, k]
            f_r[:, u] = sc_m[:, pr, k]
        if self.c_plan is not None:
            u, pb, pr = self.c_plan
            c_m = c[g_idx].float()
            f_b[:, u] = c_m[:, pb]
            f_r[:, u] = c_m[:, pr]
        if self.it_plan is not None:
            u, pb, pr, s = self.it_plan
            it_m = it.float()
            f_b[:, u] = it_m[:, pb, s]
            f_r[:, u] = it_m[:, pr, s]
        if self.dpd_plan is not None:
            u, k = self.dpd_plan
            sub = pd_m[:, :, k]
            b5 = (((sub[:, 0] + sub[:, 1]) + sub[:, 2]) + sub[:, 3]) + sub[:, 4]
            r5 = (((sub[:, 5] + sub[:, 6]) + sub[:, 7]) + sub[:, 8]) + sub[:, 9]
            diff = b5 - r5
            f_b[:, u] = diff
            f_r[:, u] = -diff
        if self.dsd_plan is not None:
            u, k = self.dsd_plan
            s0 = sd_m[:, 0, k]
            s1 = sd_m[:, 1, k]
            b5 = (((s0 + s0) + s0) + s0) + s0
            r5 = (((s1 + s1) + s1) + s1) + s1
            diff = b5 - r5
            f_b[:, u] = diff
            f_r[:, u] = -diff
        if self.dsc_plan is not None:
            u, k = self.dsc_plan
            sub = sc_m[:, :, k]
            b5 = (((sub[:, 0] + sub[:, 1]) + sub[:, 2]) + sub[:, 3]) + sub[:, 4]
            r5 = (((sub[:, 5] + sub[:, 6]) + sub[:, 7]) + sub[:, 8]) + sub[:, 9]
            diff = b5 - r5
            f_b[:, u] = diff
            f_r[:, u] = -diff

        f_both = torch.cat((f_b, f_r), dim=0)
        nodes = torch.zeros((2 * m, self.n_trees), dtype=torch.long, device=self.device)
        t_ar = self.t_arange
        for _ in range(self.max_depth):
            fi = self.feat_idx[t_ar, nodes]
            vals = f_both.gather(1, fi)
            thr = self.thresh[t_ar, nodes]
            missing = torch.isnan(vals)
            if self.zero_missing is not None:
                missing |= self.zero_missing[t_ar, nodes] & (vals.abs() <= 1e-35)
            go_l = torch.where(missing, self.nan_left[t_ar, nodes], vals <= thr)
            nodes = torch.where(go_l, self.left[t_ar, nodes], self.right[t_ar, nodes])
        preds = self.leaf_val[t_ar, nodes].sum(dim=1).cpu().numpy()
        return preds[:m], preds[m:]


def _get_fast_tree_eval(runtime, device):
    cache = getattr(runtime, "_fast_tree_cache", None)
    if cache is not None and cache[0] == str(device):
        return cache[1]
    try:
        ev = _FastTreeEval(runtime.trees, device)
    except Exception:
        ev = None
    runtime._fast_tree_cache = (str(device), ev)
    return ev


@torch.no_grad()
def outputs(model, xs, device, batch=32):
    """All heads for each sequence, batched with right padding (invisible to causal attention)."""
    model.eval()
    gpu = device == "cuda" and torch.cuda.is_available()
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    out = []
    for i in range(0, len(xs), batch):
        group = xs[i : i + batch]
        x = pad_sequence([torch.from_numpy(a) for a in group], batch_first=True).to(device)
        with torch.autocast(device, dtype=dtype, enabled=gpu):
            z = model(x).float().cpu().numpy()
        out.extend(z[j, : len(a)] for j, a in enumerate(group))
    return out


def _validation_packed(model, packed, device, batch=256):
    model.eval()
    gpu = device == "cuda" and torch.cuda.is_available()
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    order = np.argsort(packed.lengths_np, kind="mergesort")
    order_t = torch.from_numpy(order).to(packed.device)
    live_sum = torch.zeros((), dtype=torch.float64, device=device)
    live_cnt = torch.zeros((), dtype=torch.float64, device=device)
    pre_sum = torch.zeros((), dtype=torch.float64, device=device)
    pre_cnt = torch.zeros((), dtype=torch.float64, device=device)
    with torch.no_grad():
        for i in range(0, packed.n_games, batch):
            j = min(i + batch, packed.n_games)
            max_t = int(packed.lengths_np[order[j - 1]])
            inputs, y_seq, _, vm, _ = packed.gather_packed(
                None, device, pad_multiple=8 if gpu else 1, idx_gpu=order_t[i:j], max_t=max_t
            )
            with torch.autocast(device, dtype=dtype, enabled=gpu):
                z = model.forward_packed(*inputs)[..., 0].float()
            bce = F.binary_cross_entropy_with_logits(z, y_seq, reduction="none").double()
            pre_sum += bce[:, 0].sum()
            pre_cnt += bce.shape[0]
            if bce.shape[1] > 1:
                m = vm[:, 1:].double()
                live_sum += (bce[:, 1:] * m).sum()
                live_cnt += m.sum()
    return float(0.85 * (live_sum / live_cnt.clamp_min(1.0)) + 0.15 * (pre_sum / pre_cnt.clamp_min(1.0)))


def validation(model, games, device):
    z = outputs(model, [g.x for g in games], device, batch=256 if device == "cuda" else 32)
    y_live = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    p_live = expit(np.concatenate([a[1:, 0] for a in z]))
    y_pre = np.array([g.y for g in games], dtype=np.float64)
    p_pre = expit(np.array([a[0, 0] for a in z], dtype=np.float64))
    return 0.85 * log_loss(y_live, p_live) + 0.15 * log_loss(y_pre, p_pre)


def _length_bucket_batches(lengths_np, batch_size, rng):
    """Jittered length-sorted batching: keeps padding waste <6% while shuffling partners every epoch."""
    n = len(lengths_np)
    if n < 8 * batch_size:
        order = rng.permutation(n)
        return [order[i : i + batch_size] for i in range(0, n, batch_size)]
    noisy = lengths_np + rng.uniform(-4.0, 4.0, size=n)
    order = np.argsort(noisy, kind="mergesort")
    batches = [order[i : i + batch_size] for i in range(0, n, batch_size)]
    perm = rng.permutation(len(batches))
    return [batches[int(k)] for k in perm]


def train_neural(
    train, valid, data, rng, d, layers, epochs, batch_size, device, aux_weight=AUX_WEIGHT,
    *, packed_train=None, packed_valid=None, check=None,
):
    """Fit the Transformer. `check` runs before every step and may raise to stop early."""
    t0 = time.monotonic()
    gpu = device == "cuda" and torch.cuda.is_available()
    n_train = packed_train.n_games if packed_train is not None else len(train)
    n_fields = _N_FIELDS if packed_train is not None else train[0].x.shape[-1]
    eff_bs = batch_size
    if gpu and epochs == 1 and batch_size == 32:
        if n_train >= 45_000:
            eff_bs = 128
        elif n_train >= 25_000:
            eff_bs = 64
    model = World(data, n_fields, d, layers).to(device)
    ema = deepcopy(model).requires_grad_(False)
    base_lr = 0.0008 * min(3.5, max(eff_bs, 1) / 32.0)
    opt = torch.optim.AdamW(model.parameters(), lr=base_lr, fused=gpu)
    steps = epochs * ((n_train + eff_bs - 1) // eff_bs)
    lr = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps)
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    use_scaler = gpu and dtype == torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=use_scaler)

    owns_packed = packed_train is None
    if packed_train is None:
        packed_train = _PackedGames(train, device, include_targets=True)
    if packed_valid is None:
        packed_valid = _PackedGames(valid, device, include_targets=False)

    packed_model = _PackedWorld(model)
    train_fn = packed_model
    if gpu and os.getenv("RIFT_ML_COMPILE", "1") != "0" and hasattr(torch, "compile"):
        try:
            # Quantize T to multiples of 16 -> only 3-4 static compiled graphs (zero dynamic recompiles).
            train_fn = torch.compile(packed_model)
        except Exception as exc:
            log.warning("torch.compile unavailable (%s); continuing eager", exc)
            train_fn = packed_model

    gen = torch.Generator(device=device)
    gen.manual_seed(int(rng.integers(0, 2**31 - 1)))
    ema_params = list(ema.parameters())
    model_params = list(model.parameters())
    pad_mult = 16 if gpu else 1
    ema_stride = 4 if n_train >= 10_000 else 1
    ema_decay = 1.0 - (0.9**ema_stride)

    best = np.inf
    last = 0
    saved = None
    step = 0
    try:
        for epoch in range(epochs):
            ep_t0 = time.monotonic()
            model.train()
            batches = _length_bucket_batches(packed_train.lengths_np, eff_bs, rng)
            batch_sizes = [len(b) for b in batches]
            batch_max_ts = [int(packed_train.lengths_np[b].max()) for b in batches]
            flat_order = np.concatenate(batches)
            order_t = torch.from_numpy(flat_order).to(packed_train.device)
            use_prefetch = gpu and (not packed_train.on_gpu) and len(batch_sizes) >= 4
            if use_prefetch:
                q = queue.Queue(maxsize=2)
                stop_ev = threading.Event()
                err_box = [None]

                def _prefetch_worker():
                    try:
                        cur = 0
                        for bsz_i, max_t_i in zip(batch_sizes, batch_max_ts, strict=True):
                            if stop_ev.is_set():
                                break
                            item = packed_train.gather_packed(
                                None,
                                device,
                                pad_multiple=pad_mult,
                                gen=None,
                                idx_gpu=order_t[cur : cur + bsz_i],
                                max_t=max_t_i,
                            )
                            cur += bsz_i
                            q.put(item)
                    except BaseException as exc:
                        err_box[0] = exc
                    finally:
                        q.put(None)

                worker = threading.Thread(target=_prefetch_worker, daemon=True)
                worker.start()
                try:
                    while True:
                        item = q.get()
                        if item is None:
                            if err_box[0] is not None:
                                raise err_box[0]
                            break
                        if check is not None:
                            check()
                        step += 1
                        (c, sc, it, pd, sd), y, aux, valid_rows, _ = item
                        # Apply stochastic augmentation on main CUDA stream for exact determinism.
                        bsz = int(c.shape[0])
                        sc = sc.clone()
                        sd = sd.clone()
                        mode = torch.randint(0, 4, (bsz,), device=device, generator=gen)
                        side_pick = torch.randint(0, 2, (bsz, 1), device=device, generator=gen)
                        sides_idx = packed_train._sides_idx.get(device)
                        if sides_idx is None:
                            sides_idx = (torch.arange(10, device=device) // 5).unsqueeze(0)
                            packed_train._sides_idx[device] = sides_idx
                        known = torch.ones((bsz, 10), dtype=torch.bool, device=device)
                        known = torch.where((mode == 0).unsqueeze(1), False, known)
                        known = torch.where((mode == 1).unsqueeze(1), sides_idx == side_pick, known)
                        rand_mask = torch.rand((bsz, 10), device=device, generator=gen) < 0.5
                        known = torch.where((mode == 2).unsqueeze(1), rand_mask, known)
                        sc[..., _N_ROLES:] *= known.unsqueeze(-1)
                        blue_all = known[:, :5].all(dim=1, keepdim=True).expand(bsz, 5)
                        red_all = known[:, 5:].all(dim=1, keepdim=True).expand(bsz, 5)
                        role_keep = torch.cat((blue_all, red_all), dim=1).unsqueeze(-1)
                        sc[..., :_N_ROLES] *= role_keep
                        sc[..., _SC_OFF_ROLE : _SC_OFF_ROLE + 1] *= role_keep
                        keep_struct = (
                            torch.rand((bsz, 1, 1, 1), device=device, generator=gen) >= SOURCE_DROPOUT
                        ).to(sd.dtype)
                        keep_form = (
                            torch.rand((bsz, 1, 1), device=device, generator=gen) >= SOURCE_DROPOUT
                        ).to(sc.dtype)
                        sd[..., _SD_STRUCT_SLICE] *= keep_struct
                        sd[..., _SD_NEXUS_OWN : _SD_NEXUS_OWN + 1] *= keep_struct
                        sd[..., _SD_NEXUS_ENEMY : _SD_NEXUS_ENEMY + 1] *= keep_struct
                        sc[..., _SC_FORM_SLICE] *= keep_form
                        flip = torch.rand((bsz,), device=device, generator=gen) < 0.5
                        c = torch.where(flip[:, None], torch.roll(c, 5, dims=-1), c)
                        sc = torch.where(flip[:, None, None], torch.roll(sc, 5, dims=-2), sc)
                        it = torch.where(flip[:, None, None, None], torch.roll(it, 5, dims=-2), it)
                        pd = torch.where(flip[:, None, None, None], torch.roll(pd, 5, dims=-2), pd)
                        sd = torch.where(flip[:, None, None, None], torch.flip(sd, dims=(-2,)), sd)
                        y = torch.where(flip[:, None], 1.0 - y, y)
                        if aux is not None:
                            aux = aux.clone()
                            aux[..., 0] = torch.where(flip[:, None], -aux[..., 0], aux[..., 0])
                        inputs = (c, sc, it, pd, sd)
                        opt.zero_grad(set_to_none=True)
                        with torch.autocast(device, dtype=dtype, enabled=gpu):
                            z = train_fn(*inputs).float()
                        vf = valid_rows.float()
                        loss = (
                            F.binary_cross_entropy_with_logits(z[..., 0], y, reduction="none") * vf
                        ).sum() / vf.sum().clamp_min(1.0)
                        if aux_weight and aux is not None:
                            aux_clean = torch.nan_to_num(aux, nan=0.0)
                            aux_mask = (torch.isfinite(aux) & valid_rows.unsqueeze(-1)).float()
                            aux_err = F.smooth_l1_loss(
                                z[..., 1 : 1 + len(AUX)], aux_clean, reduction="none"
                            )
                            per_head = (aux_err * aux_mask).sum(dim=(0, 1)) / aux_mask.sum(dim=(0, 1)).clamp_min(1.0)
                            loss = loss + aux_weight * per_head.sum()
                        if use_scaler:
                            scaler.scale(loss).backward()
                            scaler.step(opt)
                            scaler.update()
                        else:
                            loss.backward()
                            opt.step()
                        lr.step()
                        if step <= 16 or step % ema_stride == 0:
                            with torch.no_grad():
                                alpha = max(0.1, 1.0 / step) if step <= 16 else ema_decay
                                torch._foreach_lerp_(ema_params, model_params, alpha)
                finally:
                    stop_ev.set()
                    while not q.empty():
                        try:
                            q.get_nowait()
                        except queue.Empty:
                            break
                    worker.join(timeout=5.0)
            else:
                cursor = 0
                for bsz, max_t in zip(batch_sizes, batch_max_ts, strict=True):
                    if check is not None:
                        check()
                    step += 1
                    inputs, y, aux, valid_rows, _ = packed_train.gather_packed(
                        None,
                        device,
                        pad_multiple=pad_mult,
                        gen=gen,
                        idx_gpu=order_t[cursor : cursor + bsz],
                        max_t=max_t,
                    )
                    cursor += bsz
                    opt.zero_grad(set_to_none=True)
                    with torch.autocast(device, dtype=dtype, enabled=gpu):
                        z = train_fn(*inputs).float()
                    vf = valid_rows.float()
                    loss = (
                        F.binary_cross_entropy_with_logits(z[..., 0], y, reduction="none") * vf
                    ).sum() / vf.sum().clamp_min(1.0)
                    if aux_weight and aux is not None:
                        aux_clean = torch.nan_to_num(aux, nan=0.0)
                        aux_mask = (torch.isfinite(aux) & valid_rows.unsqueeze(-1)).float()
                        aux_err = F.smooth_l1_loss(
                            z[..., 1 : 1 + len(AUX)], aux_clean, reduction="none"
                        )
                        per_head = (aux_err * aux_mask).sum(dim=(0, 1)) / aux_mask.sum(dim=(0, 1)).clamp_min(1.0)
                        loss = loss + aux_weight * per_head.sum()
                    if use_scaler:
                        scaler.scale(loss).backward()
                        scaler.step(opt)
                        scaler.update()
                    else:
                        loss.backward()
                        opt.step()
                    lr.step()
                    if step <= 16 or step % ema_stride == 0:
                        with torch.no_grad():
                            alpha = max(0.1, 1.0 / step) if step <= 16 else ema_decay
                            torch._foreach_lerp_(ema_params, model_params, alpha)
            if epochs == 1:
                if not all(torch.isfinite(p).all() for p in ema.parameters()):
                    raise ValueError("Non-finite validation loss")
                saved = deepcopy(ema).cpu()
                log.info(
                    "train_neural epoch 1/1 skipped duplicate val pass (%.1fs)",
                    time.monotonic() - ep_t0,
                )
                break
            loss = _validation_packed(ema, packed_valid, device, batch=256 if gpu else 64)
            log.info(
                "train_neural epoch %d/%d val_loss=%.5f best=%.5f (%.1fs)",
                epoch + 1,
                epochs,
                loss,
                min(best, loss),
                time.monotonic() - ep_t0,
            )
            if not np.isfinite(loss):
                raise ValueError("Non-finite validation loss")
            if loss < best:
                best = loss
                saved = deepcopy(ema).cpu()
                last = epoch
            elif epoch - last >= 4:
                break
    finally:
        if owns_packed:
            del packed_train, packed_valid
            gc.collect()
            if gpu:
                torch.cuda.empty_cache()
    log.info("train_neural total %.1fs", time.monotonic() - t0)
    return saved.eval()


def _select_frame_indices(n_rows, stride, rng):
    """Always keep pregame row 0; sample in-game rows with random phase when stride > 1."""
    if stride <= 1 or n_rows <= 2:
        return np.arange(n_rows, dtype=np.int64)
    offset = int(rng.integers(stride))
    live = np.arange(1 + offset, n_rows, stride, dtype=np.int64)
    if not len(live):
        live = np.array([n_rows - 1], dtype=np.int64)
    return np.concatenate(([0], live))


def _augment_tree_rows_inplace(a, known, drop_struct, drop_form):
    """In-place zero-masking equivalent to drop_sources(mask_history(x, known), ...)."""
    known_b = np.asarray(known, bool)
    if not known_b.all():
        a[..., HISTORY:] *= known_b.reshape(1, 10, 1)
        for start in (0, 5):
            if not known_b[start : start + 5].all():
                a[..., start : start + 5, ROLE_COLUMNS] = 0
                a[..., start : start + 5, _OFF_ROLE_IDX] = 0
    if drop_struct:
        a[..., STRUCTURE_COLUMNS_X] = 0
        a[..., NEXUS_LOST_COLUMNS_X[0]] = 0
        a[..., NEXUS_LOST_COLUMNS_X[1]] = 0
    if drop_form:
        a[..., FORM_COLUMNS_X] = 0


def tree_dataset(games, rng, augment_rows, reference=None, *, stride=1, single_flip=False):
    """Vectorized bulk feature matrix for LightGBM (avoids slow scalar lgb.Sequence callbacks)."""
    selections = [_select_frame_indices(len(g.x), stride, rng) for g in games]
    mult = 1 if single_flip else 2
    total_rows = sum(len(sel) * mult for sel in selections)
    width = 10 * _N_FIELDS + _N_FIELDS - IDX_TOTAL_GOLD
    x_mat = _workspace((total_rows, width), np.float32)
    y_vec = np.empty(total_rows, dtype=np.float32)

    # Process in chunks to keep temporary buffers small while staying fully vectorized.
    chunk_x = []
    chunk_y = []
    chunk_rows = 0
    cursor = 0
    chunk_limit = 8192

    def flush():
        nonlocal cursor, chunk_rows
        if not chunk_x:
            return
        cat = np.concatenate(chunk_x, axis=0)
        x_mat[cursor : cursor + len(cat)] = tree_features(cat)
        y_vec[cursor : cursor + len(cat)] = np.concatenate(chunk_y, axis=0)
        cursor += len(cat)
        chunk_x.clear()
        chunk_y.clear()
        chunk_rows = 0

    for g, sel in zip(games, selections, strict=True):
        a = np.array(g.x[sel], dtype=np.float32, copy=True)
        if augment_rows:
            _augment_tree_rows_inplace(
                a,
                sample_mask(rng),
                rng.random() < SOURCE_DROPOUT,
                rng.random() < SOURCE_DROPOUT,
            )
        if single_flip:
            flip = rng.random() < 0.5
            chunk_x.append(swap(a) if flip else a)
            chunk_y.append(np.full(len(a), 1.0 - g.y if flip else g.y, dtype=np.float32))
            chunk_rows += len(a)
        else:
            chunk_x.append(a)
            chunk_x.append(swap(a))
            chunk_y.append(np.full(len(a), g.y, dtype=np.float32))
            chunk_y.append(np.full(len(a), 1.0 - g.y, dtype=np.float32))
            chunk_rows += 2 * len(a)
        if chunk_rows >= chunk_limit:
            flush()
    flush()
    return lgb.Dataset(x_mat, label=y_vec, reference=reference, free_raw_data=True)


def tree_dataset_from_packed(
    packed, indices, rng, augment_rows, reference=None, *, stride=1, single_flip=False
):
    """Build LightGBM Dataset directly from an in-RAM/mmap CPU `_PackedGames` using parallel chunked fills."""
    idxs = np.asarray(indices, dtype=np.int64)
    n_games = len(idxs)
    selections = [_select_frame_indices(int(packed.lengths_np[int(gi)]), stride, rng) for gi in idxs]
    sel_lens = np.array([len(s) for s in selections], dtype=np.int64)
    mult = 1 if single_flip else 2
    row_counts = sel_lens * mult
    row_starts = np.empty(n_games, dtype=np.int64)
    if n_games:
        row_starts[0] = 0
        if n_games > 1:
            np.cumsum(row_counts[:-1], out=row_starts[1:])
    total_rows = int(row_counts.sum())
    width = 10 * _N_FIELDS + _N_FIELDS - IDX_TOTAL_GOLD
    flat_w = 10 * _N_FIELDS
    x_mat = _workspace((total_rows, width), np.float32)
    y_vec = np.empty(total_rows, dtype=np.float32)
    if total_rows == 0:
        return lgb.Dataset(x_mat, label=y_vec, reference=reference, free_raw_data=True)

    # Pre-draw exact RNG sequence in deterministic game order before parallelizing fill.
    ys_sel = packed.ys_np[idxs].astype(np.float32, copy=False)
    if augment_rows:
        known_all = np.empty((n_games, 10), dtype=bool)
        drop_struct_all = np.empty(n_games, dtype=bool)
        drop_form_all = np.empty(n_games, dtype=bool)
    else:
        known_all = drop_struct_all = drop_form_all = None
    flip_all = np.empty(n_games, dtype=bool) if single_flip else None
    for k in range(n_games):
        if augment_rows:
            known_all[k] = sample_mask(rng)
            drop_struct_all[k] = rng.random() < SOURCE_DROPOUT
            drop_form_all[k] = rng.random() < SOURCE_DROPOUT
        if single_flip:
            flip_all[k] = rng.random() < 0.5

    def _fill_range(g_lo, g_hi):
        chunk_limit = 1024
        k = g_lo
        while k < g_hi:
            batch_rows = 0
            k_end = k
            while k_end < g_hi and (batch_rows == 0 or batch_rows + int(row_counts[k_end]) <= chunk_limit):
                batch_rows += int(row_counts[k_end])
                k_end += 1
            lens_c = sel_lens[k:k_end]
            g_arr = np.repeat(idxs[k:k_end], lens_c)
            r_arr = np.concatenate([
                int(packed.offsets_np[int(idxs[j])]) + selections[j] for j in range(k, k_end)
            ])
            bulk = packed.reconstruct_rows_bulk(g_arr, r_arr)
            if augment_rows:
                known_rows = np.repeat(known_all[k:k_end], lens_c, axis=0)
                if not known_rows.all():
                    bulk[:, :, HISTORY:] *= known_rows[:, :, None]
                    blue_drop = ~known_rows[:, :5].all(axis=1)
                    if blue_drop.any():
                        bulk[blue_drop, :5, ROLE_COLUMNS] = 0
                        bulk[blue_drop, :5, _OFF_ROLE_IDX] = 0
                    red_drop = ~known_rows[:, 5:].all(axis=1)
                    if red_drop.any():
                        bulk[red_drop, 5:, ROLE_COLUMNS] = 0
                        bulk[red_drop, 5:, _OFF_ROLE_IDX] = 0
                ds_rows = np.repeat(drop_struct_all[k:k_end], lens_c)
                if ds_rows.any():
                    bulk[ds_rows, :, STRUCTURE_COLUMNS_X] = 0
                    bulk[ds_rows, :, NEXUS_LOST_COLUMNS_X[0]] = 0
                    bulk[ds_rows, :, NEXUS_LOST_COLUMNS_X[1]] = 0
                df_rows = np.repeat(drop_form_all[k:k_end], lens_c)
                if df_rows.any():
                    bulk[df_rows, :, FORM_COLUMNS_X] = 0
            dst0 = int(row_starts[k])
            m_b = len(bulk)
            if single_flip:
                flip_rows = np.repeat(flip_all[k:k_end], lens_c)
                y_rows = np.repeat(ys_sel[k:k_end], lens_c)
                if flip_rows.any():
                    bulk[flip_rows] = swap(bulk[flip_rows])
                    y_rows = np.where(flip_rows, np.float32(1.0) - y_rows, y_rows)
                y_vec[dst0 : dst0 + m_b] = y_rows
                x_mat[dst0 : dst0 + m_b, :flat_w] = bulk.reshape(m_b, flat_w)
                teams = bulk[:, :, IDX_TOTAL_GOLD:].reshape(m_b, 2, 5, -1).sum(2)
                x_mat[dst0 : dst0 + m_b, flat_w:] = teams[:, 0] - teams[:, 1]
            else:
                bulk_sw = swap(bulk)
                out_x = np.empty((2 * m_b, 10, _N_FIELDS), dtype=np.float32)
                out_y = y_vec[dst0 : dst0 + 2 * m_b]
                src = 0
                dst = 0
                for j in range(k, k_end):
                    n_sel = int(sel_lens[j])
                    gy = ys_sel[j]
                    out_x[dst : dst + n_sel] = bulk[src : src + n_sel]
                    out_x[dst + n_sel : dst + 2 * n_sel] = bulk_sw[src : src + n_sel]
                    out_y[dst : dst + n_sel] = gy
                    out_y[dst + n_sel : dst + 2 * n_sel] = np.float32(1.0) - gy
                    src += n_sel
                    dst += 2 * n_sel
                x_mat[dst0 : dst0 + dst, :flat_w] = out_x.reshape(dst, flat_w)
                teams = out_x[:, :, IDX_TOTAL_GOLD:].reshape(dst, 2, 5, -1).sum(2)
                x_mat[dst0 : dst0 + dst, flat_w:] = teams[:, 0] - teams[:, 1]
            k = k_end

    n_workers = min(max(1, _ml_threads()), 8) if total_rows >= 32_768 else 1
    if n_workers > 1:
        step = (n_games + n_workers - 1) // n_workers
        ranges = [(i, min(n_games, i + step)) for i in range(0, n_games, step)]
        with ThreadPoolExecutor(max_workers=len(ranges)) as ex:
            list(ex.map(lambda r: _fill_range(r[0], r[1]), ranges))
    else:
        _fill_range(0, n_games)
    return lgb.Dataset(x_mat, label=y_vec, reference=reference, free_raw_data=True)


def trees_accepted(started, finished):
    """Called on the main thread once a fit keeps its trees, with `time.monotonic()` bounds of
    building the rows and boosting. Trees dropped after a failure never get here."""
    log.info("tree fit took %.1fs", finished - started)


def _timed_trees(*args, **kwargs):
    started = time.monotonic()
    booster = train_trees(*args, **kwargs)
    return booster, started, time.monotonic()


def train_trees(
    train, valid, rng, trees, *, packed_all=None, train_idx=None, valid_idx=None, beside=None
):
    """Draw the augmented rows and boost on them. `beside` is set when a neural fit waits for the
    rows and then runs at the same time."""
    sets = tree_sets(
        train, valid, rng, packed_all=packed_all, train_idx=train_idx, valid_idx=valid_idx
    )
    if beside is None:
        return boost_trees(*sets, trees)
    beside.ready()
    return boost_trees(*sets, trees, spare=1, tick=beside.tick)


def tree_sets(train, valid, rng, *, packed_all=None, train_idx=None, valid_idx=None):
    """Draw the augmented rows. Returns both datasets, still unbinned, and the training size."""
    t0 = time.monotonic()
    max_games = int(os.getenv("RIFT_ML_MAX_TREE_GAMES", "0"))
    if packed_all is not None:
        if max_games > 0 and len(train_idx) > max_games:
            train_idx = train_idx[-max_games:]
        n_train, n_valid = len(train_idx), len(valid_idx)
    else:
        if max_games > 0 and len(train) > max_games:
            train = train[-max_games:]
        n_train, n_valid = len(train), len(valid)
    medium = n_train >= 20_000
    large = n_train >= 80_000
    stride_env = os.getenv("RIFT_ML_TREE_STRIDE", "").strip()
    train_stride = int(stride_env) if stride_env else (7 if large else (5 if medium else 1))
    valid_stride = 6 if n_valid >= 15_000 else (3 if n_valid >= 8_000 else 1)
    single_flip = medium
    max_bin = 63 if medium else 255
    log.info(
        "train_trees start: train=%d valid=%d stride=%d/%d single_flip=%s max_bin=%d src=%s",
        n_train,
        n_valid,
        train_stride,
        valid_stride,
        single_flip,
        max_bin,
        "packed" if packed_all is not None else "games",
    )
    if packed_all is not None:
        train_set = tree_dataset_from_packed(
            packed_all, train_idx, rng, True, stride=train_stride, single_flip=single_flip
        )
        valid_set = tree_dataset_from_packed(
            packed_all,
            valid_idx,
            rng,
            False,
            reference=train_set,
            stride=valid_stride,
            single_flip=single_flip,
        )
    else:
        train_set = tree_dataset(train, rng, True, stride=train_stride, single_flip=single_flip)
        valid_set = tree_dataset(
            valid, rng, False, reference=train_set, stride=valid_stride, single_flip=single_flip
        )
    log.info("tree rows built in %.1fs", time.monotonic() - t0)
    return train_set, valid_set, n_train


def boost_trees(train_set, valid_set, n_train, trees, *, spare=0, tick=None):
    """Independent LightGBM on the rows alone, early stopped on later games.

    The v0.2 residual variant boosted the Transformer logit on the games it had just fit, so the
    in-sample residual was near zero and early stopping kept about ten trees. `spare` leaves that
    many CPUs to a neural fit running beside it: one displaced OpenMP thread stalls all the others.
    `tick` runs after every tree and may raise to stop early.
    """
    t0 = time.monotonic()
    medium, large = n_train >= 20_000, n_train >= 80_000
    max_bin = 63 if medium else 255
    tree_threads_env = os.getenv("RIFT_ML_TREE_THREADS", "").strip()
    tree_threads = max(1, int(tree_threads_env)) if tree_threads_env else (
        max(1, max(_ml_threads(), os.cpu_count() or 1) - spare)
    )
    booster = lgb.train(
        {
            "objective": "binary",
            "metric": "binary_logloss",
            "max_bin": max_bin,
            "bin_construct_sample_cnt": 50000 if medium else 200000,
            "num_threads": tree_threads,
            "force_col_wise": True,
            "verbosity": -1,
            "num_leaves": 63 if medium and trees >= 300 else (31 if trees >= 300 else 15),
            "learning_rate": 0.08 if large else (0.07 if medium else 0.05),
            "feature_fraction": 0.22 if large else (0.25 if medium else 0.5),
            "min_data_in_leaf": 180 if large else (150 if medium else 100),
            **({"bagging_fraction": 0.70 if large else 0.75, "bagging_freq": 1} if medium else {}),
        },
        train_set,
        num_boost_round=trees,
        valid_sets=[valid_set],
        callbacks=[
            *([] if tick is None else [lambda _env: tick()]),
            lgb.early_stopping(20 if large else 25, verbose=False),
        ],
    )
    log.info(
        "train_trees done: num_trees=%d threads=%d (%.1fs)",
        booster.num_trees(),
        tree_threads,
        time.monotonic() - t0,
    )
    return booster


def blend_rows(runtime, games, device=None, *, xs=None, ys=None):
    if xs is None:
        xs = [g.x for g in games]
        ys = labels(games)
    parts = runtime.neutral_parts_many(xs, device=device, derived=True)
    in_game = np.concatenate([x[:, 0, 1] for x in xs]) > 0.5
    return np.concatenate([np.stack(p, -1) for p in parts]), ys, in_game


def fit(
    games, data, *, d=128, layers=4, epochs=20, batch_size=32, trees=1000, device="cpu", seed=42,
    packed_all=None, game_indices=None, held_out=None,
):
    """Fit C2. `held_out` games are only scored: they get this fit's roles and their Transformer
    logits land in `runtime.held_out_neural`, computed while the trees are still boosting. Their rows
    may still be read ahead on return, so call `packed_all.stop_warming()` once they are scored."""
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    tree_rng = np.random.default_rng(int(rng.integers(0, 2**31 - 1)))

    if packed_all is not None:
        base_idx = (
            np.arange(len(games), dtype=np.int64)
            if game_indices is None
            else np.asarray(game_indices, dtype=np.int64)
        )
        sub_games = [games[int(k)] for k in base_idx]
        earlier_rel, cal_rel = split_indices(sub_games, 0.9)
        earlier_games = [sub_games[int(k)] for k in earlier_rel]
        train_rel, valid_rel = split_indices(earlier_games, 0.85)
        train_idx = base_idx[earlier_rel[train_rel]]
        valid_idx = base_idx[earlier_rel[valid_rel]]
        cal_idx = base_idx[cal_rel]
        if data["training_end_ms"] >= games[int(valid_idx[0])].match["creation_ms"]:
            raise ValueError("C1 overlaps validation")
        prior = fit_role_prior(
            [games[int(k)] for k in train_idx], votes=packed_all.role_votes[train_idx]
        )
        packed_all.apply_roles(games, prior, base_idx)
        if held_out is not None:
            held_out = np.asarray(held_out, dtype=np.int64)
            packed_all.apply_roles(games, prior, held_out)
        # Keep train/valid slices on GPU using chunked GPU-side fp32->fp16/bf16 cast
        # (~1.5s) so train_neural uses zero CPU/mmap bandwidth while train_trees runs on CPU.
        packed_train = packed_all.slice(train_idx, device, include_targets=True)
        packed_valid = packed_all.slice(valid_idx, device, include_targets=False)

        overlap = device == "cuda" and torch.cuda.is_available() and len(train_idx) >= OVERLAP_GAMES

        def neural_side(check=None):
            model = train_neural(
                None, None, data, rng, d, layers, epochs, batch_size, device,
                packed_train=packed_train, packed_valid=packed_valid, check=check,
            )
            return model, [
                None if idx is None else _ScoredLogits(
                    packed_all, model, idx,
                    packed_all.neural_neutral_packed(idx, model, device=device, check=check),
                )
                for idx in (valid_idx, cal_idx, held_out)
            ]

        def tree_side(beside=None):
            return _timed_trees(
                None, None, tree_rng, trees,
                packed_all=packed_all, train_idx=train_idx, valid_idx=valid_idx, beside=beside,
            )

        scored = False
        try:
            try:
                # Every scored row is needed in float32 by the trees. Read those pages during the fit.
                packed_all.warm(cal_idx, held_out)
                if overlap:
                    with _Beside(tree_side) as side:
                        # Building rows and the training loop would fight over the interpreter lock.
                        side.wait_ready()
                        neural, neural_z = neural_side(side.check)
                        booster, *took = side.result()
                else:
                    neural, neural_z = neural_side()
                    booster, *took = tree_side()
                trees_accepted(*took)
            finally:
                del packed_train, packed_valid
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()

            runtime = Runtime(neural, booster)
            runtime.role_prior = prior
            runtime.held_out_neural = neural_z[2]
            parts = np.stack(
                packed_all.neutral_columns_packed(valid_idx, runtime, device=device, neural=neural_z[0]), -1
            )
            if not np.isfinite(parts).all():
                raise ValueError("Non-finite validation predictions")
            valid_y = np.repeat(packed_all.ys_np[valid_idx].astype(float), packed_all.lengths_np[valid_idx])
            valid_live = packed_all.time_column(valid_idx, 1) > 0.5
            blend = fit_blend(parts[valid_live], valid_y[valid_live])
            pregame_blend = fit_blend(
                parts[~valid_live],
                valid_y[~valid_live],
                ridge=5e-2,
                prior=(blend["neural"], blend["tree"]),
            )
            runtime.calibrator = {"blend": blend, "pregame_blend": pregame_blend}
            z = packed_all._neutral_flat(cal_idx, runtime, device, None, neural_z[1])
            scored = held_out is not None
        finally:
            # The caller still scores the held-out games, and stops the reading after that.
            if not scored:
                packed_all.stop_warming()
        minute = packed_all.time_column(cal_idx, 0)
        cal_live = packed_all.time_column(cal_idx, 1) > 0.5
        cal_y = np.repeat(packed_all.ys_np[cal_idx].astype(float), packed_all.lengths_np[cal_idx])
    else:
        earlier, cal = split(games, 0.9)
        train, valid = split(earlier, 0.85)
        if data["training_end_ms"] >= valid[0].match["creation_ms"]:
            raise ValueError("C1 overlaps validation")
        prior = fit_role_prior(train)
        for game in games:
            assign_roles(game, prior)
        overlap = device == "cuda" and torch.cuda.is_available() and len(train) >= OVERLAP_GAMES
        if overlap:
            with ThreadPoolExecutor(max_workers=1) as pool:
                tree_fut = pool.submit(_timed_trees, train, valid, tree_rng, trees)
                neural = train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device)
                booster, *took = tree_fut.result()
        else:
            neural = train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device)
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            booster, *took = _timed_trees(train, valid, tree_rng, trees)
        trees_accepted(*took)
        runtime = Runtime(neural, booster)
        runtime.role_prior = prior
        parts, valid_y, valid_live = blend_rows(runtime, valid, device)
        if not np.isfinite(parts).all():
            raise ValueError("Non-finite validation predictions")
        blend = fit_blend(parts[valid_live], valid_y[valid_live])
        pregame_blend = fit_blend(
            parts[~valid_live],
            valid_y[~valid_live],
            ridge=5e-2,
            prior=(blend["neural"], blend["tree"]),
        )
        runtime.calibrator = {"blend": blend, "pregame_blend": pregame_blend}
        z = np.concatenate(runtime.neutral_many([g.x for g in cal], device=device, derived=True))
        minute = np.concatenate([g.x[:, 0, 0] for g in cal])
        cal_live = np.concatenate([g.x[:, 0, 1] for g in cal]) > 0.5
        cal_y = labels(cal)

    live_cal = calibrate(z[cal_live], minute[cal_live], cal_y[cal_live])
    runtime.calibrator = dict(
        live_cal,
        blend=blend,
        pregame_blend=pregame_blend,
        pregame=calibrate_pregame(
            z[~cal_live],
            cal_y[~cal_live],
            prior_intercept=live_cal["intercept"][0],
        ),
    )
    return runtime
