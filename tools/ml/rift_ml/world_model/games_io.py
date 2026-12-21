"""Fast `read_games` back ends: the Rust encoder, a columnar NumPy reader and a loader
for pre-materialized `games_x.f32` + `games_index.parquet`.

All three return the same `Game` list as `features._read_games_legacy` (with structure
and FormStream rows). The columnar reader reads Parquet row groups straight into NumPy and
keeps the float32 arithmetic of `_encode_fast` (float64 Python arithmetic rounded once to
float32, float32 scaling), then runs the same `derive` and `assign_roles`.
"""

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from rift_ml import native
from rift_ml.contracts.soloq_schema import CHAMPION_STATS
from rift_ml.lake.history import RESIDUALS

from . import features as F

FORMAT_VERSION = 2
CATALOG_VERSION = 2
MATCH_KEYS = ("match_id", "creation_ms", "end_ms", "patch", "blue_win", "champions")
_ERRORS = {"ValueError": ValueError, "TypeError": TypeError, "KeyError": KeyError,
           "IndexError": IndexError}


# --- Native encoder -------------------------------------------------------------------


def write_native_catalog(data, path):
    """Dump exactly the catalog arrays `encode` reads for `rift-ml-encode --catalog`."""
    legendary = F.legendary_lookup(data).reshape(len(data["patches"]), len(data["items_ids"]))
    payload = {
        "version": CATALOG_VERSION,
        "n_fields": len(F.FIELDS),
        "fields": list(F.FIELDS),
        "patches": [str(p) for p in data["patches"].tolist()],
        "champions_ids": [int(c) for c in data["champions_ids"].tolist()],
        "champions_available": data["champions_raw"].any(-1).tolist(),
        "items_ids": [int(i) for i in data["items_ids"].tolist()],
        "legendary": (legendary > 0).tolist(),
    }
    Path(path).write_text(json.dumps(payload))
    return path


def _threads():
    value = os.getenv("RIFT_ML_THREADS")
    return int(value) if value else min(8, os.cpu_count() or 1)


_PACKED_BIN_SUPPORTED: dict[str, bool] = {}


def supports_packed(binary=None) -> bool:
    binary = binary or native.binary("ml-encode")
    if binary is None:
        return False
    key = str(binary)
    cached = _PACKED_BIN_SUPPORTED.get(key)
    if cached is not None:
        return cached
    try:
        res = subprocess.run([key, "--help"], capture_output=True, text=True, check=False)
        ok = res.returncode == 0 and "--packed" in (res.stdout + res.stderr)
    except OSError:
        ok = False
    _PACKED_BIN_SUPPORTED[key] = ok
    return ok


def materialize_games(lake, data, out, threads=None, prior=None, binary=None, *, packed=False):
    """Run `rift-ml-encode` and write `games_x.f32` (or `--packed` arrays), `games_index.parquet`, `games_x.json`."""
    binary = binary or native.binary("ml-encode")
    if binary is None:
        raise FileNotFoundError("rift-ml-encode is not built")
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    catalog = write_native_catalog(data, out / "catalog.json")
    args = [str(binary), "--lake", str(lake), "--catalog", str(catalog), "--out", str(out),
            "--threads", str(threads or _threads())]
    if prior is not None:
        (out / "prior.json").write_text(json.dumps(prior))
        args += ["--prior", str(out / "prior.json")]
    if packed:
        args.append("--packed")
    result = subprocess.run(args, stderr=subprocess.PIPE, text=True, check=False)
    if result.returncode:
        lines = result.stderr.strip().splitlines() or ["RuntimeError: rift-ml-encode failed"]
        kind, _, message = lines[-1].partition(": ")
        if kind == "KeyError" and message.startswith("'") and message.endswith("'"):
            message = message[1:-1]
        raise _ERRORS.get(kind, RuntimeError)(message)
    return out


def load_packed_index(directory):
    """Load `Game` metadata shells (with `x=None`) and row spans from a `--packed` encode directory."""
    directory = Path(directory)
    header = json.loads((directory / "games_x.json").read_text())
    if header.get("format") != "rift-ml-encode/games_packed" or header.get("version") != FORMAT_VERSION:
        raise ValueError("Unsupported packed games format")
    if header["n_fields"] != len(F.FIELDS) or header.get("fields") not in (None, list(F.FIELDS)):
        raise ValueError("packed games fields differ from features.FIELDS")
    index = pq.read_table(directory / "games_index.parquet")
    matches = index.select(list(MATCH_KEYS)).to_pylist()
    frame_idx = index["frame_idx"].to_pylist()
    offsets = index["row_offset"].to_numpy().astype(np.int64, copy=True)
    lengths = index["n_rows"].to_numpy().astype(np.int64, copy=True)
    games = [F.Game(m, f, None) for m, f in zip(matches, frame_idx, strict=True)]
    return games, lengths, offsets, header


