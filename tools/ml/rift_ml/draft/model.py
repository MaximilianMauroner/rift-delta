"""Role-ordered draft values. Zero is an unrevealed pick.

The v0.2 value is staged so that every block must earn its place on the chronological
calibration window before it can move a held-out prediction:

1. Main effects: one (champion, role) value per slot, fit as a ridge logistic model whose
   strength is selected on the calibration window. Values are centred per role on the
   training pick distribution, which leaves full-board logits unchanged and makes an
   unrevealed slot an average pick rather than a zero-strength one.
2. Interactions, fit on the training games with the frozen main-effect logit as an offset:
   low-rank ally synergy, enemy counter and lane matchup factors projected from each
   champion's kit vector (Data Dragon kit features plus the frozen C1 embedding), optional
   ridge-shrunk free residual factors per (champion, role), and quadratic team-composition
   profiles (damage mix, frontline, engage, peel, range, scaling, mobility, tank shred).
3. A no-intercept blend `scale * main + mix * interactions` fit on the calibration window
   with both weights constrained to be non-negative. Noisy interactions are shrunk and a
   useless block is switched off.

Every block is written as `g(blue, red) - g(red, blue)`, so swapping the teams negates the
logit exactly.
"""

import json
import os
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import scipy.sparse as sp
import torch
from scipy.special import expit
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import OneHotEncoder
from torch import nn

from ..contracts.manifest import verify_manifest, write_manifest
from ..contracts.metrics import ece, log_loss, purged_splits
from ..contracts.soloq_schema import ROLES
from ..lake.ddragon import CHAMPION_KIT_FEATURE_NAMES

FEATURES = (
    "physical_damage_share",
    "magic_damage_share",
    "has_cc",
    "attack_range",
    "tag_tank",
    "hp_per_level",
    "ad_per_level",
    "ap_scaling_score",
)
# Raw (unstandardized) kit values summed over a team. Data Dragon has no waveclear field.
PROFILE = (
    "physical_damage_share",
    "magic_damage_share",
    "true_damage_share",
    "tag_tank",
    "hard_cc_ability_count",
    "peel",
    "is_ranged",
    "scaling",
    "has_mobility",
    "pct_hp_damage_score",
    "tag_marksman",
)
MAIN_GRID = (1.0,)
# Interaction ridge penalties, traversed weak to strong with warm starts.
INTERACTION_GRID = (1e-3, 3e-3, 1e-2, 3e-2, 1e-1)
RANK = 6
BLUE, RED = slice(0, 5), slice(5, 10)
FREE_PENALTY = 3.0


def profile_values(features):
    f = dict(features)
    f["peel"] = min(1.0, f["ally_heal_score"] + f["ally_shield_score"] + f["ally_buff_score"])
    f["scaling"] = (f["ap_scaling_score"] + f["ad_scaling_score"]) / 2
    return [f[key] for key in PROFILE]


def kit_matrix(catalog, embeddings=None):
    """Columns: standardized FEATURES, raw PROFILE values, then optional C1 embeddings."""
    columns = [CHAMPION_KIT_FEATURE_NAMES.index(key) for key in FEATURES]
    kits = np.zeros((max(catalog.champions) + 1, len(columns) + len(PROFILE)), dtype=np.float32)
    for cid, champion in catalog.champions.items():
        kits[cid, : len(columns)] = catalog.champion_vector_std(cid)[columns]
        kits[cid, len(columns) :] = profile_values(champion.features)
    if embeddings is not None:
        kits = np.column_stack((kits, embeddings[: len(kits)])).astype(np.float32)
    return kits


def ordered(row):
    return [
        row["champions"][row["roles"].index(role, start, start + 5)]
        for start in (0, 5)
        for role in ROLES
    ]


def _ordered_table(table):
    """Vectorized role-ordered champion board extraction directly from a PyArrow Table."""
    n = table.num_rows
    if n == 0:
        return np.empty((0, 10), dtype=np.int64)
    champs = (
        pc.list_flatten(table["champions"].combine_chunks())
        .to_numpy(zero_copy_only=False)
        .reshape(n, 10)
    )
    roles_flat = pc.list_flatten(table["roles"].combine_chunks())
    role_idx = pc.index_in(roles_flat, value_set=pa.array(ROLES, type=roles_flat.type))
    if role_idx.null_count:
        raise ValueError("Unknown role in draft table")
    role_codes = role_idx.to_numpy(zero_copy_only=False).astype(np.int64, copy=False).reshape(n, 10)
    x = np.empty((n, 10), dtype=np.int64)
    row_ar = np.arange(n, dtype=np.int64)
    # Reverse slot order so earlier occurrences win on any duplicate, matching list.index().
    for s in range(4, -1, -1):
        x[row_ar, role_codes[:, s]] = champs[:, s]
        x[row_ar, 5 + role_codes[:, 5 + s]] = champs[:, 5 + s]
    return x


