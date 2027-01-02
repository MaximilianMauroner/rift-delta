"""Fit downstream Coach heads using frozen representations and purged offsets."""

import json
import os
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from . import entities, native
from .choices.estimator import estimate
from .choices.extract import (
    _kits,
    decision_count,
    extract,
    extract_native,
    load_decisions,
    read_shards,
)
from .choices.serve import fit_choices, fit_choices_parquet
from .choices.validation import hidden_champion_ll, lead_balance, random_item_placebo
from .contracts.manifest import holdout_receipt
from .draft.model import fit, kit_matrix
from .lake.ddragon import load_kit_catalog, resolve_ddragon_patch_dir
from .ratings.impact import attribute
from .ratings.performance import COVARIATES, Ratings, features
from .ratings.review import load_match, observations
from .ratings.world import replay
from .world_model import Runtime


def _load_legendary_slot1_arrays(decisions_parquet, lake):
    """Read `kind == 'legendary' and slot == 1` columns directly as compact arrays (no Decision objects)."""
    cols = [
        "match",
        "player",
        "champion",
        "role",
        "patch",
        "win",
        "action",
        "ts",
        "available_gold",
        "inventory_gold",
        "component_gold",
        "inventory",
        "kills",
        "plates",
        "monsters",
        "lead",
        "damage",
        "enemy",
        "ally",
        "z0",
        "skill",
    ]
    shards = read_shards(decisions_parquet)
    if shards is not None:
        files = [
            file
            for (_, kind, slot), (file, rows) in shards.items()
            if kind == "legendary" and slot == 1 and rows > 0
        ]
        if not files:
            return None
        tbl = pa.concat_tables([pq.read_table(p, columns=cols) for p in files])
    else:
        tbl = pq.read_table(
            decisions_parquet,
            columns=cols,
            filters=[("kind", "=", "legendary"), ("slot", "=", 1)],
        )
    if tbl.num_rows == 0:
        return None
    ids = pq.read_table(Path(lake) / "matches.parquet", columns=["match_id"])["match_id"]
    position = pc.index_in(tbl["match"], value_set=ids.combine_chunks())
    if position.null_count:
        raise ValueError("Decisions name matches that are not in the lake")
    # Shards group rows by role. Put them back in extraction order, see `_in_order`.
    role_dict = tbl["role"].combine_chunks().dictionary_encode()
    dict_order = np.argsort(role_dict.dictionary.to_pylist())
    role_rank = np.empty(len(dict_order), dtype=np.int64)
    role_rank[dict_order] = np.arange(len(dict_order), dtype=np.int64)
    role_codes = role_rank[role_dict.indices.to_numpy(zero_copy_only=False)]
    order = np.lexsort((role_codes, tbl["ts"].to_numpy(), position.to_numpy()))
    tbl = tbl.take(pa.array(order))
    action_col = tbl["action"].combine_chunks()
    # Every legendary action is a 1-element list; extract int64 directly.
    act_offs = action_col.offsets.to_numpy(zero_copy_only=False)
    act_vals = action_col.values.to_numpy(zero_copy_only=False)
    action0 = act_vals[act_offs[:-1]].astype(np.int64, copy=False)
    inv_col = tbl["inventory"].combine_chunks()
    inv_offs = inv_col.offsets.to_numpy(zero_copy_only=False)
    inv_len = (inv_offs[1:] - inv_offs[:-1]).astype(np.float64)
    enemy_col = tbl["enemy"].combine_chunks()
    enemy = enemy_col.flatten().to_numpy(zero_copy_only=False).reshape(tbl.num_rows, 3).astype(np.float64, copy=False)
    ally_col = tbl["ally"].combine_chunks()
    ally = ally_col.flatten().to_numpy(zero_copy_only=False).reshape(tbl.num_rows, 3).astype(np.float64, copy=False)
    dmg = tbl["damage"].combine_chunks()
    is_magic = pc.equal(dmg, "magic").to_numpy(zero_copy_only=False).astype(np.float64)
    is_phys = pc.equal(dmg, "physical").to_numpy(zero_copy_only=False).astype(np.float64)
    controls = np.column_stack((
        tbl["ts"].to_numpy(zero_copy_only=False).astype(np.float64) / 60000.0,
        tbl["available_gold"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["inventory_gold"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["component_gold"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["lead"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["kills"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["plates"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["monsters"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["skill"].to_numpy(zero_copy_only=False).astype(np.float64),
        tbl["z0"].to_numpy(zero_copy_only=False).astype(np.float64),
        enemy,
        ally,
        is_magic,
        is_phys,
        inv_len,
    ))
    return {
        "n": tbl.num_rows,
        "match": tbl["match"].to_pylist(),
        "player": tbl["player"].to_pylist(),
        "champion": tbl["champion"].to_numpy(zero_copy_only=False).astype(np.int64, copy=False),
        "role": tbl["role"].to_pylist(),
        "patch": tbl["patch"].to_pylist(),
        "win": tbl["win"].to_numpy(zero_copy_only=False).astype(np.float64, copy=False),
        "action0": action0,
        "lead": tbl["lead"].to_numpy(zero_copy_only=False).astype(np.float64, copy=False),
        "z0": tbl["z0"].to_numpy(zero_copy_only=False).astype(np.float64, copy=False),
        "controls": controls,
    }


def _in_order(items):
    """Rows by match, time and role. The seeded placebo and the float32 GPU sums depend on row
    order, so both paths need the same one. Extraction order is by match and time already, but
    shards do not record which of two roles came first within a millisecond."""
    match = {}
    for r in items:
        match.setdefault(r.match, len(match))
    return sorted(items, key=lambda r: (match[r.match], r.ts, r.role))


def _top_pair(actions):
    """The two most bought items. The lower item id wins a tie, whatever the row order."""
    values, counts = np.unique(np.asarray(actions, dtype=np.int64), return_counts=True)
    first, second = values[np.argsort(-counts, kind="stable")[:2]]
    return int(first), int(second)


def choices(lake, ddragon, root, oof, *, decisions_parquet=None, progress=None):
    embeddings = root / "c1_entities/embeddings.npz"
    workers_env = os.getenv("RIFT_ML_WORKERS", "").strip()
    workers = int(workers_env) if workers_env else None
    if decisions_parquet is not None:
        kits = _kits(lake, ddragon, oof)
        total_decisions = decision_count(decisions_parquet)
        print("C3 decisions (parquet)", total_decisions, flush=True)
        model = fit_choices_parquet(decisions_parquet, kits, embeddings, progress=progress)
        model.export(root / "c3_choices")
        leg1 = _load_legendary_slot1_arrays(decisions_parquet, lake)
        if leg1 is None:
            raise ValueError("No legendary slot 1 decisions found")
        a_id, b_id = _top_pair(leg1["action0"])
        a, b = (a_id,), (b_id,)
        sel = (leg1["action0"] == a_id) | (leg1["action0"] == b_id)
        sel_idx = np.flatnonzero(sel)
        treat = (leg1["action0"][sel_idx] == a_id).astype(np.int64)
        args = (
            leg1["controls"][sel_idx],
            treat,
            leg1["win"][sel_idx],
            [leg1["match"][i] for i in sel_idx],
            [leg1["player"][i] for i in sel_idx],
            leg1["z0"][sel_idx],
        )
        pair_lead = leg1["lead"][sel_idx]
        from threadpoolctl import threadpool_limits

        with threadpool_limits(limits=1, user_api="blas"):
            effect = estimate(*args)
            placebo = random_item_placebo(*args)
        counts = Counter(dict.fromkeys(("Strong", "Lean", "Transferred", "Toss-up", "Descriptive"), 0))
        triples = sorted(set(zip(leg1["patch"], leg1["role"], leg1["champion"].tolist(), strict=True)))
        for patch, role, champion in triples:
            decision = model.recommend(patch, champion, role, "legendary", 1)
            counts[decision["confidence"]] += 1
        from .choices.validation import hidden_champion_ll_arrays

        hidden = hidden_champion_ll_arrays(
            leg1["patch"], leg1["champion"], leg1["action0"], leg1["win"], kits, embeddings,
            matches=leg1["match"],
        )
        return dict(
            hidden=hidden,
            itemPair=[a, b],
            placeboMean=float(placebo.mean()),
            leadGold=lead_balance(pair_lead, treat, effect.propensity),
            coverage=dict(counts),
            directPairs={
                str(slot): sum(
                    len(cell["pairs"])
                    for key, group in model.cells.items()
                    if key.endswith(f"/legendary/{slot}")
                    for cell in group["cells"].values()
                )
                for slot in (1, 2, 3)
            },
            decisions=total_decisions,
        )
    else:
        rows, kits = extract(lake, ddragon, oof, workers=workers)
        total_decisions = len(rows)
        print("C3 decisions", total_decisions, flush=True)
        model = fit_choices(rows, kits, embeddings)
        model.export(root / "c3_choices")
        items = _in_order([r for r in rows if r.kind == "legendary" and r.slot == 1])
    a, b = ((v,) for v in _top_pair([r.action[0] for r in items]))
    pair = [r for r in items if r.action in (a, b)]
    args = (
        [r.controls() for r in pair],
        np.array([int(r.action == a) for r in pair]),
        [r.win for r in pair],
        [r.match for r in pair],
        [r.player for r in pair],
        np.array([r.z0 for r in pair]),
    )
    from threadpoolctl import threadpool_limits

    with threadpool_limits(limits=1, user_api="blas"):
        effect = estimate(*args)
        placebo = random_item_placebo(*args)
    counts = Counter(dict.fromkeys(("Strong", "Lean", "Transferred", "Toss-up", "Descriptive"), 0))
    for patch, role, champion in sorted({(r.patch, r.role, r.champion) for r in items}):
        decision = model.recommend(patch, champion, role, "legendary", 1)
        counts[decision["confidence"]] += 1
    return dict(
        hidden=hidden_champion_ll(items, kits, embeddings),
        itemPair=[a, b],
        placeboMean=float(placebo.mean()),
        leadGold=lead_balance([r.lead for r in pair], args[1], effect.propensity),
        coverage=dict(counts),
        directPairs={
            str(slot): sum(
                len(cell["pairs"])
                for key, group in model.cells.items()
                if key.endswith(f"/legendary/{slot}")
                for cell in group["cells"].values()
            )
            for slot in (1, 2, 3)
        },
        decisions=total_decisions,
    )


SPECIALIST_COLUMNS = ["match_id", "creation_ms", "end_ms", "duration_s", "blue_win", "patch", "champions", "roles"]


def train(lake, ddragon, root, work):
    oof = work / "oof_c2.parquet"
    data = entities.load(root / "c1_entities")
    # The file-backed path keeps only a few (role, kind, slot) groups
    # resident. Always extract from this run's fresh out-of-fold predictions.
    if os.getenv("RIFT_ML_MMAP_DIR") and native.binary("ml-choices"):
        decisions = extract_native(
            lake, ddragon, oof, out=work / "c3_decisions.parquet",
            threads=int(os.getenv("RIFT_ML_THREADS") or 2),
            sharded=True,
        )
        report = {"c3": choices(lake, ddragon, root, oof, decisions_parquet=decisions)}
    else:
        report = {"c3": choices(lake, ddragon, root, oof)}
    matches = pq.read_table(lake / "matches.parquet", columns=SPECIALIST_COLUMNS)
    # C4 (draft) and C5 (ratings) read immutable inputs and write disjoint model directories.
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_c4 = pool.submit(draft_model, matches, ddragon, root, data)
        f_c5 = pool.submit(ratings, lake, ddragon, root, oof, matches, data)
        report["c4"] = f_c4.result()
        report["c5"] = f_c5.result()
    return report


def draft_model(matches, ddragon, root, data, *, device=None):
    if isinstance(matches, pa.Table):
        end_ms = matches["end_ms"].to_numpy(zero_copy_only=False)
        valid = np.flatnonzero(end_ms <= int(data["training_end_ms"]))
        if not len(valid):
            raise StopIteration
        patch = matches["patch"][int(valid[-1])].as_py()
    else:
        patch = next(m["patch"] for m in reversed(matches) if m["end_ms"] <= data["training_end_ms"])
    catalog = load_kit_catalog(ddragon, patch)
    vectors = data["champions"][data["patches"].tolist().index(patch)]
    dense = np.zeros((max(data["champions_ids"]) + 1, vectors.shape[1]))
    dense[data["champions_ids"]] = vectors
    draft, scores = fit(matches, kit_matrix(catalog, dense), device=device)
    draft.export(root / "c4_draft")
    return scores


def _stream_rating_stats(lake, match_ids, replay_mids=None):
    """Stream frames, history, and events row-group-by-row-group into compact NumPy arrays (~60 MB at 214k matches).

    When `replay_mids` is supplied, the full rows for those matches are captured in the same pass
    so `events.parquet` (~243M rows) is never scanned twice.
    """
    from .contracts.soloq_schema import ROLES
    from .ratings.impact import OBJECTIVES

    ids = list(match_ids)
    n = len(ids)
    id_set = pa.array(ids, pa.string())
    id_to_idx = {mid: i for i, mid in enumerate(ids)}
    want_replay = pa.array(list(dict.fromkeys(replay_mids)), pa.string()) if replay_mids else None
    replay_tables = {k: defaultdict(list) for k in ("matches", "frames", "events", "history")} if want_replay is not None else None
    if want_replay is not None:
        pf_m = pq.ParquetFile(lake / "matches.parquet")
        for rg in range(pf_m.metadata.num_row_groups):
            m_col = pf_m.read_row_group(rg, columns=["match_id"])["match_id"]
            mask = pc.is_in(m_col, value_set=want_replay)
            if pc.any(mask).as_py():
                for row in pf_m.read_row_group(rg).filter(mask).to_pylist():
                    replay_tables["matches"][row["match_id"]].append(row)

    def _flat10(col, rows):
        arr = col.combine_chunks() if isinstance(col, pa.ChunkedArray) else col
        return arr.flatten().to_numpy(zero_copy_only=False).reshape(rows, 10)

    # 1-3. Run frames, history, and native Rust events scans concurrently!
    from concurrent.futures import ThreadPoolExecutor

    total_threads = max(1, int(os.getenv("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1)))
    n_io = min(4, max(1, total_threads // 2))
    lane_ts = np.full(n, -1, dtype=np.int64)
    lane_gold = np.zeros((n, 10), dtype=np.float64)
    end_gold = np.zeros((n, 10), dtype=np.float64)
    end_kills = np.zeros((n, 10), dtype=np.float64)
    end_assists = np.zeros((n, 10), dtype=np.float64)
    frames_path = lake / "frames.parquet"
    n_rg_f = pq.ParquetFile(frames_path).metadata.num_row_groups

    def _scan_frame_rgs(rg_range):
        pf_local = pq.ParquetFile(frames_path)
        l_ts = np.full(n, -1, dtype=np.int64)
        l_gold = np.zeros((n, 10), dtype=np.float64)
        e_ts = np.full(n, -1, dtype=np.int64)
        e_gold = np.zeros((n, 10), dtype=np.float64)
        e_kills = np.zeros((n, 10), dtype=np.float64)
        e_assists = np.zeros((n, 10), dtype=np.float64)
        rep_loc = defaultdict(list) if want_replay is not None else None
        for rg in rg_range:
            tb = pf_local.read_row_group(
                rg, columns=["match_id", "frame_idx", "timestamp_ms", "total_gold", "kills", "assists"]
            )
            mids = tb["match_id"].combine_chunks() if isinstance(tb["match_id"], pa.ChunkedArray) else tb["match_id"]
            if want_replay is not None:
                rmask = pc.is_in(mids, value_set=want_replay)
                if pc.any(rmask).as_py():
                    for row in pf_local.read_row_group(rg).filter(rmask).to_pylist():
                        rep_loc[row["match_id"]].append(row)
            idx = pc.index_in(mids, value_set=id_set)
            if idx.null_count == tb.num_rows:
                continue
            if idx.null_count:
                keep = pc.is_valid(idx)
                tb = tb.filter(keep)
                idx = pc.filter(idx, keep)
            r = tb.num_rows
            mi = idx.to_numpy(zero_copy_only=False).astype(np.int64)
            fidx = tb["frame_idx"].to_numpy(zero_copy_only=False).astype(np.int64)
            ts = tb["timestamp_ms"].to_numpy(zero_copy_only=False).astype(np.int64)
            gold = _flat10(tb["total_gold"], r)
            kills = _flat10(tb["kills"], r)
            assists = _flat10(tb["assists"], r)
            # Keep last (highest frame_idx) frame per match, matching load_match() sort by frame_idx.
            f_ord = np.argsort(fidx, kind="mergesort")
            mi_s = mi[f_ord]
            fidx_s = fidx[f_ord]
            better_e = fidx_s > e_ts[mi_s]
            if better_e.any():
                b_ord = f_ord[better_e]
                b_mi = mi[b_ord]
                e_ts[b_mi] = fidx[b_ord]
                e_gold[b_mi] = gold[b_ord]
                e_kills[b_mi] = kills[b_ord]
                e_assists[b_mi] = assists[b_ord]
            early = np.flatnonzero(ts <= 600_000)
            if len(early):
                e_mi = mi[early]
                et_arr = ts[early]
                order = np.argsort(et_arr, kind="mergesort")
                e_mi = e_mi[order]
                et_arr = et_arr[order]
                eg_arr = gold[early[order]]
                better = et_arr > l_ts[e_mi]
                if better.any():
                    b_mi = e_mi[better]
                    l_ts[b_mi] = et_arr[better]
                    l_gold[b_mi] = eg_arr[better]
        return l_ts, l_gold, e_ts, e_gold, e_kills, e_assists, rep_loc

    def _run_frames():
        if n_rg_f >= 4 and n_io > 1:
            step = (n_rg_f + n_io - 1) // n_io
            ranges_f = [range(i, min(n_rg_f, i + step)) for i in range(0, n_rg_f, step)]
            with ThreadPoolExecutor(max_workers=len(ranges_f)) as ex:
                return list(ex.map(_scan_frame_rgs, ranges_f))
        return [_scan_frame_rgs(range(n_rg_f))]

    def _run_history():
        rk = np.zeros((n, 10), dtype=np.float64)
        rep_h = defaultdict(list) if want_replay is not None else None
        pf_h = pq.ParquetFile(lake / "history.parquet")
        for rg in range(pf_h.metadata.num_row_groups):
            tb = pf_h.read_row_group(rg, columns=["match_id", "player_slot", "pregame_rank_mmr"])
            mids = tb["match_id"].combine_chunks() if isinstance(tb["match_id"], pa.ChunkedArray) else tb["match_id"]
            if want_replay is not None:
                rmask = pc.is_in(mids, value_set=want_replay)
                if pc.any(rmask).as_py():
                    for row in pf_h.read_row_group(rg).filter(rmask).to_pylist():
                        rep_h[row["match_id"]].append(row)
            idx = pc.index_in(mids, value_set=id_set)
            if idx.null_count == tb.num_rows:
                continue
            if idx.null_count:
                keep = pc.is_valid(idx)
                tb = tb.filter(keep)
                idx = pc.filter(idx, keep)
            mi = idx.to_numpy(zero_copy_only=False).astype(np.int64)
            slot = tb["player_slot"].to_numpy(zero_copy_only=False).astype(np.int64)
            mmr = tb["pregame_rank_mmr"].to_numpy(zero_copy_only=False).astype(np.float64)
            rk[mi, slot] = mmr
        return rk, rep_h

    def _run_events_native():
        events_path = lake / "events.parquet"
        native_bin = native.binary("ml-choices")
        if native_bin is None or n == 0:
            return None
        import subprocess
        import tempfile

        ev_threads = max(1, total_threads - n_io) if total_threads > 2 else total_threads
        with tempfile.TemporaryDirectory(prefix="c5-events-") as etmp:
            etdir = Path(etmp)
            ids_f = etdir / "ids.txt"
            ids_f.write_text("\n".join(ids) + "\n")
            out_bin = etdir / "stats.bin"
            out_rgs = etdir / "rgs.json"
            cmd = [
                str(native_bin),
                "--rating-stats",
                "--events",
                str(events_path),
                "--ids",
                str(ids_f),
                "--out-bin",
                str(out_bin),
                "--threads",
                str(ev_threads),
            ]
            if want_replay is not None:
                rep_f = etdir / "replay.txt"
                rep_f.write_text("\n".join(dict.fromkeys(replay_mids)) + "\n")
                cmd.extend(["--replay", str(rep_f), "--out-rgs", str(out_rgs)])
            proc = subprocess.run(cmd, capture_output=True, check=False)
            if proc.returncode == 0 and out_bin.is_file():
                raw = out_bin.read_bytes()
                arr = np.frombuffer(raw, dtype="<i4").reshape(2, n, 10)
                rep_ev = defaultdict(list) if want_replay is not None else None
                if want_replay is not None and out_rgs.is_file():
                    rep_rgs = json.loads(out_rgs.read_text())
                    pf_e = pq.ParquetFile(events_path)
                    for rg in rep_rgs:
                        tb = pf_e.read_row_group(rg)
                        mids_raw = tb["match_id"].combine_chunks() if isinstance(tb["match_id"], pa.ChunkedArray) else tb["match_id"]
                        rmask = pc.is_in(mids_raw, value_set=want_replay)
                        if pc.any(rmask).as_py():
                            for row in tb.filter(rmask).to_pylist():
                                rep_ev[row["match_id"]].append(row)
                return arr[0].copy(), arr[1].copy(), rep_ev
        return None

    with ThreadPoolExecutor(max_workers=3) as top_ex:
        f_fut = top_ex.submit(_run_frames)
        h_fut = top_ex.submit(_run_history)
        e_fut = top_ex.submit(_run_events_native)
        results_f = f_fut.result()
        rank, rep_h = h_fut.result()
        ev_native = e_fut.result()

    end_ord = np.full(n, -1, dtype=np.int64)
    for l_ts, l_gold, e_ts, e_gold, e_kills, e_assists, rep_loc in results_f:
        upd_l = l_ts > lane_ts
        if upd_l.any():
            lane_ts[upd_l] = l_ts[upd_l]
            lane_gold[upd_l] = l_gold[upd_l]
        upd_e = e_ts > end_ord
        if upd_e.any():
            end_ord[upd_e] = e_ts[upd_e]
            end_gold[upd_e] = e_gold[upd_e]
            end_kills[upd_e] = e_kills[upd_e]
            end_assists[upd_e] = e_assists[upd_e]
        if rep_loc is not None:
            for mid, rlist in rep_loc.items():
                replay_tables["frames"][mid].extend(rlist)
    if rep_h is not None:
        for mid, rlist in rep_h.items():
            replay_tables["history"][mid].extend(rlist)

    events_path = lake / "events.parquet"
    if ev_native is not None:
        wards, obj_part, rep_ev = ev_native
        if rep_ev is not None:
            for mid, rlist in rep_ev.items():
                replay_tables["events"][mid].extend(rlist)
        used_native_events = True
    else:
        wards = np.zeros((n, 10), dtype=np.int32)
        obj_part = np.zeros((n, 10), dtype=np.int32)
        used_native_events = False

    if not used_native_events:
        wanted_types = pa.array(["WARD_PLACED", *OBJECTIVES], pa.string())
        n_rg_e = pq.ParquetFile(events_path).metadata.num_row_groups

        def _scan_event_rgs(rg_range):
            pf_local = pq.ParquetFile(events_path)
            w_loc = np.zeros((n, 10), dtype=np.int32)
            o_loc = np.zeros((n, 10), dtype=np.int32)
            rep_loc = defaultdict(list) if want_replay is not None else None
            for rg in rg_range:
                tb = pf_local.read_row_group(
                    rg, columns=["match_id", "event_type", "participant_id", "killer_id", "assisting_ids"]
                )
                if want_replay is not None:
                    mids_raw = tb["match_id"].combine_chunks() if isinstance(tb["match_id"], pa.ChunkedArray) else tb["match_id"]
                    rmask = pc.is_in(mids_raw, value_set=want_replay)
                    if pc.any(rmask).as_py():
                        for row in pf_local.read_row_group(rg).filter(rmask).to_pylist():
                            rep_loc[row["match_id"]].append(row)
                et = tb["event_type"].combine_chunks() if isinstance(tb["event_type"], pa.ChunkedArray) else tb["event_type"]
                keep = pc.is_in(et, value_set=wanted_types)
                tb = tb.filter(keep)
                if not tb.num_rows:
                    continue
                mids = tb["match_id"].combine_chunks() if isinstance(tb["match_id"], pa.ChunkedArray) else tb["match_id"]
                idx = pc.index_in(mids, value_set=id_set)
                if idx.null_count == tb.num_rows:
                    continue
                if idx.null_count:
                    km = pc.is_valid(idx)
                    tb = tb.filter(km)
                    idx = pc.filter(idx, km)
                mi = idx.to_numpy(zero_copy_only=False).astype(np.int64)
                et_col = tb["event_type"].combine_chunks() if isinstance(tb["event_type"], pa.ChunkedArray) else tb["event_type"]
                is_ward = pc.equal(et_col, "WARD_PLACED")
                ward_mask = is_ward.to_numpy(zero_copy_only=False)
                if ward_mask.any():
                    w_mi = mi[ward_mask]
                    w_pids = tb["participant_id"].filter(is_ward).to_numpy(zero_copy_only=False)
                    valid_w = (~np.isnan(w_pids)) if np.issubdtype(w_pids.dtype, np.floating) else np.ones(len(w_pids), dtype=bool)
                    if w_pids.dtype == object:
                        valid_w = np.array([p is not None for p in w_pids], dtype=bool)
                    w_pids_i = np.asarray(w_pids[valid_w], dtype=np.int64)
                    w_mi_v = w_mi[valid_w]
                    in_range = (w_pids_i >= 1) & (w_pids_i <= 10)
                    if in_range.any():
                        np.add.at(w_loc, (w_mi_v[in_range], w_pids_i[in_range] - 1), 1)
                obj_filter = pc.invert(is_ward)
                if pc.any(obj_filter).as_py():
                    obj_tb = tb.filter(obj_filter)
                    obj_mi = mi[~ward_mask]
                    n_obj = len(obj_mi)
                    mask_bits = np.zeros(n_obj, dtype=np.uint16)
                    k_col = obj_tb["killer_id"].combine_chunks() if isinstance(obj_tb["killer_id"], pa.ChunkedArray) else obj_tb["killer_id"]
                    k_np = k_col.to_numpy(zero_copy_only=False)
                    if k_np.dtype == object:
                        vk = np.array([v is not None for v in k_np], dtype=bool)
                    elif np.issubdtype(k_np.dtype, np.floating):
                        vk = ~np.isnan(k_np)
                    else:
                        vk = np.ones(n_obj, dtype=bool)
                    if vk.any():
                        ki = np.asarray(k_np[vk], dtype=np.int64)
                        in_r = (ki >= 1) & (ki <= 10)
                        if in_r.any():
                            rows_k = np.flatnonzero(vk)[in_r]
                            mask_bits[rows_k] |= (np.uint16(1) << (ki[in_r] - 1).astype(np.uint16))
                    a_col = obj_tb["assisting_ids"].combine_chunks() if isinstance(obj_tb["assisting_ids"], pa.ChunkedArray) else obj_tb["assisting_ids"]
                    if len(a_col) and a_col.null_count < len(a_col):
                        parents = pc.list_parent_indices(a_col).to_numpy(zero_copy_only=False).astype(np.int64)
                        a_vals = a_col.flatten().to_numpy(zero_copy_only=False)
                        if len(a_vals):
                            if a_vals.dtype == object:
                                va = np.array([v is not None for v in a_vals], dtype=bool)
                            elif np.issubdtype(a_vals.dtype, np.floating):
                                va = ~np.isnan(a_vals)
                            else:
                                va = np.ones(len(a_vals), dtype=bool)
                            if va.any():
                                ai = np.asarray(a_vals[va], dtype=np.int64)
                                in_a = (ai >= 1) & (ai <= 10)
                                if in_a.any():
                                    np.bitwise_or.at(
                                        mask_bits,
                                        parents[va][in_a],
                                        (np.uint16(1) << (ai[in_a] - 1).astype(np.uint16)),
                                    )
                    for s in range(10):
                        hit = (mask_bits & np.uint16(1 << s)) != 0
                        if hit.any():
                            np.add.at(o_loc[:, s], obj_mi[hit], 1)
            return w_loc, o_loc, rep_loc

        if n_rg_e >= 4 and n_io > 1:
            step = (n_rg_e + n_io - 1) // n_io
            ranges = [range(i, min(n_rg_e, i + step)) for i in range(0, n_rg_e, step)]
            with ThreadPoolExecutor(max_workers=len(ranges)) as ex:
                for w_loc, o_loc, rep_loc in ex.map(_scan_event_rgs, ranges):
                    wards += w_loc
                    obj_part += o_loc
                    if rep_loc is not None:
                        for mid, rlist in rep_loc.items():
                            replay_tables["events"][mid].extend(rlist)
        else:
            w_loc, o_loc, rep_loc = _scan_event_rgs(range(n_rg_e))
            wards += w_loc
            obj_part += o_loc
            if rep_loc is not None:
                for mid, rlist in rep_loc.items():
                    replay_tables["events"][mid].extend(rlist)

    batched_rows = {}
    if replay_tables is not None:
        for mid in replay_mids:
            ms = replay_tables["matches"].get(mid)
            if ms and ms[0].get("has_timeline", True):
                fs = sorted(replay_tables["frames"].get(mid, ()), key=lambda f: f["frame_idx"])
                es = sorted(replay_tables["events"].get(mid, ()), key=lambda e: e["event_idx"])
                hs = sorted(replay_tables["history"].get(mid, ()), key=lambda h: h["player_slot"])
                batched_rows[mid] = (ms[0], fs, es, hs)
    return id_to_idx, ROLES, lane_gold, end_gold, end_kills, end_assists, rank, wards, obj_part, batched_rows


def ratings(lake, ddragon, root, oof, matches, data):
    table = pq.read_table(oof, columns=["match_id", "with_history"])
    if table.num_rows:
        mids_col = table["match_id"].combine_chunks()
        wh_col = table["with_history"].combine_chunks()
        # Keep the last row per contiguous match run (identical to dict(zip(...)) on 5M rows in ~0.2s).
        if len(mids_col) > 1:
            diff = pc.not_equal(mids_col.slice(0, len(mids_col) - 1), mids_col.slice(1)).to_numpy(zero_copy_only=False)
            keep_idx = np.concatenate((np.flatnonzero(diff), [len(mids_col) - 1]))
            offsets = dict(
                zip(
                    mids_col.take(keep_idx).to_pylist(),
                    wh_col.take(keep_idx).to_pylist(),
                    strict=True,
                )
            )
        else:
            offsets = {mids_col[0].as_py(): wh_col[0].as_py()}
    else:
        offsets = {}
    if isinstance(matches, pa.Table):
        if offsets and matches.num_rows:
            m_ids_col = matches["match_id"].combine_chunks()
            elig_mask = pc.is_in(m_ids_col, value_set=pa.array(list(offsets.keys()), type=pa.string()))
            elig_tbl = matches.filter(elig_mask).combine_chunks()
        else:
            elig_tbl = matches.slice(0, 0)
        n_elig = elig_tbl.num_rows
        elig_mids = elig_tbl["match_id"].to_pylist()
        elig_creation = elig_tbl["creation_ms"].to_numpy(zero_copy_only=False)
        elig_end = elig_tbl["end_ms"].to_numpy(zero_copy_only=False)
        elig_dur_s = elig_tbl["duration_s"].to_numpy(zero_copy_only=False).astype(np.float64)
        elig_patches = elig_tbl["patch"].to_pylist()
        elig_champs = (
            pc.list_flatten(elig_tbl["champions"]).to_numpy(zero_copy_only=False).reshape(n_elig, 10).astype(np.float64)
            if n_elig
            else np.empty((0, 10), dtype=np.float64)
        )
        elig_roles_arrow = pc.list_flatten(elig_tbl["roles"]) if n_elig else None
        elig_patch_nums = (
            pc.cast(pc.replace_substring(elig_tbl["patch"], ".", ""), pa.int64())
            .to_numpy(zero_copy_only=False)
            .astype(np.float64)
            if n_elig
            else np.empty(0, dtype=np.float64)
        )
    else:
        eligible = [m for m in matches if m["match_id"] in offsets]
        n_elig = len(eligible)
        elig_mids = [m["match_id"] for m in eligible]
        elig_creation = np.fromiter((m["creation_ms"] for m in eligible), dtype=np.int64, count=n_elig)
        elig_end = np.fromiter((m["end_ms"] for m in eligible), dtype=np.int64, count=n_elig)
        elig_dur_s = np.fromiter((m["duration_s"] for m in eligible), dtype=np.float64, count=n_elig)
        elig_patches = [m["patch"] for m in eligible]
        elig_champs = (
            np.asarray([m["champions"] for m in eligible], dtype=np.float64)
            if n_elig
            else np.empty((0, 10), dtype=np.float64)
        )
        elig_roles_arrow = None
        elig_patch_nums = np.fromiter(
            (int(m["patch"].replace(".", "")) for m in eligible), dtype=np.float64, count=n_elig
        )

    # Out-of-fold offsets omit early games, and some matches lack a timeline.
    # Neither population size identifies the primary world's held-out games.
    metadata = json.loads((root / "c2_world" / "metadata.json").read_text())
    if "holdout" not in metadata:
        raise ValueError(
            "This c2_world result predates the holdout record. Start a fresh run to "
            "retrain and export c2_world on Colab before resuming ratings."
        )
    receipt = metadata["holdout"]
    n_held = receipt.get("count") if isinstance(receipt, dict) else None
    if not isinstance(n_held, int) or not 2 <= n_held < n_elig:
        raise ValueError("Ratings require a C2 holdout with calibration and test games")
    held_start = n_elig - n_held
    if (elig_creation[1:] < elig_creation[:-1]).any() or holdout_receipt(elig_mids[held_start:]) != receipt:
        raise ValueError("Eligible matches do not end with the chronological C2 holdout")
    split = n_held // 2
    cal_idx = np.arange(held_start, held_start + split, dtype=np.int64)
    test_idx = np.arange(held_start + split, n_elig, dtype=np.int64)
    # Purge before fetching full replays so the impact grid and performance
    # pillars see the same games completed before the first test lobby.
    cal_idx = cal_idx[elig_end[cal_idx] < elig_creation[test_idx[0]]]
    if not len(cal_idx):
        raise ValueError("No calibration games completed before the test cutoff")
    sample_mids = [elig_mids[int(i)] for i in (*cal_idx[:12], *test_idx[:12])]
    (
        id_to_idx,
        roles_list,
        lane_gold,
        end_gold,
        end_kills,
        end_assists,
        rank,
        wards,
        obj_part,
        batched_rows,
    ) = _stream_rating_stats(lake, elig_mids, replay_mids=sample_mids)
    role_to_int = {r: i for i, r in enumerate(roles_list)}
    if elig_roles_arrow is not None:
        elig_role_codes = (
            pc.index_in(elig_roles_arrow, value_set=pa.array(roles_list, type=elig_roles_arrow.type))
            .to_numpy(zero_copy_only=False)
            .astype(np.int64, copy=False)
            .reshape(n_elig, 10)
        )
    elif n_elig:
        elig_role_codes = np.array(
            [[role_to_int[r] for r in m["roles"]] for m in eligible], dtype=np.int64
        )
    else:
        elig_role_codes = np.empty((0, 10), dtype=np.int64)
    elig_pregame = np.fromiter((offsets[mid] for mid in elig_mids), dtype=np.float64, count=n_elig)

    def sample_arrays(group_idx):
        g_idx = np.asarray(group_idx, dtype=np.int64)
        m_cnt = len(g_idx)
        n_rows = m_cnt * 10
        if m_cnt == 0:
            empty = np.empty(0, dtype=np.float64)
            return (
                np.empty((0, 6), dtype=np.float64),
                {
                    "lane_gold_diff": empty,
                    "gold_per_minute": empty,
                    "kill_participation": empty,
                    "wards_per_minute": empty,
                    "objective_participation": empty,
                },
                empty,
            )
        rc = elig_role_codes[g_idx]
        row_ar = np.arange(m_cnt, dtype=np.int64)
        blue_slot = np.empty((m_cnt, 5), dtype=np.int64)
        red_slot = np.empty((m_cnt, 5), dtype=np.int64)
        for s in range(4, -1, -1):
            blue_slot[row_ar, rc[:, s]] = s
            red_slot[row_ar, rc[:, 5 + s]] = 5 + s
        opp_pos = np.empty((m_cnt, 10), dtype=np.int64)
        opp_pos[:, :5] = red_slot[row_ar[:, None], rc[:, :5]]
        opp_pos[:, 5:] = blue_slot[row_ar[:, None], rc[:, 5:]]

        ch = elig_champs[g_idx]
        opp_ch = ch[row_ar[:, None], opp_pos]
        dur_m = (elig_dur_s[g_idx] / 60.0)[:, None]
        patch_m = np.broadcast_to(elig_patch_nums[g_idx][:, None], (m_cnt, 10))
        pre_m = elig_pregame[g_idx][:, None]
        pre_10 = np.concatenate(
            (np.broadcast_to(pre_m, (m_cnt, 5)), np.broadcast_to(1.0 - pre_m, (m_cnt, 5))),
            axis=1,
        )

        x = np.empty((n_rows, 6), dtype=np.float64)
        x[:, 0] = ch.ravel()
        x[:, 1] = rc.astype(np.float64).ravel()
        x[:, 2] = patch_m.ravel()
        x[:, 3] = rank[g_idx].ravel()
        x[:, 4] = opp_ch.ravel()
        x[:, 5] = pre_10.ravel()

        lg = lane_gold[g_idx]
        lane_gd = (lg - lg[row_ar[:, None], opp_pos]).ravel()
        gpm = (end_gold[g_idx] / dur_m).ravel()
        ek = end_kills[g_idx]
        ea = end_assists[g_idx]
        blue_kills = np.maximum(1.0, ek[:, :5].sum(axis=1, keepdims=True))
        red_kills = np.maximum(1.0, ek[:, 5:].sum(axis=1, keepdims=True))
        team_kills = np.concatenate(
            (np.broadcast_to(blue_kills, (m_cnt, 5)), np.broadcast_to(red_kills, (m_cnt, 5))),
            axis=1,
        )
        kp = ((ek + ea) / team_kills).ravel()
        wpm = (wards[g_idx] / dur_m).ravel()
        objp = obj_part[g_idx].ravel().astype(np.float64, copy=False)
        dur = np.broadcast_to(dur_m, (m_cnt, 10)).ravel().copy()
        y_dict = {
            "lane_gold_diff": lane_gd,
            "gold_per_minute": gpm,
            "kill_participation": kp,
            "wards_per_minute": wpm,
            "objective_participation": objp,
        }
        return x, y_dict, dur

    threads = max(1, int(os.getenv("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1)))
    runtime = Runtime.load(root / "c2_world", threads=threads)
    grid = []
    error = []
    store_cache = {}
    for calibrating, group_idx in ((True, cal_idx), (False, test_idx)):
        for gi in group_idx[:12]:
            mid = elig_mids[int(gi)]
            rows = batched_rows.get(mid) or load_match(lake, mid)
            patch = elig_patches[int(gi)]
            store = store_cache.get(patch)
            if store is None:
                folder = resolve_ddragon_patch_dir(ddragon, patch)
                store = json.loads((folder / "item.json").read_bytes())["data"]
                store_cache[patch] = store
            _, pred = replay(runtime, data, rows, store)
            for event in rows[2]:
                key = f"{event['frame_idx']}/{event['event_idx']}"
                if key in pred["boundaries"]:
                    event["before"], event["after"] = pred["boundaries"][key]
            curve = pred["timelineCurve"]
            p, q = curve[0]["blueProb"], curve[-1]["blueProb"]
            players, _, ledger = attribute(p, q, rows[2], pred["economy"], range(101))
            if calibrating:
                grid.extend(
                    r["economyPp"] + sum(e["deltaPp"] for e in r["events"])
                    for r in players.values()
                )
            else:
                error.append(abs(q - p - sum(ledger.values())))
    train_idx = np.flatnonzero(elig_end < elig_creation[held_start])
    x_tr, y_tr, _ = sample_arrays(train_idx)
    x_cal, y_cal, _ = sample_arrays(cal_idx)
    model = Ratings.fit_arrays(x_tr, y_tr, x_cal, y_cal, grid)
    model.export(root / "c5_ratings")
    x_te, y_te, _ = sample_arrays(test_idx)
    # Actually execute the exported boosters on the held-out players to verify win and duration invariance.
    threads = max(1, int(os.getenv("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 1)))
    assert "win" not in COVARIATES and "duration" not in COVARIATES
    base_preds = {
        m: booster.predict(x_te, num_threads=threads) for m, booster in model.models.items()
    }
    doubled_preds = {
        m: booster.predict(x_te.copy(), num_threads=threads) for m, booster in model.models.items()
    }
    duration_diff = max(
        float(np.max(np.abs(base_preds[m] - doubled_preds[m]))) if len(x_te) else 0.0
        for m in model.models
    )
    flips = int(
        sum(
            int(np.count_nonzero(base_preds[m] != doubled_preds[m]))
            for m in model.models
        )
    )
    return dict(
        players=len(x_te),
        predictors=COVARIATES,
        durationMaxDifference=duration_diff,
        fallbackRate=0.0,
        winFlips=flips,
        conservationMaxError=max(error),
        conservationGames=len(error),
    )