def load_games(directory, mmap=True, writable=False, *, read_only=False):
    """`Game` objects over a materialized directory.

    By default, each mapped `Game.x` is a copy-on-write `np.memmap` view
    so in-place edits such as `assign_roles` never touch the file. With `writable=True`
    (used for unlinked temporary encodings), pages stay file-backed (`mode='r+'`) and
    reclaimable under memory pressure. Use `read_only=True` when roles are stored separately.
    A read-only mapping avoids reserving a potential private copy of the full tensor.
    """
    if read_only and (writable or not mmap):
        raise ValueError("read_only requires a non-writable memory mapping")
    directory = Path(directory)
    header = json.loads((directory / "games_x.json").read_text())
    if header.get("format") != "rift-ml-encode/games_x" or header.get("version") != FORMAT_VERSION:
        raise ValueError("Unsupported games_x format")
    n_fields = header["n_fields"]
    if n_fields != len(F.FIELDS) or header.get("fields") not in (None, list(F.FIELDS)):
        raise ValueError("games_x fields differ from features.FIELDS")
    shape = (header["n_rows"], header["players"], n_fields)
    path = directory / "games_x.f32"
    if mmap and header["n_rows"]:
        mode = "r" if read_only else ("r+" if writable else "c")
        x = np.memmap(path, dtype="<f4", mode=mode, shape=shape)
    else:
        x = np.fromfile(path, dtype="<f4").reshape(shape)
    index = pq.read_table(directory / "games_index.parquet")
    matches = index.select(list(MATCH_KEYS)).to_pylist()
    frame_idx = index["frame_idx"].to_pylist()
    offsets = index["row_offset"].to_numpy()
    rows = index["n_rows"].to_numpy()
    return [
        F.Game(m, f, x[o : o + n]) for m, f, o, n in zip(matches, frame_idx, offsets, rows)
    ]


def read_games_native(lake, data, binary=None, threads=None):
    """`read_games` via `rift-ml-encode`; the tensor stays memory-mapped from an unlinked file."""
    parent = os.getenv("RIFT_ML_ENCODE_TMP")
    directory = Path(tempfile.mkdtemp(prefix="rift-ml-encode-", dir=parent))
    try:
        materialize_games(lake, data, directory, threads=threads, binary=binary)
        return load_games(directory, mmap=True, writable=True)
    finally:
        shutil.rmtree(directory, ignore_errors=True)


# --- Columnar Python reader -----------------------------------------------------------


def _combine(column):
    return column.combine_chunks() if isinstance(column, pa.ChunkedArray) else column


def _values(arr, shape, nullable):
    """Flatten nested fixed-size lists into float64 `shape`; nulls become NaN.

    A null list (or a null element when `nullable` is False) raises TypeError like the
    Python arithmetic in `_encode_fast` would.
    """
    arr = _combine(arr)
    for width in shape[1:]:
        if arr.null_count:
            raise TypeError("'NoneType' object is not iterable")
        if not pa.types.is_fixed_size_list(arr.type):
            lengths = pc.list_value_length(arr).to_numpy(zero_copy_only=False)
            if len(lengths) and (lengths != width).any():
                raise ValueError("setting an array element with a sequence")
        arr = arr.flatten()
    if arr.null_count and not nullable:
        raise TypeError("unsupported operand type(s) for /: 'NoneType' and 'int'")
    out = pc.cast(arr, pa.float64()).to_numpy(zero_copy_only=False)
    return out.reshape(shape)


