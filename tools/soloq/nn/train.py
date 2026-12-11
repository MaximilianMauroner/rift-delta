#!/usr/bin/env python3
"""Train one timeline Transformer on the v5 fit split.

Each step scores a batch of matches from both sides and averages binary cross-entropy over their
minute frames, so every frame counts once, as in v5. Training reads the fit split and any extra
matches of the corpus (views.EXTRA). With --aux-weight the zone, economy and objective losses
(auxiliary.py) are added to the win loss, each times that weight. The model that is scored and saved is an
exponential moving average of the trained weights. Several times per epoch its side-neutral V is
scored on the early-stop split without a calibrator; the evaluation with the lowest log loss is kept. The
future-leakage and side-symmetry checks (checks.py) run in float32 on early-stop matches before
the first step and on the kept model. The calibrate and test splits are not read here.

Writes model.pt and train-log.json to --out.

python3 tools/soloq/nn/train.py --packed <packed dir> --frozen <frozen v5 dir> --out <run dir> --seed 1 [--variant blind] \
    [--v5-features] [--aux-weight 0.1] [--label-smoothing 0.05] [--fit-fraction 0.25]
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from dataclasses import asdict
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "analytics"))

import state_frames as sf  # noqa: E402

import auxiliary  # noqa: E402
from batches import collate, swap_sides  # noqa: E402
from checks import run_checks  # noqa: E402
from corpus import epoch_batches, fit_scales, load_corpus, load_history  # noqa: E402
from model import ModelConfig, TimelineModel, load_model, save_model  # noqa: E402
from pack_shards import sha256_file  # noqa: E402
from score import predict  # noqa: E402
from views import EXTRA, SPLITS, assign_splits, check_complete, load_frozen, training_share  # noqa: E402

VARIANTS = ("aware", "blind")
CHECK_MATCHES = 32
WARMUP_STEPS = 300
FINAL_RATE_SHARE = 0.1
MIN_IMPROVEMENT = 1e-5


def learning_rate(step: int, total: int, peak: float) -> float:
    """Linear warm-up, then a cosine from `peak` down to a tenth of it."""
    if step < WARMUP_STEPS:
        return peak * (step + 1) / WARMUP_STEPS
    progress = min(1.0, (step - WARMUP_STEPS) / max(1, total - WARMUP_STEPS))
    return peak * (FINAL_RATE_SHARE + (1 - FINAL_RATE_SHARE) * 0.5 * (1 + math.cos(math.pi * progress)))


def autocast_dtype(device: torch.device, disabled: bool) -> torch.dtype | None:
    """bfloat16 on a GPU that computes it natively (compute capability 8 or later), float16 on an older
    GPU such as the T4, and None (float32) on a CPU or when disabled."""
    if device.type != "cuda" or disabled:
        return None
    return torch.bfloat16 if torch.cuda.get_device_capability(device)[0] >= 8 else torch.float16


def ema_warmup(decay: float):
    def average(averaged, current, count):
        rate = min(decay, (1 + int(count)) / (10 + int(count)))
        torch.optim.swa_utils.get_ema_multi_avg_fn(rate)(averaged, current, count)
    return average


def frame_loss(model: TimelineModel, batch: dict[str, torch.Tensor], autocast: torch.dtype | None, aux_weight: float = 0.0,
               columns: tuple[int, int] = (0, 0), label_smoothing: float = 0.0,
               neutral_loss: bool = False) -> dict[str, torch.Tensor]:
    """Losses over the minute frames of the batch seen from both sides: `win` is the mean binary
    cross-entropy, `total` adds the auxiliary losses times `aux_weight`. `columns` are the player
    columns of total gold and experience. `autocast` is the reduced precision of the forward pass, or None."""
    history_mask = model.history_dropout_mask(batch)
    if history_mask is not None:
        batch = {**batch, "history_mask": history_mask}
    swapped = swap_sides(batch)
    both = {name: torch.cat([value, swapped[name]]) for name, value in batch.items()}
    with torch.autocast(device_type=both["win"].device.type, dtype=autocast or torch.bfloat16, enabled=autocast is not None):
        logits, states = model(both, states=True)
    mask = both["frame_mask"]
    target = both["win"][:, None].expand_as(logits)[mask] * (1 - label_smoothing) + label_smoothing / 2
    if neutral_loss:
        own, other = logits.chunk(2)
        log_p = torch.logaddexp(F.logsigmoid(own), F.logsigmoid(-other)) - math.log(2)
        log_not_p = torch.logaddexp(F.logsigmoid(-own), F.logsigmoid(other)) - math.log(2)
        own_mask = batch["frame_mask"]
        y = batch["win"][:, None].expand_as(own)[own_mask] * (1 - label_smoothing) + label_smoothing / 2
        win_loss = -(y * log_p[own_mask] + (1 - y) * log_not_p[own_mask]).mean()
    else:
        win_loss = F.binary_cross_entropy_with_logits(logits[mask], target)
    parts = {"win": win_loss}
    parts["total"] = parts["win"]
    if aux_weight:
        extra = auxiliary.losses(model, states, both, *columns)
        parts.update(extra)
        parts["total"] = parts["win"] + aux_weight * sum(extra.values())
    return parts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--packed", required=True, help="Directory written by pack_shards.py")
    parser.add_argument("--frozen", required=True, help="Frozen game-state v5 directory (model-card.json, dataset-match-ids.txt)")
    parser.add_argument("--out", required=True, help="Run directory for model.pt and train-log.json")
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--variant", choices=VARIANTS, default="aware",
                        help="blind drops champion ID, champion base stats, keystone and summoner spells")
    parser.add_argument("--epochs", type=int, default=10, help="Length of the learning-rate schedule, which decays to the end")
    parser.add_argument("--evals-per-epoch", type=int, default=2, help="Early-stop evaluations per epoch")
    parser.add_argument("--patience", type=int, default=6, help="Stop after this many evaluations without a lower early-stop log loss")
    parser.add_argument("--ema-decay", type=float, default=0.998, help="Decay of the weight average that is scored and saved")
    parser.add_argument("--ema-warmup", action="store_true", help="Ramp the weight-average decay up to --ema-decay")
    parser.add_argument("--batch-size", type=int, default=64, help="Matches per step; each is scored from both sides")
    parser.add_argument("--learning-rate", type=float, default=3e-4)
    parser.add_argument("--weight-decay", type=float, default=0.05)
    parser.add_argument("--width", type=int, default=128)
    parser.add_argument("--heads", type=int, default=4)
    parser.add_argument("--player-layers", type=int, default=1)
    parser.add_argument("--temporal-layers", type=int, default=4)
    parser.add_argument("--dropout", type=float, default=0.2)
    parser.add_argument("--v5-features", action="store_true", help="Feed the v5 model's input row into each frame token")
    parser.add_argument("--pooled-v5-scales", action="store_true", help="Fit v5 scales on both side perspectives")
    parser.add_argument("--neutral-loss", action="store_true", help="Train the side-neutral probability used for scoring")
    parser.add_argument("--history", type=Path, help="Pre-game player-history .npz from player_history.py")
    parser.add_argument("--history-dropout", type=float, default=0.0,
                        help="Probability of masking each player's standardised history during training")
    parser.add_argument("--inactive", action="store_true", help="Add inactive and inactiveRun player columns")
    parser.add_argument("--aux-weight", type=float, default=0.0, help="Weight of each auxiliary loss; 0 trains no auxiliary heads")
    parser.add_argument("--label-smoothing", type=float, default=0.0, help="Train toward y * (1 - s) + s / 2 instead of y")
    parser.add_argument("--fit-fraction", type=float, default=1.0,
                        help="Train on this random share of the training matches, for a learning curve; the shares of one seed are nested")
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--no-autocast", action="store_true", help="Train in float32 instead of bfloat16 or float16 autocast (CUDA only)")
    parser.add_argument("--partial", action="store_true", help="Allow a corpus that holds only part of the frozen splits")
    args = parser.parse_args(argv)
    if not 0 <= args.history_dropout <= 1:
        parser.error("--history-dropout must be between 0 and 1")

    started = time.time()
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)
    device = torch.device(args.device)
    autocast = autocast_dtype(device, args.no_autocast)
    # float16 gradients can underflow, so its loss is scaled; the scaler is a no-op otherwise.
    scaler = torch.amp.GradScaler(device.type, enabled=autocast == torch.float16)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    corpus, frozen = load_corpus(Path(args.packed), inactive=args.inactive), load_frozen(Path(args.frozen))
    if args.history:
        load_history(args.history, corpus)
    split = assign_splits(corpus.match_id, corpus.game_creation, corpus.platform_name, corpus.patch_name, frozen)
    if not args.partial:
        check_complete(split, corpus.frame_count, frozen)
    fit = training_share(np.flatnonzero((split == SPLITS.index("fit")) | (split == EXTRA)), args.fit_fraction, args.seed)
    stop = np.flatnonzero(split == SPLITS.index("earlyStop"))
    if min(len(fit), len(stop)) == 0:
        raise SystemExit("The fit and earlyStop splits both need matches")

    sizes = corpus.sizes()
    config = ModelConfig(
        champions=sizes["champions"], keystones=sizes["keystones"], spells=sizes["spells"], items=sizes["items"],
        champion_stats=corpus.champion_stats.shape[1], player_width=corpus.players.shape[2], team_width=corpus.team.shape[2],
        soul_width=corpus.soul.shape[1], champion_aware=args.variant == "aware", width=args.width, heads=args.heads,
        player_layers=args.player_layers, temporal_layers=args.temporal_layers, dropout=args.dropout,
        platforms=sizes["platforms"], patches=sizes["patches"], v5_features=corpus.v5.shape[1] if args.v5_features else 0,
        auxiliary=args.aux_weight > 0, history_features=corpus.history.shape[2] if corpus.history is not None else 0,
        history_dropout=args.history_dropout, inactive=args.inactive,
    )
    columns = tuple(corpus.manifest["fields"]["player"].index(name) for name in ("totalGold", "xp"))
    scopes = {f"{platform} {patch}": int(count) for (platform, patch), count in
              zip(*np.unique(np.stack([corpus.platform_name[fit], corpus.patch_name[fit]], axis=1), axis=0, return_counts=True))}
    scales = fit_scales(corpus, fit, pooled_v5=True) if args.pooled_v5_scales else fit_scales(corpus, fit)
    model = TimelineModel(config, scales, corpus.champion_stats).to(device)
    parameters = sum(value.numel() for value in model.parameters())
    probe = collate(corpus, stop[:CHECK_MATCHES], device)
    checks = {"untrained": run_checks(model, probe)}
    print(json.dumps({"parameters": parameters, "fitMatches": len(fit), "fitScopes": scopes, "earlyStopMatches": len(stop),
                      "checks": checks["untrained"]}), flush=True)

    decayed = [value for value in model.parameters() if value.ndim >= 2]
    plain = [value for value in model.parameters() if value.ndim < 2]
    optimizer = torch.optim.AdamW([{"params": decayed, "weight_decay": args.weight_decay}, {"params": plain, "weight_decay": 0.0}],
                                  lr=args.learning_rate, betas=(0.9, 0.95))
    avg_fn = ema_warmup(args.ema_decay) if args.ema_warmup else torch.optim.swa_utils.get_ema_multi_avg_fn(args.ema_decay)
    average = torch.optim.swa_utils.AveragedModel(model, multi_avg_fn=avg_fn)
    lengths = corpus.frame_count + corpus.event_count
    steps_per_epoch = math.ceil(len(fit) / args.batch_size)
    eval_steps = {round(steps_per_epoch * part / args.evals_per_epoch) for part in range(1, args.evals_per_epoch + 1)}
    total_steps = args.epochs * steps_per_epoch
    step, best, evaluations, losses = 0, {"epoch": 0.0, "logLoss": math.inf, "evaluation": 0}, [], []
    for epoch in range(args.epochs):
        model.train()
        for position, matches in enumerate(epoch_batches(lengths, fit, args.batch_size, rng), start=1):
            for group in optimizer.param_groups:
                group["lr"] = learning_rate(step, total_steps, args.learning_rate)
            parts = frame_loss(model, collate(corpus, matches, device), autocast, args.aux_weight, columns, args.label_smoothing,
                               args.neutral_loss)
            optimizer.zero_grad(set_to_none=True)
            scaler.scale(parts["total"]).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            average.update_parameters(model)
            losses.append({name: float(value.detach()) for name, value in parts.items()})
            step += 1
            if position not in eval_steps:
                continue
            scored = predict(average.module, corpus, stop, device)
            row = {"epoch": round(epoch + position / steps_per_epoch, 2),
                   **{f"train{name.title()}Loss": float(np.mean([loss[name] for loss in losses])) for name in losses[0]},
                   "earlyStopLogLoss": sf.summarize(scored["y"], scored["raw"])["logLoss"], "seconds": round(time.time() - started)}
            losses = []
            evaluations.append(row)
            print(json.dumps(row), flush=True)
            if row["earlyStopLogLoss"] < best["logLoss"] - MIN_IMPROVEMENT:
                best = {"epoch": row["epoch"], "logLoss": row["earlyStopLogLoss"], "evaluation": len(evaluations)}
                save_model(out_dir, average.module)
            model.train()
        if len(evaluations) - best["evaluation"] >= args.patience:
            break

    model = load_model(out_dir, device)
    checks["trained"] = run_checks(model, probe)
    log = {
        "variant": args.variant, "seed": args.seed, "parameters": parameters, "config": asdict(config),
        "training": {key: getattr(args, key) for key in ("epochs", "evals_per_epoch", "patience", "ema_decay", "batch_size",
                                                          "learning_rate", "weight_decay", "aux_weight", "label_smoothing",
                                                          "fit_fraction")},
        "autocast": str(autocast).removeprefix("torch.") if autocast else "none", "device": str(device), "torch": torch.__version__,
        "packManifestSha256": sha256_file(Path(args.packed) / "pack-manifest.json"),
        "matches": {"fit": len(fit), "earlyStop": len(stop)}, "fitScopes": scopes, "complete": not args.partial,
        "best": best, "evaluations": evaluations, "checks": checks, "seconds": round(time.time() - started),
    }
    if args.ema_warmup or args.pooled_v5_scales or args.neutral_loss:
        log["training"].update(ema_warmup=args.ema_warmup, pooled_v5_scales=args.pooled_v5_scales, neutral_loss=args.neutral_loss)
    if args.history:
        log["historySha256"] = sha256_file(args.history)
    (out_dir / "train-log.json").write_text(json.dumps(log, indent=2) + "\n", encoding="utf8")
    print(json.dumps({"out": str(out_dir), "best": best, "checks": checks["trained"], "seconds": log["seconds"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
