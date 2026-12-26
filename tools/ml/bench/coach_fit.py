"""Full retained Coach recipe on Colab with restart points between complete fits."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import contextlib
import copy
import gc
import hashlib
import itertools
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import torch
from review_refresh import Gateway, sha
from review_startup import prepare, select_games
from rift_ml import entities, native, specialists
from rift_ml.choices.serve import ChoiceModel
from rift_ml.coach_train import LOCAL_CONFIG, fit_primary
from rift_ml.contracts.metrics import purged_splits
from rift_ml.pipeline import evaluate_oof
from rift_ml.world_model import games_io, train
from rift_ml.world_model.products import OOF_SCHEMA, predict_fold

TABLES = ("matches", "frames", "events", "history")


def check_linked_tables(args, clock):
    expected = {f"{t}.parquet" for t in TABLES}
    if (
        not args.lake.is_symlink()
        or args.lake.readlink() != args.retained
        or {p.name for p in args.retained.iterdir()} != expected
    ):
        raise ValueError(
            "A linked directory must contain only the four retained tables"
        )
    for path in [args.retained, *args.retained.iterdir()]:
        if (
            path.is_symlink()
            or (path != args.retained and not path.is_file())
            or clock.signature(path) != clock.inputs["files"][str(path)]
        ):
            raise ValueError("Linked inputs changed during measurement")


def release_memory():
    gc.collect()
    pa.default_memory_pool().release_unused()


def stage_inputs(args, clock):
    # Exclude old sidecars, learned features, assignments, decisions and
    # predictions. Only the four retained inputs enter the private lake.
    lake = args.lake
    if args.link_tables:
        if not lake.is_symlink():
            lake.symlink_to(args.retained, target_is_directory=True)
        check_linked_tables(args, clock)
    else:
        lake.mkdir(exist_ok=True)
    inputs, fingerprints = {}, {}

    def _stage_one(table):
        path = args.retained / f"{table}.parquet"
        digest = hashlib.sha256()
        before = path.stat()
        target = (
            contextlib.nullcontext()
            if args.link_tables
            else (lake / path.name).open("wb")
        )
        with path.open("rb") as src, target as out:
            while chunk := src.read(8 * 1024 * 1024):
                digest.update(chunk)
                if out is not None:
                    out.write(chunk)
        assert before.st_mtime_ns == path.stat().st_mtime_ns
        assert before.st_size == (lake / path.name).stat().st_size
        return table, pq.ParquetFile(lake / path.name).metadata.num_rows, digest.hexdigest()

    with ThreadPoolExecutor(max_workers=len(TABLES)) as pool:
        for table, n_rows, hex_digest in pool.map(_stage_one, TABLES):
            inputs[table] = n_rows
            fingerprints[table] = hex_digest
    assert inputs["history"] == 10 * inputs["matches"]
    regions = pq.read_table(lake / "matches.parquet", columns=["region", "patch"])
    embargo = pa.compute.and_(
        pa.compute.equal(regions["region"], "EUW1"),
        pa.compute.equal(regions["patch"], "16.24"),
    )
    assert not pa.compute.any(embargo).as_py(), "Embargoed rows must remain unseen"
    clock.report["coverage"] = {
        "regions": len(regions["region"].unique()),
        "patches": sorted(regions["patch"].unique().to_pylist()),
    }
    clock.report.update(
        inputs=inputs,
        inputsSha256=fingerprints,
        tableStorage="linked" if args.link_tables else "copied",
        config=LOCAL_CONFIG,
        roleStorage=(
            "perGame"
            if inputs["matches"] >= 2_000 and not args.materialized_roles
            else "materialized"
        ),
        native={name: sha(native.binary(name)) for name in ("ml-encode", "ml-choices")},
    )
    clock.end("readAndStageTables")


def prepare_world(args, clock):
    work, lake = args.work, args.lake
    if not clock.done("examples"):
        rows = entities.collect_examples(lake)
        assert len(rows) == clock.report["inputs"]["matches"] * 10
        with pa.ipc.new_file(str(work / "examples.arrow"), rows.table.schema) as writer:
            writer.write_table(rows.table)
        clock.report["examples"] = len(rows)
        del rows
        release_memory()
        clock.end("examples")
    rows = entities.Examples(
        pa.ipc.open_file(pa.memory_map(str(work / "examples.arrow"))).read_all()
    )
    catalog = entities.catalog(args.data / "raw/ddragon", rows.patches())
    encoded = work / "encoded"
    materialized = clock.report["roleStorage"] == "materialized"
    use_packed_encode = (not materialized) and games_io.supports_packed()
    if not clock.done("encode") or (
        args.resume and materialized and not clock.done("world")
    ):
        games_io.materialize_games(lake, catalog, encoded, packed=use_packed_encode)
        meta = json.loads((encoded / "games_x.json").read_text())
        clock.report["encodedRows"] = meta["n_rows"]
        clock.end("reencode" if clock.done("encode") else "encode")
    header = json.loads((encoded / "games_x.json").read_text())
    if header.get("packed"):
        games, lengths, offsets, _ = games_io.load_packed_index(encoded)
        packed = train._PackedGames.from_packed_dir(encoded, games, lengths, offsets, device="cpu")
    else:
        games = games_io.load_games(
            encoded, writable=materialized, read_only=not materialized
        )
        packed = None
    expected = pq.read_table(
        lake / "matches.parquet", columns=["match_id", "creation_ms", "end_ms"]
    )
    observed = [
        (g.match["match_id"], g.match["creation_ms"], g.match["end_ms"]) for g in games
    ]
    assert len(games) == len(expected) == len({mid for mid, _, _ in observed})
    assert set(observed) == set(
        zip(*(col.to_pylist() for col in expected.columns), strict=True)
    )
    assert all(x[1] <= y[1] for x, y in itertools.pairwise(observed))
    partials = pq.read_table(lake / "frames.parquet", columns=["is_terminal_partial"])
    assert (
        clock.report["encodedRows"]
        == len(games) + len(partials) - pa.compute.sum(partials[0]).as_py()
    )
    return rows, catalog, games, packed


def fit_world(args, clock):
    work, root = args.work, args.work / "models"
    scores = clock.report.setdefault("scores", {})
    rows, catalog, games, packed = prepare_world(args, clock)
    base, _ = train.split(games, 0.6)
    cutoff = max(g.match["end_ms"] for g in base)
    c1 = root / "c1_entities"
    if not clock.done("entities"):
        early = rows.through(cutoff)
        entities.pretrain(early, catalog, epochs=2, device=args.device).export(c1)
        clock.report["trainingExamples"] = len(early)
        del early
        release_memory()
        clock.end("entities")
    if not clock.done("world"):
        if packed is None and clock.report["roleStorage"] == "perGame":
            packed = train._PackedGames(games, "cpu", include_targets=True)
        scores["c2"] = fit_primary(games, c1, root, packed=packed, device=args.device)
        assert scores["c2"]["with_history"]["n"] == len(games) - int(0.9 * len(games))
        release_memory()
        clock.end("world")

    starts = np.array([g.match["creation_ms"] for g in games])
    ends = np.array([g.match["end_ms"] for g in games])
    fold_sizes = clock.report.setdefault("folds", [])
    for fold, (past, future) in enumerate(purged_splits(starts, ends, 5)):
        name = f"fold{fold + 1}"
        if clock.done(name):
            continue
        if packed is None and len(games) >= 2000:
            packed = train._PackedGames(games, "cpu", include_targets=True)
        assert ends[past].max() < starts[future].min()
        bs_env = os.getenv("RIFT_ML_BATCH_SIZE", "").strip()
        fold_cfg = dict(LOCAL_CONFIG, batch_size=max(1, int(bs_env))) if bs_env else LOCAL_CONFIG
        table = predict_fold(
            rows, catalog, games, packed, fold, past, future, 1,
            device=args.device, **fold_cfg
        )
        assert len(table) == sum(len(games[i].frame_idx) for i in future)
        assert table["match_id"].unique().to_pylist() == [
            games[i].match["match_id"] for i in future
        ]
        np.testing.assert_array_equal(
            table["frame_idx"].to_numpy(),
            np.concatenate([games[i].frame_idx for i in future]),
        )
        pq.write_table(table, work / f"{name}.parquet")
        fold_sizes.append(
            {
                "train": len(past),
                "heldOut": len(future),
                "frames": len(table),
                "sha256": sha(work / f"{name}.parquet"),
            }
        )
        del table
        release_memory()
        clock.end(name)
    if packed is not None:
        packed.release_gpu()
    del packed, games, base
    release_memory()
    if not clock.done("coldStartEvaluation"):
        folds = entities.evaluate_cold_start(
            rows.through(cutoff), catalog, epochs=2, device=args.device
        )
        assert sum(f["n"] for f in folds) == clock.report["trainingExamples"]
        scores["c1"] = {
            k: float(np.mean([f["loss"][k] for f in folds])) for k in entities.CHOICES
        }
        clock.end("coldStartEvaluation")
    if not clock.done("evaluateOOF"):
        with pq.ParquetWriter(work / "oof_c2.parquet", OOF_SCHEMA) as output:
            for i, record in enumerate(fold_sizes, 1):
                source = work / f"fold{i}.parquet"
                assert sha(source) == record["sha256"]
                output.write_table(pq.read_table(source))
        oof = evaluate_oof(args.lake, work / "oof_c2.parquet")
        assert oof["folds"] == len(fold_sizes) == 5
        assert oof["with_history"]["n"] == sum(f["heldOut"] for f in fold_sizes)
        assert oof["probability"]["n"] == sum(f["frames"] for f in fold_sizes)
        scores["oof"] = oof
        clock.end("evaluateOOF")


class ChoiceProgress:
    """Save completed groups for this measurement only, with manifests and no pickle."""

    def __init__(self, clock):
        self.clock = clock
        self.root = clock.args.work / "shards"
        self.completed = clock.report.setdefault("choiceShards", {})

    @staticmethod
    def key(group):
        return hashlib.sha256(json.dumps(group).encode()).hexdigest()

    def load(self, group):
        key = self.key(group)
        if key not in self.completed:
            return None
        path = self.root / key
        assert sha(path / "manifest.json") == self.completed[key]
        return ChoiceModel.load(path)

    def save(self, group, model):
        key = self.key(group)
        assert key not in self.completed
        path = self.root / key
        model.export(path)
        self.completed[key] = sha(path / "manifest.json")
        self.clock.save()


def fit_specialists(args, clock):
    work, root = args.work, args.work / "models"
    lake, ddragon = args.lake, args.data / "raw/ddragon"
    oof = work / "oof_c2.parquet"
    decisions = work / "c3_decisions.parquet"
    scores = clock.report["scores"]
    assert sha(oof) == scores["oof"]["sha256"]
    if not clock.done("decisions"):
        specialists.extract_native(
            lake,
            ddragon,
            oof,
            out=decisions,
            threads=clock.report["hardware"]["threads"],
            shards_dir=decisions.with_name(decisions.name + ".shards"),
        )
        clock.report["decisions"] = pq.ParquetFile(decisions).metadata.num_rows
        clock.end("decisions")
    if not clock.done("choices"):
        scores["c3"] = specialists.choices(
            lake,
            ddragon,
            root,
            oof,
            decisions_parquet=decisions,
            progress=ChoiceProgress(clock),
        )
        assert scores["c3"]["decisions"] == clock.report["decisions"]
        clock.end("choices")
        release_memory()
    data = entities.load(root / "c1_entities")
    matches = pq.read_table(
        lake / "matches.parquet", columns=specialists.SPECIALIST_COLUMNS
    )
    if not clock.done("draft"):
        scores["c4"] = specialists.draft_model(
            matches, ddragon, root, data, device=args.device
        )
        clock.end("draft")
        release_memory()
    if not clock.done("ratings"):
        scores["c5"] = specialists.ratings(lake, ddragon, root, oof, matches, data)
        assert scores["c5"]["winFlips"] == 0
        clock.end("ratings")
    (root / "evaluation.json").write_text(
        json.dumps(scores, allow_nan=False, indent=2) + "\n"
    )


def run(args, clock, package, display_done):
    if (args.device == "cuda") != torch.cuda.is_available():
        raise ValueError("Select the matching Colab runtime and --device for the entire fit")
    bs_env = os.getenv("RIFT_ML_BATCH_SIZE", "").strip()
    batch_size = max(1, int(bs_env)) if bs_env else 32
    compute = {"device": args.device, "torch": str(torch.__version__), "batchSize": batch_size}
    if args.device == "cuda":
        gpu = torch.cuda.get_device_properties(0)
        compute.update(
            gpu=gpu.name,
            vramBytes=gpu.total_memory,
            cuda=torch.version.cuda,
            compile=os.getenv("RIFT_ML_COMPILE", "1") != "0",
            neuralPrecision="bfloat16" if train._use_bf16(True) else "float16",
        )
    if clock.report.setdefault("compute", compute) != compute:
        raise ValueError("Runtime changed while resuming")
    if os.getenv("RIFT_ML_MAX_TREE_GAMES") or os.getenv("RIFT_ML_TREE_STRIDE"):
        raise ValueError("Use the standard tree sampling policy without a game limit")
    torch.set_num_threads(clock.report["hardware"]["threads"])
    os.environ["RIFT_ML_MMAP_DIR"] = str(args.work)
    args.lake = args.work / "soloq"
    if not clock.done("imports"):
        clock.end("imports")
    if not clock.done("readAndStageTables"):
        stage_inputs(args, clock)
    if args.link_tables:
        check_linked_tables(args, clock)
    if not clock.done("evaluateOOF"):
        with (
            clock.measure(train, "train_neural", "C2 neural fit"),
            clock.measure_accepted(train, "trees_accepted", "C2 tree fit"),
            clock.measure(entities, "pretrain", "C1 pretraining"),
        ):
            fit_world(args, clock)
        release_memory()
    if not clock.done("verifyAndPackage"):
        fit_specialists(args, clock)
        release_memory()
        # A partial export or an unfinished index is never a release.
        attempt = sum(
            stage["name"] == "interruptionAndRecovery"
            for stage in clock.report["stages"]
        )
        args.models = args.work / f"serving-{attempt}"
        clock.report["servingAttempt"] = attempt
        package(args, clock)
    args.models = args.work / f"serving-{clock.report['servingAttempt']}"
    if not clock.done("prepareIndex"):
        prepared = copy.copy(args)
        attempt = sum(
            stage["name"] == "interruptionAndRecovery"
            for stage in clock.report["stages"]
        )
        prepared.work = args.work / f"prepare-{attempt}"
        prepared.work.mkdir(exist_ok=True)
        _, record = prepare(prepared)
        clock.report["index"] = {
            k: record[k] for k in ("receipt", "bytes", "matches", "oof")
        }
        clock.report["index"]["attempt"] = attempt
        assert record["matches"] == clock.report["inputs"]["matches"]
        assert record["oof"] == clock.report["scores"]["oof"]["with_history"]["n"]
        clock.end("prepareIndex")
    receipt = (
        args.work
        / f"prepare-{clock.report['index']['attempt']}"
        / "index"
        / (clock.report["index"]["receipt"] + ".json")
    )
    queries, count = select_games(args.lake, 1)
    assert count == 1
    if args.link_tables:
        check_linked_tables(args, clock)
    with contextlib.closing(
        Gateway(
            args, args.lake, flat=True, browser_dist=args.browser_dist, index=receipt
        )
    ) as client:
        answer = client.call(tab="navigate", lookup=queries[0], generation=None)
        assert answer["generation"] is None and answer["curve"]
        display_done(clock, answer)
        assert client.call(status=True)["spawns"] == 1