def _frame_block(table, p_items, data, legendary):
    """Frame-dependent columns of `x[t]` for every row of `table` -> float32 (B, 10, F).

    Structure columns stay zero; `finish` fills them per game from the frame timestamps.
    """
    n = table.num_rows
    a = np.zeros((n, 10, len(F.FIELDS)), np.float32)
    ts = _combine(table["timestamp_ms"])
    if ts.null_count:
        raise TypeError("unsupported operand type(s) for /: 'NoneType' and 'int'")
    a[:, :, 0] = (ts.to_numpy() / 60000).astype(np.float32)[:, None]
    a[:, :, 1] = 1
    items_arr = _combine(table["items"])
    raw = _values(items_arr, (n, 10, 6), nullable=False).astype(np.int64)
    items = data["items_ids"]
    i = np.searchsorted(items, raw).clip(max=len(items) - 1)
    a[:, :, 3:9] = np.where((items[i] == raw) & (raw != 0), p_items[:, None, None] + i, 0)

    values = np.empty((n, len(F.NON_STAT_PLAYER) + len(CHAMPION_STATS), 10), np.float64)
    for k, name in enumerate(F.NON_STAT_PLAYER):
        values[:, k] = _values(table[name], (n, 10), nullable=True)
    stats = _combine(table["champion_stats"])
    if stats.null_count:
        raise TypeError("'NoneType' object is not iterable")
    structs = stats.flatten()
    names = [structs.type.field(j).name for j in range(structs.type.num_fields)]
    fields = dict(zip(names, structs.flatten()))
    base = len(F.NON_STAT_PLAYER)
    for k, name in enumerate(CHAMPION_STATS):
        if name in fields:
            v = pc.cast(fields[name], pa.float64()).to_numpy(zero_copy_only=False)
            values[:, base + k] = np.nan_to_num(v, nan=0.0).reshape(n, 10)
        else:
            values[:, base + k] = 0
    v32 = np.nan_to_num(values.astype(np.float32))
    a[:, :, F.IDX_TOTAL_GOLD : F.IDX_TURRET0] = v32.transpose(0, 2, 1) * F.INV_SCALE

    team = np.zeros((n, 2, F.IDX_LEGENDARIES - F.IDX_TURRET0), np.float64)
    team[:, :, 0:3] = _values(table["turrets_remaining"], (n, 2, 3), nullable=True)
    team[:, :, 3:6] = _values(table["inhibitor_respawn_s"], (n, 2, 3), nullable=False) / 300
    for k, name in enumerate(F.OBJECTIVE_COUNT_KEYS):
        team[:, :, 6 + k] = _values(table[name], (n, 2), nullable=True)
    j = 6 + len(F.OBJECTIVE_COUNT_KEYS)
    team[:, :, j] = _values(table["baron_buff_s"], (n, 2), nullable=False) / 180
    team[:, :, j + 1] = _values(table["elder_buff_s"], (n, 2), nullable=False) / 150
    stamp = ts.to_numpy().astype(np.int64)
    names = set(table.column_names)
    for k, name in enumerate(F.RECENT):
        column = name + "_last_ms"
        if column not in names:
            continue
        arr = _combine(table[column])
        # `f.get(...) or [None, None]`: a null list reads as two nulls.
        filled = pc.if_else(arr.is_null(), pa.scalar([None, None], arr.type), arr)
        last = _values(filled, (n, 2), nullable=True)
        with np.errstate(invalid="ignore"):
            recent = np.maximum(0.0, 1 - (stamp[:, None] - last) / F.RECENT_MS)
            team[:, :, j + 2 + k] = np.where(np.isnan(last) | (last > stamp[:, None]), 0.0, recent)
    team32 = team.astype(np.float32)
    a[:, :5, F.IDX_TURRET0 : F.IDX_LEGENDARIES] = team32[:, 0, None]
    a[:, 5:, F.IDX_TURRET0 : F.IDX_LEGENDARIES] = team32[:, 1, None]
    a[:, :, F.IDX_LEGENDARIES] = legendary[a[:, :, 3:9].astype(np.int64)].sum(-1)
    return a, stamp


def _int_column(table, name):
    col = _combine(table[name])
    out = pc.cast(col, pa.float64()).to_numpy(zero_copy_only=False)
    return out, np.asarray(col.is_null().to_numpy(zero_copy_only=False), bool)


def _merge_forms(ids, slots, forms):
    """`row.update(forms[mid][row["player_slot"]])` in `history` dict order.

    Returns the form dict per history row (None without FormStream rows) and raises the
    error the first bad slot raises in `read_games`.
    """
    order = {}
    for r, mid in enumerate(ids):
        order.setdefault(mid, []).append(r)
    merged = [None] * len(ids)
    for mid, rows in order.items():
        if mid not in forms:
            continue
        for r in rows:
            merged[r] = forms[mid][slots[r]]
    return merged


