"""Fit local inference checkpoints from retained matches. Never downloads data."""

import argparse
import json
import pickle
from dataclasses import asdict
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path

import numpy as np

from . import live_adapters as live


def write_checkpoint(out, label, model, games, through):
    out.mkdir(parents=True, exist_ok=True)
    data = pickle.dumps(model, protocol=5)
    digest = sha256(data).hexdigest()
    (out / f"{label}-{digest}.pkl").write_bytes(data)
    return {
        "format": "adapter-v1",
        "version": model.MODEL_VERSION,
        "sha256": digest,
        "games": games,
        "through": through,
        "generatedAt": datetime.now(UTC).isoformat(),
    }


def fit_pro(source, out, before=None):
    from pro_lake import load_pro_lake
    from pro_player_rapm import ProPlayerRAPMEngine
    from pro_style_matchups import STYLE_AXES

    lake = load_pro_lake(source, end_date=before)
    adapter = live.LiveProDraftAdapter()
    games = lake.games
    if not games:
        raise ValueError("No eligible Pro games")
    forecasts, series = adapter.state_space.walk_forward(lake, update_granularity="series")
    by_id = {f.game_id: f.prob_blue for f in forecasts}
    pre = np.array([by_id[g.game_id] for g in games])
    outcomes = np.array([float(g.blue_won) for g in games])
    adapter.grader = live.ProDraftGrader().fit(games, pre)
    blue, red = adapter.style_engine.tracker.walk_forward_styles(lake)
    adapter.style_engine.fit_bilinear(blue, red, pre, outcomes)
    adapter.lineups = adapter.state_space.latest_lineups
    checkpoint = write_checkpoint(out, "pro_draft_grader", adapter, len(games), games[-1].date)
    rapm = ProPlayerRAPMEngine().fit(games)
    players = []
    for player in rapm.leaderboard(top_n=len(rapm.ratings)):
        row = asdict(player)
        league, roster = adapter.lineups.get(player.latest_team, ("", ()))
        if (player.player_id, player.role) in roster:
            dependency = rapm.player_dependency(roster, player.player_id, league=league)
            depletion = rapm.targeted_ban_depletion(player.player_id, player.role)
            row["dependency"] = {
                "drop": dependency.win_prob_drop,
                "interval": [dependency.win_prob_drop_ci_low, dependency.win_prob_drop_ci_high],
            }
            row["banDepletion"] = {
                "champions": depletion.banned_champions,
                "share": depletion.top_n_pick_share,
                "drop": depletion.win_prob_drop_vs_even,
            }
        players.append(row)
    styles = {
        team: dict(zip(STYLE_AXES, adapter.style_engine.tracker.get_style(team).tolist()))
        for team in sorted(adapter.lineups)
    }
    draft = [
        {"champion": c, "role": r, "logit": value}
        for (c, r), value in sorted(adapter.grader.champ_role_effect.items())
    ]
    report = {
        "styles": styles,
        "draft": draft,
        "through": games[-1].date,
        "games": len(games),
        "series": len(series),
        "players": players,
        "teams": adapter.state_space.leaderboard(len(adapter.lineups)),
    }
    body = json.dumps(report, allow_nan=False).encode()
    checkpoint["ratings"] = sha256(body).hexdigest()
    (out / f"pro-ratings-{checkpoint['ratings']}.json").write_bytes(body)
    return {"pro_draft_grader": checkpoint}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--pro", type=Path)
    parser.add_argument("--through", help="Last Pro game date to include (YYYY-MM-DD)")
    parser.add_argument("--soloq", type=Path)
    parser.add_argument("--ddragon", type=Path)
    parser.add_argument("--patch")
    parser.add_argument("--onnx", action="store_true")
    args = parser.parse_args()
    if not any((args.pro, args.soloq, args.onnx)):
        parser.error("Choose --pro, --soloq or --onnx")
    manifest = args.out / "inference.json"
    models = json.loads(manifest.read_text()) if manifest.exists() else {}
    if args.pro:
        models.update(fit_pro(args.pro, args.out, args.through))
    if args.soloq:
        from .fit_coach import fit_coach

        if not args.ddragon or not args.patch:
            parser.error("--soloq needs --patch and --ddragon")
        adapters, metrics = fit_coach(args.soloq, args.ddragon, args.patch)
        for label, adapter in adapters.items():
            meta = write_checkpoint(args.out, label, adapter, metrics["trainGames"], metrics["cutoff"] - 1)
            models[label] = {**meta, "patch": args.patch, "regions": metrics["regions"]}
        (args.out / "coach-evaluation.json").write_text(json.dumps(metrics, indent=2, allow_nan=False))
    if args.onnx:
        from .onnx_heads import export_head

        for label in ("world_model", "choices"):
            if label not in models or models[label].get("format") != "adapter-v1":
                parser.error("--onnx needs fitted Coach adapters")
            meta = models[label]
            body = (args.out / (label + "-" + meta["sha256"] + ".pkl")).read_bytes()
            if sha256(body).hexdigest() != meta["sha256"]:
                raise ValueError(f"Checksum mismatch for {label}")
            meta["onnx"] = export_head(pickle.loads(body), label, args.out)
    staged = manifest.with_suffix(".tmp")
    staged.write_text(json.dumps(models, indent=2))
    staged.replace(manifest)


if __name__ == "__main__":
    main()
