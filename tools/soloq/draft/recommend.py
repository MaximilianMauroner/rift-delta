#!/usr/bin/env python3
"""Rank a player's champion pool using sampled completions of a draft."""
import argparse
import json
import math
import pickle
from pathlib import Path

import numpy as np
from draft_model import ROLES, features


def slot(pick):
    if pick['side'] not in ('blue', 'red') or pick['role'] not in ROLES:
        raise ValueError('Each pick needs side blue or red and a Riot role')
    return (0 if pick['side'] == 'blue' else 5) + ROLES.index(pick['role'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', type=Path, required=True)
    parser.add_argument('--draft', type=Path, required=True)
    parser.add_argument('--samples', type=int, default=64)
    parser.add_argument('--seed', type=int, default=42)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error('--samples must be positive')
    with args.model.open('rb') as f:
        bundle = pickle.load(f)
    draft = json.loads(args.draft.read_text())
    order = [slot(p) for p in draft['pick_order']]
    own = draft['own_slot']
    picks = draft['picks']
    if len(order) != 10 or len(set(order)) != 10 or not 0 <= own < 10 or len(picks) != own:
        raise ValueError('Pick order must contain all ten slots; picks must cover the slots before own_slot')
    side = draft['side']
    if side not in ('blue', 'red') or order[own] // 5 != (0 if side == 'blue' else 1):
        raise ValueError('side must match own_slot')
    champs = np.zeros(10, dtype=int)
    for i, champion in enumerate(picks):
        champs[order[i]] = int(champion)
    if np.any(champs < 0) or len(set(champs[champs > 0])) != own or np.any(np.asarray(picks) <= 0):
        raise ValueError('Picks must contain distinct positive champion IDs')
    banned = {int(c) for c in draft.get('bans', []) if int(c) > 0}
    if banned.intersection(champs):
        raise ValueError('A picked champion cannot be banned')
    pool = {int(k): v for k, v in draft['pool'].items()}
    candidates = [champion for champion in pool if champion > 0 and champion not in champs and champion not in banned]
    if not candidates:
        raise ValueError('The pool has no available champions')
    policy, vectorizer, value = bundle['policy'], bundle['history_vectorizer'], bundle['history_value']
    total_games = sum(int(stats['games']) for stats in pool.values())
    if any(int(stats['games']) < 0 or not 0 <= int(stats['wins']) <= int(stats['games']) for stats in pool.values()):
        raise ValueError('Pool wins must be between zero and games')
    rng = np.random.default_rng(args.seed)
    results = []
    for candidate in candidates:
        trials = []
        history = bundle['history_mean'].copy()
        games, wins = int(pool[candidate]['games']), int(pool[candidate]['wins'])
        history[order[own], :4] = [math.log1p(total_games), math.log1p(games), (wins + 2) / (games + 4), float(total_games >= 10 and games == 0)]
        for _ in range(args.samples):
            filled = champs.copy()
            filled[order[own]] = candidate
            for position in order[own + 1:]:
                options, probabilities = policy.distribution(filled, position, banned)
                filled[position] = rng.choice(options, p=probabilities)
            trials.append(features(filled, history))
        p = value.predict_proba(vectorizer.transform(trials))[:, 1]
        expected = float(np.mean(p if side == 'blue' else 1 - p))
        partial = champs.copy()
        partial[order[own]] = candidate
        contributions = features(partial)
        sign = 1 if side == 'blue' else -1
        terms = []
        for name, amount in contributions.items():
            parts = name.split(':')
            participants = (parts[2], parts[4]) if parts[0] == 'a' else (parts[2], parts[3]) if parts[0] == 'm' else ()
            if str(candidate) in participants:
                index = vectorizer.vocabulary_.get(name)
                if index is not None:
                    terms.append((sign * amount * float(value.coef_[0, index]), name))
        terms.sort(key=lambda term: abs(term[0]), reverse=True)
        def explain(term):
            effect, name = term
            parts = name.split(':')
            if parts[0] == 'a':
                _, role_a, champion_a, role_b, champion_b = parts
                relation = 'ally pairing'
            else:
                _, role_a, champion_a, champion_b = parts
                role_b = role_a
                relation = 'same-role matchup'
            return {'reason': f'{relation}: {ROLES[int(role_a)]} champion {champion_a} and {ROLES[int(role_b)]} champion {champion_b}',
                    'log_odds': effect}
        results.append({'champion': candidate, 'expected_win_percent': 100 * expected,
                        'role_games_in_training': policy.counts[order[own] % 5][candidate],
                        'pool_games': pool[candidate]['games'], 'pool_wins': pool[candidate]['wins'],
                        'main_terms': [explain(term) for term in terms[:3]],
                        'reason': 'Largest supported ally and matchup terms are listed.' if terms else 'No supported ally or matchup terms for the picks shown.'})
    results.sort(key=lambda result: result['expected_win_percent'], reverse=True)
    # Compare supported enemy champions against the best available pool response.
    enemy_slot = order[own] + (5 if side == 'blue' else -5)
    gaps = []
    if champs[enemy_slot] == 0:
        enemy_options = policy.counts[enemy_slot % 5].most_common(30)
        for enemy, support in enemy_options:
            if enemy in champs or enemy in banned:
                continue
            choices = []
            for candidate in candidates:
                if candidate == enemy:
                    continue
                partial = champs.copy()
                partial[order[own]], partial[enemy_slot] = candidate, enemy
                p = float(bundle['value'].predict_proba(bundle['vectorizer'].transform([features(partial)]))[0, 1])
                choices.append(p if side == 'blue' else 1 - p)
            if choices:
                gaps.append({'enemy_champion': enemy, 'best_pool_win_percent': 100 * max(choices), 'role_games_in_training': support})
        gaps.sort(key=lambda gap: gap['best_pool_win_percent'])
    print(json.dumps({'recommendations': results, 'pool_gaps': gaps[:5], 'ban_suggestions': [gap for gap in gaps if gap['enemy_champion'] not in candidates][:5], 'samples_per_candidate': args.samples,
                      'note': 'Other players use average history. Estimates describe observational drafts, not the causal effect of a pick.'}, indent=2))

if __name__ == '__main__':
    main()
