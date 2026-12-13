#!/usr/bin/env python3
"""Coach Draft & Ban Recommendation Engine (pure Python + NumPy).

Capabilities:
- 45-pair FactorizedDraftModel scoring (10 ally synergies + 5 lane matchups + 20 cross-role matchups + comp)
- Soft flex/hover role inference via causal_roles.RolePrior + manual role overrides
- Calibrated ConditionalPickPolicy P(c_next | board, bans, role)
- Exact Ban EV scoring: BanEV(c) = P(enemy picks c | board, bans) * dV_threat(c) -> Best Overall Ban & Best Lane Ban
- Blind-Pick Risk: E[V] + CVaR_20% tail risk against policy-weighted lane & cross-role enemy counters
- Pick-Order Swap EV: expected win-probability gain from trading pick order with an ally
- Personal champion pool with EB-shrunk mastery & recency, promoting outside-pool picks ONLY when #1 overall or sparse history
"""
from __future__ import annotations

import argparse
import json
import math
import pickle
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from causal_roles import ROLES, RolePrior
from draft_model import ConditionalPickPolicy, FactorizedDraftModel, infer_team_roles_soft


SPARSE_HISTORY_MIN_GAMES = 10


def _sigmoid(z: float) -> float:
    z = max(-35.0, min(35.0, float(z)))
    return 1.0 / (1.0 + math.exp(-z))


def _logit(p: float) -> float:
    q = min(1.0 - 1e-8, max(1e-8, float(p)))
    return math.log(q / (1.0 - q))


def slot(pick: Mapping[str, str]) -> int:
    if pick["side"] not in ("blue", "red") or pick["role"] not in ROLES:
        raise ValueError("Each pick needs side blue or red and a Riot role")
    return (0 if pick["side"] == "blue" else 5) + ROLES.index(pick["role"])


def eb_personal_mastery_logit(
    games: int,
    wins: int,
    *,
    recent_games: int = 0,
    recent_wins: int = 0,
    days_since_played: float = 0.0,
    prior_games: float = 12.0,
    max_abs_logit: float = 0.35,
) -> float:
    """Empirical-Bayes shrunk personal mastery + recency log-odds adjustment relative to 50% baseline."""
    if games < 0 or wins < 0 or wins > games:
        raise ValueError("Pool wins must be between 0 and games")
    if recent_games < 0 or recent_wins < 0 or recent_wins > recent_games:
        raise ValueError("Recent wins must be between 0 and recent_games")
    if games == 0:
        return 0.0
    # Empirical Bayes posterior win rate shrunk toward 0.50.
    post_wr = (wins + 0.5 * prior_games) / (games + prior_games)
    # Blend recent form when provided.
    if recent_games > 0:
        recent_wr = (recent_wins + 0.5 * 6.0) / (recent_games + 6.0)
        recency_blend = min(0.45, recent_games / (recent_games + 8.0))
        post_wr = (1.0 - recency_blend) * post_wr + recency_blend * recent_wr
    # Rust decay for champions not played recently (half-life ~90 days).
    rust_decay = math.exp(-max(0.0, float(days_since_played)) / 130.0)
    # Small familiarity comfort bonus for well-practiced mains.
    comfort = 0.03 * math.log1p(games) / math.log1p(50.0)
    raw_logit = (_logit(post_wr) + comfort) * rust_decay
    return float(np.clip(raw_logit, -max_abs_logit, max_abs_logit))


def _team_win_prob(model: Any, champs: np.ndarray, side: str) -> np.ndarray:
    """Score `(N, 10)` or `(10,)` drafts from `side`'s perspective."""
    arr = np.asarray(champs, dtype=np.int64)
    single = arr.ndim == 1
    if single:
        arr = arr[None, :]
    p_blue = model.predict_proba(arr)[:, 1]
    p = p_blue if side == "blue" else 1.0 - p_blue
    return float(p[0]) if single else p


