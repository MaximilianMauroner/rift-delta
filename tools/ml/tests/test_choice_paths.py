"""The list path and the Parquet path must hand the item-choice report's estimators the same rows.

Nothing is fitted here: the estimators are replaced by recorders. Their sums and the seeded placebo
depend on row order, so equal inputs in equal order are what makes the reports equal."""

from dataclasses import fields, replace
import hashlib
import json
from types import SimpleNamespace

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

pytest.importorskip("torch")

from rift_ml import specialists as s  # noqa: E402
from rift_ml.choices import extract, transfer, validation  # noqa: E402
from rift_ml.choices.estimator import _factorize  # noqa: E402
from rift_ml.choices.extract import Decision  # noqa: E402

ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
ITEMS = (3078, 2503, 3031, 6653)


def kits():
    rng = np.random.default_rng(5)
    names = ("physical_damage_share", "magic_damage_share", "primary_tank", "is_ranged", "has_cc")
    champion = {c: SimpleNamespace(features=dict(zip(names, rng.random(5)))) for c in range(1, 41)}
    stats = ("armor", "mr", "hp", "ad", "ap", "attack_speed")
    item = {i: SimpleNamespace(features=dict(zip(stats, rng.random(6) * 50))) for i in ITEMS}
    return {"16.1": SimpleNamespace(champions=champion, items=item)}


def decisions(n, actions=None):
    """First-legendary rows in match order, so roles alternate as they do after extraction."""
    rng = np.random.default_rng(3)
    rows = []
    for i in range(n):
        skill, noise = rng.normal(size=2)
        rows.append(
            Decision(
                match=f"M{i // 10:06d}", player=f"P{int(rng.integers(0, n // 3))}",
                champion=int(rng.integers(1, 41)), role=ROLES[i % 5], opponent=1, patch="16.1",
                win=int(noise > 0), kind="legendary",
                action=(int(actions[i]) if actions is not None else int(rng.choice(ITEMS)),),
                slot=1, ts=int(rng.integers(600_000, 1_500_000)),
                available_gold=int(rng.integers(0, 3000)), lead=int(rng.integers(-3000, 3000)),
                inventory=(1001,) * (i % 3), damage=("magic", "physical", "unknown")[i % 3],
                enemy=tuple(rng.random(3)), ally=tuple(rng.random(3)),
                z0=float(rng.normal() / 3), skill=float(skill),
            )
        )
    # Extraction order: by match, then time. Every match has two roles in the same millisecond.
    for i in range(0, n - 1, 10):
        rows[i + 1] = replace(rows[i + 1], ts=rows[i].ts)
    return sorted(rows, key=lambda r: (r.match, r.ts))


def store(rows, folder):
    """The lake's match list and what `extract_native(..., sharded=True)` leaves behind."""
    names = [f.name for f in fields(Decision) if f.name != "history"]
    ids = list(dict.fromkeys(r.match for r in rows))
    pq.write_table(pa.table({"match_id": ids}), folder / "matches.parquet")
    path = folder / "c3_decisions.parquet"
    shards = extract.shards_dir(path)
    shards.mkdir()
    entries = []
    for role in sorted(ROLES):
        part = [r for r in rows if r.role == role]
        columns = {
            n: [list(getattr(r, n)) if isinstance(getattr(r, n), tuple) else getattr(r, n) for r in part]
            for n in names
        }
        label = {extract.SHARD_LABEL: f"run|{role}|legendary|1".encode()}
        table = pa.table(columns).replace_schema_metadata(label)
        pq.write_table(table, shards / f"{role}.parquet", row_group_size=97)
        entries.append(dict(role=role, kind="legendary", slot=1, file=f"{role}.parquet", rows=len(part)))
    (shards / "manifest.json").write_text(json.dumps(entries))
    (shards / "meta.json").write_text(json.dumps({"sourceRows": len(rows)}))
    extract._seal_shards(shards, "run")
    return path


def digest(*arrays):
    """Exact bytes and shape, so another order or another last digit shows."""
    out = hashlib.sha256()
    for a in arrays:
        a = np.ascontiguousarray(a, dtype=np.float64)
        out.update(repr(a.shape).encode() + a.tobytes())
    return out.hexdigest()


def ids(labels):
    """Label values may differ between the paths, their first-seen numbering may not."""
    return _factorize(labels)[0]


def both(rows, tmp_path, monkeypatch):
    seen = {}

    def estimate(x, treatment, win, matches, players, z0):
        seen["pair"] = digest(x, treatment, win, ids(matches), ids(players), z0)
        return SimpleNamespace(propensity=np.linspace(0.3, 0.7, len(win)))

    def placebo(*args):
        seen["placebo"] = digest(*args[:3], ids(args[3]), ids(args[4]), args[5])
        return np.zeros(2)

    def empirical_fit(x, win, z0, cells):
        # The Parquet path runs its folds in threads, so the order of the calls is not fixed.
        seen.setdefault("folds", []).append(digest(x, win, z0, ids(cells)))
        return np.linspace(-0.1, 0.1, x.shape[1]), None, 0.05

    model = SimpleNamespace(
        cells={}, export=lambda path: None, recommend=lambda *a: {"confidence": "Toss-up"}
    )
    catalog = kits()
    monkeypatch.setattr(s, "extract", lambda *a, **k: (rows, catalog))
    monkeypatch.setattr(s, "_kits", lambda *a: catalog)
    monkeypatch.setattr(s, "fit_choices", lambda *a: model)
    monkeypatch.setattr(s, "fit_choices_parquet", lambda *a, **k: model)
    monkeypatch.setattr(s, "estimate", estimate)
    monkeypatch.setattr(s, "random_item_placebo", placebo)
    monkeypatch.setattr(validation, "empirical_fit", empirical_fit)
    path = store(rows, tmp_path)
    results = []
    for extra in ({}, {"decisions_parquet": path}):
        report = s.choices(tmp_path, None, tmp_path, None, **extra)
        results.append((report, dict(seen, folds=sorted(seen["folds"]))))
        seen.clear()
    return results


@pytest.fixture(autouse=True)
def no_embeddings(monkeypatch):
    keep = transfer.Entities.__init__
    monkeypatch.setattr(transfer.Entities, "__init__", lambda self, k, e=None: keep(self, k))


def test_both_paths_give_the_estimators_identical_rows(tmp_path, monkeypatch):
    (left, given_left), (right, given_right) = both(decisions(900), tmp_path, monkeypatch)
    assert len(given_left["folds"]) == 5
    assert given_left == given_right
    assert left == right


def test_equal_counts_pick_the_same_pair_on_both_paths(tmp_path, monkeypatch):
    a, b, c = 3078, 2503, 6653  # b has the lowest id, c appears before b.
    actions = np.resize([a, a, c, a, b, a, c, b], 800)  # 400 a, 200 c, 200 b.
    (left, _), (right, _) = both(decisions(800, actions), tmp_path, monkeypatch)
    assert left["itemPair"] == right["itemPair"] == [(a,), (b,)]
