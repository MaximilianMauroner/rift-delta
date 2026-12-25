import struct

import numpy as np
import pytest

torch = pytest.importorskip("torch")
from rift_ml.choices import gpu_solve as g  # noqa: E402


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
