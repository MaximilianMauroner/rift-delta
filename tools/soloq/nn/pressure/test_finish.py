import sys
import unittest
from pathlib import Path

import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pressure.finish import Finish, VARIANTS, objective


class FinishTest(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(8)
        self.x = torch.randn(3, 10, 2, 73)
        self.minute = torch.arange(2, 12).expand(3, 10)
        self.h = torch.randn(3, 10, 66)
        self.champ = torch.arange(10).expand(3, 10)
        self.player = torch.randn(3, 10, 2, 5, 40)

    @torch.no_grad()
    def test_only_the_observed_prefix_matters(self):
        for spread in (False, True):
            with self.subTest(spread=spread):
                self.check_prefix(Finish(spread=spread).eval())

    def check_prefix(self, model):
        def forward(end):
            return model(self.x[:, :end], self.minute[:, :end], self.h, self.champ, self.player[:, :end])
        full, _, timing = forward(10)
        for end in (1, 2, 5, 9):
            prefix, _, finish = forward(end)
            torch.testing.assert_close(prefix, full[:, :end])
            torch.testing.assert_close(finish, timing[:, :, :end])

    @torch.no_grad()
    def test_players_can_move_within_a_team_and_teams_can_trade_sides(self):
        for spread in (False, True):
            with self.subTest(spread=spread):
                self.check_symmetry(Finish(spread=spread).eval())

    def check_symmetry(self, model):
        logits, prior, _ = model(self.x, self.minute, self.h, self.champ, self.player)
        order = [4, 1, 0, 3, 2]
        ix = order + [5 + i for i in order]
        permuted = model(self.x, self.minute, self.h[:, ix], self.champ[:, ix], self.player[:, :, :, order])
        torch.testing.assert_close(permuted[0], logits)
        flipped = model(self.x.flip(2), self.minute, self.h.roll(5, 1), self.champ.roll(5, 1), self.player.flip(2))
        torch.testing.assert_close(flipped[0], -logits)
        torch.testing.assert_close(flipped[1], -prior)

    def test_padding_and_swaps_leave_training_loss_unchanged(self):
        mask = torch.arange(10) < torch.tensor([2, 6, 10])[:, None]
        y = torch.tensor([1., 0., 1.])
        for variant in VARIANTS:
            with self.subTest(variant=variant):
                scores = torch.randn(3, 10, requires_grad=True)
                timing = torch.randn(3, 2, 10, 8, requires_grad=True)
                prior = torch.randn(3, requires_grad=True)
                loss = objective((scores, prior, timing), self.minute, mask, y, variant)
                flipped = objective((-scores, -prior, timing.flip(1)), self.minute.masked_fill(~mask, 99),
                                    mask, 1 - y, variant)
                torch.testing.assert_close(loss, flipped)
                loss.backward()
                for grad in (scores.grad, timing.grad.transpose(1, 2)):
                    self.assertTrue(torch.isfinite(grad).all())
                    self.assertTrue((grad[~mask] == 0).all())
                    self.assertGreater(grad[mask].abs().sum(), 0)
