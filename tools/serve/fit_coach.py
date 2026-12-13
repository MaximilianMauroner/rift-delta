"""Fit Coach adapters from a private SoloQ snapshot, with a chronological evaluation tail."""

import heapq
import json
import math
from bisect import bisect_left
from collections import Counter, defaultdict

import numpy as np
import pyarrow.parquet as pq

from tools.soloq.choices.build_paths import BuildPathObservation
from tools.soloq.choices.choice_engine import ChoiceDecisionRecord
from tools.soloq.choices.shop import shop_visits, summarize_visits
from tools.soloq.draft.pick_network import fit_network
from tools.soloq.rating.engine import _extract_player_performance_metrics
from tools.soloq.runes.extract import attach_past_histories, extract_rows_from_match
from tools.soloq.world_model import _fit_ridge_logistic, swap_timeline_state

from . import live_adapters as live


def purchases(record, players, catalog):
    frames = record["timeline"]["info"]["frames"]
    buys = defaultdict(list)
    for frame in frames:
        for ev in frame.get("events", []):
            pid = ev.get("participantId")
            if ev["type"] == "ITEM_PURCHASED":
                buys[pid].append((ev["itemId"], ev["timestamp"]))
            elif ev["type"] == "ITEM_UNDO":
                for i in reversed(range(len(buys[pid]))):
                    if buys[pid][i][0] == ev.get("beforeId"):
                        buys[pid].pop(i)
                        break
    times = [f["timestamp"] for f in frames]
    for i, p in enumerate(players):
        opponent = players[(i + 5) % 10]
        enemies = [q for q in players if q["teamId"] != p["teamId"]]
        slot = 0
        for item, ts in buys[p["participantId"]]:
            if item == 1001 or item not in catalog.items or catalog.items[item].tier not in ("legendary", "boot"):
                continue
            slot += 1
            prev = bisect_left(times, ts) - 1
            if prev < 0:
                continue
            snap = frames[prev]["participantFrames"]
            own = snap[str(p["participantId"])]
            opp = snap[str(opponent["participantId"])]
            lead = sum(
                (1 if q["teamId"] == p["teamId"] else -1) * snap[str(q["participantId"])]["totalGold"]
                for q in players
            )
            cov = {
                "team_gold_diff": lead,
                "purchase_minute": ts / 60000,
                "player_gold_diff": own["totalGold"] - opp["totalGold"],
                "xp_diff": own["xp"] - opp["xp"],
                "level_diff": own["level"] - opp["level"],
                "cs_diff": own["minionsKilled"] - opp["minionsKilled"],
            }
            leads = [
                (
                    snap[str(q["participantId"])]["totalGold"] - snap[str(ally["participantId"])]["totalGold"],
                    q["championId"],
                )
                for q, ally in zip(enemies, [a for a in players if a["teamId"] == p["teamId"]])
            ]
            margin, ahead = max(leads)
            yield ChoiceDecisionRecord(
                record["match"]["metadata"]["matchId"],
                p["puuid"],
                p["championId"],
                p["teamPosition"],
                slot,
                item,
                int(p["win"]),
                state_covariates=cov,
                context=live.choice_context(
                    catalog,
                    [q["championId"] for q in enemies],
                    opponent["championId"],
                    ahead if margin > 0 else None,
                ),
            )


