"""Cross-fitted pairwise overlap effects. Probabilities and SEs are fractions."""

from dataclasses import dataclass
import os
import struct
import subprocess

import numpy as np
from scipy.linalg import cho_factor, cho_solve
from scipy.linalg.blas import dsyrk
from scipy.special import expit

from rift_ml import native


def _factorize(keys):
    """Map arbitrary hashable keys to dense 0..K-1 uint32 codes in O(n) without sorting strings."""
    if isinstance(keys, np.ndarray) and np.issubdtype(keys.dtype, np.integer):
        _, inv = np.unique(keys, return_inverse=True)
        return inv.astype(np.uint32, copy=False), int(inv.max()) + 1 if len(inv) else 0
    mapping = {}
    out = np.empty(len(keys), dtype=np.uint32)
    nxt = 0
    for i, k in enumerate(keys):
        code = mapping.get(k)
        if code is None:
            code = nxt
            mapping[k] = code
            nxt += 1
        out[i] = code
    return out, nxt


def _totals_coded(values, codes, n_groups):
    return np.bincount(codes, weights=values, minlength=n_groups)


def _effective_n_coded(weights, codes, n_groups):
    w = _totals_coded(weights, codes, n_groups)
    return float(w.sum() ** 2 / (w @ w)) if w.any() else 0.0


def _clustered_se_coded(phi, m_codes, n_m, p_codes, n_p, pair_codes, n_pairs):
    def variance(codes, n):
        if n <= 1:
            return np.nan
        sums = _totals_coded(phi, codes, n)
        return float(sums @ sums * n / (n - 1))

    a, b = variance(m_codes, n_m), variance(p_codes, n_p)
    v = a + b - variance(pair_codes, n_pairs)
    return float(np.sqrt(max(a, b) if v < 0 else v))


def grouped_folds(matches, k=5, seed=0):
    keys, inverse = np.unique(matches, return_inverse=True)
    if min(k, len(keys)) < 2:
        raise ValueError("Need at least two matches and folds")
    return (np.random.default_rng(seed).permutation(len(keys)) % k)[inverse]


def totals(values, groups):
    _, index = np.unique(groups, return_inverse=True)
    return np.bincount(index, weights=values)


def effective_n(weights, players):
    w = totals(weights, players)
    return float(w.sum() ** 2 / (w @ w)) if w.any() else 0.0


def clustered_se(phi, matches, players):
    def variance(groups):
        sums = totals(phi, groups)
        n = len(sums)
        return sums @ sums * n / (n - 1) if n > 1 else np.nan

    pair = np.rec.fromarrays([matches, players], names="match,player")
    a, b = variance(matches), variance(players)
    v = a + b - variance(pair)
    return float(np.sqrt(max(a, b) if v < 0 else v))


def design(x, train):
    sample = x[train]
    sd = sample.std(axis=0)
    return np.column_stack(
        (np.ones(len(x)), (x - sample.mean(axis=0)) / np.where(sd > 1e-8, sd, 1))
    )


