"""Common model inputs for raw reviews, simulated reviews and chronological fitting."""

import json
from hashlib import sha256

import numpy as np

from .pregame_history import reset_pick_history
from .review_features import DAMAGE, ECON, STATS, loadout, roster, timeline_features
from .shared_entities import lookup


def difference(values):
    return values[:, :5].sum(1) - values[:, 5:].sum(1)


def history_contrast(hist, inferred_roles=False):
    # Riot's final lane assignment is unavailable before play.
    return np.column_stack(
        [
            difference(hist)
            if inferred_roles
            else np.delete(difference(hist), [4, 5], axis=1),
            difference((hist[:, :, 0] > 0).astype(np.float32)),
        ]
    )


def timeline_history(hist, params, supplied):
    features = history_contrast(hist[None], params.get("inferred_roles", False))
    # Natural archive sparsity was observed during training. Only caller-supplied
    # one-sided inputs need the whole-history dropout behavior.
    if supplied and "one_side" in params:
        known = (hist[:, 0] > 0) | (hist[:, -1] > 0)
        if known[:5].any() != known[5:].any():
            features.fill(0)
    return features


def draft_features(tables, players, bans):
    champs = difference(lookup(tables["champion"], players[:, :, 0]))
    runes = difference(lookup(tables["rune"], players[:, :, 1:10]).sum(2))
    spells = difference(lookup(tables["spell"], players[:, :, 10:12]).sum(2))
    blocked = lookup(tables["champion"], bans).sum(2)
    return np.column_stack(
        [champs, runes, spells, blocked[:, 0] - blocked[:, 1]]
    ).astype(np.float32)


def item_features(table, changes, n):
    x = np.zeros((n, table.shape[1]), np.float32)
    if changes:
        at, item, sign = np.asarray(changes, dtype=np.int64).T
        np.add.at(x, at, lookup(table, item) * sign[:, None])
    return x.cumsum(0)


def state_features(raw, items):
    # Drop postgame role-indexed gold and XP. Team totals are already in the first block.
    k = 1 + len(ECON) + len(STATS) + len(DAMAGE)
    return np.column_stack([raw[:, :k], raw[:, k + 10 :], items]).astype(np.float32)


def mirror(x):
    other = -x
    other[..., 0] = x[..., 0]
    return other


def calibrate(logit, knots):
    magnitude = np.interp(np.abs(logit), knots[0], knots[1])
    return 0.5 + np.sign(logit) * (magnitude - 0.5)


def calibrated_timeline(logit, minutes, knots):
    if not isinstance(knots, dict):
        return calibrate(logit, knots)
    base = calibrate(logit, knots["base"])
    return adjust_reliability(base, minutes, knots)


def adjust_reliability(base, minutes, knots):
    # Out-of-fold probabilities already include a first calibration pass.
    odds = np.log(base) - np.log1p(-base)
    regular = calibrate(odds, knots["regular"])
    late = calibrate(odds, knots["late"])
    return regular + np.clip((minutes - 30) / 10, 0, 1) * (late - regular)


def player_key(mid, creation, puuid):
    return sha256(f"{mid}/{creation}/{puuid}".encode()).digest()[:16]


def pregame(params, champions, hist):
    base = params["champion"][champions]
    champ = difference(base)
    if "role_coef" in params:
        from .pregame_history import contrast as pregame_contrast
        from .pregame_history import role_fit

        champ += params["role_coef"] * role_fit(champions, params["roles"])
        contrast = pregame_contrast(hist)
        if hist.shape[-1] == 18:
            # Base-only callers have no archive-derived performance evidence.
            missing = len(params["history"]) - contrast.shape[1]
            contrast = np.pad(contrast, ((0, 0), (0, missing)))
    else:
        contrast = history_contrast(hist, params.get("inferred_roles", False))
    adjustment = contrast @ params["history"]
    if "one_side" in params:
        known = (hist[:, :, 0] > 0) | (hist[:, :, 17] > 0)
        unilateral = known[:, :5].any(1) ^ known[:, 5:].any(1)
        adjustment[unilateral] = contrast[unilateral] @ params["one_side"]
    adjusted = champ + adjustment
    return 1 / (1 + np.exp(-np.column_stack([champ, adjusted])))


