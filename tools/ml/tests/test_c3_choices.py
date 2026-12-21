import subprocess
from dataclasses import replace
from pathlib import Path
from time import perf_counter

import numpy as np
import pytest
from rift_ml.choices.build_paths import BuildPathObservation, compare_alternatives, compare_paths
from rift_ml.choices.estimator import estimate, grouped_folds, variance_component
from rift_ml.choices.extract import Decision, extract, replay_before
from rift_ml.choices.runes import matchup_prior, page
from rift_ml.choices.serve import ChoiceModel, fit_choices, tier
from rift_ml.choices.validation import (
    hidden_champion_ll,
    lead_balance,
    random_item_placebo,
    survivorship_null,
)
from rift_ml.contracts.manifest import verify_manifest
from rift_ml.contracts.metrics import assert_placebo_centered
from scipy.special import expit


def test_export_is_independent_of_worker_completion_order(tmp_path):
    option_order = [[30, 21], [10, 11]]
    cells = {
        "16.20/TOP/legendary/1": {"options": option_order, "ref": 0},
        "16.20/TOP/path/0": {"9": [30, 10], "1": [21, 11]},
    }
    arrays = {
        "a": np.array([3, -1], np.float32),
        "b": np.array([2, 1], np.int64),
    }
    first = ChoiceModel(cells, arrays)
    reordered = ChoiceModel(
        {k: dict(reversed(list(v.items()))) for k, v in reversed(list(cells.items()))},
        dict(reversed(list(arrays.items()))),
    )
    left, right = tmp_path / "left", tmp_path / "right"
    assert first.export(left) == reordered.export(right)
    for name in ("manifest.json", "weights.npz", "cells.json"):
        assert (left / name).read_bytes() == (right / name).read_bytes()
    restored = ChoiceModel.load(right)
    assert restored.cells == cells
    for key, values in arrays.items():
        np.testing.assert_array_equal(restored.arrays[key], values, strict=True)


def test_replay_strict_boundary_and_undo():
    frame = {
        "timestamp_ms": 60000,
        "current_gold": [500] * 10,
        "total_gold": [1200] * 10,
        "items": [[1, 2, 0, 0, 0, 0]] * 10,
    }

    def event(t, kind, delta=None, item=None, **extra):
        return dict(
            timestamp_ms=t,
            event_type=kind,
            participant_id=1,
            gold_delta=delta,
            item_id=item,
            **extra,
        )

    events = [
        event(60000, "CHAMPION_KILL", 300),
        event(61000, "ITEM_DESTROYED", item=1),
        event(61000, "ITEM_PURCHASED", -200, 3),
        event(62000, "ITEM_UNDO", 200, before_id=3, after_id=0),
        event(64000, "TURRET_PLATE_DESTROYED", 125),
        event(65000, "ELITE_MONSTER_KILL", 25),
        event(65999, "CHAMPION_KILL", 300),
        event(66000, "CHAMPION_KILL", 900),
        event(66000, "ITEM_PURCHASED", -950, 5),
        event(67000, "ITEM_SOLD", 500, 5),
    ]
    before = replay_before(frame, events, 66000, 0, {})
    assert before == replay_before(frame, events[:-3], 66000, 0, {})
    assert before["available_gold"] == 950 and not before["gold_exact"]
    assert before["inventory"] == (2, 1)
    assert (before["kills"], before["plates"], before["monsters"]) == (1, 1, 1)
    assert replay_before(frame, events, 60001, 0, {})["gold_exact"]


def test_exact_influence_against_refitting_case_weights():
    rng = np.random.default_rng(42)
    n = 100
    matches, players = np.arange(n) // 2, np.arange(n) % 17
    t, y = rng.integers(2, size=(2, n))
    folds = grouped_folds(matches)
    assert all(len(set(matches[folds != f])) == 40 for f in range(5))
    assert np.array_equal(folds[::2], folds[1::2])
    fit = estimate(np.zeros((n, 0)), t, y, matches, players)

    def refit(weights):
        p, m0, m1 = np.zeros((3, n))
        for f in range(5):
            train = folds != f
            p[~train] = np.average(t[train], weights=weights[train])
            for a, m in enumerate((m0, m1)):
                ix = train & (t == a)
                m[~train] = np.average(y[ix], weights=weights[ix])
        h = p * (1 - p)
        score = h * (m1 - m0) + t * (1 - p) * (y - m1) - (1 - t) * p * (y - m0)
        return weights @ score / (weights @ h)

    phi = np.array([(refit(1 + w) - refit(1 - w)) / 2e-5 for w in 1e-5 * np.eye(n)])
    np.testing.assert_allclose(fit.phi, phi, atol=1e-9)

    def meat(keys):
        sums = [phi[keys == k].sum() for k in set(keys)]
        return np.dot(sums, sums) * len(sums) / (len(sums) - 1)

    assert fit.se == pytest.approx(
        np.sqrt(meat(matches) + meat(players) - meat(matches * 100 + players))
    )