def _expected_win_prob_for_partial(
    model: Any,
    policy: ConditionalPickPolicy,
    partial: np.ndarray,
    side: str,
    banned: set[int],
    *,
    remaining_slots: Sequence[int] | None = None,
    samples: int = 32,
    rng: np.random.Generator | None = None,
) -> float:
    """Estimate E[V] for a partial draft using native partial-draft evaluation blended with policy rollouts."""
    native_p = float(_team_win_prob(model, partial, side))
    rem = list(remaining_slots) if remaining_slots is not None else [i for i in range(10) if partial[i] == 0]
    if not rem or samples <= 0:
        return native_p
    gen = rng if rng is not None else np.random.default_rng(42)
    try:
        completions = policy.sample_completions(partial, rem, banned, samples, gen)
        rollout_p = float(np.mean(_team_win_prob(model, completions, side)))
        return 0.5 * native_p + 0.5 * rollout_p
    except ValueError:
        return native_p


def score_bans(
    model: Any,
    policy: ConditionalPickPolicy,
    partial: Sequence[int],
    side: str,
    own_slot: int,
    banned: Sequence[int] | set[int] = (),
    *,
    top_k_candidates: int = 25,
) -> dict[str, list[dict[str, Any]]]:
    """Compute exact Ban EV: BanEV(c) = P(enemy picks c | board, bans) * dV_threat(c).

    Returns BOTH `best_overall_bans` (all open enemy slots) and `best_lane_bans` (enemy lane opponent).
    """
    board = np.asarray(partial, dtype=np.int64)
    banned_set = {int(c) for c in banned if int(c) > 0}
    used = {int(c) for c in board if int(c) > 0} | banned_set
    enemy_offset = 5 if side == "blue" else 0
    enemy_open_slots = [enemy_offset + r for r in range(5) if board[enemy_offset + r] == 0]
    enemy_lane_slot = enemy_offset + (own_slot % 5)

    base_v = float(_team_win_prob(model, board, side))
    overall_ev: dict[int, float] = {}
    overall_prob: dict[int, float] = {}
    overall_max_threat: dict[int, float] = {}
    overall_worst_role: dict[int, str] = {}
    lane_entries: list[dict[str, Any]] = []

    for e_slot in enemy_open_slots:
        try:
            ids, probs = policy.distribution(board, e_slot, banned_set)
        except ValueError:
            continue
        top_idx = np.argsort(-probs)[:top_k_candidates]
        cand_ids = ids[top_idx]
        cand_probs = probs[top_idx]
        test_boards = np.tile(board, (len(cand_ids), 1))
        test_boards[:, e_slot] = cand_ids
        v_if_picked = _team_win_prob(model, test_boards, side)
        threats = np.maximum(0.0, base_v - v_if_picked)
        evs = cand_probs * threats

        for cid, prob, threat, ev in zip(cand_ids.tolist(), cand_probs.tolist(), threats.tolist(), evs.tolist()):
            if cid in used:
                continue
            # Union probability across enemy roles (1 - prod(1 - p_r)) and additive expected threat.
            prev_p = overall_prob.get(cid, 0.0)
            overall_prob[cid] = 1.0 - (1.0 - prev_p) * (1.0 - prob)
            overall_ev[cid] = overall_ev.get(cid, 0.0) + ev
            if threat >= overall_max_threat.get(cid, -1.0):
                overall_max_threat[cid] = threat
                overall_worst_role[cid] = ROLES[e_slot % 5]
            if e_slot == enemy_lane_slot:
                lane_entries.append({
                    "champion": int(cid),
                    "role": ROLES[e_slot % 5],
                    "enemy_pick_prob": float(prob),
                    "threat_delta_v": float(threat),
                    "ban_ev": float(ev),
                    "ban_ev_pct": float(100.0 * ev),
                    "reason": (
                        f"Enemy {ROLES[e_slot % 5]} pick prob {100 * prob:.1f}% "
                        f"with -{100 * threat:.2f}pp matchup threat"
                    ),
                })

    overall_entries = [
        {
            "champion": int(cid),
            "primary_enemy_role": overall_worst_role[cid],
            "enemy_pick_prob": float(overall_prob[cid]),
            "max_threat_delta_v": float(overall_max_threat[cid]),
            "ban_ev": float(ev),
            "ban_ev_pct": float(100.0 * ev),
            "reason": (
                f"Threatens team across open slots (pick prob {100 * overall_prob[cid]:.1f}%, "
                f"peak -{100 * overall_max_threat[cid]:.2f}pp as enemy {overall_worst_role[cid]})"
            ),
        }
        for cid, ev in overall_ev.items()
    ]
    overall_entries.sort(key=lambda row: row["ban_ev"], reverse=True)
    lane_entries.sort(key=lambda row: row["ban_ev"], reverse=True)
    return {
        "best_overall_bans": overall_entries[:10],
        "best_lane_bans": lane_entries[:10],
    }