class TimelineTraining:
    """Keep compact features and advance priors only after completed training matches."""

    def __init__(self, model):
        self.model = model
        model.champion_strength = {}
        self.history = defaultdict(Counter)
        self.scores = Counter()
        self.pending = []
        self.features, self.labels, self.weights = [], [], []
        self.test = []
        self.last_start = 0

    def observe(self, row, players, frames, training):
        start = row["creation"]
        if start < self.last_start:
            raise ValueError("Rebuild the SoloQ snapshot in chronological order")
        self.last_start = start
        while self.pending and self.pending[0][0] < start:
            _, _, completed = heapq.heappop(self.pending)
            for pid, key, win in completed:
                self.history[pid].update(games=1, wins=win)
                self.scores[key, win] += 1
                self.model.champion_strength[key] = math.log(
                    (self.scores[key, 1] + 25) / (self.scores[key, 0] + 25)
                )
        prior = [self.history[p["puuid"]] for p in players]
        observed = np.array([h["games"] > 0 for h in prior])
        hist = np.array([[(h["wins"] - 0.5 * h["games"]) / (h["games"] + 20)] for h in prior])
        won = int(players[0]["win"])
        extract = self.model.extract_timeline_features
        for frame in frames:
            frame.player_history, frame.history_observed = hist, observed
            forward = extract(frame)
            reverse = extract(swap_timeline_state(frame))
            if training:
                self.features.append((forward - reverse) / 2)
                self.labels.append(won)
                self.weights.append(1 / len(frames))
            else:
                self.test.append((forward, reverse, won, 1 / len(frames)))
        if training:
            outcomes = [(p["puuid"], (p["championId"], p["teamPosition"]), int(p["win"])) for p in players]
            heapq.heappush(self.pending, (row["end"], row["match_id"], outcomes))

    def fit(self):
        if not self.features or not self.test:
            raise ValueError("Need timelines on both sides of the training cutoff")
        weights = _fit_ridge_logistic(
            np.stack(self.features), np.array(self.labels), l2=30, sample_weight=np.array(self.weights)
        )
        self.model.timeline_weights = weights
        forward, reverse, actual, mass = map(np.array, zip(*self.test))
        logits = (forward @ weights - reverse @ weights) / 2
        loss = np.logaddexp(0, logits) - actual * logits
        probs = 1 / (1 + np.exp(-logits))
        bins = np.minimum((10 * probs).astype(int), 9)
        ece = sum(abs(np.sum(mass[bins == i] * (actual - probs)[bins == i])) for i in range(10)) / mass.sum()
        return {
            "trainFrames": len(self.labels),
            "testFrames": len(actual),
            "logLoss": float(np.average(loss, weights=mass)),
            "frameLogLoss": float(loss.mean()),
            "brier": float(np.average((probs - actual) ** 2, weights=mass)),
            "ece10": float(ece),
            "symmetryError": float(np.max(abs(probs + 1 / (1 + np.exp(logits)) - 1))),
        }