def logistic(x, y, offset=0.0, penalty=1.0, weight=None, *, need_hessian=True, init=None):
    """Newton (or L-BFGS-B when `need_hessian=False`) fit with fixed offset, optional case
    weights and unpenalized intercept."""
    reg = np.broadcast_to(penalty, x.shape[1]).astype(float).copy()
    reg[0] = 0
    beta = np.zeros(len(reg)) if init is None else np.asarray(init, dtype=float).copy()
    w = np.ones(len(y)) if weight is None else np.asarray(weight, float)
    x = np.ascontiguousarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)

    if not need_hessian:
        from scipy.optimize import minimize

        def objective(b):
            logits = offset + x @ b
            p = expit(logits)
            val = float(np.sum(w * (np.logaddexp(0, logits) - y * logits)) + 0.5 * (reg * b) @ b)
            grad = x.T @ (w * (p - y)) + reg * b
            return val, grad

        res = minimize(
            objective,
            beta,
            jac=True,
            method="L-BFGS-B",
            options={"maxiter": 200, "gtol": 1e-9, "ftol": 1e-13},
        )
        if res.success or np.max(np.abs(res.jac)) < 1e-5:
            beta = res.x
            p = expit(offset + x @ beta)
            return beta, None, y - p
        # Fall through to exact damped Newton on rare ill-conditioned problems.
        beta = res.x.copy()

    def loss_from_logits(logits, b):
        return float(np.sum(w * (np.logaddexp(0, logits) - y * logits)) + 0.5 * (reg * b) @ b)

    logits = offset + x @ beta
    initial = None
    diagonal = np.diag_indices(len(reg))
    for _ in range(80):
        p = expit(logits)
        sw = np.sqrt(np.maximum(w * p * (1 - p), 0.0))
        xw = x * sw[:, None]
        # dsyrk computes only the lower triangle in half the FLOPs of xw.T @ xw.
        h = dsyrk(1.0, xw, trans=1, lower=1)
        h[diagonal] += reg
        gradient = x.T @ (w * (y - p)) - reg * beta
        try:
            step = cho_solve(cho_factor(h, lower=True, check_finite=False), gradient, check_finite=False)
        except np.linalg.LinAlgError:
            # Mirror lower triangle before general LU fallback.
            h = np.tril(h) + np.tril(h, -1).T
            step = np.linalg.solve(h, gradient)
        step_size = abs(step).max()
        if not np.isfinite(step_size):
            raise ValueError("Non-finite logistic step")
        if step_size < 1e-9:
            h = np.tril(h) + np.tril(h, -1).T
            return beta, h, y - p
        if initial is None:
            initial = loss_from_logits(logits, beta)
        tol = 1e-12 * max(1.0, abs(initial))
        # Squared Newton decrement: twice the decrease a full Newton step would predict.
        decrement = abs(gradient @ step)
        step_logits = x @ step
        scale = 1.0
        while True:
            trial_logits = logits + scale * step_logits
            trial_beta = beta + scale * step
            trial_loss = loss_from_logits(trial_logits, trial_beta)
            if trial_loss <= initial + tol:
                # The next iteration starts at this exact point. Reuse its
                # loss as well as both arrays, including after a half step.
                logits, beta, initial = trial_logits, trial_beta, trial_loss
                break
            scale *= 0.5
            if step_size * scale < 1e-12:
                # Halving ran out. Converged only if the predicted decrease is negligible
                # against the loss; otherwise the fit stalled away from the optimum.
                if decrement <= 1e-8 * max(1.0, abs(initial)):
                    h = np.tril(h) + np.tril(h, -1).T
                    return beta, h, y - p
                raise ValueError("Logistic line search stalled away from the optimum")
    raise ValueError("Unidentified logistic fit")


@dataclass(frozen=True)
class Effect:
    delta: float
    se: float
    n: float
    share: float
    overlap: float
    imbalance: float
    phi: np.ndarray
    propensity: np.ndarray


def _check_fold_support(treatment, win, folds):
    # Each outcome in each arm must survive holding out any one fold.
    # Counting distinct folds also handles many rows from the same match.
    cells = 4 * folds + (2 * treatment + win).astype(np.intp)
    counts = np.bincount(cells, minlength=4 * (int(folds.max()) + 1)).reshape(-1, 4)
    if np.any(np.count_nonzero(counts, axis=0) < 2):
        raise ValueError("Insufficient fold support")