def evaluate_blind_pick_risk(
    model: Any,
    policy: ConditionalPickPolicy,
    partial: Sequence[int],
    own_slot: int,
    candidate: int,
    banned: Sequence[int] | set[int] = (),
    *,
    side: str | None = None,
    cvar_alpha: float = 0.20,
    top_k_responses: int = 20,
) -> dict[str, Any]:
    """Compute Blind-Pick Risk: policy-weighted E[V] and tail CVaR_20% against lane & cross-role counters."""
    board = np.asarray(partial, dtype=np.int64).copy()
    board[own_slot] = int(candidate)
    resolved_side = side or ("blue" if own_slot < 5 else "red")
    banned_set = {int(c) for c in banned if int(c) > 0}
    enemy_offset = 5 if resolved_side == "blue" else 0
    enemy_lane_slot = enemy_offset + (own_slot % 5)
    open_enemy_slots = [enemy_offset + r for r in range(5) if board[enemy_offset + r] == 0]

    if not open_enemy_slots:
        v = float(_team_win_prob(model, board, resolved_side))
        return {
            "champion": int(candidate),
            "is_blind_pick": False,
            "expected_win_prob": v,
            "cvar_20": v,
            "downside_risk": 0.0,
            "worst_counters": [],
        }

    # Collect weighted counter responses across lane opponent (primary weight 0.65) and cross-role open slots (0.35).
    outcomes: list[tuple[float, float, int, str]] = []  # (win_prob, weight, enemy_champ, role)
    has_open_lane = enemy_lane_slot in open_enemy_slots
    other_open = [s for s in open_enemy_slots if s != enemy_lane_slot]

    def _add_slot_responses(e_slot: int, slot_weight: float) -> None:
        try:
            ids, probs = policy.distribution(board, e_slot, banned_set)
        except ValueError:
            return
        top_idx = np.argsort(-probs)[:top_k_responses]
        cand_ids = ids[top_idx]
        cand_probs = probs[top_idx]
        cand_probs = cand_probs / cand_probs.sum()
        test_boards = np.tile(board, (len(cand_ids), 1))
        test_boards[:, e_slot] = cand_ids
        vs = _team_win_prob(model, test_boards, resolved_side)
        for cid, prob, v in zip(cand_ids.tolist(), cand_probs.tolist(), vs.tolist()):
            outcomes.append((float(v), float(slot_weight * prob), int(cid), ROLES[e_slot % 5]))

    if has_open_lane:
        lane_w = 0.65 if other_open else 1.0
        _add_slot_responses(enemy_lane_slot, lane_w)
        for s in other_open:
            _add_slot_responses(s, (1.0 - lane_w) / len(other_open))
    else:
        for s in other_open:
            _add_slot_responses(s, 1.0 / len(other_open))

    if not outcomes:
        v = float(_team_win_prob(model, board, resolved_side))
        return {
            "champion": int(candidate),
            "is_blind_pick": has_open_lane,
            "expected_win_prob": v,
            "cvar_20": v,
            "downside_risk": 0.0,
            "worst_counters": [],
        }

    outcomes.sort(key=lambda row: row[0])  # ascending win_prob (worst counters first)
    weights = np.array([row[1] for row in outcomes], dtype=np.float64)
    weights /= weights.sum()
    vs_arr = np.array([row[0] for row in outcomes], dtype=np.float64)
    expected_v = float(np.dot(weights, vs_arr))

    # Weighted CVaR at alpha = 20%: average win probability over the worst 20% probability mass.
    mass = 0.0
    cvar_num = 0.0
    for v_i, w_i in zip(vs_arr.tolist(), weights.tolist()):
        take = min(w_i, max(0.0, cvar_alpha - mass))
        if take <= 0.0:
            break
        cvar_num += v_i * take
        mass += take
    cvar = float(cvar_num / max(mass, 1e-12))

    worst_counters = [
        {
            "enemy_champion": cid,
            "enemy_role": role,
            "kind": "lane_counter" if role == ROLES[own_slot % 5] else "cross_role_counter",
            "win_prob_if_picked": float(v_i),
            "response_weight": float(w_i),
        }
        for (v_i, _, cid, role), w_i in zip(outcomes[:5], weights[:5].tolist())
    ]
    return {
        "champion": int(candidate),
        "is_blind_pick": has_open_lane,
        "expected_win_prob": expected_v,
        "cvar_20": cvar,
        "downside_risk": float(max(0.0, expected_v - cvar)),
        "worst_counters": worst_counters,
    }


