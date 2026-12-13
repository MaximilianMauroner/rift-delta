"""Role-ordered draft values. Zero is an unrevealed pick."""

import json
from pathlib import Path

import numpy as np
import torch
from scipy.special import expit
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import OneHotEncoder
from torch import nn

from ..contracts.manifest import verify_manifest, write_manifest
from ..contracts.metrics import log_loss, purged_splits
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


def kit_matrix(catalog, embeddings=None):
    columns = [CHAMPION_KIT_FEATURE_NAMES.index(key) for key in FEATURES]
    kits = np.zeros((max(catalog.champions) + 1, len(columns)), dtype=np.float32)
    for cid in catalog.champions:
        kits[cid] = catalog.champion_vector_std(cid)[columns]
    if embeddings is not None:
        kits = np.column_stack((kits, embeddings[: len(kits)])).astype(np.float32)
    return kits


def ordered(row):
    return [
        row["champions"][row["roles"].index(role, start, start + 5)]
        for start in (0, 5)
        for role in ROLES
    ]


class Value(nn.Module):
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
                # Half the off-diagonal Gram sum counts each ally pair once.
                allies = (synergy.sum(1).square() - synergy.square().sum(1)) / 2
                cross = attack.sum(1) * b[..., 8:11].sum(1) - (attack * b[..., 8:11]).sum(1)
                return allies.sum(1) + cross.sum(1) + (lane * b[..., 14:17]).sum((1, 2))

            result = result + team(blue, red) - team(red, blue)
        return result * self.scale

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
            model = cls(data["kits"])
            model.load_state_dict({k: torch.from_numpy(v) for k, v in data.items()})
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


def optimizer(model):
    return torch.optim.AdamW(model.parameters(), lr=0.015, weight_decay=0.05)


def calibration(logits, y):
    x = np.r_[logits, -logits].reshape(-1, 1)
    return float(LogisticRegression(fit_intercept=False, tol=1e-10).fit(x, np.r_[y, 1 - y]).coef_[0, 0])


def fit(rows, kits, epochs=20, seed=42):
    from .recommend import policy_counts

    x = np.array([ordered(r) for r in rows])
    y = np.array([int(r["blue_win"]) for r in rows])
    start, end = ([r[key] for r in rows] for key in ("creation_ms", "end_ms"))
    available, test = list(purged_splits(start, end, 4))[-1]
    train, cal = list(purged_splits(np.array(start)[available], np.array(end)[available], 4))[-1]
    train, cal = available[train], available[cal]
    if not len(train):
        raise ValueError("No purged training games")
    encoder = OneHotEncoder(handle_unknown="ignore").fit(np.vstack(np.split(x[train], 2, axis=1)))
    features = encoder.transform(x[:, :5]) - encoder.transform(x[:, 5:])
    baseline = LogisticRegression(fit_intercept=False).fit(features[train], y[train])
    logits = baseline.decision_function(features)
    scores = {
        "mainEffects": log_loss(y[test], expit(logits[test] * calibration(logits[cal], y[cal])))
    }
    for interactions in (False, True):
        torch.manual_seed(seed)
        model = Value(kits, interactions)
        opt = optimizer(model)
        for _ in range(epochs):
            for batch in torch.as_tensor(train)[torch.randperm(len(train))].split(128):
                board = torch.as_tensor(x[batch.numpy()])
                hidden = torch.rand(len(batch), 10).argsort(1) < torch.randint(10, (len(batch), 1))
                pred = model(board.masked_fill(hidden, 0))
                loss = nn.functional.binary_cross_entropy_with_logits(
                    pred, torch.tensor(y[batch.numpy()]).float()
                )
                opt.zero_grad()
                loss.backward()
                opt.step()
        model.scale.fill_(calibration(model(torch.tensor(x[cal])).detach().numpy(), y[cal]))
        scores["draft" if interactions else "noInteractions"] = log_loss(
            y[test], model.predict(x[test])
        )
    model.policy = policy_counts(x[train])
    return model.eval(), scores