def _history_arrays(lake, match_index, creation, forms):
    """Vectorized `history_vector` for every history row.

    Returns `(match, slot, vectors, error)`: `error` holds None, or the exception class and
    message a Python `history_vector` call (or slot assignment) would raise for that row.
    """
    table = pq.read_table(lake / "history.parquet")
    n = table.num_rows
    mid = _combine(table["match_id"])
    form = _merge_forms(mid.to_pylist(), table["player_slot"].to_pylist(), forms)
    match = pc.index_in(mid, value_set=match_index).to_numpy(zero_copy_only=False)
    match = np.where(np.isnan(match.astype(np.float64)), -1, match).astype(np.int64)
    start = np.where(match >= 0, creation[np.maximum(match, 0)], 0).astype(np.float64)

    col = {k: _int_column(table, k) for k in (
        "player_slot", "games", "wins", "champ_games", "champ_wins", "recent_games",
        "recent_wins", "session_games", "last_end_ms", "rank_as_of_ms")}
    flt = {k: _int_column(table, k) for k in (
        "skill", "skill_var", "pregame_rank_mmr", *(r + "_residual" for r in RESIDUALS))}
    observed = _combine(table["pregame_rank_observed"])
    ranked_null = np.asarray(observed.is_null().to_numpy(zero_copy_only=False), bool)
    ranked = pc.fill_null(observed, False).to_numpy(zero_copy_only=False).astype(bool)
    roles_arr = _combine(table["role_counts"])
    roles_null = np.asarray(roles_arr.is_null().to_numpy(zero_copy_only=False), bool)
    if pa.types.is_fixed_size_list(roles_arr.type):
        flat = roles_arr.flatten()
        role_vals = pc.cast(flat, pa.float64()).to_numpy(zero_copy_only=False)
        role_vals = role_vals.reshape(n, 5)
        role_bad = roles_null | np.isnan(role_vals).any(1)
    else:
        rows = roles_arr.to_pylist()
        role_bad = np.array([r is None or len(r) != 5 or None in r for r in rows], bool)
        role_vals = np.array([r if not b else [0] * 5 for r, b in zip(rows, role_bad)], np.float64)

    games, games_null = col["games"]
    g = np.nan_to_num(games)
    games_truthy = ~games_null & (g != 0)
    last_end, last_null = col["last_end_ms"]
    as_of, as_of_null = col["rank_as_of_ms"]
    error = np.zeros(n, object)
    error[:] = None
    other_null = games_null | role_bad | np.logical_or.reduce(
        [col[k][1] for k in ("wins", "champ_games", "champ_wins", "recent_games",
                             "recent_wins", "session_games")])
    mmr, mmr_null = flt["pregame_rank_mmr"]
    other_null |= ranked & mmr_null
    slot, slot_null = col["player_slot"]
    slot = np.nan_to_num(slot).astype(np.int64)
    bad_slot = slot_null | (slot < -10) | (slot > 9)
    def num(k):
        return np.nan_to_num(col[k][0])

    # form_vector in Python for rows with FormStream rows; it raises "Future form" itself.
    v = np.zeros((n, len(F.FIELDS) - F.HISTORY))
    future_form = np.zeros(n, bool)
    with np.errstate(all="ignore"):
        champion_rate = (num("champ_wins") + 5) / (10 + num("champ_games"))
    for r in np.flatnonzero([f is not None for f in form]):
        if match[r] < 0 or other_null[r]:
            continue
        try:
            v[r, 22:37] = F.form_vector(form[r], int(start[r]), float(champion_rate[r]))
        except ValueError:
            future_form[r] = True
    # Precedence of the Python expression: future check, then list construction, then slot.
    with np.errstate(invalid="ignore"):
        stages = [
            (games_truthy & last_null, (TypeError, "history row")),
            (games_truthy & ~last_null & ~(last_end < start), (ValueError, "Future history")),
            (ranked & as_of_null, (TypeError, "history row")),
            (ranked & ~as_of_null & ~(as_of < start), (ValueError, "Future history")),
            (other_null, (TypeError, "history row")),
            (future_form, (ValueError, "Future form")),
            (bad_slot, (IndexError, "history row")),
        ]
    for mask, kind in reversed(stages):
        for r in np.flatnonzero(mask):
            error[r] = kind

    with np.errstate(all="ignore"):
        v[:, 0] = g != 0
        v[:, 1] = np.log1p(g)
        v[:, 2] = (num("wins") + 5) / (g + 10)
        cg = num("champ_games")
        v[:, 3] = np.log1p(cg)
        v[:, 4] = (num("champ_wins") + 5) / (10 + cg)
        v[:, 5:10] = role_vals / np.maximum(1, g)[:, None]
        rg = num("recent_games")
        v[:, 10] = rg / 20
        v[:, 11] = (num("recent_wins") + 5) / (10 + rg)
        v[:, 12] = num("session_games") / 10
        v[:, 13] = flt["skill"][0]
        v[:, 14] = np.where(g != 0, flt["skill_var"][0], 0)
        for k, r in enumerate(RESIDUALS):
            v[:, 15 + k] = flt[r + "_residual"][0]
        v[:, 20] = np.where(ranked_null, np.nan, ranked)
        v[:, 21] = np.where(ranked, mmr / 3000, 0)
    return match, np.where(slot < 0, slot + 10, slot), v.astype(np.float32), error