def evaluate_pick_order_swap(
    model: Any,
    policy: ConditionalPickPolicy,
    partial: Sequence[int],
    pick_order: Sequence[int],
    own_pos: int,
    target_pos: int,
    candidate_pool: Sequence[int],
    banned: Sequence[int] | set[int] = (),
    *,
    side: str | None = None,
    top_k_enemy: int = 12,
) -> dict[str, Any]:
    """Compute Pick-Order Swap EV: value of trading pick slot `own_pos` with ally slot `target_pos`.

    When trading from an earlier pick (before enemy lane opponent) to a later pick (after enemy lane opponent),
    the user can respond to the revealed champion, at the cost of possible pick denial
    and any counter-pick exposure transferred to the ally slot.
    """
    board = np.asarray(partial, dtype=np.int64)
    own_slot = int(pick_order[own_pos])
    target_slot = int(pick_order[target_pos])
    resolved_side = side or ("blue" if own_slot < 5 else "red")
    if (own_slot // 5) != (target_slot // 5):
        raise ValueError("Can only trade pick order with a teammate on the same side")
    if target_pos == own_pos:
        return {
            "own_slot": own_slot,
            "target_slot": target_slot,
            "swap_ev": 0.0,
            "swap_ev_pct": 0.0,
            "recommended": False,
            "reason": "Same pick slot; no order change.",
        }

    banned_set = {int(c) for c in banned if int(c) > 0}
    used = {int(c) for c in board if int(c) > 0} | banned_set
    pool = [int(c) for c in candidate_pool if int(c) > 0 and int(c) not in used]
    if not pool:
        raise ValueError("Candidate pool has no available champions for swap evaluation")

    enemy_offset = 5 if resolved_side == "blue" else 0
    own_enemy_slot = enemy_offset + (own_slot % 5)
    ally_enemy_slot = enemy_offset + (target_slot % 5)
    own_enemy_pos = list(pick_order).index(own_enemy_slot)
    ally_enemy_pos = list(pick_order).index(ally_enemy_slot)

    def _info_value(slot_idx: int, enemy_slot_idx: int, cands: Sequence[int]) -> float:
        """Expected change after moving behind the enemy, excluding mirror picks."""
        if board[enemy_slot_idx] > 0 or len(cands) < 2:
            return 0.0
        try:
            e_ids, e_probs = policy.distribution(board, enemy_slot_idx, banned_set)
        except ValueError:
            return 0.0
        top = np.argsort(-e_probs)[:top_k_enemy]
        e_ids, e_probs = e_ids[top], e_probs[top]
        e_probs = e_probs / e_probs.sum()
        # Matrix M[c_i, e_j] = V(c_i vs e_j)
        legal = np.asarray(cands)[:, None] != e_ids
        ci, ei = np.nonzero(legal)
        rows = np.tile(board, (len(ci), 1))
        rows[:, slot_idx] = np.asarray(cands)[ci]
        rows[:, enemy_slot_idx] = e_ids[ei]
        values = np.zeros(legal.shape)
        values[ci, ei] = _team_win_prob(model, rows, resolved_side)
        # Reweight enemy replies after a blind pick removes that champion.
        mass = legal @ e_probs
        blind_best = float(np.max((values @ e_probs)[mass > 0] / mass[mass > 0]))
        counter_expected = float(e_probs @ values.max(axis=0))
        return counter_expected - blind_best

    # User's value of information if moving from before enemy lane to after enemy lane (or losing it if moving earlier).
    own_was_blind = own_pos < own_enemy_pos
    own_after_swap_blind = target_pos < own_enemy_pos
    user_voi = _info_value(own_slot, own_enemy_slot, pool)
    user_delta = (user_voi if (own_was_blind and not own_after_swap_blind)
                  else (-user_voi if (not own_was_blind and own_after_swap_blind) else 0.0))

    # Ally's corresponding change in counter-pick exposure (using top policy picks as ally proxy pool).
    ally_was_blind = target_pos < ally_enemy_pos
    ally_after_swap_blind = own_pos < ally_enemy_pos
    ally_delta = 0.0
    if ally_was_blind != ally_after_swap_blind:
        try:
            a_ids, a_probs = policy.distribution(board, target_slot, banned_set)
            ally_pool = a_ids[np.argsort(-a_probs)[: min(6, len(a_ids))]].tolist()
            ally_voi = _info_value(target_slot, ally_enemy_slot, ally_pool)
            ally_delta = ally_voi if (ally_was_blind and not ally_after_swap_blind) else -ally_voi
        except ValueError:
            ally_delta = 0.0

    swap_ev = float(user_delta + ally_delta)
    direction = "later" if target_pos > own_pos else "earlier"
    if swap_ev > 0.002:
        reason = (
            f"Trading {direction} with {ROLES[target_slot % 5]} gains +{100 * swap_ev:.2f}pp EV "
            f"(user counter-pick shift {100 * user_delta:+.2f}pp, ally shift {100 * ally_delta:+.2f}pp)."
        )
    elif swap_ev < -0.002:
        reason = (
            f"Keep current order: trading {direction} with {ROLES[target_slot % 5]} loses "
            f"{100 * swap_ev:.2f}pp EV."
        )
    else:
        reason = f"Trading {direction} with {ROLES[target_slot % 5]} is roughly EV-neutral ({100 * swap_ev:+.2f}pp)."

    return {
        "own_slot": own_slot,
        "own_role": ROLES[own_slot % 5],
        "target_slot": target_slot,
        "target_role": ROLES[target_slot % 5],
        "own_pick_index": int(own_pos),
        "target_pick_index": int(target_pos),
        "user_info_delta": float(user_delta),
        "ally_info_delta": float(ally_delta),
        "swap_ev": swap_ev,
        "swap_ev_pct": float(100.0 * swap_ev),
        "recommended": bool(swap_ev > 0.002),
        "reason": reason,
    }


def recommend_draft(
    model: Any,
    policy: ConditionalPickPolicy,
    *,
    side: str,
    own_role: str,
    pick_order: Sequence[int],
    own_pos: int,
    picks: Mapping[int, int] | Sequence[int],
    pool: Mapping[int, Mapping[str, Any]],
    banned: Sequence[int] = (),
    role_prior: RolePrior | None = None,
    unordered_blue: Sequence[int] | None = None,
    unordered_red: Sequence[int] | None = None,
    blue_hovers: Mapping[int, float] | None = None,
    red_hovers: Mapping[int, float] | None = None,
    blue_overrides: Mapping[int, int] | None = None,
    red_overrides: Mapping[int, int] | None = None,
    samples: int = 32,
    seed: int = 42,
) -> dict[str, Any]:
    """Full Coach Draft Recommendation combining 45-pair scoring, role inference, personal pool, bans, blind risk, and swap EV."""
    if side not in ("blue", "red") or own_role not in ROLES:
        raise ValueError("Invalid side or own_role")
    own_slot = (0 if side == "blue" else 5) + ROLES.index(own_role)
    banned_set = {int(c) for c in banned if int(c) > 0}

    role_uncertainty: dict[str, Any] | None = None
    if role_prior is not None and (unordered_blue is not None or unordered_red is not None):
        b_inf = infer_team_roles_soft(
            role_prior, unordered_blue or (), hovers=blue_hovers, manual_overrides=blue_overrides,
            reserved_role=own_slot % 5 if side == "blue" else None,
        )
        r_inf = infer_team_roles_soft(
            role_prior, unordered_red or (), hovers=red_hovers, manual_overrides=red_overrides,
            reserved_role=own_slot % 5 if side == "red" else None,
        )
        board = np.concatenate([b_inf.map_assignment, r_inf.map_assignment])
        role_uncertainty = {
            "blue_map_roles": b_inf.map_assignment.tolist(),
            "red_map_roles": r_inf.map_assignment.tolist(),
            "blue_entropy": b_inf.entropy,
            "red_entropy": r_inf.entropy,
            "blue_posteriors": [(a.tolist(), p) for a, p in b_inf.posteriors[:3]],
            "red_posteriors": [(a.tolist(), p) for a, p in r_inf.posteriors[:3]],
        }
    elif isinstance(picks, Mapping):
        board = np.zeros(10, dtype=np.int64)
        for s_idx, cid in picks.items():
            board[int(s_idx)] = int(cid)
    else:
        board = np.zeros(10, dtype=np.int64)
        for i, cid in enumerate(picks):
            board[int(pick_order[i])] = int(cid)

    used = {int(c) for c in board if int(c) > 0} | banned_set
    pool_map = {int(k): v for k, v in pool.items() if int(k) > 0}
    total_pool_games = sum(int(stats.get("games", 0)) for stats in pool_map.values())
    sparse_history = total_pool_games < SPARSE_HISTORY_MIN_GAMES

    # Evaluate pool candidates AND top policy outside-pool candidates to rank overall vs pool!
    pool_cands = [c for c in pool_map if c not in used]
    try:
        role_ids, role_probs = policy.distribution(board, own_slot, banned_set)
        top_meta = role_ids[np.argsort(-role_probs)[:20]].tolist()
    except ValueError:
        top_meta = []
    all_candidates = list(dict.fromkeys([*pool_cands, *[int(c) for c in top_meta if int(c) not in used]]))
    if not all_candidates:
        # Primary role pool in the pick policy was exhausted by bans/picks; fall back to any legal unbanned
        # champion in the draft model vocabulary (preferring flex champions with highest role prior).
        vocab_cands = [int(c) for c in getattr(model, "vocab", ()) if int(c) > 0 and int(c) not in used]
        if role_prior is not None and vocab_cands:
            own_role_idx = own_slot % 5
            vocab_cands.sort(key=lambda cid: float(role_prior.role_log_probs(cid)[own_role_idx]), reverse=True)
        all_candidates = vocab_cands[:20]
    if not all_candidates:
        raise ValueError("No eligible champions available for recommendation")

    remaining = [int(s) for s in pick_order[own_pos + 1 :] if board[int(s)] == 0]
    rng = np.random.default_rng(seed)
    ranked: list[dict[str, Any]] = []

    for cid in all_candidates:
        in_pool = cid in pool_map
        stats = pool_map.get(cid, {"games": 0, "wins": 0})
        games = int(stats.get("games", 0))
        wins = int(stats.get("wins", 0))
        recent_games = int(stats.get("recent_games", 0))
        recent_wins = int(stats.get("recent_wins", 0))
        days_since = float(stats.get("days_since_played", 0.0))

        partial = board.copy()
        partial[own_slot] = cid
        base_ev = _expected_win_prob_for_partial(
            model, policy, partial, side, banned_set, remaining_slots=remaining, samples=samples, rng=rng
        )
        mastery = getattr(model, "mastery", eb_personal_mastery_logit)
        mastery_logit = mastery(
            games, wins, recent_games=recent_games, recent_wins=recent_wins, days_since_played=days_since
        )
        personalized_ev = _sigmoid(_logit(base_ev) + mastery_logit)
        blind_risk = evaluate_blind_pick_risk(model, policy, board, own_slot, cid, banned_set, side=side)

        explanations = model.explain_draft(partial, side=side, focus_slot=own_slot)[:4] if hasattr(model, "explain_draft") else []
        reason_parts = [t["reason"] for t in explanations[:2]]
        if in_pool and games > 0:
            impact_pp = (personalized_ev - base_ev) * 100
            reason_parts.append(f"Your record is {wins}W-{games - wins}L. Experience and results adjust the score by {impact_pp:+.2f} pp.")
        elif sparse_history:
            reason_parts.append("recommended from draft strength (sparse personal history)")

        ranked.append({
            "champion": int(cid),
            "in_pool": in_pool,
            "draft_win_percent": float(100.0 * base_ev),
            "personalized_win_percent": float(100.0 * personalized_ev),
            "personal_mastery_logit": float(mastery_logit),
            "pool_games": games,
            "pool_wins": wins,
            "blind_pick_risk": blind_risk,
            "main_terms": explanations,
            "reason": "; ".join(reason_parts) if reason_parts else "Balanced draft fit.",
        })

    overall_ranking = sorted(ranked, key=lambda r: r["draft_win_percent"], reverse=True)
    pool_ranking = sorted([r for r in ranked if r["in_pool"]], key=lambda r: r["personalized_win_percent"], reverse=True)

    best_overall = overall_ranking[0]
    best_pool = pool_ranking[0] if pool_ranking else None

    # Highlight outside-pool pick ONLY when it ranks #1 overall OR when the user has sparse history!
    outside_pool_highlight = None
    if not best_overall["in_pool"]:
        outside_pool_highlight = {
            **best_overall,
            "promotion_reason": (
                "Ranks #1 overall in this draft"
                if not sparse_history
                else "Sparse personal history (<10 ranked pool games); showing strongest overall draft pick"
            ),
        }
    elif sparse_history:
        outside_candidates = [r for r in overall_ranking if not r["in_pool"]]
        if outside_candidates:
            outside_pool_highlight = {
                **outside_candidates[0],
                "promotion_reason": "Sparse personal history (<10 ranked pool games); consider strongest meta option",
            }

    bans = score_bans(model, policy, board, side, own_slot, banned_set)

    # Evaluate pick-order swap EV with every unpicked teammate slot in pick_order.
    swaps: list[dict[str, Any]] = []
    swap_pool = pool_cands if len(pool_cands) >= 2 else [r["champion"] for r in overall_ranking[:5]]
    for pos_i, slot_i in enumerate(pick_order):
        if pos_i == own_pos or (int(slot_i) // 5) != (own_slot // 5) or board[int(slot_i)] > 0:
            continue
        swaps.append(
            evaluate_pick_order_swap(
                model, policy, board, pick_order, own_pos, pos_i, swap_pool, banned_set, side=side
            )
        )
    swaps.sort(key=lambda s: s["swap_ev"], reverse=True)

    return {
        "best_overall_pick": best_overall,
        "best_pool_pick": best_pool,
        "outside_pool_highlight": outside_pool_highlight,
        "sparse_history": sparse_history,
        "sparse_history_note": (
            f"Only {total_pool_games} pool games recorded (<{SPARSE_HISTORY_MIN_GAMES}); personal adjustments are strongly shrunk toward draft priors."
            if sparse_history
            else None
        ),
        "recommendations": overall_ranking,
        "pool_recommendations": pool_ranking,
        "best_overall_bans": bans["best_overall_bans"],
        "best_lane_bans": bans["best_lane_bans"],
        "pick_order_swaps": swaps,
        "role_uncertainty": role_uncertainty,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--draft", type=Path, required=True)
    parser.add_argument("--samples", type=int, default=32)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")
    with args.model.open("rb") as handle:
        bundle = pickle.load(handle)
    draft = json.loads(args.draft.read_text(encoding="utf8"))
    order = [slot(p) for p in draft["pick_order"]]
    own = int(draft["own_slot"])
    side = draft["side"]
    own_role = ROLES[order[own] % 5]
    result = recommend_draft(
        bundle["value"],
        bundle["policy"],
        side=side,
        own_role=own_role,
        pick_order=order,
        own_pos=own,
        picks=draft["picks"],
        pool={int(k): v for k, v in draft["pool"].items()},
        banned=draft.get("bans", []),
        role_prior=bundle.get("role_prior"),
        samples=args.samples,
        seed=args.seed,
    )
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
