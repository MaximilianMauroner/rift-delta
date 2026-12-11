#!/usr/bin/env python3
"""Draft feature extraction and a smoothed next-pick model."""
from collections import Counter, defaultdict
from functools import cached_property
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

    @cached_property
    def _roles(self):
        # Derive scores on demand so existing trained bundles need only counts and context.
        return [RoleScores(counts, context) for counts, context in zip(self.counts, self.context)]

    def distribution(self, champs, slot, banned=()):
        role = slot % 5
        scores = self._roles[role]
        used = set(champs) | set(banned)
        eligible = [i for i, champion in enumerate(scores.champions) if champion not in used]
        if not eligible:
            raise ValueError(f'No eligible champions for {ROLES[role]}')
        logits = scores.log_prior.copy()
        for i, other in enumerate(champs):
            if other > 0:
                logits += scores.adjustment(int(other), i // 5 == slot // 5)
        logits = logits[eligible]
        weights = np.exp(logits - logits.max())
        return scores.ids[eligible], weights / weights.sum()

    def sample_features(self, partial, remaining, banned, samples, rng, history=None):
        for _ in range(samples):
            filled = partial.copy()
            for slot in remaining:
                options, probabilities = self.distribution(filled, slot, banned)
                filled[slot] = rng.choice(options, p=probabilities)
            yield features(filled, history)


class RoleScores:
    """Keep training order so a fixed seed gives the same sampled drafts."""

    def __init__(self, counts, context):
        self.champions = list(counts)
        self.ids = np.array(self.champions)
        denominator = sum(counts.values()) + len(counts)
        self.priors = [(count + 1) / denominator for count in counts.values()]
        self.log_prior = np.array([math.log(p) for p in self.priors])
        self.context = context
        self.adjustments = {}

    def adjustment(self, other, ally):
        key = (other, ally)
        counts = self.context.get(key)
        if not counts:
            return 0.0
        if key not in self.adjustments:
            total = sum(counts.values())
            self.adjustments[key] = np.array([
                0.15 * math.log((counts[champion] + 30 * prior) / (total + 30) / prior)
                for champion, prior in zip(self.champions, self.priors)
            ])
        return self.adjustments[key]