@pytest.mark.parametrize("k", [2, 3, 5, 12])
def test_fold_support_equals_each_held_out_check(k):
    from rift_ml.choices.estimator import _check_fold_support

    rng = np.random.default_rng(814)
    for n in (3, 7, 10, 60):
        folds = grouped_folds(np.arange(n) // 2, k, seed=6)
        for _ in range(50):
            t, y = rng.integers(2, size=(2, n)).astype(float)
            valid = all(
                len(set(y[(folds != fold) & (t == arm)])) == 2
                for fold in np.unique(folds) for arm in (0, 1)
            )
            if valid:
                _check_fold_support(t, y, folds)
            else:
                with pytest.raises(ValueError, match="Insufficient fold support"):
                    _check_fold_support(t, y, folds)


def test_late_unsupported_fold_does_not_start_a_fit(monkeypatch):
    from rift_ml.choices import estimator

    matches = np.repeat(np.arange(20), 4)
    folds = grouped_folds(matches)
    treatment = np.tile([0, 0, 1, 1], 20)
    win = np.tile([0, 1, 0, 1], 20)
    # Both arms have both outcomes until the last fold is held out.
    win[(treatment == 1) & (folds != 4)] = 0
    monkeypatch.setattr(estimator, "logistic", lambda *a, **k: pytest.fail("unnecessary fit"))
    with pytest.raises(ValueError, match="Insufficient fold support"):
        estimate(np.empty((len(matches), 0)), treatment, win, matches, np.arange(len(matches)))


def test_logistic_reuses_only_accepted_loss_after_backtracking(monkeypatch):
    from rift_ml.choices.estimator import logistic

    calls = []
    real = np.logaddexp

    def track(zero, logits):
        calls.append(logits.copy())
        return real(zero, logits)

    # A large intercept forces the first full step to overshoot badly.
    y = np.array([0, 0, 0, 1, 1], float)
    x = np.ones((len(y), 1))
    initial = np.array([7.0])
    monkeypatch.setattr(np, "logaddexp", track)
    beta, h, residual = logistic(x, y, init=initial)
    assert calls[1][0] < -100 and abs(calls[2][0]) < abs(calls[1][0])
    assert all(not np.array_equal(a, b) for a, b in zip(calls, calls[1:]))
    np.testing.assert_array_equal(initial, [7.0])
    np.testing.assert_allclose(beta, [np.log(2 / 3)], atol=1e-9)
    np.testing.assert_allclose(h, [[1.2]], atol=1e-9)
    np.testing.assert_allclose(residual, y - 0.4, atol=1e-9)
    with pytest.raises(ValueError, match="Non-finite"):
        logistic(x, y, init=[np.nan])


def test_offset_effect_and_placebo():
    rng = np.random.default_rng(19)
    n = 6000
    x = rng.normal(size=(n, 2))
    t = rng.random(n) < expit(x[:, 0])
    z = x[:, 0] + x[:, 1] / 2
    win = rng.random(n) < expit(z + t * 0.6)
    matches, players = np.arange(n) // 3, np.arange(n) % 321
    fit = estimate(x, t, win, matches, players, z)
    h = expit(x[:, 0]) * expit(-x[:, 0])
    assert fit.delta == pytest.approx(
        np.average(expit(z + 0.6) - expit(z), weights=h), abs=0.035
    )
    assert 0 < fit.se < 0.03
    balance = lead_balance(x[:, 0], t.astype(float), fit.propensity)
    assert abs(balance["adjusted"]) < 0.05 < abs(balance["raw"])
    effects = random_item_placebo(x, t, win, matches, players, z, draws=32)
    assert_placebo_centered(effects, atol=0.006)
    parallel = random_item_placebo(x, t, win, matches, players, z, draws=32, workers=3)
    assert parallel.tobytes() == effects.tobytes()
    assert variance_component([0.02, 0.02], [0.01, 0.01]) == 0
    assert variance_component([-0.5, 0.5], [0.01, 0.01]) > 0


def test_randomized_check_rejects_failed_worker_instead_of_skipping_draws(monkeypatch):
    monkeypatch.setenv("RIFT_ML_WORKERS", "2")
    n = 10_000
    with pytest.raises(ValueError, match="Insufficient fold support"):
        random_item_placebo(
            np.ones((n, 1)), np.zeros(n), np.arange(n) % 2, np.arange(n), np.arange(n), draws=16,
        )


def test_truncated_paths_and_prefix():
    null = survivorship_null()
    assert (
        abs(null.delta) < 0.035 and null.max_weight <= 10 and min(null.retained) > 2000
    )
    rng = np.random.default_rng(20)
    rows = []
    for i in range(4000):
        arm = i % 2 + 1
        items = (9, arm) if i % 5 == 0 else (9, arm, 4)
        rows.append(
            BuildPathObservation(
                str(i),
                str(i // 2),
                items,
                int(rng.random() < (0.7 if arm == 1 else 0.4)),
                (0, 0, 0),
            )
        )
    effect = compare_paths(rows, (9, 1, 4), (9, 2, 4))
    assert effect.delta == pytest.approx(0.3, abs=0.04) and effect.fork == 1
    assert effect.retained == (2000, 2000)
    prefix = compare_paths(rows, (9,), (9, 1))
    assert prefix.delta == pytest.approx(-0.15, abs=0.03)
    assert prefix.retained == (4000, 2000)


def test_shared_forks_preserve_independent_estimates(monkeypatch):
    from rift_ml.choices import build_paths

    ref = (9, 1, 4, 7)
    alternatives = [(9, 2, 4, 7), (9, 3, 5), (9, 2, 4, 8), (9, 2, 5), (9, 1)]
    rng = np.random.default_rng(42)
    rows = []
    for arm, path in enumerate([ref, *alternatives[:-1]]):
        for i in range(120):
            items = path if i % 5 else path[:2]
            rows.append(BuildPathObservation(
                f"{arm}-{i}", str(i), items, int(rng.random() < 0.6),
                tuple(rng.normal(size=len(items))),
                tuple((float(rng.normal()),) for _ in items),
            ))
    calls = []
    original = build_paths.probabilities

    def counted(sample, slot, item, folds):
        calls.append((len(sample), slot, item))
        return original(sample, slot, item, folds)

    monkeypatch.setattr(build_paths, "probabilities", counted)
    expected = {p: compare_paths(rows, p, ref) for p in alternatives}
    independent = len(calls)
    calls.clear()
    # A missing continuation cannot mutate the weights for the next path.
    candidates = [alternatives[0], (9, 2, 4, 99), *alternatives[1:]]
    actual = dict(compare_alternatives(rows, candidates, ref))
    assert actual == expected
    assert len(calls) < independent
    assert calls.count((480, 1, 2)) == 1
    assert calls.count((288, 2, 4)) == 1
    assert all(item != 99 for _, _, item in calls)
    # Every stopped game in the left arm is still present, alongside 96
    # complete games. The remaining 96 games in the right arm all completed.
    assert actual[alternatives[0]].retained == (72 + 96, 24 + 96)
    assert dict(compare_alternatives(rows, reversed(candidates), ref)) == expected
    # Reverse the strict prefix and compare two extensions, both of which
    # constrain the same first purchase beyond the reference.
    short = (9, 2)
    extensions = [alternatives[0], alternatives[2]]
    assert dict(compare_alternatives(rows, extensions, short)) == {
        p: compare_paths(rows, p, short) for p in extensions
    }


def test_path_screen_matches_tier_boundaries_and_skips_failed_forks(monkeypatch):
    from rift_ml.choices import build_paths
    from rift_ml.choices.serve import _supported_fork

    boundary = (0.05, 0.25, 0.15)
    assert _supported_fork(*boundary)
    assert tier(0.08, 0.01, 40, *boundary) == "Lean"
    assert tier(0.0, 0.01, 40, *boundary) == "Toss-up"
    for i, direction in enumerate((0, 0, 1)):
        values = list(boundary)
        values[i] = np.nextafter(values[i], direction)
        assert not _supported_fork(*values)
        for delta in (0, 0.08):
            assert tier(delta, 0.01, 500, *values) == "Descriptive"

    rows = [
        BuildPathObservation(str(i), str(i), (1 if i else 2, 3), i % 2, (0, 0))
        for i in range(100)
    ]
    original = build_paths.probabilities

    def first_only(sample, slot, item, folds):
        assert slot == 0
        return original(sample, slot, item, folds)

    monkeypatch.setattr(build_paths, "probabilities", first_only)
    assert not list(compare_alternatives(
        rows, [(2, 3), (2, 4), (5,)], (1, 3), supported=_supported_fork
    ))


def test_retained_bound_counts_short_games_and_unrestricted_arms():
    from collections import Counter

    from rift_ml.choices.serve import _retained_bound

    rows = [(1,), (1, 2), (1, 2, 3), (1, 2, 3, 4), (1, 2, 9), (1, 3), (5,)]
    ends = Counter(rows)
    prefixes = Counter(p[:i] for p in rows for i in range(1, len(p) + 1))
    for arm in [*rows, (1, 2, 3, 5), (9, 10)]:
        for fork in range(len(arm) + 1):
            eligible = [
                p for p in rows if len(p) > fork and p[:len(arm)] == arm[:len(p)]
            ]
            assert _retained_bound(arm, fork, ends, prefixes) == len(eligible)


def test_parallel_path_roles_match_serial_and_memory(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq
    from rift_ml.choices.extract import DECISION_FIELDS
    from rift_ml.choices.serve import _rank_roles, path_rank

    files = {("ignored", "shop", 0): tmp_path / "never-read"}
    expected = {}
    for role, champion in (("TOP", 1), ("BOTTOM", 2)):
        rows = []
        for i in range(300):
            item = 1 if i % 5 < 3 else 2
            row = Decision(
                str(i), str(i), champion, role, 5, "16.20", int(i % 7 < item * 2),
                "legendary", (item,), 1, 100,
            )
            rows.append(row)
            if i % 4:
                rows.append(replace(row, action=(3,), slot=2, ts=200))
        expected[role] = (1, {f"16.20/{role}/path/0": {str(champion): path_rank(rows)}})
        for slot in (2, 1):
            file = tmp_path / f"{role}-{slot}.parquet"
            records = [
                {name: getattr(row, name) for name in DECISION_FIELDS}
                for row in rows if row.slot == slot
            ]
            pq.write_table(pa.Table.from_pylist(records), file, row_group_size=31)
            files[role, "legendary", slot] = file
    for workers in (1, 2):
        actual = {role: (n, cells) for role, n, cells in _rank_roles(files, workers)}
        assert actual == expected


def test_runes_and_support():
    runes = [8005, 9101, 9104, 8014, 8224, 8210]
    assert len(page(runes, [5008, 5008, 5001])) == 9
    for bad in ([5008, 5008, 5005], [5008]):
        with pytest.raises(ValueError):
            page(runes, bad)
    with pytest.raises(ValueError):
        page(runes[:5] + [8226], [5008, 5008, 5001])
    cells = {(1, "TOP", 2): (0.01, 0.01), (3, "TOP", 4): (0.05, 0.01)}
    key = 1, "TOP", 4
    before = matchup_prior(cells, *key)
    cells[key] = (0.99, 0.00001)
    assert matchup_prior(cells, *key) == before
    assert before[0] == pytest.approx(0.03)
    assert tier(0.00001, 0.05, 500, 0.5, 0.9, 0.03) == "Descriptive"
    assert tier(0.003, 0.012, 200, 0.3, 0.6, 0.05) == "Toss-up"
    assert tier(-0.004, 0.010, 60, 0.2, 0.4, 0.12) == "Toss-up"
    assert tier(0.05, 0.01, 200, 0.5, 0.7, 0.08) == "Strong"
    assert tier(0.05, 0.01, 50, 0.5, 0.7, 0.14) == "Lean"
    assert tier(0.05, 0.01, 0, 0, 0, 0, 100) == "Transferred"


def test_smoke(tmp_path):
    root = (
        Path(
            subprocess.check_output(
                ["git", "rev-parse", "--git-common-dir"], text=True
            ).strip()
        )
        .resolve()
        .parent
    )
    lake = root / ".agents/artifacts/ml-lake-smoke"
    if not lake.exists():
        pytest.skip("Retained smoke lake unavailable")
    rows, kits = extract(lake, root / "data/raw/ddragon")
    assert {r.kind for r in rows} == {
        "start",
        "spells",
        "runes",
        "shop",
        "boot",
        "legendary",
        "component",
    }
    assert any(not r.action and r.gold_exact for r in rows if r.kind == "shop")
    data = [r for r in rows if r.kind == "legendary"]
    report = hidden_champion_ll(data, kits)
    assert report == hidden_champion_ll(
        [replace(r, available_gold=-1, ts=1) for r in data], kits
    )
    assert np.isfinite(report["hiddenLogLoss"])
    model = fit_choices(rows, kits)
    model.export(tmp_path)
    assert set(verify_manifest(tmp_path, "c3_choices")["sha256"]) == {
        "cells.json",
        "weights.npz",
    }
    restored = ChoiceModel.load(tmp_path)
    row = data[0]
    args = row.patch, row.champion, row.role, row.kind, row.slot
    assert restored.recommend(*args) == model.recommend(*args)
    t = perf_counter()
    for r in data[:100]:
        result = restored.recommend(
            r.patch, r.champion, r.role, r.kind, r.slot, ahead=r.ahead or None
        )
        assert result["mostPlayed"]
    ms = (perf_counter() - t) * 10
    print(report, ms)
    assert result["mostPlayed"] and ms < 5


def test_dynamic_transfer_and_analogs():
    key = "16.20/TOP/boot/1"
    info = {str(i): [[i] * 6, [1, 0, 0]] for i in range(1, 5)}
    model = ChoiceModel(
        {
            "16.20": info,
            key: {
                "cells": {},
                "ref": 0,
                "options": [[1], [2]],
                "popularity": 0.7,
                "models": {
                    "1": {
                        "key": "fit",
                        "support": [100, 90],
                        "mean": [0] * 12,
                        "tau": 0,
                    }
                },
                "donors": [{}, {"2": 30, "3": 30, "4": 30}],
            },
        },
        {
            key: np.array([[0] * 6, [1] * 6]),
            "fit": np.zeros(114),
            "fiti": np.array([42]),
            "fitv": np.array([[0.01]]),
        },
    )
    model.arrays["fit"][42] = 0.6
    args = "16.20", 1, "TOP", "boot", 1
    assert model.recommend(*args)["modelBest"] == [1]
    result = model.recommend(*args, enemy=[2])
    assert result["analogs"] == [2, 3, 4] and result["changedChoices"][0][
        "current"
    ] == [2]
    assert result["confidence"] == "Transferred" and result["directN"] == 0


def test_path_model_best_keeps_truncated_games():
    from rift_ml.choices.serve import path_rank

    rng = np.random.default_rng(108)
    rows = []
    for i in range(1000):
        arm = 1 if i % 5 < 3 else 2
        win = int(rng.random() < (0.4 if arm == 1 else 0.7))
        row = Decision(
            str(i), str(i), 1, "TOP", 2, "16.20", win, "legendary", (arm,), 1, 100
        )
        rows.append(row)
        if i % 4:
            rows.append(replace(row, action=(3,), ts=200))
    result = path_rank(rows)
    assert result["mostPlayed"] == [1, 3] and result["modelBest"] == [2, 3]
    assert result["directN"] == pytest.approx(400, rel=0.05)


def test_wave_inputs(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq
    from rift_ml.choices.transfer import Entities

    common = subprocess.check_output(
        ["git", "rev-parse", "--git-common-dir"], text=True
    ).strip()
    root = Path(common).resolve().parent
    lake = root / ".agents/artifacts/ml-lake-smoke"
    if not lake.exists():
        pytest.skip("Retained smoke lake unavailable")
    mid = next(pq.ParquetFile(lake / "matches.parquet").iter_batches(1)).to_pylist()[0][
        "match_id"
    ]
    for name in ("matches", "events", "frames", "history"):
        table = pq.read_table(
            lake / f"{name}.parquet", filters=[("match_id", "=", mid)]
        )
        pq.write_table(table, tmp_path / f"{name}.parquet")
    oof = tmp_path / "oof_c2.parquet"
    pq.write_table(
        pa.table(
            {
                "match_id": [mid, mid],
                "frame_idx": [0, 1],
                "with_history": [0.6, 0.6],
                "probability": [0.3, 0.8],
            }
        ),
        oof,
    )
    rows, kits = extract(tmp_path, root / "data/raw/ddragon", oof)
    pre = [r for r in rows if r.kind == "spells"]
    assert expit(pre[0].z0) == pytest.approx(0.6)
    assert expit(pre[-1].z0) == pytest.approx(0.4)
    assert all(abs(r.z0) == pytest.approx(np.log(4)) for r in rows if r.ts > 120000)
    histories = [r for r in rows if r.kind == "legendary" and r.history]
    assert histories
    components = {r for r in rows if r.kind == "component"}
    for row in histories:
        assert all(p.player == row.player and p.ts < row.ts for p in row.history)
        assert all(p in components for p in row.history if p.ts >= 60000)
        assert all(p.z0 != 0 for p in row.history)
    patch, c = pre[0].patch, pre[0].champion
    path = tmp_path / "embeddings.npz"
    np.savez(
        path,
        patches=[patch],
        champions_ids=[c],
        champions=np.ones((1, 1, 3)),
        items_ids=[1001],
        items=np.ones((1, 1, 3)),
    )
    assert not np.allclose(
        Entities(kits, path).champion(patch, c), Entities(kits).champion(patch, c)
    )


def test_slot_budget_and_transfer_controls():
    from types import SimpleNamespace

    from rift_ml.choices.serve import common_support, direct
    from rift_ml.choices.transfer import decision_controls

    kit = SimpleNamespace(
        items={
            1: SimpleNamespace(gold_total=2800, build_from=(3,)),
            2: SimpleNamespace(gold_total=3000, build_from=(3,)),
            3: SimpleNamespace(gold_total=1900, build_from=()),
        }
    )
    rows = [
        Decision(
            str(i),
            str(i),
            1,
            "TOP",
            2,
            "16.22",
            (i // 2) % 2,
            "legendary",
            (1 + i % 2,),
            slot=1,
            ts=660000,
            gold_exact=False,
            available_gold=1100,
            inventory_gold=2500,
            component_gold=1900,
            inventory=(3,),
            lead=200,
            z0=0.1,
        )
        for i in range(160)
    ]
    assert direct(rows, (1,), (2,), kit) is not None
    poor = [replace(r, available_gold=1099) for r in rows]
    assert direct(poor, (1,), (2,), kit) is None
    assert common_support(rows + poor, kit) == rows
    np.testing.assert_array_equal(
        decision_controls(rows)[0, :5], [0.1, 11, 1100, 2500, 200]
    )


def test_kaisa_nonmatching_components():
    from types import SimpleNamespace

    from rift_ml.choices.serve import affordable, cost

    row = Decision(
        "m",
        "p",
        145,
        "BOTTOM",
        0,
        "16.21",
        1,
        "legendary",
        (6672,),
        slot=1,
        available_gold=1605,
        component_gold=1475,
        inventory=(1086, 1083, 2031, 1043, 6690),
    )
    kit = SimpleNamespace(
        items={
            3087: SimpleNamespace(gold_total=3000, build_from=(3144, 3113, 1037)),
            **{
                i: SimpleNamespace(gold_total=g, build_from=())
                for i, g in [
                    (3144, 1300),
                    (3113, 850),
                    (1037, 875),
                    (1043, 700),
                    (6690, 775),
                ]
            },
        }
    )
    assert cost(kit, 3087, row.inventory) == 3000
    assert not affordable(row, (3087,), kit)


def test_fork_support_at_both_fit_inputs(monkeypatch):
    from types import SimpleNamespace

    from rift_ml.choices import serve

    def item(gold, *parts):
        return SimpleNamespace(gold_total=gold, build_from=parts, purchasable=True)

    kit = SimpleNamespace(
        items={
            1: item(3000, 11),
            2: item(3000, 12),
            3: item(3000, 13),
            11: item(1300),
            12: item(1300),
            13: item(1301),
        }
    )
    rows = []
    for i in range(80):
        arm = i % 2 + 1
        fork = Decision(
            str(i),
            str(i),
            1,
            "TOP",
            2,
            "16.21",
            i // 2 % 2,
            "component",
            (10 + arm,),
            ts=120000,
            available_gold=1300,
            z0=-0.4,
            lead=-300,
        )
        rows.append(
            replace(
                fork,
                kind="legendary",
                action=(arm,),
                slot=1,
                ts=660000,
                inventory=(10 + arm,),
                available_gold=1700,
                component_gold=1300,
                z0=1.5,
                lead=800,
                history=(fork,),
            )
        )
    assert serve.decision_point(rows[0], ((1,), (3,)), kit) is None
    poor = [
        replace(r, history=(replace(r.history[0], available_gold=1299), r.history[0]))
        for r in rows
    ]
    sample = rows + poor + [replace(r, history=()) for r in rows]
    supported = serve.common_support(sample, kit)
    assert len(supported) == len(rows)
    for point, original in zip(supported, rows, strict=True):
        assert point.controls() == original.history[0].controls()
        assert point.inventory == () and point.action == original.action
        assert all(
            serve.cost(kit, i, point.inventory) <= point.available_gold
            for i in (11, 12)
        )

    seen = []

    def direct_input(x, treatment, win, matches, players, z0):
        assert x == [p.controls() for p in supported]
        assert z0 == [-0.4] * 80
        seen.append("direct")
        raise ValueError("stop after inspecting estimator inputs")

    def transfer_input(x, win, z0, cells, controls):
        np.testing.assert_array_equal(z0, [-0.4] * 80)
        np.testing.assert_array_equal(controls[:, :5], [[-0.4, 2, 1300, 0, -300]] * 80)
        seen.append("transfer")
        raise ValueError("stop after inspecting estimator inputs")

    monkeypatch.setattr(serve, "estimate", direct_input)
    monkeypatch.setattr(serve, "empirical_fit", transfer_input)
    entities = SimpleNamespace(
        champion=lambda *args: np.zeros(6),
        action=lambda *args: np.zeros(6),
        context=lambda r: np.zeros(12),
    )
    serve.direct(sample, (1,), (2,), kit)
    serve.transfer_fit(supported, entities, "test", {})
    assert seen == ["direct", "transfer"]


def test_recipe_multiplicity_eclipse_vs_cleaver():
    from types import SimpleNamespace

    from rift_ml.choices.serve import decision_point

    def item(gold, *parts):
        return SimpleNamespace(gold_total=gold, build_from=parts, purchasable=True)

    # Patch 16.21 multiplicities: Eclipse uses 3 Long Swords (Pickaxe-style + Warhammer + Long Sword),
    # Black Cleaver uses 1 Long Sword (Phage) + 2 Ruby Crystals + Glowing Mote.
    kit = SimpleNamespace(
        items={
            6692: item(2900, 3133, 1037, 1036),  # Eclipse (Warhammer + Pickaxe + Long Sword = 3 Long Swords total)
            3071: item(3000, 3044, 3067),        # Black Cleaver (Phage + Kindlegem = 1 Long Sword total)
            3133: item(1050, 1036, 1036, 2022),  # Caulfield's Warhammer
            3044: item(1100, 1036, 1028),        # Phage
            3067: item(800, 1028, 2022),         # Kindlegem
            1037: item(875),                     # Pickaxe
            1036: item(350),                     # Long Sword
            1028: item(400),                     # Ruby Crystal
            2022: item(250),                     # Glowing Mote
        }
    )
    ls1 = Decision(
        "m", "p", 266, "TOP", 122, "16.21", 1, "component", (1036,),
        ts=120000, available_gold=450, inventory=(), z0=0.0, lead=0,
    )
    ls2 = Decision(
        "m", "p", 266, "TOP", 122, "16.21", 1, "component", (1036,),
        ts=240000, available_gold=450, inventory=(1036,), z0=0.1, lead=100,
    )
    warhammer = Decision(
        "m", "p", 266, "TOP", 122, "16.21", 1, "component", (3133,),
        ts=360000, available_gold=500, inventory=(1036, 1036), z0=0.9, lead=700,
    )
    eclipse = Decision(
        "m", "p", 266, "TOP", 122, "16.21", 1, "legendary", (6692,),
        slot=1, ts=660000, available_gold=1000, inventory=(3133, 1037), z0=1.2, lead=900,
        history=(ls1, ls2, warhammer),
    )

    # Divergence must occur at the 2nd Long Sword (z0=0.1), NOT Warhammer (z0=0.9).
    point = decision_point(eclipse, ((6692,), (3071,)), kit)
    assert point is not None
    assert point.ts == ls2.ts
    assert point.z0 == 0.1

    # If the player only had 350g at the 2nd Long Sword (could not afford Ruby Crystal 400g),
    # the contrast must be rejected rather than falling through to Warhammer (z0=0.9).
    poor_ls2 = replace(ls2, available_gold=350)
    poor_eclipse = replace(eclipse, history=(ls1, poor_ls2, warhammer))
    assert decision_point(poor_eclipse, ((6692,), (3071,)), kit) is None


def test_same_timestamp_upgrade_consumes_subcomponents():
    from types import SimpleNamespace

    from rift_ml.choices.serve import decision_point

    def item(gold, *parts):
        return SimpleNamespace(gold_total=gold, build_from=parts, purchasable=True)

    # Patch 16.21 recipes: Unending Despair (Chain Vest + Kindlegem + Ruby Crystal)
    # vs Protoplasm Harness (Kindlegem + Giant's Belt). Upgrading Ruby Crystal -> Kindlegem
    # (400g) and buying Chain Vest (800g) at the same ts consumes the Ruby Crystal, so
    # Giant's Belt still costs 900g (> 800g remaining cash) and cannot double-credit Ruby Crystal.
    kit = SimpleNamespace(
        items={
            2502: item(2800, 1031, 3067, 1028),  # Unending Despair
            2508: item(2800, 3067, 1011),        # Protoplasm Harness
            3067: item(800, 1028, 2022),         # Kindlegem (400 + 250 + 150 combine)
            1011: item(900, 1028),               # Giant's Belt (Ruby Crystal + 500)
            1031: item(800, 1029),               # Chain Vest
            1029: item(300),                     # Cloth Armor
            1028: item(400),                     # Ruby Crystal
            2022: item(250),                     # Glowing Mote
        }
    )
    kindlegem = Decision(
        "m", "p", 54, "TOP", 98, "16.21", 1, "component", (3067,),
        ts=300000, available_gold=1200, inventory=(1028,), z0=0.2, lead=0,
    )
    chain_vest = Decision(
        "m", "p", 54, "TOP", 98, "16.21", 1, "component", (1031,),
        ts=300000, available_gold=1200, inventory=(1028,), z0=0.2, lead=0,
    )
    despair = Decision(
        "m", "p", 54, "TOP", 98, "16.21", 1, "legendary", (2502,),
        slot=1, ts=660000, available_gold=1200, inventory=(3067, 1031), z0=0.6, lead=300,
        history=(kindlegem, chain_vest),
    )
    # 1200 - 400 (Kindlegem upgrade) = 800g left; Giant's Belt costs 900g -> must reject.
    assert decision_point(despair, ((2502,), (2508,)), kit) is None

    # With 1300g pre-batch cash (900g left after Kindlegem upgrade), Giant's Belt IS affordable
    # and the returned state reflects post-Kindlegem inventory=(3067,) and cash=900.
    rich_despair = replace(
        despair,
        history=(replace(kindlegem, available_gold=1300), replace(chain_vest, available_gold=1300)),
    )
    point = decision_point(rich_despair, ((2502,), (2508,)), kit)
    assert point is not None
    assert point.inventory == (3067,)
    assert point.available_gold == 900


def test_weighted_influence_against_refitting_case_weights():
    rng = np.random.default_rng(7)
    n = 80
    matches, players = np.arange(n) // 2, np.arange(n) % 13
    t, y = rng.integers(2, size=(2, n))
    base = rng.choice([1.0, 0.5, 0.25], size=n)
    folds = grouped_folds(matches)
    fit = estimate(np.zeros((n, 0)), t, y, matches, players, weight=base)

    def refit(weights):
        p, m0, m1 = np.zeros((3, n))
        for f in range(5):
            train = folds != f
            p[~train] = np.average(t[train], weights=weights[train])
            for a, m in enumerate((m0, m1)):
                ix = train & (t == a)
                m[~train] = np.average(y[ix], weights=weights[ix])
        h = p * (1 - p)
        score = h * (m1 - m0) + t * (1 - p) * (y - m1) - (1 - t) * p * (y - m0)
        return weights @ score / (weights @ h)

    assert fit.delta == pytest.approx(refit(base))
    phi = np.array(
        [(refit(base * (1 + e)) - refit(base * (1 - e))) / 2e-5 for e in 1e-5 * np.eye(n)]
    )
    np.testing.assert_allclose(fit.phi, phi, atol=1e-9)
    unit = estimate(np.zeros((n, 0)), t, y, matches, players)
    assert unit.delta == pytest.approx(
        estimate(np.zeros((n, 0)), t, y, matches, players, weight=np.ones(n)).delta
    )


def test_weighted_logistic_matches_duplicated_rows():
    from rift_ml.choices.estimator import logistic

    rng = np.random.default_rng(3)
    x = np.column_stack((np.ones(300), rng.normal(size=(300, 2))))
    y = (rng.random(300) < 0.5).astype(float)
    w = rng.integers(1, 3, size=300).astype(float)
    a = logistic(x, y, weight=w)[0]
    b = logistic(np.repeat(x, w.astype(int), axis=0), np.repeat(y, w.astype(int)))[0]
    np.testing.assert_allclose(a, b, atol=1e-8)


def test_patch_diff_breaks_pooling_and_decays():
    from rift_ml.choices.estimator import PatchPool
    from rift_ml.choices.extract import diff_patches
    from rift_ml.choices.serve import pooled_rows

    def sig(champs, items):
        return champs, {i: (s, parts) for i, (s, parts) in items.items()}

    a = sig({1: b"c1", 2: b"c2"}, {10: (b"sword", ()), 20: (b"edge", (10,)), 30: (b"hat", ())})
    b = sig({1: b"c1", 2: b"c2-buffed"}, {10: (b"sword-cheaper", ()), 20: (b"edge", (10,)), 30: (b"hat", ())})
    c = sig({1: b"c1", 2: b"c2-buffed"}, {10: (b"sword-cheaper", ()), 20: (b"edge", (10,)), 30: (b"hat", ())})
    ab, bc = diff_patches(a, b), diff_patches(b, c)
    # The recipe tree carries the component change to the finished item.
    assert ab.champions == {2} and ab.items == {10, 20}
    assert not bc.champions and not bc.items
    pool = PatchPool({("16.1", "16.2"): ab, ("16.2", "16.3"): bc}, decay=0.5)
    assert pool.weight("16.2", "16.3", 1, (20,)) == 0.5
    assert pool.weight("16.1", "16.3", 1, (30,)) == 0.25
    assert pool.weight("16.1", "16.3", 2, (30,)) == 0
    assert pool.weight("16.1", "16.3", 1, (20,)) == 0
    assert pool.weight("16.3", "16.2", 1, (30,)) == 0
    row = Decision("m", "p", 1, "TOP", 3, "16.3", 1, "legendary", (30,), 1, 600000)
    earlier = [
        replace(row, match="a", patch="16.2"),
        replace(row, match="b", patch="16.1"),
        replace(row, match="c", patch="16.1", champion=2),
        replace(row, match="d", patch="16.1", action=(20,)),
    ]
    rows = pooled_rows([row], earlier, pool, "16.3", "legendary")
    assert [(r.match, r.weight) for r in rows] == [("m", 1.0), ("a", 0.5), ("b", 0.25)]


def _synthetic_world(effect, n=12000, seed=5, lead_bias=0.0, strength=0.0, shift=0.0):
    from types import SimpleNamespace

    rng = np.random.default_rng(seed)
    marksmen, mages = range(10, 40), range(40, 70)

    def champ(c):
        mm = c < 40
        return SimpleNamespace(
            features={
                "primary_marksman": float(mm),
                "primary_mage": float(not mm),
                "physical_damage_share": 0.9 if mm else 0.1,
                "magic_damage_share": 0.1 if mm else 0.9,
                "is_hybrid_scaler": 0.0,
            }
        )

    def item(ad):
        return SimpleNamespace(
            features={"share_ad": float(ad), "share_ap": float(not ad)},
            gold_total=0,
            build_from=(),
            purchasable=True,
        )

    kit = SimpleNamespace(
        champions={c: champ(c) for c in [*marksmen, *mages]},
        items={1: item(True), 2: item(False)},
    )
    direction = {c: (1.0 if c < 40 else -1.0) for c in kit.champions}
    vectors = {c: np.r_[direction[c], rng.normal(scale=0.2, size=5)] for c in kit.champions}
    entities = SimpleNamespace(
        champion=lambda patch, c: vectors[c],
        action=lambda patch, kind, a: np.r_[shift + (1.0 if a == (1,) else -1.0), np.zeros(5)],
        context=lambda r: np.zeros(3),
    )
    rows = []
    for i in range(n):
        c = int(rng.choice(list(kit.champions)))
        lead = rng.normal() * 1000
        p_ad = expit(lead_bias * lead / 1000)
        a = (1,) if rng.random() < p_ad else (2,)
        sign = direction[c] * (1.0 if a == (1,) else -1.0)
        logit = effect * sign + lead_bias * lead / 1000 + strength * vectors[c][1]
        win = int(rng.random() < expit(logit))
        rows.append(
            Decision(str(i // 2), f"p{i % 1500}", c, "BOTTOM", 0, "16.22", win, "boot", a, 1, lead=int(lead))
        )
    return rows, entities, kit


def test_transfer_gate_accepts_kit_aligned_transfer():
    from rift_ml.choices.validation import transfer_gates

    rows, entities, kit = _synthetic_world(0.6)
    gate = transfer_gates(rows, entities, kit)
    assert gate["passed"], gate
    assert gate["gainVsZero"] > 0 and gate["gainVsOption"] > 0
    assert gate["kitChecks"] > 0 and gate["kitInversions"] == 0
    assert abs(gate["leadSmd"]) <= 0.10
    assert max(gate["placeboGains"]) < gate["gainVsZero"]


def test_transfer_gate_rejects_null_inverted_and_lead_biased_worlds():
    from rift_ml.choices.validation import transfer_gates

    null = transfer_gates(*_synthetic_world(0.0))
    assert not null["passed"]
    inverted = transfer_gates(*_synthetic_world(-0.6))
    assert not inverted["passed"] and "kit inversion" in inverted["reasons"]
    assert inverted["kitInversions"] > 0
    biased = transfer_gates(*_synthetic_world(0.0, lead_bias=1.5))
    assert not biased["passed"]


def _transfer_model(gate=None, fed=0.0):
    key = "16.20/BOTTOM/legendary/1"
    info = {str(i): [[i] * 6, [1, 0, 0], ""] for i in range(1, 7)}
    info["1"][2] = "marksman"
    info["3"][1] = [0.9, 0.1, 0]
    group = {
        "cells": {},
        "ref": 0,
        "options": [[3031], [3089]],
        "popularity": 0.7,
        "models": {
            "1": {"key": "fit", "support": [100, 90], "mean": [0] * 15, "tau": 0}
        },
        "donors": [{}, {"2": 30, "3": 30, "4": 30}],
        "align": ["ad", "ap"],
    }
    if gate is not None:
        group["gate"] = gate
    width = 6 + 36 + 6 * 15
    weights = np.zeros(width)
    weights[0] = 3.0
    weights[42 + 6 * 12] = fed
    return ChoiceModel(
        {"16.20": info, key: group},
        {
            key: np.array([[0] * 6, [1] + [0] * 5]),
            "fit": weights,
            "fiti": np.array([0, 42 + 6 * 12]),
            "fitv": np.eye(2) * 0.01,
        },
    )


def test_gated_transfer_tier_and_kit_inversion_guard():
    args = "16.20", 6, "BOTTOM", "legendary", 1
    passed = {"passed": True, "reasons": []}
    assert _transfer_model(passed).recommend(*args)["confidence"] == "Transferred"
    failed = _transfer_model({"passed": False, "reasons": ["kit inversion"]})
    assert failed.recommend(*args)["confidence"] == "Descriptive"
    # Champion 1 is a pure marksman; an AP option never transfers onto it.
    result = _transfer_model(passed).recommend("16.20", 1, "BOTTOM", "legendary", 1)
    assert result["confidence"] == "Descriptive" and result["modelBest"] == [3031]


def test_fed_enemy_conditioning_is_optional_and_backwards_compatible():
    model = _transfer_model({"passed": True, "reasons": []}, fed=-30.0)
    args = "16.20", 6, "BOTTOM", "legendary", 1
    base = model.recommend(*args)
    assert base["modelBest"] == [3089] and base["confidence"] == "Transferred"
    assert model.recommend(*args, ahead=3) == base
    fed = model.recommend(*args, ahead=3, ahead_gold=2500)
    assert fed["modelBest"] == [3031]
    assert fed["changedChoices"][0]["context"]["ahead_gold"] == 2500
    values = model.item_values(*args, ahead=3, ahead_gold=2500)
    assert values[0]["option"] == [3089] and values[0]["deltaWRpp"] < 0
    assert model.item_values(*args)[0]["deltaWRpp"] > 0


def test_transfer_gate_does_not_credit_champion_strength_to_options():
    from rift_ml.choices.validation import transfer_gates

    # Champions differ in strength, options do nothing, and option vectors are
    # not centered, so champion x option terms could carry champion strength.
    rows, entities, kit = _synthetic_world(0.0, strength=4.0, shift=2.0)
    gate = transfer_gates(rows, entities, kit, draws=2)
    assert not gate["passed"]
    assert gate["gainVsZero"] < 5e-4
