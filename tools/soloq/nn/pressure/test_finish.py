import sys
import unittest
from pathlib import Path

try:
    import torch
except ModuleNotFoundError as error:
    if error.name != "torch":
        raise
    raise unittest.SkipTest("Requires PyTorch") from error

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pressure.finish import Finish, LEAD_VARIANTS, VARIANTS, RESOURCE_VARIANTS, bootstrap_target, lead_targets, objective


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
        for variant in ("baseline", "spread", "modulate", *LEAD_VARIANTS):
            with self.subTest(variant=variant):
                self.check_prefix(Finish.from_variant(variant).eval())

    def check_prefix(self, model):
        def forward(end):
            return model(self.x[:, :end], self.minute[:, :end], self.h, self.champ, self.player[:, :end])
        full, _, timing, *lead = forward(10)
        for end in (1, 2, 5, 9):
            prefix, _, finish, *partial = forward(end)
            torch.testing.assert_close(prefix, full[:, :end])
            torch.testing.assert_close(finish, timing[:, :, :end])
            if lead:
                torch.testing.assert_close(partial[0], lead[0][:, :end])

    @torch.no_grad()
    def test_players_can_move_within_a_team_and_teams_can_trade_sides(self):
        for variant in ("baseline", "spread", "modulate", *LEAD_VARIANTS):
            with self.subTest(variant=variant):
                self.check_symmetry(Finish.from_variant(variant).eval())

    def check_symmetry(self, model):
        logits, prior, _, *lead = model(self.x, self.minute, self.h, self.champ, self.player)
        order = [4, 1, 0, 3, 2]
        ix = order + [5 + i for i in order]
        permuted = model(self.x, self.minute, self.h[:, ix], self.champ[:, ix], self.player[:, :, :, order])
        torch.testing.assert_close(permuted[0], logits)
        flipped = model(self.x.flip(2), self.minute, self.h.roll(5, 1), self.champ.roll(5, 1), self.player.flip(2))
        torch.testing.assert_close(flipped[0], -logits)
        torch.testing.assert_close(flipped[1], -prior)

        if lead:
            torch.testing.assert_close(flipped[3], -lead[0])
            torch.testing.assert_close(permuted[3], lead[0])

    def test_swing_targets_use_only_observed_future_frames_or_the_outcome(self):
        x = torch.zeros_like(self.x)
        x[:, 3, 0, 49:51] = .5
        mask = torch.arange(10) < torch.tensor([3, 4, 7])[:, None]
        y = torch.tensor([1., 0., 1.])
        targets, _ = lead_targets(x, self.minute, mask, y, False)
        self.assertEqual(targets[0, 0].tolist(), [1., 1.])
        torch.testing.assert_close(targets[1, 0, 0], torch.tensor(1.).sigmoid())
        self.assertEqual(targets[1, 0, 1], 0.)
        self.assertEqual(targets[2, 0, 1], .5)
        x[~mask] = 100
        torch.testing.assert_close(lead_targets(x, self.minute, mask, y, False)[0][mask], targets[mask])

    def test_missing_minutes_are_skipped_and_resource_targets_are_independent(self):
        minute = self.minute.clone()
        minute[:, 3:] += 1
        mask = torch.ones_like(minute, dtype=torch.bool)
        x = torch.zeros_like(self.x)
        x[:, 5, 0, 49:51] = torch.tensor([1., -1.])
        y = torch.ones(3)
        target, observed = lead_targets(x, minute, mask, y, True)
        self.assertEqual(observed[0, 0].tolist(), [False, False, True, True])
        self.assertFalse(observed[:, -1].any())
        torch.testing.assert_close(target[0, 0, 2:], torch.tensor([2., -2.]).sigmoid())
        _, used = lead_targets(x, minute, mask, y, False)
        self.assertEqual(used[0, 0].tolist(), [False, True])
        self.assertTrue(used[:, -1].all())

    def test_bootstrap_skips_gaps_padding_and_detaches(self):
        minute = torch.tensor([[2, 3, 5, 7, 8]])
        mask = torch.tensor([[True, True, True, True, False]])
        scores = torch.tensor([[1., 1., 0., 1., 1.]], requires_grad=True)
        target = bootstrap_target(scores, minute, mask, torch.ones(1))
        self.assertFalse(target.requires_grad)
        torch.testing.assert_close(target, torch.tensor([[.825, 1., 1., 1., 1.]]))

    def test_padding_and_swaps_leave_training_loss_unchanged(self):
        mask = torch.arange(10) < torch.tensor([2, 6, 10])[:, None]
        y = torch.tensor([1., 0., 1.])
        for variant in VARIANTS:
            with self.subTest(variant=variant):
                scores = torch.randn(3, 10, requires_grad=True)
                timing = torch.randn(3, 2, 10, 8, requires_grad=True)
                prior = torch.randn(3, requires_grad=True)
                lead = torch.randn(3, 10, 4 if variant in RESOURCE_VARIANTS else 2, requires_grad=True)
                loss = objective((scores, prior, timing, lead), self.minute, mask, y, variant, self.x)
                flipped = objective((-scores, -prior, timing.flip(1), -lead), self.minute.masked_fill(~mask, 99),
                                    mask, 1 - y, variant, self.x.flip(2))
                torch.testing.assert_close(loss, flipped)
                loss.backward()
                grads = [scores.grad, timing.grad.transpose(1, 2)]
                if variant in LEAD_VARIANTS:
                    grads.append(lead.grad)
                for grad in grads:
                    self.assertTrue(torch.isfinite(grad).all())
                    self.assertTrue((grad[~mask] == 0).all())
                    self.assertGreater(grad[mask].abs().sum(), 0)
