"""Fit masked ally and enemy interactions on top of a calibrated role-frequency policy."""

import numpy as np


def fit_network(policy, train, validation, seed=42):
    rng = np.random.default_rng(seed)
    vocabulary = sorted(set(train.flat) - {0})
    lookup = {
        (enemy, int(c)): i + len(vocabulary) * enemy for enemy in (False, True) for i, c in enumerate(vocabulary)
    }
    policy.neural = {}
    report = {}
    for role, ids in enumerate(policy._role_ids):

        def examples(rows, role, ids):
            inputs, labels, offsets = [], [], []
            for row in rows:
                for slot in (role, role + 5):
                    target = policy._role_index[role].get(row[slot])
                    if target is None:
                        continue
                    partial = np.where(rng.random(10) < rng.random(), row, 0)
                    partial[slot] = 0
                    options, probs = policy.distribution(partial, slot)
                    offset = np.full(len(ids), -1e6)
                    offset[np.searchsorted(ids, options)] = np.log(probs)
                    vector = np.zeros(len(lookup))
                    for j, c in enumerate(partial):
                        index = lookup.get((j // 5 != slot // 5, int(c)))
                        if index is not None:
                            vector[index] = 1
                    inputs.append(vector)
                    labels.append(target)
                    offsets.append(offset)
            return np.array(inputs), np.array(labels), np.array(offsets)

        x, y, base = examples(train, role, ids)
        vx, vy, vb = examples(validation, role, ids)
        if not len(vy) or not len(y):
            continue
        embeddings = rng.normal(0, 0.05, (len(lookup), 16))
        bias = np.zeros(16)
        output = rng.normal(0, 0.05, (16, len(ids)))
        for epoch in range(12):
            order = rng.permutation(len(y))
            for start in range(0, len(y), 128):
                idx = order[start : start + 128]
                hidden = np.tanh(x[idx] @ embeddings + bias)
                z = base[idx] + hidden @ output
                prob = np.exp(z - z.max(axis=1, keepdims=True))
                grad = prob / prob.sum(axis=1, keepdims=True)
                grad[np.arange(len(idx)), y[idx]] -= 1
                grad /= len(idx)
                back = (grad @ output.T) * (1 - hidden**2)
                output -= 0.5 * (hidden.T @ grad + 0.005 * output)
                embeddings -= 0.5 * (x[idx].T @ back + 0.005 * embeddings)
                bias -= 0.5 * back.sum(axis=0)
        delta = np.tanh(vx @ embeddings + bias) @ output
        losses = {}
        for scale in (0.0, 0.25, 0.5, 1.0):
            logits = vb + scale * delta
            losses[scale] = float(np.mean(np.logaddexp.reduce(logits, axis=1) - logits[np.arange(len(vy)), vy]))
        scale = min(losses, key=losses.get)
        if scale:
            policy.neural[role] = (lookup, embeddings, bias, output, scale * policy.temperature)
        report[role] = {"probes": len(vy), "baseline": losses[0.0], "selected": losses[scale], "weight": scale}
    return report
