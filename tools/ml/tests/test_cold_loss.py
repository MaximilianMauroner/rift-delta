"""Fixed predictions isolate evaluation from training and sampling."""

import numpy as np
import pytest
import torch

from rift_ml import entities


@pytest.mark.parametrize("reuse", [False, True])
def test_cold_loss_weights_observations_per_head(monkeypatch, reuse):
    data = {"champions_ids": np.arange(6)}
    for key in entities.CHOICES[1:]:
        data[key + "_ids"] = np.array([0])
    rows = entities.Examples.collect(
        dict(champion=i % 5 + 1 if i < 15 else 0, end_ms=i) for i in range(10_000 if reuse else 15)
    )

    def packed(examples, _):
        c = torch.tensor(examples.table["champion"].to_pylist())
        n = len(c)
        # Only the first two players per champion have observed targets.
        rank = torch.arange(n) // (5 if reuse else 1)
        target = torch.full((n, 3), torch.nan)
        target[rank == 0, 0] = 1
        target[rank == 1] = 3
        items = torch.full((n, 3), -1)
        items[rank == 0, 0] = 0
        items[rank == 1] = 1
        choices = {k: torch.full_like(items, -1) for k in entities.CHOICES}
        choices["items"] = items
        return dict(p=c, c=c, role=c, target=target, choices=choices)

    class Fixed(torch.nn.Module):
        def forward(self, p, c, role):
            logits = torch.tensor([[2., 0.]]).expand(len(c), -1)
            return None, torch.zeros(len(c), 3), *([logits] * len(entities.CHOICES))

    model = Fixed()
    model.data = data
    monkeypatch.setattr(entities, "_pack_rows", packed)
    for name in ("pretrain", "_train_on_packed"):
        monkeypatch.setattr(entities, name, lambda *args, **kwargs: model)
    expected = {"items": np.log1p(np.exp(-2)) + 1.5, "behavior": 7.0}
    for size in (1, 2, 4096):
        folds = entities.evaluate_cold_start(rows, data, eval_batch_size=size, device="cpu")
        for fold in folds:
            assert fold["loss"] == pytest.approx(expected)