def estimate(x, treatment, win, matches, players, z0=0.0, k=5, seed=0, weight=None):
    """Weighted overlap AIPW. Weights are fixed case weights such as patch decay;
    the influence function is the derivative under multiplicative perturbation."""
    x, t, y = (np.asarray(v, float) for v in (x, treatment, win))
    if not np.isin([t, y], [0, 1]).all():
        raise ValueError("Expected binary treatment and outcome")
    w = np.ones(len(y)) if weight is None else np.asarray(weight, float)
    folds = grouped_folds(matches, k, seed)
    _check_fold_support(t, y, folds)
    offset = np.broadcast_to(z0, y.shape)
    e, m0, m1 = np.empty((3, len(y)))
    fits = []
    for fold in np.unique(folds):
        train, test = folds != fold, folds == fold
        z = design(x, train)
        for arm, pred in ((None, e), (0, m0), (1, m1)):
            idx = train if arm is None else train & (t == arm)
            label = t if arm is None else y
            base = np.zeros_like(y) if arm is None else offset
            beta, hessian, residual = logistic(z[idx], label[idx], base[idx], weight=w[idx])
            pred[test] = expit(base[test] + z[test] @ beta)
            fits.append((arm, idx, test, z, hessian, residual))
    e = e.clip(1e-6, 1 - 1e-6)
    h = e * (1 - e)
    w1, w0 = t * (1 - e), (1 - t) * e
    numerator = h * (m1 - m0) + w1 * (y - m1) - w0 * (y - m0)
    mass = w @ h
    delta = (w @ numerator) / mass
    score = w * (numerator - delta * h)
    de = (1 - 2 * e) * (m1 - m0 - delta) - t * (y - m1) - (1 - t) * (y - m0)
    derivatives = {
        None: de * h * (e > 1e-6) * (e < 1 - 1e-6),
        0: e * (e - t) * m0 * (1 - m0),
        1: (1 - e) * (e - t) * m1 * (1 - m1),
    }
    for arm, idx, test, z, hessian, residual in fits:
        gradient = z[test].T @ (w[test] * derivatives[arm][test])
        try:
            sol = cho_solve(cho_factor(hessian, lower=True, check_finite=False), gradient, check_finite=False)
        except np.linalg.LinAlgError:
            sol = np.linalg.solve(hessian, gradient)
        score[idx] += w[idx] * residual * (z[idx] @ sol)
    phi = (score - score.mean()) / mass

    def moments(v):
        mean = np.average(x, axis=0, weights=v)
        return mean, np.average((x - mean) ** 2, axis=0, weights=v)

    a, va = moments(w * w1)
    b, vb = moments(w * w0)
    imbalance = np.max(abs(a - b) / np.sqrt((va + vb) / 2 + 1e-16), initial=0.0)
    share = np.average(t, weights=w)
    m_codes, n_m = _factorize(matches)
    p_codes, n_p = _factorize(players)
    pair_keys = m_codes.astype(np.uint64) * max(1, n_p) + p_codes.astype(np.uint64)
    pair_codes, n_pairs = _factorize(pair_keys)
    return Effect(
        float(delta),
        _clustered_se_coded(phi, m_codes, n_m, p_codes, n_p, pair_codes, n_pairs),
        min(_effective_n_coded(w * v, p_codes, n_p) for v in (w1, w0)),
        float(min(share, 1 - share)),
        float(4 * np.average(h, weights=w)),
        float(imbalance),
        phi,
        e,
    )


_DIRECT_MAGIC = b"C3DR"
_DIRECT_VERSION = 1
_DIRECT_RESULT_FMT = struct.Struct("<Bdddddd")
_DIRECT_BIN_SUPPORTED: dict[str, bool] = {}
_DIRECT_WORKERS: dict[tuple[str, int], tuple[subprocess.Popen, object]] = {}
_DIRECT_REGISTRY_LOCK = None


def _get_registry_lock():
    global _DIRECT_REGISTRY_LOCK
    if _DIRECT_REGISTRY_LOCK is None:
        import threading

        _DIRECT_REGISTRY_LOCK = threading.Lock()
    return _DIRECT_REGISTRY_LOCK


def _read_exact(stream, size: int) -> bytes:
    buf = bytearray(size)
    view = memoryview(buf)
    got = 0
    while got < size:
        n = stream.readinto(view[got:])
        if not n:
            raise EOFError("Unexpected EOF from native --solve-direct worker")
        got += n
    return bytes(buf)


