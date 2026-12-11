#!/usr/bin/env python3
"""Draft feature extraction and a smoothed next-pick model."""
from collections import Counter, defaultdict
import math

import numpy as np

ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')


def features(champs, history=None):
    """Signed champion, ally pair, and same-role matchup terms for blue log odds."""
    result = {}
    for i, champion in enumerate(champs):
        if champion <= 0:
            continue
        sign = 1 if i < 5 else -1
        role = i % 5
        result[f'c:{role}:{champion}'] = sign
        for j in range((i // 5) * 5, i):
            if champs[j] > 0:
                result[f'a:{j % 5}:{champs[j]}:{role}:{champion}'] = sign
        if i >= 5 and champs[role] > 0:
            result[f'm:{role}:{champs[role]}:{champion}'] = 1
    if history is not None:
        for k in range(history.shape[1]):
            result[f'h:{k}'] = float(history[:5, k].sum() - history[5:, k].sum())
    return result


class AverageModel:
    def __init__(self, models):
        self.models = models
        self.coef_ = np.mean([model.coef_ for model in models], axis=0)

    def predict_proba(self, matrix):
        return np.mean([model.predict_proba(matrix) for model in self.models], axis=0)


class Policy:
    """Role counts with conditional co-occurrence, trained from randomly masked drafts."""
    def __init__(self, rows):
        self.counts = [Counter() for _ in ROLES]
        self.context = [defaultdict(Counter) for _ in ROLES]
        for champs in rows:
            for i, champion in enumerate(champs):
                role = i % 5
                self.counts[role][int(champion)] += 1
                for j, other in enumerate(champs):
                    if i != j:
                        # Each observed companion is present in half of random orderings.
                        self.context[role][(int(other), int(i // 5 == j // 5))][int(champion)] += 1

    def distribution(self, champs, slot, banned=()):
        role = slot % 5
        used = set(champs) | set(banned)
        candidates = [c for c in self.counts[role] if c not in used]
        if not candidates:
            raise ValueError(f'No eligible champions for {ROLES[role]}')
        counts = self.counts[role]
        total = sum(counts.values())
        contexts = []
        for i, other in enumerate(champs):
            if other > 0:
                context = self.context[role].get((int(other), int(i // 5 == slot // 5)))
                if context:
                    contexts.append((context, sum(context.values())))
        scores = []
        for champion in candidates:
            prior = (counts[champion] + 1) / (total + len(counts))
            score = math.log(prior)
            for context, context_total in contexts:
                score += 0.15 * math.log((context[champion] + 30 * prior) / (context_total + 30) / prior)
            scores.append(score)
        weights = np.exp(np.array(scores) - max(scores))
        return np.array(candidates), weights / weights.sum()
