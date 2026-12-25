import struct

import numpy as np
import pytest

torch = pytest.importorskip("torch")
from rift_ml.choices import gpu_solve as g, transfer  # noqa: E402


def write(path, version=g._VERSION, extra=b""):
    rng = np.random.default_rng(3)
    ctrl = rng.normal(size=(6, 19)).astype("<f4")
    win = np.array([0, 1, 0, 1, 1, 0], "<f4")
    z0 = rng.normal(size=6).astype("<f4")
    # Codes 0..2 are items and 3 marks an empty slot. State 0 holds item 2 twice.
    inventory = np.array([[2, 2, 0], [3, 3, 3], [1, 3, 3], [0, 1, 3], [2, 3, 3], [3, 3, 3]], "<u2")
    problems = [([0, 2], [0, 2, 4, 0], None), ([], [1, 5], None), ([0, 1, 2], [3, 0, 1], [1, 0.5, 1])]
    raw = b"C3GP" + struct.pack("<6I", version, len(problems), 6, 19, 3, 3)
    raw += ctrl.tobytes() + win.tobytes() + z0.tobytes() + inventory.tobytes()
    dense = []
    for i, (_, rows, weight) in enumerate(problems):
        held = sorted({int(c) for r in rows for c in inventory[r] if c != 3})
        n, p = len(rows), 19 + len(held)
        raw += struct.pack("<IqIIIB", i, 100 + i, 7, n, p, weight is not None)
        raw += np.array(held, "<u2").tobytes() + np.array(rows, "<u4").tobytes()
        raw += (np.arange(n) % 2).astype("<f4").tobytes()
        if weight is not None:
            raw += np.array(weight, "<f4").tobytes()
        raw += np.arange(n, dtype="<i4").tobytes() + np.arange(n, dtype="<u4").tobytes() * 3
        x = np.zeros((n, p), "f")
        for k, r in enumerate(rows):
            x[k, :19] = ctrl[r]
            for c in inventory[r]:
                if c != 3:
                    x[k, 19 + held.index(c)] += 1
        dense.append(x)
    path.write_bytes(raw + extra)
    return dense, win, z0, problems


def test_gathered_batch_is_the_dense_padded_batch(tmp_path):
    dense, win, z0, problems = write(tmp_path / "probs.bin")
    states, items = g._parse_probs_bin(str(tmp_path / "probs.bin"))
    for item, x, (_, rows, weight) in zip(items, dense, problems, strict=True):
        assert g._dense_x(states, item).tobytes() == x.tobytes()
        assert states.win[item.states].tolist() == win[rows].tolist()
        assert states.z0[item.states].tolist() == z0[rows].tolist()
        assert (item.w is None) == (weight is None)
    device = g._to_device(states, torch.device("cpu"))
    for p_pad in (22, 23, 31):
        want = np.zeros((len(items), 8, p_pad), "f")
        idx = np.full((len(items), 8), len(states.win) - 1, np.int64)
        for b, (item, x) in enumerate(zip(items, dense, strict=True)):
            want[b, : item.n, : item.p] = x
            idx[b, : item.n] = item.states
        got = g._gather_x(device, items, torch.from_numpy(idx), p_pad)
        assert got.shape == want.shape and got.numpy().tobytes() == want.tobytes()


def test_other_versions_and_lengths_are_rejected(tmp_path):
    write(tmp_path / "old.bin", version=1)
    with pytest.raises(ValueError, match="version 1"):
        g._parse_probs_bin(str(tmp_path / "old.bin"))
    write(tmp_path / "long.bin", extra=b"\0")
    with pytest.raises(ValueError, match="oversized"):
        g._parse_probs_bin(str(tmp_path / "long.bin"))


@pytest.mark.parametrize("width", [None, 0, 15])
def test_device_features_round_like_numpy(width):
    from rift_ml.choices.transfer import ActionFeatures, _x_on_device, features

    rng = np.random.default_rng(5)
    c, a = rng.normal(size=(200, 6)), rng.normal(size=(200, 6)) * rng.choice([0, 1, 1e-7], (200, 6))
    ctx = None if width is None else rng.normal(size=(200, width)) * 1e3
    x = ActionFeatures(c, a, ctx)
    want = features(c, a, ctx)
    assert x.shape == want.shape and len(x) == 200 and x.dense().tobytes() == want.tobytes()
    got = _x_on_device(x, torch.device("cpu")).numpy()
    assert got.tobytes() == want.astype(np.float32).tobytes()