def fit_coach(path, ddragon, patch):
    lake = pq.ParquetFile(path)
    index = lake.read(columns=["creation", "end", "patch"]).to_pylist()
    eligible = [r for r in index if r["patch"] == patch]
    if len(eligible) < 10:
        raise ValueError("Need at least ten games on the requested patch")
    cutoff = sorted(r["creation"] for r in eligible)[int(0.8 * len(eligible))]
    catalog = live.load_kit_catalog(ddragon, patch)
    if not catalog.patch.startswith(patch + ".") and catalog.patch != patch:
        raise ValueError("No matching Data Dragon patch")
    draft_rows, wins, decisions, runes, ratings = [], [], [], [], []
    counts = defaultdict(Counter)
    world = live.LiveWorldModelAdapter(catalog=catalog)
    training = TimelineTraining(world.model)
    ranked = 0
    spells = defaultdict(Counter)
    visits, regions = [], Counter()
    for batch in lake.iter_batches(32):
        for row in batch.to_pylist():
            if row["patch"] != patch or row["creation"] < cutoff <= row["end"]:
                continue
            record = {"match": json.loads(row["match"])}
            info = record["match"]["info"]
            players = sorted(
                info["participants"], key=lambda p: (p["teamId"], live.SOLOQ_ROLES.index(p["teamPosition"]))
            )
            won = int(players[0]["win"])
            if row["timeline"]:
                record["timeline"] = json.loads(row["timeline"])
                lobby = json.loads(row.get("lobby") or "{}")
                ranked += len(lobby)
                timeline = world.timeline_states(record, lobby)[3]
                training.observe(row, players, timeline[:-1], row["creation"] < cutoff)
                if row["creation"] >= cutoff:
                    continue
                visits.extend(shop_visits(record, players, timeline, catalog))
                decisions.extend(purchases(record, players, catalog))
                metrics = _extract_player_performance_metrics(record)
                for i, p in enumerate(players):
                    opponent = players[(i + 5) % 10]
                    team_gold = sum(
                        (1 if q["teamId"] == p["teamId"] else -1) * q["goldEarned"]
                        for q in players
                        if q is not p and q is not opponent
                    )
                    ratings.append(
                        {
                            "rank_mmr": lobby.get(p["puuid"], 2000.0),
                            "team_gold_context": team_gold,
                            "role": p["teamPosition"],
                            "champion_id": p["championId"],
                            "patch": patch,
                            "matchup_champion_id": players[(i + 5) % 10]["championId"],
                            "duration_min": info["gameDuration"] / 60,
                            "metrics": metrics[p["participantId"] - 1],
                        }
                    )
            if row["creation"] >= cutoff:
                continue
            regions[row["region"]] += 1
            draft_rows.append([p["championId"] for p in players])
            wins.append(won)
            runes.append((row["creation"], row["end"], row["match_id"], extract_rows_from_match(record)))
            for p in players:
                spells[p["championId"], p["teamPosition"]][p["summoner1Id"], p["summoner2Id"]] += 1
                counts[(p["championId"], p["teamPosition"], p["championName"])].update(games=1, wins=int(p["win"]))

    metrics = training.fit()
    draft = live.LiveDraftAdapter(
        [dict(championId=c, role=r, champion=name, **n) for (c, r, name), n in counts.items()]
    )
    draft.role_counts = dict(draft.role_counts)
    x = np.asarray(draft_rows)
    draft.role_prior = live.RolePrior.fit(x)
    split = int(len(x) * 0.85)
    draft.policy = live.ConditionalPickPolicy.fit(x[:split], x[split:])
    metrics["policyCalibration"] = fit_network(draft.policy, x[:split], x[split:])
    draft.model.fit(x, np.asarray(wins))
    world.model.role_prior = draft.role_prior
    rating = live.LiveRatingAdapter(world.model)
    rating.engine.performance_baseline.fit(ratings)
    choice = live.LiveChoicesAdapter(ddragon.parent.parent)
    choice.catalog = catalog
    choice.choice_engine.fit(decisions, catalog)
    choice.rune_records = attach_past_histories(runes)
    clusters = {}
    for row in choice.rune_records:
        row["player"] = clusters.setdefault(row["player"], len(clusters))
    choice.spells = dict(spells)
    choice.visits = summarize_visits(visits, catalog)
    choice.regions = dict(regions)
    paths = defaultdict(list)
    for record, z0 in zip(decisions, choice.choice_engine.train_z0, strict=True):
        paths[record.match_id, record.player_id].append((record, float(z0)))
    for (mid, pid), path_rows in paths.items():
        first = path_rows[0][0]
        choice.paths[first.champion_id, first.role].append(
            BuildPathObservation(
                mid,
                str(clusters.setdefault(pid, len(clusters))),
                first.champion_id,
                first.role,
                tuple(r.option_id for r, _ in path_rows),
                first.win,
                tuple(z for _, z in path_rows),
            )
        )
    choice.patch = patch
    metrics.update(
        patch=patch,
        cutoff=cutoff,
        shopVisits=len(visits),
        comparableVisits=sum(map(len, choice.visits.values())),
        trainGames=len(wins),
        rankedPlayers=ranked,
        decisions=len(decisions),
        runePages=len(choice.rune_records),
    )
    metrics["regions"] = dict(regions)
    return {"draft": draft, "world_model": world, "rating": rating, "choices": choice}, metrics