def _skew(m):
    return m - m.transpose(-1, -2)


def _sym(m):
    return (m + m.transpose(-1, -2)) / 2


class Value(nn.Module):
    def __init__(self, kits, interactions=True, rank=RANK, profile=None, seed=0):
        super().__init__()
        kits = torch.as_tensor(np.asarray(kits, np.float32))
        n, d = kits.shape
        if profile is None:
            wide = d >= len(FEATURES) + len(PROFILE)
            profile = (len(FEATURES), len(FEATURES) + len(PROFILE)) if wide else (0, 0)
        self.register_buffer("kits", kits)
        self.register_buffer("layout", torch.tensor(profile, dtype=torch.long))
        self.register_buffer("roles", torch.arange(5).repeat(2))
        self.register_buffer("scale", torch.ones(()))
        self.register_buffer("mix", torch.ones(()) * float(interactions))
        p = int(profile[1] - profile[0])
        g = torch.Generator().manual_seed(seed)

        def small(*shape, std=0.05):
            return nn.Parameter(torch.randn(*shape, generator=g) * std)

        self.table = nn.Parameter(torch.zeros(n, 5))
        # Factors start small and random so the bilinear forms are off the zero saddle.
        self.ally_kit, self.counter_kit, self.lane_kit = (small(5, d, rank) for _ in range(3))
        self.ally_free, self.counter_free, self.lane_free = (
            small(n, 5, rank, std=0.01) for _ in range(3)
        )
        self.ally_form = nn.Parameter(torch.eye(rank) * 0.1)
        self.counter_form = small(rank, rank, std=0.1)
        self.lane_form = small(5, rank, rank, std=0.1)
        self.profile_team = nn.Parameter(torch.zeros(p, p))
        self.profile_cross = nn.Parameter(torch.zeros(p, p))
        self._eval_cache = None

    def train(self, mode=True):
        self._eval_cache = None
        return super().train(mode)

    def load_state_dict(self, state_dict, strict=True, assign=False):
        self._eval_cache = None
        return super().load_state_dict(state_dict, strict=strict, assign=assign)

    def _apply(self, fn, recurse=True):
        self._eval_cache = None
        return super()._apply(fn, recurse=recurse)

    def _build_eval_tables(self):
        kits = self.kits
        mask = torch.ones(len(kits), 1, 1, dtype=kits.dtype, device=kits.device)
        mask[0] = 0
        ally = (torch.einsum("nd,rdk->nrk", kits, self.ally_kit) + self.ally_free) * mask
        counter = (torch.einsum("nd,rdk->nrk", kits, self.counter_kit) + self.counter_free) * mask
        lane = (torch.einsum("nd,rdk->nrk", kits, self.lane_kit) + self.lane_free) * mask
        start, stop = self.layout.tolist()
        prof = kits[:, start:stop].clone()
        if len(prof):
            prof[0] = 0
        return (
            ally,
            counter,
            lane,
            prof,
            _sym(self.ally_form),
            _skew(self.counter_form),
            _skew(self.lane_form),
            _sym(self.profile_team),
            _skew(self.profile_cross),
        )

    def _get_eval_cache(self):
        if self.training:
            return self._build_eval_tables()
        if self._eval_cache is None:
            self._eval_cache = self._build_eval_tables()
        return self._eval_cache

    @property
    def interactions(self):
        return bool(self.mix > 0)

    def free_parameters(self):
        return [self.ally_free, self.counter_free, self.lane_free]

    def kit_parameters(self):
        return [
            self.ally_kit,
            self.counter_kit,
            self.lane_kit,
            self.ally_form,
            self.counter_form,
            self.lane_form,
            self.profile_team,
            self.profile_cross,
        ]

    def main(self, board):
        v = self.table[board, self.roles] * (board != 0)
        return v[:, :5].sum(1) - v[:, 5:].sum(1)

    def _factor(self, board, kits, kit, free):
        z = torch.einsum("bpd,pdk->bpk", kits, kit[self.roles]) + free[board, self.roles]
        return z * (board != 0).unsqueeze(-1)

    def interaction(self, board):
        if not torch.is_grad_enabled():
            ally, counter, lane_t, prof_t, s, k, m, q, c = self._get_eval_cache()
        else:
            ally, counter, lane_t, prof_t, s, k, m, q, c = self._build_eval_tables()
        z = ally[board, self.roles]
        u = counter[board, self.roles]
        lane = lane_t[board, self.roles]
        prof = prof_t[board]

        def allies(zt):
            # Half the off-diagonal Gram sum counts each ally pair once.
            t = zt.sum(1)
            return 0.5 * (((t @ s) * t).sum(-1) - ((zt @ s) * zt).sum((-1, -2)))

        pb, pr = prof[:, :5].sum(1), prof[:, 5:].sum(1)
        ub, ur = u[:, :5].sum(1), u[:, 5:].sum(1)
        lb, lr = lane[:, :5], lane[:, 5:]
        # k, m and c are skew-symmetric: 0.5*(a^T K b - b^T K a) == a^T K b exactly.
        lane_term = ((lb.unsqueeze(-2) @ m).squeeze(-2) * lr).sum((-1, -2))
        return (
            allies(z[:, :5])
            - allies(z[:, 5:])
            + ((ub @ k) * ur).sum(-1)
            + lane_term
            + ((pb @ q) * pb - (pr @ q) * pr).sum(-1)
            + ((pb @ c) * pr).sum(-1)
        )

    def forward(self, board):
        result = self.main(board) * self.scale
        if self.interactions:
            result = result + self.mix * self.interaction(board)
        return result

    @torch.no_grad()
    def predict(self, boards):
        return (
            torch.cat(
                [
                    self(batch).sigmoid()
                    for batch in torch.as_tensor(np.asarray(boards), dtype=torch.long).split(2048)
                ]
            )
            .numpy()
            .astype(float)
        )

    def export(self, directory):
        root = Path(directory)
        root.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(
            root / "value.npz", **{k: v.detach().numpy() for k, v in self.state_dict().items()}
        )
        (root / "policy.json").write_text(json.dumps(self.policy))
        write_manifest(root, "c4_draft")

    @classmethod
    def load(cls, root):
        verify_manifest(root, "c4_draft")
        with np.load(Path(root) / "value.npz", allow_pickle=False) as data:
            state = {k: torch.from_numpy(v) for k, v in data.items()}
        if "ids.weight" in state:
            model = LegacyValue(state["kits"].numpy())
        else:
            model = cls(
                state["kits"].numpy(),
                rank=state["ally_form"].shape[0],
                profile=tuple(state["layout"].tolist()),
            )
        model.load_state_dict(state)
        model.policy = json.loads((Path(root) / "policy.json").read_text())
        ids = model.policy["ids"]
        if (
            not ids
            or sorted(set(ids)) != ids
            or min(ids) < 1
            or max(ids) >= len(model.kits)
            or np.shape(model.policy["counts"]) != (len(ids), 5)
            or np.shape(model.policy["replies"]) != (len(ids), len(ids))
        ):
            raise ValueError("Invalid draft policy")
        return model.eval()