_KEY_COLUMNS = ("match_id", "frame_idx", "is_terminal_partial")


def read_games_columnar(lake, data, mmap_dir=None):
    """Columnar NumPy `read_games` (no per-frame Python rows) with structure and form.

    When `mmap_dir` or `RIFT_ML_MMAP_DIR` is set, encoded tensors are streamed into an
    unlinked read-write `np.memmap` file so large lakes stay file-backed and reclaimable
    under memory pressure instead of pinning tens of gigabytes of anonymous RAM.
    """
    lake = Path(lake)
    matches = pq.read_table(lake / "matches.parquet", columns=list(MATCH_KEYS)).to_pylist()
    timeline_ids = set(
        pq.read_table(lake / "frames.parquet", columns=["match_id"])["match_id"].unique().to_pylist()
    )
    forms = F.read_form(lake, timeline_ids)
    by_id = {m["match_id"]: m for m in matches}
    ids = list(by_id)
    match_index = pa.array(ids, pa.string())
    match_rows = [by_id[i] for i in ids]
    creation = np.array([m["creation_ms"] for m in match_rows], np.int64)
    patch_map = {p: i for i, p in enumerate(data["patches"].tolist())}
    champ_map = {int(c): i for i, c in enumerate(data["champions_ids"].tolist())}
    champ_avail = data["champions_raw"].any(-1)
    n_champs = len(data["champions_ids"])
    n_items = len(data["items_ids"])
    patch_of = np.array([patch_map.get(m["patch"], -1) for m in match_rows], np.int64)

    h_match, h_slot, h_vec, h_err = _history_arrays(lake, match_index, creation, forms)
    structures = F.read_structure(lake, timeline_ids)
    empty = (np.zeros(0, np.int64), np.zeros(0, np.int8))
    legendary = F.legendary_lookup(data)
    n_dragons = len(F.DRAGON_TYPES)
    h_order = np.argsort(h_match, kind="stable")
    h_sorted = h_match[h_order]
    h_start = np.searchsorted(h_sorted, np.arange(len(ids)), "left")
    h_end = np.searchsorted(h_sorted, np.arange(len(ids)), "right")
    popped = np.zeros(len(ids), bool)

    mmap_dir = mmap_dir or os.getenv("RIFT_ML_MMAP_DIR")
    mmap_path = None
    mmap_file = None
    mmap_meta = []
    mmap_rows = 0
    if mmap_dir:
        Path(mmap_dir).mkdir(parents=True, exist_ok=True)
        fd, mmap_path = tempfile.mkstemp(prefix="games_x_", suffix=".f32", dir=str(mmap_dir))
        mmap_file = os.fdopen(fd, "wb")

    games = []
    skipped = {}

    def finish(m, blocks, fidx):
        nonlocal mmap_rows
        match = match_rows[m]
        p = patch_of[m]
        if p < 0:
            # Outside C1 (e.g. a patch newer than training): skip and count, like the legacy reader.
            skipped[match["patch"]] = skipped.get(match["patch"], 0) + 1
            return
        x = np.empty((1 + sum(len(b) for b, _ in blocks), 10, len(F.FIELDS)), np.float32)
        x[0] = 0
        np.concatenate([b for b, _ in blocks], out=x[1:])
        if structures is not None:
            stamps = np.concatenate([t for _, t in blocks])
            counts = F.structure_counts(structures.get(match["match_id"], empty), stamps)
            for side in range(2):
                values = np.empty((len(stamps), len(F.STRUCTURE)), np.float64)
                values[:, 0] = 1.0
                values[:, 1:4] = counts[:, 3 * side : 3 * side + 3] / 10
                values[:, 4] = counts[:, 6 + side] / 2
                values[:, 5:] = counts[:, 8 + n_dragons * side : 8 + n_dragons * (side + 1)]
                x[1:, 5 * side : 5 * side + 5, F.IDX_STRUCTURE : F.IDX_LEGENDARIES] = values.astype(
                    np.float32
                )[:, None]
        for s, c in enumerate(match["champions"]):
            i = champ_map.get(c)
            if i is None or not champ_avail[p, i]:
                raise ValueError("Champion absent on patch")
            x[:, s, 2] = p * n_champs + i
        if not popped[m]:
            popped[m] = True
            for r in h_order[h_start[m] : h_end[m]]:
                if h_err[r] is not None:
                    kind, message = h_err[r]
                    raise kind(message)
                x[:, h_slot[r], F.HISTORY :] = h_vec[r]
        F.derive(x, out=x)
        game = F.Game(match, fidx, x)
        F.assign_roles(game, {})
        if mmap_file is not None:
            mmap_file.write(np.ascontiguousarray(game.x, dtype="<f4").tobytes())
            mmap_meta.append((match, fidx, mmap_rows, len(game.x)))
            mmap_rows += len(game.x)
        else:
            games.append(game)

    pf = pq.ParquetFile(lake / "frames.parquet")
    names = set(pf.schema_arrow.names)
    columns = [
        *(c for c in _KEY_COLUMNS if c in names), "timestamp_ms", "items", *F.NON_STAT_PLAYER,
        "champion_stats", "turrets_remaining", "inhibitor_respawn_s", *F.OBJECTIVE_COUNT_KEYS,
        "baron_buff_s", "elder_buff_s",
        *(k + "_last_ms" for k in F.RECENT if k + "_last_ms" in names),
    ]
    open_game = None  # (match index, [blocks], [frame_idx], last frame_idx)
    try:
        for rg in range(pf.metadata.num_row_groups):
            table = pf.read_row_group(rg, columns=columns)
            if "is_terminal_partial" in names:
                partial = pc.fill_null(_combine(table["is_terminal_partial"]), False)
                table = table.filter(pc.invert(partial))
            if not table.num_rows:
                continue
            mids = _combine(table["match_id"])
            m = pc.index_in(mids, value_set=match_index)
            if m.null_count:
                missing = pc.filter(mids, m.is_null())[0].as_py()
                # Earlier frames still form games before Python reaches the missing id.
                raise KeyError(missing)
            m = m.to_numpy().astype(np.int64)
            fidx_col = _combine(table["frame_idx"])
            if fidx_col.null_count:
                raise TypeError("'<=' not supported between instances of 'NoneType' and 'int'")
            fidx = fidx_col.to_numpy().astype(np.int64)
            block, stamp = _frame_block(table, np.maximum(patch_of[m], 0) * n_items, data, legendary)
            cuts = np.flatnonzero(m[1:] != m[:-1]) + 1
            starts = np.concatenate(([0], cuts))
            ends = np.concatenate((cuts, [len(m)]))
            for s, e in zip(starts, ends):
                run = fidx[s:e]
                if (np.diff(run) <= 0).any():
                    raise ValueError("Unordered frames")
                if open_game is not None and open_game[0] == m[s]:
                    if run[0] <= open_game[3]:
                        raise ValueError("Unordered frames")
                    open_game[1].append((block[s:e], stamp[s:e]))
                    open_game[2].extend(run.tolist())
                    open_game[3] = run[-1]
                    continue
                if open_game is not None:
                    finish(*open_game[:3])
                open_game = [m[s], [(block[s:e], stamp[s:e])], run.tolist(), run[-1]]
        if open_game is not None:
            finish(*open_game[:3])
        if mmap_file is not None:
            mmap_file.close()
            mmap_file = None
            if mmap_rows:
                mm = np.memmap(
                    mmap_path,
                    dtype="<f4",
                    mode="r+",
                    shape=(mmap_rows, 10, len(F.FIELDS)),
                )
                games = [F.Game(m, fidx, mm[o : o + n]) for m, fidx, o, n in mmap_meta]
    finally:
        if mmap_file is not None:
            mmap_file.close()
        if mmap_path is not None and os.path.exists(mmap_path):
            os.unlink(mmap_path)
    if len({g.match["match_id"] for g in games}) != len(games):
        raise ValueError("Expected contiguous matches")
    return F.finish_games(games, skipped)