def test_factored_and_dense_transfer_fits_are_identical(monkeypatch):
    from rift_ml.choices import transfer

    device = torch.device
    monkeypatch.setattr(torch, "device", lambda d: device("cpu") if str(d) == "cuda" else device(d))
    rng = np.random.default_rng(8)
    n = 900
    c, a, ctx = rng.normal(size=(n, 6)), rng.normal(size=(n, 6)), rng.normal(size=(n, 3))
    controls, z0 = rng.normal(size=(n, 4)), rng.normal(scale=0.2, size=n)
    y = (rng.random(n) < transfer.expit(z0 + 0.6 * a[:, 0] + 0.5 * c[:, 1] * a[:, 1])).astype(float)
    cells = np.arange(n) % 40
    for hessian in (True, False):
        args = (y, z0, cells, controls, np.ones(n), (6, 42), hessian, None)
        fits = [
            transfer._fit_transfer_cuda(x, *args)
            for x in (transfer.features(c, a, ctx), transfer.ActionFeatures(c, a, ctx))
        ]
        assert fits[0].selected.any() and (fits[0].z is not None) == hessian
        for name in ("weights", "tau", "z", "hessian", "errors", "selected", "intercept", "nuisance_beta"):
            left, right = (np.asarray(getattr(f, name)) for f in fits)
            assert left.tobytes() == right.tobytes() if left.dtype != object else left == right


def test_grouped_rows_match_add_at_bits():
    from rift_ml.choices.transfer import grouped_rows

    rng = np.random.default_rng(6)
    rows, index = rng.normal(size=(5000, 9)) * 10.0 ** rng.integers(-6, 6, (5000, 9)), rng.integers(0, 70, 5000)
    want = np.zeros((71, 9))
    np.add.at(want, index, rows)
    assert grouped_rows(rows, index.astype(np.uint32), 71).tobytes() == want.tobytes()


def test_cell_sums_do_not_depend_on_row_order():
    rng = np.random.default_rng(3)
    n, k, cells = 5000, 70, 37
    x = (rng.normal(size=(n, k)) * 10.0 ** rng.integers(-4, 4, size=(1, k))).astype(np.float32)
    x[:, 5] = 0.0
    weight = rng.random(n).astype(np.float32)
    ids = rng.integers(0, cells, n)
    exact = np.zeros((cells, k))
    np.add.at(exact, ids, x.astype(float) * weight.astype(float)[:, None])

    def total(order):
        return transfer._cell_sums(
            *(torch.from_numpy(a[order]) for a in (x, weight)), torch.from_numpy(ids[order]), cells
        ).numpy()

    first = total(np.arange(n))
    for _ in range(3):
        assert np.array_equal(first, total(rng.permutation(n)))
    np.testing.assert_allclose(first, exact, rtol=1e-9, atol=1e-9)
    assert np.isnan(
        transfer._cell_sums(torch.full((2, 1), torch.nan), torch.ones(2), torch.zeros(2, dtype=torch.long), 1).numpy()
    ).all()


def test_finished_fits_leave_the_batch_without_changing_any_answer():
    rng = np.random.default_rng(5)
    batch, n, q = 9, 400, 6
    z = rng.normal(size=(batch, n, q)).astype(np.float32)
    z[:, :, 0] = 1.0
    size = np.r_[np.full(6, 0.3), 2.0, 5.0, 0.3]  # two slow fits, so the batch shrinks
    chance = 1 / (1 + np.exp(-(z * size[:, None, None]).sum(2)))
    y = (rng.random((batch, n)) < chance).astype(np.float32)
    weight = np.ones((batch, n), np.float32)
    weight[8] = 0.0  # no training rows: reported as failed
    reg = np.r_[0.0, np.ones(q - 1)].astype(np.float32)
    beta, factor, residual, ok = g._logistic_batch_cuda(
        *(torch.from_numpy(a) for a in (z, y, np.zeros_like(y), weight, reg)), torch.arange(q), n_iters=12
    )
    assert ok.tolist() == [True] * 8 + [False]
    for b in range(8):
        x, want = z[b].astype(float), np.zeros(q)
        for _ in range(50):
            p = 1 / (1 + np.exp(-x @ want))
            hessian = (x * (p * (1 - p))[:, None]).T @ x + np.diag(reg)
            want += np.linalg.solve(hessian, x.T @ (y[b] - p) - reg * want)
        np.testing.assert_allclose(beta[b], want, atol=2e-4)
        np.testing.assert_allclose(factor[b] @ factor[b].T, hessian, rtol=2e-3, atol=2e-2)
        np.testing.assert_allclose(residual[b], y[b] - p, atol=2e-4)