def _get_direct_worker(binary: str, n_threads: int):
    import atexit
    import threading

    key = (binary, n_threads)
    with _get_registry_lock():
        entry = _DIRECT_WORKERS.get(key)
        if entry is not None and entry[0].poll() is None:
            return entry
        proc = subprocess.Popen(
            [binary, "--solve-direct", "--threads", str(n_threads)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=0,
        )
        lock = threading.Lock()
        _DIRECT_WORKERS[key] = (proc, lock)

        def _cleanup(p=proc, k=key):
            with _get_registry_lock():
                cur = _DIRECT_WORKERS.get(k)
                if cur is not None and cur[0] is p:
                    _DIRECT_WORKERS.pop(k, None)
            try:
                if p.stdin:
                    p.stdin.close()
                if p.stdout:
                    p.stdout.close()
                p.wait(timeout=2)
            except Exception:
                try:
                    p.kill()
                    p.wait(timeout=2)
                except Exception:
                    pass

        atexit.register(_cleanup)
        return proc, lock


def _binary_supports_solve_direct(binary) -> bool:
    key = str(binary)
    cached = _DIRECT_BIN_SUPPORTED.get(key)
    if cached is not None:
        return cached
    probe = _DIRECT_MAGIC + struct.pack("<II", _DIRECT_VERSION, 0)
    try:
        proc = subprocess.run(
            [key, "--solve-direct", "--threads", "1"],
            input=probe,
            capture_output=True,
            check=False,
        )
        ok = proc.returncode == 0 and proc.stdout[:4] == _DIRECT_MAGIC
    except OSError:
        ok = False
    _DIRECT_BIN_SUPPORTED[key] = ok
    return ok


def _encode_direct_problem(x, treatment, win, matches, players, z0, weight=None, k=5, seed=0):
    x_arr = np.ascontiguousarray(x, dtype=np.float64)
    t_arr = np.ascontiguousarray(treatment, dtype=np.float64)
    y_arr = np.ascontiguousarray(win, dtype=np.float64)
    z0_arr = np.ascontiguousarray(np.broadcast_to(z0, y_arr.shape), dtype=np.float64)
    folds = np.ascontiguousarray(grouped_folds(matches, k, seed), dtype=np.int32)
    _check_fold_support(t_arr, y_arr, folds)
    m_codes, _ = _factorize(matches)
    p_codes, n_p = _factorize(players)
    pair_keys = m_codes.astype(np.uint64) * max(1, n_p) + p_codes.astype(np.uint64)
    pair_codes, _ = _factorize(pair_keys)
    n, p = x_arr.shape
    weighted = 1 if weight is not None else 0
    parts = [
        struct.pack("<IIB", n, p, weighted),
        x_arr.tobytes(),
        t_arr.tobytes(),
        y_arr.tobytes(),
        z0_arr.tobytes(),
    ]
    if weighted:
        parts.append(np.ascontiguousarray(weight, dtype=np.float64).tobytes())
    parts.extend((
        folds.tobytes(),
        np.ascontiguousarray(m_codes, dtype=np.uint32).tobytes(),
        np.ascontiguousarray(p_codes, dtype=np.uint32).tobytes(),
        np.ascontiguousarray(pair_codes, dtype=np.uint32).tobytes(),
    ))
    return b"".join(parts)


def estimate_direct_batch(problems, *, threads=None):
    """Solve many independent `direct()` overlap-AIPW problems in parallel via native Rust.

    Each element of `problems` is `(x, treatment, win, matches, players, z0, weight)` where
    `weight` is `None` or a sequence of floats. Returns a list aligned with `problems` where
    each entry is `[delta, se**2, n, share, overlap, imbalance]` or `None`.
    """
    if not problems:
        return []
    binary = native.binary("ml-choices")
    if binary is None or len(problems) < 2 or not _binary_supports_solve_direct(binary):
        out = []
        for x, t, y, matches, players, z0, weight in problems:
            try:
                fit = estimate(
                    x, t, y, matches, players, z0,
                    **({"weight": weight} if weight is not None else {}),
                )
            except ValueError:
                out.append(None)
                continue
            if np.isfinite(fit.se) and fit.se > 0:
                out.append([fit.delta, fit.se**2, fit.n, fit.share, fit.overlap, fit.imbalance])
            else:
                out.append(None)
        return out

    encoded = []
    valid_indices = []
    for idx, (x, t, y, matches, players, z0, weight) in enumerate(problems):
        try:
            encoded.append(_encode_direct_problem(x, t, y, matches, players, z0, weight))
            valid_indices.append(idx)
        except ValueError:
            continue
    out = [None] * len(problems)
    if not encoded:
        return out

    payload = b"".join([
        _DIRECT_MAGIC,
        struct.pack("<II", _DIRECT_VERSION, len(encoded)),
        *encoded,
    ])
    if threads is not None:
        n_threads = max(1, int(threads))
    else:
        t_env = os.getenv("RIFT_ML_DIRECT_THREADS", "").strip()
        n_threads = max(1, int(t_env)) if t_env else 1
    proc, worker_lock = _get_direct_worker(str(binary), n_threads)
    with worker_lock:
        try:
            proc.stdin.write(payload)
            proc.stdin.flush()
            hdr = _read_exact(proc.stdout, 12)
            if hdr[:4] != _DIRECT_MAGIC:
                raise RuntimeError("Invalid native --solve-direct response header")
            ver, count = struct.unpack_from("<II", hdr, 4)
            if ver != _DIRECT_VERSION or count != len(encoded):
                raise RuntimeError("Mismatched native --solve-direct response")
            body = _read_exact(proc.stdout, count * _DIRECT_RESULT_FMT.size)
        except Exception:
            with _get_registry_lock():
                cur = _DIRECT_WORKERS.get((str(binary), n_threads))
                if cur is not None and cur[0] is proc:
                    _DIRECT_WORKERS.pop((str(binary), n_threads), None)
            try:
                if proc.stdin:
                    proc.stdin.close()
                if proc.stdout:
                    proc.stdout.close()
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass
            raise
    buf = memoryview(body)
    pos = 0
    for idx in valid_indices:
        ok, delta, se, n_eff, share, overlap, imbalance = _DIRECT_RESULT_FMT.unpack_from(buf, pos)
        pos += _DIRECT_RESULT_FMT.size
        if ok and np.isfinite(se) and se > 0:
            out[idx] = [delta, se**2, n_eff, share, overlap, imbalance]
    return out


def variance_component(effects, variances):
    """Paule-Mandel random effects variance, on the supplied effect scale."""
    from scipy.optimize import brentq

    y, v = np.asarray(effects), np.maximum(variances, 1e-12)

    def excess(tau2):
        w = 1 / (v + tau2)
        return w @ (y - np.average(y, weights=w)) ** 2 - (len(y) - 1)

    if len(y) < 2 or excess(0) <= 0:
        return 0.0
    return float(brentq(excess, 0, np.var(y, ddof=1) * 2))


def shrink(value, variance, prior, prior_variance):
    if prior_variance <= 0:
        return prior, 0.0
    weight = prior_variance / (prior_variance + variance)
    return prior + weight * (value - prior), weight * variance


class PatchPool:
    """Pool earlier adjacent patches with exponential decay, but only across
    boundaries where neither the champion nor any compared item materially
    changed. Pooling never looks forward in time."""

    def __init__(self, changes, decay=0.5, max_lag=3):
        self.changes = dict(changes or {})
        order = sorted({p for pair in self.changes for p in pair}, key=_version)
        self.order = {p: i for i, p in enumerate(order)}
        self.decay, self.max_lag = float(decay), int(max_lag)

    def weight(self, source, target, champion, items=()):
        if source == target:
            return 1.0
        i, j = self.order.get(source), self.order.get(target)
        if i is None or j is None or not 0 < j - i <= self.max_lag or self.decay <= 0:
            return 0.0
        names = list(self.order)
        for a, b in zip(names[i:j], names[i + 1 : j + 1]):
            change = self.changes[a, b]
            if champion in change.champions or any(k in change.items for k in items):
                return 0.0
        return self.decay ** (j - i)

    def sources(self, target):
        j = self.order.get(target)
        if j is None:
            return []
        names = list(self.order)
        return names[max(0, j - self.max_lag) : j]


def _version(patch):
    return tuple(int(p) if p.isdigit() else 0 for p in str(patch).split("."))