class LegacyValue(nn.Module):
    """The v0.1 value, kept to load deployed v0.1 artifacts and reproduce its benchmark."""

    def __init__(self, kits, interactions=True):
        super().__init__()
        self.interactions = interactions
        self.register_buffer("kits", torch.as_tensor(kits))
        self.register_buffer("scale", torch.ones(()))
        self.register_buffer("roles", torch.arange(5).repeat(2))
        self.ids = nn.Embedding(len(kits), 5 * 17)
        nn.init.normal_(self.ids.weight, std=0.03)
        self.project = nn.Linear(kits.shape[1], 17, bias=False)
        self.role_weights = nn.Parameter(torch.ones(5, 17))
        nn.init.normal_(self.project.weight, std=0.035)

    def forward(self, board):
        raw = self.ids(board).unflatten(-1, (5, 17))
        x = (
            raw[:, torch.arange(10), self.roles]
            + self.project(self.kits[board]) * self.role_weights[self.roles]
        )
        x = x * (board != 0).unsqueeze(-1)
        blue, red = x[:, :5], x[:, 5:]
        result = (blue[:, :, 0] - red[:, :, 0]).sum(1)
        if self.interactions:

            def team(a, b):
                synergy, attack, _, lane, _ = a[..., 1:].split([4, 3, 3, 3, 3], -1)
                allies = (synergy.sum(1).square() - synergy.square().sum(1)) / 2
                cross = attack.sum(1) * b[..., 8:11].sum(1) - (attack * b[..., 8:11]).sum(1)
                return allies.sum(1) + cross.sum(1) + (lane * b[..., 14:17]).sum((1, 2))

            result = result + team(blue, red) - team(red, blue)
        return result * self.scale

    predict = Value.predict
    export = Value.export


def optimizer(model):
    return torch.optim.AdamW(model.parameters(), lr=0.015, weight_decay=0.05)


