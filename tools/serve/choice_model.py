"""Private choice checkpoint. Compare alternatives only against earlier held-out forecasts."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy.special import logit

from tools.soloq.choices.build_paths import BuildPathObservation, compare_build_paths
from tools.soloq.choices.evidence import contrast
from tools.soloq.choices.kit_features import load_kit_catalog

from .choice_extract import DECISIONS, SLOTS, VISITS
from .choice_prior import fit_prior, prediction
from .schemas import ROLES

ROW = np.dtype(
    [
        ("player", "<u8"),
        ("role", "u1"),
        ("patch", "u1"),
        ("region", "u1"),
        ("blue", "?"),
        ("champion", "<u2"),
        ("opponent", "<u2"),
        ("allies", "<u2", 5),
        ("enemies", "<u2", 5),
        ("experience", "<f4"),
        ("historyKnown", "?"),
        ("rank", "<f4"),
        ("rankKnown", "?"),
        ("win", "?"),
        ("pregame", "<f4"),
        ("page", "<u2", 9),
        ("spells", "<u2", 2),
        *DECISIONS.descr[1:],
        ("prob", "<f4", SLOTS),
    ]
)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def forecasts(root, oof, games):
    """Check alignment before looking up strictly earlier C2 forecasts."""
    with np.load(oof.with_name("alignment.npz")) as aligned:
        for key in ("counts", "match_id"):
            if not np.array_equal(aligned[key], games[key]):
                raise ValueError(f"OOF {key} mismatch")
    prob = np.load(oof, mmap_mode="r")
    pregame = np.load(oof.with_name("pregame.npy"))[:, 1]
    if len(pregame) != len(games["wins"]) or prob.shape != (games["counts"].sum(),):
        raise ValueError("Invalid OOF shape")
    for p in (pregame, prob):
        if np.any((p < 0) | (p > 1)):
            raise ValueError("OOF values must be probabilities")
    return pregame, prob, np.load(root / "frames.npy", mmap_mode="r")[:, 0].copy()


def pack_rows(games, decisions, pregame, prob, minutes):
    x = games["loadouts"]
    n = len(x)
    rows = np.zeros((n, 10), dtype=ROW)
    offsets = np.r_[0, games["counts"].cumsum()]
    patch, patch_index = np.unique(games["patch"], return_inverse=True)
    region, region_index = np.unique(games["region"], return_inverse=True)
    rows["role"] = np.arange(10) % 5
    rows["patch"] = patch_index[:, None]
    rows["region"] = region_index[:, None]
    rows["champion"] = x[:, :, 0]
    rows["opponent"] = np.roll(x[:, :, 0], 5, axis=1)
    rows["allies"] = np.repeat(x[:, :, 0].reshape(n, 2, 5), 5, axis=1)
    rows["enemies"] = np.roll(rows["allies"], 5, axis=1)
    rows["experience"] = games["history"][:, :, 2]
    rows["historyKnown"] = games["history"][:, :, 0] > 0
    rows["rank"] = games["history"][:, :, -2]
    rows["rankKnown"] = games["history"][:, :, -1]
    rows["page"] = x[:, :, 1:10]
    rows["page"][:, :, 4:6].sort(axis=-1)
    rows["spells"] = np.sort(x[:, :, 10:12], axis=-1)
    rows["blue"][:, :5] = True
    rows["win"] = games["wins"][:, None] == rows["blue"]
    rows["pregame"] = np.where(rows["blue"], pregame[:, None], 1 - pregame[:, None])
    for key in DECISIONS.names:
        rows[key] = decisions[key]
    for slot in range(SLOTS):
        idx = rows["frame"][:, :, slot]
        exists = rows["items"][:, :, slot] != 0
        if np.any(exists & ((idx < offsets[:-1, None]) | (idx >= offsets[1:, None]))):
            raise ValueError("Purchase frame belongs to another game")
        if np.any(exists & (minutes[idx] >= rows["minute"][:, :, slot])):
            raise ValueError("A forecast must precede its purchase")
        p = prob[idx]
        forecast_missing = exists & np.isfinite(pregame[:, None]) & ~np.isfinite(p)
        if forecast_missing.any():
            raise ValueError("Missing out-of-fold purchase forecast")
        rows["prob"][:, :, slot] = np.where(exists, np.where(rows["blue"], p, 1 - p), np.nan)
    return rows, patch.tolist(), region.tolist()


def catalog_metadata(ddragon, patches):
    cats = {}
    for patch in patches:
        catalog = load_kit_catalog(ddragon, patch)
        if catalog.patch.split(".")[:2] != patch.split("."):
            raise ValueError("Missing patch-exact catalog")
        ids = np.array(list(catalog.champions))
        vectors = np.stack([catalog.champion_vector_std(i) for i in ids])
        vectors /= np.maximum(1e-8, np.linalg.norm(vectors, axis=1, keepdims=True))
        order = np.argsort(-(vectors @ vectors.T), axis=1)
        cats[patch] = {
            "names": {
                **catalog.champion_id_by_name,
                **{p.name.casefold(): i for i, p in catalog.champions.items()},
            },
            "analogs": {
                str(c): [int(k) for k in ids[order[i]] if k != c][:5] for i, c in enumerate(ids)
            },
            "boots": catalog.boot_item_ids(),
            "items": {
                str(i): [it.name, it.gold_total, list(it.build_from), it.tier]
                for i, it in catalog.items.items()
                if it.purchasable
            },
        }
    return cats


def fit(root, extracted, ddragon, out, oof):
    from .review_alignment import validate_forecasts

    corpus = validate_forecasts(root, oof)
    if (extracted / "corpus.sha256").read_text() != digest(root / "index.json"):
        raise ValueError("Re-extract purchases for this corpus")
    games = dict(np.load(root / "games.npz"))
    pregame, prob, minutes = forecasts(root, oof, games)
    decisions = np.load(extracted / "decisions.npy", mmap_mode="r")
    rows, patches, regions = pack_rows(games, decisions, pregame, prob, minutes)
    cutoff = int(np.quantile(games["creation"], 0.96, method="higher"))
    train = np.isfinite(pregame) & (games["end"] < cutoff)
    if not train.any():
        raise ValueError("No forward forecasts available before evaluation")
    out.mkdir(parents=True, exist_ok=True)
    catalog = catalog_metadata(ddragon, patches)
    keys = rows["champion"].astype(np.int32) * 5 + np.arange(10) % 5
    keep = np.flatnonzero(np.repeat(train, 10))
    order = keep[np.argsort(keys.ravel()[keep], kind="stable")]
    groups, left, count = np.unique(keys.ravel()[order], return_index=True, return_counts=True)
    index = {str(k): [int(l), int(l + n)] for k, l, n in zip(groups, left, count, strict=True)}
    np.save(out / "rows.npy", rows.ravel()[order])
    visits = np.fromfile(extracted / "visits.bin", dtype=VISITS)
    visits = visits[train[visits["row"] // 10] & np.isfinite(prob[visits["frame"]])]
    remap = np.full(rows.size, -1, np.int32)
    remap[order] = np.arange(len(order))
    visits["row"] = remap[visits["row"]]
    visits.sort(order="row")
    paired = np.empty(len(visits), dtype=[*VISITS.descr, ("prob", "<f4")])
    for key in VISITS.names:
        paired[key] = visits[key]
    p = prob[visits["frame"]]
    paired["prob"] = np.where(rows.ravel()[order[visits["row"]]]["blue"], p, 1 - p)
    np.save(out / "visits.npy", paired)
    from .choice_validation import shop_support, validate

    report = validate(rows, games, train, catalog, patches)
    ordered = np.load(out / "rows.npy", mmap_mode="r")
    report["corpus"] = corpus
    report["forecasts"] = digest(oof)
    report["shop"] = shop_support(ordered, paired, catalog, patches)
    report["coverage"] = {
        "games": int(train.sum()),
        "rankedParticipants": int(ordered["rankKnown"].sum()),
        "items": (ordered["items"] > 0).sum(axis=0).tolist(),
        "starters": int((ordered["start"] > 0).sum()),
    }
    (out / "validation.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    files = {f: digest(out / f) for f in ("rows.npy", "visits.npy", "validation.json")}
    manifest = {
        "version": 1,
        "cutoff": cutoff,
        "games": int(train.sum()),
        "groups": index,
        "patches": patches,
        "regions": regions,
        "catalog": catalog,
        "files": files,
        "styles": rune_styles(root, train),
        "choicePriors": fit_prior(rows, train),
    }
    (out / "manifest.json").write_text(json.dumps(manifest, allow_nan=False))
    print("Choice checkpoint", int(train.sum()), "games", len(visits), "fountain visits")


def composition(rows, data, resolve):
    """Represent exact lane, teammates and enemies as soft evidence rather than exclusions."""
    covars = []
    mass = np.ones(len(rows))
    lane = resolve(data.get("laneOpponent"))
    if lane:
        match = rows["opponent"] == lane
        covars.append(match)
        mass *= 1 + 3 * match
    for field, roster in (("enemyTeam", "enemies"), ("allyTeam", "allies")):
        query = {resolve(c) for c in data.get(field, [])} - {None}
        for c in sorted(query):
            match = (rows[roster] == c).any(axis=1)
            covars.append(match)
            mass *= 1 + match
    from tools.soloq.world_model import rank_to_mmr

    rank = data.get("rank")
    if isinstance(rank, str):
        parts = rank.split()
        rank = (
            rank_to_mmr({"tier": parts[0], "rank": parts[1] if len(parts) > 1 else "IV"})
            if parts
            else None
        )
    if rank is not None:
        distance = np.abs(rows["rank"] - (rank - 2000) / 1000)
        mass *= np.where(rows["rankKnown"], 0.5 + 2 * np.exp(-2 * distance), 1.0)
    cid = resolve(data["champion"])
    personal = [
        m
        for m in data.get("personalMatches", [])
        if resolve(m.get("championId") or m.get("champion")) == cid
    ]
    if personal:
        distance = np.abs(rows["experience"] - np.log1p(len(personal)))
        mass *= 0.25 + np.exp(-distance)
    return mass, covars


def compare(rows, choices, mass, controls, slot=None, ahead=None, limit=5, offsets=None):
    """Rank supported alternatives against the most frequent complete observation."""
    if choices.ndim == 1:
        choices = choices[:, None]
    p = rows["pregame"] if slot is None else rows["prob"][:, slot]
    valid = (choices > 0).all(axis=1) & np.isfinite(p)
    if not valid.any():
        return None
    opts, ids, counts = np.unique(choices[valid], axis=0, return_inverse=True, return_counts=True)
    order = np.argsort(-counts, kind="stable")[:limit]
    ref = order[0]
    best = ref
    candidates = []
    if slot is None:
        lead = np.zeros(len(rows))
        features = []
    else:
        lead = rows["lead"][:, slot]
        features = [rows["minute"][:, slot], rows["cash"][:, slot]]
        if ahead:
            match = rows["ahead"][:, slot] == ahead
            mass = mass * (1 + 3 * match)
            features.append(match)
    features += [
        rows["experience"],
        rows["historyKnown"],
        rows["rank"],
        rows["rankKnown"],
        rows["blue"],
        *controls,
    ]
    x = np.column_stack([lead, *features])[valid]
    score = 0.0
    for alt in order[1:]:
        pair = (ids == ref) | (ids == alt)
        result = contrast(
            ids[pair] == alt,
            rows["win"][valid][pair],
            p[valid][pair],
            x[pair],
            rows["player"][valid][pair],
            mass[valid][pair],
            len(order) - 1,
            likelihood=offsets is not None,
        )
        if offsets is not None and result["adjustedPp"] is not None:
            estimate = prediction(result, opts[ref], opts[alt], offsets)
            result["forecastPp"] = round(float(estimate), 4)
            del result["estimatePp"], result["variancePp2"]
            # The prior can veto an unsupported direction, never confer a tier.
            if estimate * result["adjustedPp"] <= 0:
                result["confidenceTier"] = "Descriptive"
        if slot is not None and result["adjustedPp"] is not None:
            # Remove the explicit timing covariate only. C2 still sees the clock.
            no_minute = contrast(
                ids[pair] == alt,
                rows["win"][valid][pair],
                p[valid][pair],
                np.delete(x[pair], 1, axis=1),
                rows["player"][valid][pair],
                mass[valid][pair],
            )
            result["withoutPurchaseMinutePp"] = no_minute["adjustedPp"]
        candidates.append({"option": opts[alt].tolist(), **result})
        forecast = result.get("forecastPp", result["adjustedPp"])
        if result["confidenceTier"] in ("Lean", "Strong") and forecast > score:
            best, score = alt, forecast
    return {
        "mostPlayed": opts[ref].tolist(),
        "modelBest": opts[best].tolist(),
        "games": int(valid.sum()),
        "players": int(np.unique(rows["player"][valid]).size),
        "alternatives": candidates,
    }


def shop_comparisons(rows, visits, catalog):
    from tools.soloq.choices.shop import supported_pairs

    results = []
    for key, a, b, (base, alt) in supported_pairs(visits, catalog["items"]):
        idx = np.array(sorted(base + alt))
        selected = visits[idx]
        players = rows[selected["row"]]
        evidence = contrast(
            selected["item"] == b,
            players["win"],
            selected["prob"],
            np.column_stack([selected["lead"], selected["cash"], selected["minute"]]),
            players["player"],
            np.ones(len(players)),
        )
        results.append(
            {
                "reference": a or "wait",
                "itemId": b,
                "minuteFrom": key[0] * 5,
                "goldFrom": key[1] * 250,
                "leadFrom": key[2] * 500,
                "inventory": list(key[3]),
                **evidence,
            }
        )
    return sorted(results, key=lambda x: -x["effectiveN"])


def path_comparison(rows, path, alternative, item_names):
    if path == alternative or not path or not alternative:
        return None
    if path[: min(len(path), len(alternative))] == alternative[: min(len(path), len(alternative))]:
        return None
    observations = []
    for i, row in enumerate(rows):
        items = row["items"][row["items"] > 0]
        if not len(items):
            continue
        p = row["prob"][: len(items)]
        if not np.all(np.isfinite(p)):
            continue
        observations.append(
            BuildPathObservation(
                str(i),
                str(row["player"]),
                int(row["champion"]),
                "",
                tuple(items.tolist()),
                int(row["win"]),
                tuple(logit(np.clip(p, 0.001, 0.999))),
            )
        )
    result = compare_build_paths(observations, path, alternative, item_names)
    return result if result["effectiveN"] else None


def rune_styles(root, train):
    from .archive_index import read

    idx = np.flatnonzero(train)
    styles = {}
    records = json.loads((root / "index.json").read_bytes())
    for i in idx[:: max(1, len(idx) // 256)]:
        record = read(Path(records[i]["path"]))
        for player in record.get("match", record)["info"]["participants"]:
            for style in player.get("perks", {}).get("styles", []):
                for slot in style["selections"]:
                    styles[str(slot["perk"])] = style["style"]
    return styles


def decode_loadout(page, styles):
    from tools.soloq.runes.extract import decode_page

    primary = styles.get(str(page[0]))
    secondary = styles.get(str(page[4]))
    if not primary or not secondary:
        return None
    full = [primary, *page[:4], secondary, *page[4:6]]
    return decode_page("-".join(map(str, full)) + "|" + "-".join(map(str, page[6:])))


def transfer_forecast(rows, cid, group, data, catalog, result):
    # Keep prediction of a similar champion's loadout separate from evidence of benefit.
    shared = {v["championId"]: max(0, v["similarity"]) for v in data.get("loadoutAnalogs", [])}
    neighbors = {c: 1 / (k + 1) for k, c in enumerate(catalog["analogs"].get(str(cid), []))}
    for c, weight in shared.items():
        neighbors[c] = neighbors.get(c, 0) + weight
    dist = {}
    sources = []
    for other, weight in neighbors.items():
        ids = group(other)
        purchases = rows["items"][ids, 0]
        options, counts = np.unique(purchases[purchases > 0], return_counts=True)
        if not len(options) or weight <= 0 or other == cid:
            continue
        sources.append({"championId": other, "games": len(ids)})
        for option, count in zip(options, counts, strict=True):
            key = int(option)
            dist[key] = dist.get(key, 0.0) + float(weight * count / (counts.sum() + 40))
    if dist:
        result["transfer"].update(
            sources=sources,
            predictedFirstItem=max(dist, key=dist.get),
            loadoutShare=max(dist.values()) / sum(dist.values()),
            confidenceTier="Transferred",
            validated=False,
            target="First completed purchase frequency",
        )


def sequential_choices(rows, boots, decision):
    """Condition both policies on what they bought at earlier slots."""
    path = []
    reference = []
    for slot in range(SLOTS):
        mask = np.all(rows["items"][:, :slot] == path, axis=1) if slot else np.ones(len(rows), bool)
        study = decision(f"slot{slot + 1}", rows["items"][:, slot], slot, mask)
        if not study:
            break
        path.extend(study["modelBest"])
        if len(reference) < slot:
            break
        common = (
            np.all(rows["items"][:, :slot] == reference, axis=1) if slot else np.ones(len(rows), bool)
        )
        choices = rows["items"][common, slot]
        if choices.any():
            reference.append(int(np.bincount(choices[choices > 0]).argmax()))
        if sum(item not in boots for item in path) >= 3:
            break
    return path, reference


def item_evidence(result, path, evidence, catalog):
    """Map supported changes to the four-slot build response."""
    for slot, iid in enumerate(path[:4], 1):
        entry = evidence[f"slot{slot}"]
        opt = next((v for v in entry["alternatives"] if v["option"] == [iid]), None)
        if opt is None or opt["adjustedPp"] is None:
            if iid in catalog["boots"]:
                # An intervening boot affects the index of later core items.
                break
            continue
        ref = entry["mostPlayed"][0]
        result["decisions"].append(
            {
                "slot": slot,
                "boot": iid in catalog["boots"],
                "mostPlayed": {
                    "optionName": catalog["items"][str(ref)][0],
                    "optionId": ref,
                },
                "modelBest": {
                    **opt,
                    "optionId": iid,
                    "optionName": catalog["items"][str(iid)][0],
                },
            }
        )
    first = evidence["slot1"]
    for option in first["alternatives"]:
        if option["option"] == first["modelBest"]:
            result.update(
                recommendationSupported=True,
                confidenceTier=option["confidenceTier"].lower(),
                **{k: option[k] for k in ("effectiveN", "ci90", "adjustedPp")},
            )


class ChoiceModel:
    def __init__(self, root):
        self.manifest = json.loads((root / "manifest.json").read_text())
        if self.manifest["version"] != 1:
            raise ValueError("Unsupported choice checkpoint")
        for file in ("rows.npy", "visits.npy", "validation.json"):
            if digest(root / file) != self.manifest["files"][file]:
                raise ValueError(f"Corrupt choice checkpoint: {file}")
        self.rows = np.load(root / "rows.npy", mmap_mode="r")
        self.visits = np.load(root / "visits.npy", mmap_mode="r")
        self.validation = json.loads((root / "validation.json").read_text())

    def apply(self, data, result):
        from tools.soloq.runes.extract import STAT_SHARD_NAMES

        patches = self.manifest["patches"]
        patch = data.get("patch") or patches[-1]
        if patch not in patches:
            return result
        catalog = self.manifest["catalog"][patch]

        def resolve(value):
            if str(value).isdigit():
                return int(value)
            return catalog["names"].get(str(value).casefold())

        cid = resolve(data["champion"])
        if not cid:
            return result
        role = ROLES.index(data["role"])
        region = (data.get("region") or "ALL").upper()
        regions = self.manifest["regions"]
        if region not in regions and region != "ALL":
            return result

        def group(c):
            left, right = self.manifest["groups"].get(str(c * 5 + role), (0, 0))
            group = self.rows[left:right]
            mask = group["patch"] == patches.index(patch)
            if region != "ALL":
                mask &= group["region"] == regions.index(region)
            return np.flatnonzero(mask) + left

        idx = group(cid)
        if len(idx) < 40:
            transfer_forecast(self.rows, cid, group, data, catalog, result)
            if not len(idx):
                return result
        rows = self.rows[idx]
        mass, controls = composition(rows, data, resolve)
        ahead = resolve(data.get("aheadEnemy"))
        evidence = {}
        pins = data.get("pinnedChoices", {})
        start = dict(result["modelBest"])
        best = dict(start)
        popular = {}
        reasons = {}
        approved = self.validation["eligible"]
        priors = self.manifest.get("choicePriors", {}).get(str(patches.index(patch)))

        def decision(label, values, slot=None, subset=None):
            mask = subset if subset is not None else np.ones(len(rows), dtype=bool)
            study = compare(
                rows[mask],
                values[mask],
                mass[mask],
                [c[mask] for c in controls],
                slot,
                ahead,
                offsets=priors.get(label, {}) if priors is not None else None,
            )
            if not study:
                return None
            role_report = self.validation.get("byRole", {}).get(data["role"], {}).get(label, {})
            supported = approved.get(label, False) and role_report.get("eligible", False)
            study["forwardValidated"] = supported
            if not supported:
                study["modelBest"] = study["mostPlayed"]
                for option in study["alternatives"]:
                    option["confidenceTier"] = "Descriptive"
            evidence[label] = study
            return study

        for label, values in (
            ("summonerSpells", rows["spells"]),
            ("startingItems", rows["start"]),
        ):
            if label == "startingItems":
                # Some roles receive their starter automatically. A rare optional buy must
                # not become the default by excluding the much larger no-purchase group.
                observed = values[rows["items"][:, 0] > 0]
                if not len(observed) or np.bincount(observed).argmax() == 0:
                    continue
            study = decision(label, values)
            if study:
                popular[label] = study["mostPlayed"]
                if label not in pins:
                    best[label] = study["modelBest"]
        page = decision("runePage", rows["page"])
        if page:
            popular["runes"] = page["mostPlayed"][:6]
            popular["statShards"] = page["mostPlayed"][6:]
            full = list(page["modelBest"])
            mask = np.all(rows["page"][:, :6] == full[:6], axis=1)
            for j, name in enumerate(("offense", "flex", "defense")):
                estimate = decision(name, rows["page"][:, 6 + j], subset=mask)
                if estimate and estimate["modelBest"] != estimate["mostPlayed"]:
                    candidate = full.copy()
                    candidate[6 + j] = estimate["modelBest"][0]
                    if np.any(np.all(rows["page"] == candidate, axis=1)):
                        full = candidate
            if not ({"runes", "statShards"} & pins.keys()):
                best["runes"], best["statShards"] = full[:6], full[6:]
                result["runeAnalysis"] = {
                    "decoded": decode_loadout(full, self.manifest["styles"]),
                    "shardNames": [STAT_SHARD_NAMES.get(k, str(k)) for k in full[6:]],
                    "treatment": "page",
                    "estimate": page,
                }
        path, reference = sequential_choices(rows, catalog["boots"], decision)
        if path:
            popular["buildPath"] = popular["items"] = reference
            pinned = pins.get("buildPath", pins.get("items"))
            if pinned is None:
                best["buildPath"] = best["items"] = path
            elif "items" not in pins:
                best["items"] = list(pinned)
            alternative = pinned if pinned is not None else path
            result.pop("pathComparison", None)
            if all(str(k).isdigit() for k in alternative):
                item_names = {int(i): item[0] for i, item in catalog["items"].items()}
                study = path_comparison(rows, reference, list(map(int, alternative)), item_names)
                if study:
                    result["pathComparison"] = study
            result.update(
                decisions=[],
                recommendationSupported=False,
                confidenceTier="descriptive",
                effectiveN=0,
                ci90=None,
                adjustedPp=None,
            )
            if pinned is None:
                item_evidence(result, path, evidence, catalog)
        bounds = self.visits["row"].searchsorted([idx[0], idx[-1] + 1])
        visits = self.visits[bounds[0] : bounds[1]]
        result["shopComparisons"] = shop_comparisons(
            self.rows, visits[np.isin(visits["row"], idx)], catalog
        )
        for k, v in best.items():
            if k in pins:
                reasons[k] = "Pinned by the player."
            elif v == popular.get(k):
                reasons[k] = "Most played here. Adjusted comparisons did not separate the alternatives."
            else:
                reasons[k] = (
                    "Adjusted for the earlier forecast, experience and matchup in comparable games."
                )
        result.update(
            modelBest=best,
            mostPlayed=popular,
            games=len(rows),
            trained=True,
            choiceCoverage={
                "ranked": int(rows["rankKnown"].sum()),
                "players": int(np.unique(rows["player"]).size),
                "region": region,
                "throughExclusive": self.manifest.get("cutoff"),
            },
            choiceEvidence=evidence,
            choicePatch=patch,
            changedChoices=[
                {
                    "choice": k,
                    "from": popular.get(k, start.get(k, [])),
                    "to": v,
                    "reason": reasons[k],
                }
                for k, v in best.items()
                if v != popular.get(k, start.get(k, []))
            ],
        )
        return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "extracted", "ddragon", "out", "oof"):
        parser.add_argument("--" + name, type=Path, required=True)
    fit(**vars(parser.parse_args()))
