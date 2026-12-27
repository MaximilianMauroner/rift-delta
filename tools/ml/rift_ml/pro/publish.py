"""Build verified offline checkpoints and a versioned web projection."""

import argparse
import hashlib
import json
import math
from collections import Counter
from pathlib import Path

import numpy as np
from rift_ml.contracts.manifest import verify_manifest, write_manifest
from rift_ml.lake.pro import RULES_VERSION
from threadpoolctl import threadpool_limits

from . import draft_and_style, rapm, state_space


def write(path, data):
    path.write_text(
        json.dumps(data, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n"
    )


def export(root, slot, data, **arrays):
    folder = root / slot
    folder.mkdir(parents=True, exist_ok=True)
    write(folder / "model.json", dict(data, rulesVersion=RULES_VERSION))
    if arrays:
        np.savez(folder / "parameters.npz", **arrays)
    write_manifest(folder, slot)
    return verify_manifest(folder, slot)["sha256"]


def restore_state(directory):
    verify_manifest(directory, "p1_state_space")
    saved = json.loads((directory / "model.json").read_text())
    model = state_space.StateSpace()
    model.states = {
        key: (np.float64(m), np.float64(v), t)
        for key, (m, v, t) in saved["states"].items()
    }
    model.rosters = saved["rosters"]
    model.leagues = saved["leagues"]
    for team, record in saved["records"].items():
        model.records[team] = Counter(record)
    for patch, counts in saved["pickCounts"].items():
        model.pick_counts[patch] = Counter({int(k): n for k, n in counts.items()})
    model.meta = np.array(saved["meta"])
    model.mapping = np.array(saved["mapping"])
    model.slope = saved["slope"]
    model.precision = saved["precision"]
    npz_path = directory / "parameters.npz"
    if npz_path.exists():
        with np.load(npz_path, allow_pickle=False) as params:
            if "covBlockNames" in params:
                names = [str(n) for n in params["covBlockNames"].tolist()]
                for i, lg in enumerate(names):
                    keys = [str(k) for k in params[f"covBlock_{i}_keys"].tolist()]
                    m = len(keys)
                    if m == 0:
                        continue
                    blk = model._get_block(lg)
                    blk._grow(m)
                    blk.idx_to_key = keys
                    blk.key_to_idx = {k: j for j, k in enumerate(keys)}
                    blk.t = float(params[f"covBlock_{i}_time"][0])
                    blk.mu[:m] = params[f"covBlock_{i}_mu"]
                    blk.cov[:m, :m] = params[f"covBlock_{i}_cov"]
                    for j, k in enumerate(keys):
                        var, half = model.priors[k.split("/", 1)[0]]
                        blk.prior_vars[j] = var
                        blk.half_lives[j] = half
                        model._key_block[k] = lg
    return model


def leaderboard(model, as_of_ms):
    output = {}
    scale = 130 / math.log(10)
    t_days = as_of_ms / state_space.DAY
    for team in model.rosters:
        _, mu, total_var, within_var, league_var, raw = model.snapshot_decomposed(
            team, t_days
        )
        output[team] = {
            "predictiveRating": 1500 + scale * mu,
            "predictiveUncertainty": scale * math.sqrt(total_var),
            "withinLeagueUncertainty": scale * math.sqrt(within_var),
            "leagueBridgeUncertainty": scale * math.sqrt(league_var),
            "league": model.leagues[team],
            "leagueVariance": league_var,
            "rawLogit": raw,
        }
    return output


def prior_default(model):
    scale = 130 / math.log(10)
    league_var = float(model.priors["league"][0])
    within_var = float(model.priors["team"][0] + 5 * model.priors["player"][0])
    total_var = league_var + within_var
    return {
        "predictiveRating": 1500.0,
        "predictiveUncertainty": scale * math.sqrt(total_var),
        "withinLeagueUncertainty": scale * math.sqrt(within_var),
        "leagueBridgeUncertainty": scale * math.sqrt(league_var),
        "league": "unknown",
        "leagueVariance": league_var,
        "rawLogit": 0.0,
    }


def p1_gate(games):
    """Keep the online P2 roster delta only if it lowers P1 game log loss in every year."""
    plain = state_space.replay(games)
    rapm_fit = state_space.replay(games, rapm_delta=True)
    years = plain[2].keys()
    lift = {
        year: plain[2][year]["game"]["logLoss"] - rapm_fit[2][year]["game"]["logLoss"]
        for year in years
    }
    passed = all(value > 0 for value in lift.values())
    # Deployment can use all results. Historical forecasts can only use
    # annual comparisons complete before the first game of that year.
    starts, ends = {}, {}
    for game in games:
        year = str(game["year"])
        starts[year] = min(starts.get(year, game["creation_ms"]), game["creation_ms"])
        ends[year] = max(ends.get(year, game["end_ms"]), game["end_ms"])
    selections = {}
    report = {}
    for year in years:
        prior = [lift[y] for y in years if y < year and ends[y] < starts[year]]
        selections[year] = bool(prior) and all(value > 0 for value in prior)
        report[year] = (rapm_fit if selections[year] else plain)[2][year]
    rows = [
        (rapm_fit if selections[str(game["year"])] else plain)[1][i]
        for i, game in enumerate(games)
    ]
    model = (rapm_fit if passed else plain)[0]
    return (model, rows, report), {
        "rapmDeltaByYear": selections,
        "rule": "Use the online P2 roster delta only if P1 game log loss falls in every year",
        "rapmDeltaLift": lift,
        "rapmDeltaSeries": {
            year: plain[2][year]["series"]["logLoss"]
            - rapm_fit[2][year]["series"]["logLoss"]
            for year in years
            if plain[2][year]["series"] is not None
        },
        "rapmDelta": passed,
    }


def transfer_check(games, rows, ratings):
    """P1 log loss on the P2 transfer cohort, for the same games P2 scores."""
    cohort = ratings["validation"].pop("transferGames")
    y = np.array([games[i]["result"][10] for i in cohort])
    p = np.array([rows[i]["p"] for i in cohort])
    return {
        "games": len(cohort),
        "p1LogLoss": float(-np.log(np.where(y, p, 1 - p)).mean()),
        "p2LogLoss": ratings["validation"].pop("transferLogLoss"),
    }


def series_predictions(games, rows):
    """Pre-match blue series win probabilities for game 1 of each confirmed decisive series."""
    exported = {}
    for g, r in zip(games, rows, strict=True):
        best_of = g.get("best_of")
        if g.get("game") != 1 or best_of not in (1, 3, 5):
            continue
        prob = state_space.series_probability(
            r["z"], best_of, r["edge"], g.get("side_known_preplay", False)
        )
        exported[g["gameid"]] = [g["teamname"][10], int(best_of), round(float(prob), 6)]
    return exported


def publish(lake, root, style_source=None, as_of_ms=None, embeddings=None):
    with threadpool_limits(limits=1):
        games = state_space.read_games(lake)
        (model, rows, report), gate = p1_gate(games)
        cutoff = max(g["end_ms"] for g in games)
        when = cutoff if as_of_ms is None else as_of_ms
        if when < cutoff:
            raise ValueError("Snapshot predates training outcomes")
        board = leaderboard(model, when)
        cov_arrays = {}
        block_names = []
        for lg in sorted(model._blocks):
            blk = model._blocks[lg]
            m_cov = len(blk.idx_to_key)
            if m_cov > 0 and blk.t is not None:
                bi = len(block_names)
                block_names.append(lg)
                cov_arrays[f"covBlock_{bi}_keys"] = np.array(blk.idx_to_key)
                cov_arrays[f"covBlock_{bi}_mu"] = blk.mu[:m_cov].copy()
                cov_arrays[f"covBlock_{bi}_cov"] = blk.cov[:m_cov, :m_cov].copy()
                cov_arrays[f"covBlock_{bi}_time"] = np.array([blk.t], dtype=np.float64)
        if block_names:
            cov_arrays["covBlockNames"] = np.array(block_names)
        p1 = export(
            root,
            "p1_state_space",
            {
                "states": model.export_states(),
                "rosters": model.rosters,
                "leagues": model.leagues,
                "records": model.records,
                "pickCounts": model.pick_counts,
                "meta": model.meta.tolist(),
                "mapping": model.mapping.tolist(),
                "slope": model.slope,
                "precision": model.precision,
                "rapmDelta": gate["rapmDelta"],
                "validation": report,
                "throughMs": cutoff,
            },
            probabilities=np.array([r["p"] for r in rows]),
            gameIds=np.array([g["gameid"] for g in games]),
            **cov_arrays,
        )
        ratings, cov = rapm.train(games, rows)
        ratings["validation"]["transfersP1"] = transfer_check(games, rows, ratings)
        columns = {k: j for j, k in enumerate(ratings["names"])}
        beta = np.array(ratings["beta"])
        dependencies = {}
        for team, roster in model.rosters.items():
            ids = [columns["player/" + p] for p in roster]
            dependencies[team] = {
                p: rapm.contrast(
                    beta, cov, {j: 1 if j == idx else -1 / (len(ids) - 1) for j in ids}
                )
                for p, idx in zip(roster, ids)
            }
        ratings["dependencyVsTeammates"] = dependencies
        export(root, "p2_rapm", ratings, covariance=cov)
        draft, count = draft_and_style.train_draft(games, rows, embeddings)
        export(root, "p3_pro_draft", dict(**vars(draft), games=count))
        style = draft_and_style.train_style(games, rows)
        export(root, "p4_style", style)
        patch = games[-1]["patch"]
        edge = sum(
            w * model.state(k, when / state_space.DAY)[0]
            for k, w in model.edge(patch, when / state_space.DAY).items()
        )
        web = {
            "edge": edge,
            "quadrature": list(zip(0.42 * state_space.NODES, state_space.WEIGHTS)),
            "asOfMs": when,
            "throughMs": cutoff,
            "modelVersion": "p1-state-space-v1",
            "rulesVersion": RULES_VERSION,
            "modelConfigHash": p1["model.json"],
            "uncertaintyLevel": "1sigma-68",
            "priorDefault": prior_default(model),
            "teams": board,
            "history": model.daily_history,
            "uncertaintyHistory": model.daily_uncertainty,
            "withinLeagueUncertaintyHistory": model.daily_within_uncertainty,
            "leagueHistory": model.league_daily_history,
            # Per game, each side's rating just before and just after the game.
            "gameHistory": model.game_history,
            # Per game, P1's strictly pre-game blue-side win probability for walk-forward metrics.
            "gamePredictions": {
                g["gameid"]: [g["teamname"][10], round(float(r["p"]), 6)]
                for g, r in zip(games, rows, strict=True)
            },
            # Per game 1 of a series with a confirmed format (Bo1/Bo3/Bo5):
            # [blueTeamName, bestOf, strictly pre-match blue series win probability].
            "seriesPredictions": series_predictions(games, rows),
            # The web contract reads three coefficients. The fourth rescales a
            # lobby-known side edge, which the web does not yet apply.
            "meta": model.meta[:3].tolist(),
            "lobbyEdgeScale": float(1 + model.meta[3]),
        }
        if style["blendWeight"] and style["rows"] and style_source:
            web["styleMatchups"] = {
                "modelVersion": "p4-style-v1",
                "sourceSha256": style_source,
                "rows": style["rows"],
                "heldOut": style["validation"],
            }
        write(root / "pro.json", web)
        write(
            root / "players.json",
            {"players": ratings["players"], "dependencies": dependencies},
        )
        write(
            root / "draft.json",
            {
                "weights": draft.weights,
                "counts": draft.counts,
                "experience": draft.experience,
                "embeddings": draft.embeddings,
            },
        )
        return {
            "p1": report,
            "p1Gate": gate,
            "p2": ratings["validation"],
            "draftGames": count,
            "p2LogLoss": ratings["walkForward"],
            "p3": draft.validation,
            "p3Ablation": draft.ablation,
            "fearlessExceptions": draft.fearless_exceptions,
            "p4": style["validation"],
            "p4BlendWeight": style["blendWeight"],
        }


if __name__ == "__main__":
    from ..compute import require_colab

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lake", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--style-source",
        type=Path,
        help="Exact source used to build the web style profiles",
    )
    parser.add_argument("--as-of-ms", type=int)
    args = parser.parse_args()
    require_colab()
    digest = (
        hashlib.sha256(args.style_source.read_bytes()).hexdigest()
        if args.style_source
        else None
    )
    print(json.dumps(publish(args.lake, args.output, digest, args.as_of_ms), indent=2))