class RawHybrid:
    def __init__(self, root, meta):
        from .hybrid_runtime import HybridRuntime

        folder = root / meta["sha256"]
        if (
            len(meta["sha256"]) != 64
            or sha256((folder / "onnx.json").read_bytes()).hexdigest() != meta["sha256"]
        ):
            raise ValueError("Invalid hybrid manifest")
        self.runtime = HybridRuntime(folder)
        self.manifest = json.loads((folder / "onnx.json").read_bytes())
        for name in ("features.npz", "prior.npy"):
            if (
                sha256((folder / name).read_bytes()).hexdigest()
                != self.manifest["files"][name]
            ):
                raise ValueError("Invalid review features")
        with np.load(folder / "features.npz", allow_pickle=False) as arrays:
            self.params = dict(arrays)
        self.prior = np.load(folder / "prior.npy", mmap_mode="r", allow_pickle=False)
        self.patches = self.manifest["patches"]

    def analogs(self, patch, champion):
        """Compare play patterns only. Similarity does not estimate a win effect."""
        patch = ".".join(str(patch).split(".")[:2])
        if patch not in self.patches:
            return []
        names = self.manifest["names"][patch]
        cid = (
            int(champion)
            if str(champion).isdigit()
            else names.get(str(champion).lower())
        )
        table = self.params[patch + "/champion"]
        if not cid or cid >= len(table):
            return []
        norm = np.linalg.norm(table, axis=1)
        if not norm[cid]:
            return []
        sim = table @ table[cid] / np.maximum(norm * norm[cid], 1e-12)
        return [
            {"championId": int(i), "similarity": round(float(sim[i]), 4)}
            for i in np.argsort(-sim)
            if i != cid and norm[i] > 0
        ][:3]

    def pro_transfer(self, patch, effects):
        """Learn a role-specific projection for unobserved Pro picks from Pro coefficients."""
        patch = ".".join(str(patch).split(".")[:2])
        if patch not in self.patches or not effects:
            return {}
        names = self.manifest["names"][patch]
        table = self.params[patch + "/champion"]
        transferred = {}
        for role in {role for _, role in effects}:
            known = [
                (names[c.lower()], v)
                for (c, r), v in effects.items()
                if r == role and c.lower() in names
            ]
            if len(known) < table.shape[1]:
                continue
            ids, values = zip(*known, strict=True)
            x = table[list(ids)].astype(float)
            gram = x.T @ x
            ridge = max(np.trace(gram) / len(gram), 1e-8)
            weights = np.linalg.solve(gram + ridge * np.eye(len(gram)), x.T @ values)
            for name, cid in names.items():
                if cid not in ids and np.any(table[cid]):
                    transferred[name, role] = float(table[cid] @ weights)
        return transferred

    def histories(self, record, players, *, extended=False):
        info = record["match"].get("info", record["match"])
        start = info.get("gameCreation", 0)
        mid = record["match"].get("metadata", {}).get("matchId")
        hist = np.zeros((10, self.prior["history"].shape[1]), np.float32)
        ids = [p.get("puuid") for p in players]
        for i, p in enumerate(players):
            if mid and ids[i]:
                key = player_key(mid, start, ids[i])
                idx = self.prior["key"].searchsorted(key)
                if (
                    idx < len(self.prior)
                    and self.prior["key"][idx : idx + 1].tobytes() == key
                ):
                    hist[i] = self.prior["history"][idx]
                    if self.prior["champion"][idx] != p.get("championId"):
                        reset_pick_history(hist[i])
            stats = p.get("history", {})
            if stats.get("games"):
                n = stats["games"]
                hist[i, 0:2] = [np.log1p(n), (stats["wins"] - 0.5 * n) / (n + 20)]
        if record.get("lobbyRanks"):
            from tools.soloq.world_model import extract_causal_lobby_ranks

            mmr, seen = extract_causal_lobby_ranks(record["lobbyRanks"], ids, start)
            hist[seen, 16] = (mmr[seen] - 2000) / 1000
            hist[seen, 17] = 1
        return hist if extended else hist[:, :18]

    def predict(self, record):
        info = record["match"].get("info", record["match"])
        players = roster(info)
        patch = ".".join(info.get("gameVersion", "").split(".")[:2])
        if patch not in self.patches:
            from .schemas import Invalid

            raise Invalid("No hybrid feature catalog for this patch", 422)
        tables = {
            name: self.params[patch + "/" + name]
            for name in ("champion", "item", "rune", "spell")
        }
        frames = record["timeline"].get("info", record["timeline"])["frames"]
        hist = self.histories(record, players, extended=True)
        from .schemas import check

        names = self.manifest["names"][patch]
        inputs = [loadout(p) for p in players]
        for player, page in zip(players, inputs, strict=True):
            if not page[0]:
                page[0] = names.get(
                    str(player.get("champion", player.get("championName", ""))).lower()
                )
            check(page[0] in names.values(), "Unknown champion for this patch")
        lineup = np.asarray(inputs, dtype=int)[None]
        bans = np.zeros((1, 2, 5), int)
        for team in info.get("teams", []):
            if team.get("teamId") in (100, 200):
                ids = [max(0, b["championId"]) for b in team.get("bans", [])[:5]]
                bans[0, team["teamId"] // 100 - 1, : len(ids)] = ids
        supplied = bool(record.get("lobbyRanks")) or any(
            p.get("history") for p in players
        )
        features = timeline_history(hist[:, :18], self.params, supplied)
        context = np.column_stack([draft_features(tables, lineup, bans), features])
        champions = lineup[:, :, 0]
        champs, prior = pregame(
            self.params,
            np.where(champions < len(self.params["champion"]), champions, 0),
            hist[None],
        )[0]
        raw, changes = timeline_features(players, frames)
        minutes = np.array(
            [f.get("timestamp", i * 60000) / 60000 for i, f in enumerate(frames)]
        )
        state = state_features(
            np.column_stack([minutes, raw]),
            item_features(tables["item"], changes, len(raw)),
        )
        extra = None
        if self.params.get("pressure_in_state") or self.params.get("use_pressure"):
            from .map_state import pressure

            extra = pressure(players, frames)
        if self.params.get("pressure_in_state"):
            state = np.column_stack([state, extra])
        x = np.column_stack(
            [state, np.broadcast_to(context, (len(raw), context.shape[1]))]
        ).astype(np.float32)
        paired = np.stack([x, mirror(x)])
        logits, risks = self.runtime.forecasts({"v5": paired})
        prob = calibrated_timeline(logits, minutes, self.manifest["knots"])
        if minutes[0] == 0:
            prob[0] = prior

        if "trajectory" in self.params:
            from . import trajectory

            coef = self.params["trajectory"]
            features = trajectory.design(
                np.column_stack([minutes, raw]), extra, prob, np.array([len(raw)])
            )
            prob = trajectory.adjust(prob, minutes, features, coef)

        def curve(values):
            return [
                {"minute": round(float(m), 3), "winProbability": round(float(p), 6)}
                for m, p in zip(minutes, values, strict=True)
            ]

        event_names = (
            "noNetChange",
            "blueKills",
            "redKills",
            "blueMonsters",
            "redMonsters",
            "blueStructures",
            "redStructures",
            "multiple",
        )
        events = (
            []
            if risks is None
            else [
                {
                    "minute": float(minute),
                    "probabilities": dict(
                        zip(event_names, map(float, values), strict=True)
                    ),
                }
                for minute, values in zip(minutes[:-1], risks[:-1], strict=True)
            ]
        )
        return {
            "nextFrameRisks": events,
            "championOnly": curve(np.full(len(raw), champs)),
            "pregameWithHistory": curve(np.full(len(raw), prior)),
            "timeline": curve(prob),
            "source": "live-model",
            "adapter": "raw-hybrid-v1",
            "missingHistory": [
                p["participantId"]
                for p, h in zip(players, hist, strict=True)
                if not h[0] and not h[17]
            ],
        }