def calibration(logits, y):
    x = np.r_[logits, -logits].reshape(-1, 1)
    return float(LogisticRegression(fit_intercept=False, tol=1e-10).fit(x, np.r_[y, 1 - y]).coef_[0, 0])


def blend(main, interaction, y):
    """Mirrored no-intercept fit of `scale * main + mix * interaction` with both weights >= 0.

    A block whose weight would turn negative is dropped and the other is refit alone, so a
    noisy interaction block is switched off rather than inverted.
    """
    x = np.c_[main, interaction]
    fit = LogisticRegression(fit_intercept=False, C=1e6, tol=1e-10)
    coef = fit.fit(np.r_[x, -x], np.r_[y, 1 - y]).coef_[0]
    if (coef >= 0).all():
        return float(coef[0]), float(coef[1])
    options = [(max(calibration(main, y), 0.0), 0.0), (0.0, max(calibration(interaction, y), 0.0))]
    return min(options, key=lambda w: log_loss(y, expit(w[0] * main + w[1] * interaction)))


def splits(rows):
    if isinstance(rows, pa.Table):
        start = rows["creation_ms"].to_numpy(zero_copy_only=False)
        end = rows["end_ms"].to_numpy(zero_copy_only=False)
    else:
        start, end = (np.array([r[key] for r in rows]) for key in ("creation_ms", "end_ms"))
    available, test = list(purged_splits(start, end, 4))[-1]
    train, cal = list(purged_splits(start[available], end[available], 4))[-1]
    train, cal = available[train], available[cal]
    if not len(train):
        raise ValueError("No purged training games")
    return train, cal, test


def reference(x, y, train, cal):
    """The v0.1 `mainEffects` reference: default-strength one-hot logistic, kept unchanged."""
    encoder = OneHotEncoder(handle_unknown="ignore").fit(np.vstack(np.split(x[train], 2, axis=1)))
    features = encoder.transform(x[:, :5]) - encoder.transform(x[:, 5:])
    logits = LogisticRegression(fit_intercept=False).fit(features[train], y[train]).decision_function(features)
    return expit(logits * calibration(logits[cal], y[cal]))


def main_design(x, n):
    """Signed one-hot (champion, role) columns: blue +1, red -1, unrevealed slots empty."""
    sign = np.r_[np.ones(5), -np.ones(5)]
    cols = (x * 5 + np.arange(5)[np.arange(10) % 5]).ravel()
    vals = np.tile(sign, len(x)) * (x.ravel() != 0)
    return sp.csr_matrix((vals, (np.repeat(np.arange(len(x)), 10), cols)), shape=(len(x), n * 5))


def _lbfgs(params, loss, iterations):
    opt = torch.optim.LBFGS(
        params,
        lr=1,
        max_iter=iterations,
        history_size=20,
        line_search_fn="strong_wolfe",
        tolerance_grad=1e-5,
        tolerance_change=1e-6,
    )

    def closure():
        opt.zero_grad()
        value = loss()
        value.backward()
        return value

    opt.step(closure)


def _logits(fn, boards, device=None):
    with torch.no_grad():
        t = torch.as_tensor(boards, dtype=torch.long)
        if device is not None:
            return torch.cat([fn(b.to(device)).cpu() for b in t.split(8192)]).numpy()
        return torch.cat([fn(b) for b in t.split(8192)]).numpy()


def fit_interactions(model, x, y, offset, penalty, free=FREE_PENALTY, iterations=150, *, device=None):
    """Ridge-penalised L-BFGS on the interaction block with the main logit frozen.

    Free per-(champion, role) residual factors pay `free` times the kit-projection penalty,
    so a pair effect must be supported by many games before it departs from the kit prior.
    """
    dev = torch.device(device) if device is not None else next(model.parameters()).device
    kit, residual = model.kit_parameters(), model.free_parameters() if free else []
    params = kit + residual
    for p in model.parameters():
        p.requires_grad_(False)
    for p in params:
        p.requires_grad_(True)
    board = torch.as_tensor(x, dtype=torch.long, device=dev)
    target = torch.as_tensor(y, dtype=torch.float32, device=dev)
    base = torch.as_tensor(offset, dtype=torch.float32, device=dev)

    def loss():
        reg = penalty * sum(p.square().sum() for p in kit)
        reg = reg + penalty * (free or 0) * sum(p.square().sum() for p in residual)
        out = nn.functional.binary_cross_entropy_with_logits(base + model.interaction(board), target)
        return out + reg

    _lbfgs(params, loss, iterations)
    for p in model.parameters():
        p.requires_grad_(False)


def fit(
    rows,
    kits,
    seed=42,
    main_grid=MAIN_GRID,
    interaction_grid=INTERACTION_GRID,
    free=FREE_PENALTY,
    iterations=150,
    *,
    device=None,
):
    from .recommend import policy_counts

    if isinstance(rows, pa.Table):
        x = _ordered_table(rows)
        y = rows["blue_win"].to_numpy(zero_copy_only=False).astype(np.int64, copy=False)
    else:
        x = np.array([ordered(r) for r in rows])
        y = np.array([int(r["blue_win"]) for r in rows])
    train, cal, test = splits(rows)
    model = Value(kits, seed=seed)
    n = len(model.kits)
    if x.max() >= n:
        raise ValueError("Unknown champion")
    dev = device or ("cuda" if torch.cuda.is_available() and len(train) >= 5_000 else "cpu")

    from concurrent.futures import ThreadPoolExecutor

    design = main_design(x, n)
    design_train = design[train]
    y_train = y[train]
    y_cal = y[cal]

    def _fit_main(c):
        coef = LogisticRegression(fit_intercept=False, C=c, max_iter=5000, tol=1e-8)
        coef = coef.fit(design_train, y_train).coef_[0]
        m_vec = design @ coef
        s_val = calibration(m_vec[cal], y_cal)
        cal_loss = log_loss(y_cal, expit(s_val * m_vec[cal]))
        return cal_loss, c, coef, m_vec, s_val

    n_grid_workers = min(len(main_grid) + 1, max(1, os.cpu_count() or 1)) if len(train) >= 2_000 else 1
    if n_grid_workers > 1:
        with ThreadPoolExecutor(max_workers=n_grid_workers) as pool:
            ref_fut = pool.submit(reference, x, y, train, cal)
            grid_futs = [pool.submit(_fit_main, c) for c in main_grid]
            scores = {"mainEffects": log_loss(y[test], ref_fut.result()[test])}
            candidates = [f.result() for f in grid_futs]
    else:
        scores = {"mainEffects": log_loss(y[test], reference(x, y, train, cal)[test])}
        candidates = [_fit_main(c) for c in main_grid]
    best = None
    for cand in candidates:
        if best is None or cand[0] < best[0]:
            best = cand
    main_cal, main_c, coef, m, s = best
    table = coef.reshape(n, 5)
    # Per-role centring cancels on full boards and makes an unrevealed slot an average pick.
    picks = np.zeros((n, 5))
    np.add.at(picks, (x[train], np.arange(10) % 5), 1)
    table = table - (picks * table).sum(0) / picks.sum(0)
    model.table.data.copy_(torch.as_tensor(table, dtype=torch.float32))
    m = _logits(model.main, x)
    scores["noInteractions"] = log_loss(y[test], expit(s * m[test]))

    model.to(dev)
    initial = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
    chosen = (main_cal, None, s, 0.0, initial)
    for penalty in sorted(interaction_grid):
        # Ridge on factor pairs has a zero basin above a threshold penalty; walking the path
        # from weak to strong shrinkage keeps each fit in the learned basin while it exists.
        model.train()
        fit_interactions(model, x[train], y[train], m[train], penalty, free, iterations, device=dev)
        model.eval()
        i = _logits(model.interaction, x, device=dev)
        scale, mix = blend(m[cal], i[cal], y[cal])
        cal_loss = log_loss(y[cal], expit(scale * m[cal] + mix * i[cal]))
        if cal_loss < chosen[0]:
            chosen = (
                cal_loss,
                penalty,
                scale,
                mix,
                {k: v.detach().cpu().clone() for k, v in model.state_dict().items()},
            )
    model.cpu()
    draft_cal, penalty, scale, mix, state = chosen
    model.load_state_dict(state)
    with torch.no_grad():
        for p in model.free_parameters():
            # Residuals of (champion, role) slots never seen in training stay at the kit prior.
            p[torch.as_tensor(picks == 0)] = 0
    model._eval_cache = None
    model.scale.fill_(scale)
    model.mix.fill_(mix)
    model.eval()
    p = model.predict(x[test])
    scores["draft"] = log_loss(y[test], p)
    scores["diagnostics"] = {
        "mainC": main_c,
        "mainScale": s,
        "interactionPenalty": penalty,
        "mix": mix,
        "scale": scale,
        "calibration": {"noInteractions": main_cal, "draft": draft_cal},
        "ece": {"noInteractions": ece(y[test], expit(s * m[test])), "draft": ece(y[test], p)},
        "games": {"train": len(train), "calibration": len(cal), "test": len(test)},
    }
    model.policy = policy_counts(x[train])
    return model.eval(), scores
