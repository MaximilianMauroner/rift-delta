"""Local-only preparation of the Coach pressure screen. Never upload the input archives or keys."""

import argparse
import heapq
import json
import sys
from collections import Counter, defaultdict
from multiprocessing import Pool
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import player_history as ph
from pack_shards import content_sha256, sf, sha256_file

import views

# Pin the screened export and its split contract, not just the file format.
PACK = "ea45e5cde0fd2ee9340296d501cc3f88d888f868acf4f5eed8f2c7cc6f0d99ce"
CARD = "ff65bc386eea1804a2a664c939f4c4b8fa71ddf883b27088cf5aa80b253f0680"
IDS = "4db629519ef5da06cbce78fcc98c990dde205771db7c5dd170c4cf90f7f04468"
DAY = 86400000


def partition(packed, frozen):
    manifest = packed / "pack-manifest.json"
    for path, digest in [
        (manifest, PACK),
        (frozen / "model-card.json", CARD),
        (frozen / "dataset-match-ids.txt", IDS),
    ]:
        if sha256_file(path) != digest:
            raise ValueError(f"Unexpected input: {path}")
    spec = json.loads(manifest.read_text())
    view = views.load_frozen(frozen)
    columns = defaultdict(list)
    for shard in spec["shards"]:
        with np.load(packed / shard["file"]) as arrays:
            for key in ("match_id", "platform", "patch", "game_creation"):
                columns[key].append(arrays[key])
            columns["length"].append(np.diff(arrays["frame_start"]))
    ids, platform, patch, created, length = [np.concatenate(parts) for parts in columns.values()]
    if len(set(ids)) != len(ids) or set(zip(platform, patch)).intersection(ph.GAME_STATE_EMBARGOES):
        raise ValueError("Duplicate or embargoed games")
    code = views.assign_splits(ids, created, platform, patch, view)
    views.check_complete(code, length, view)
    code, cutoff = development_split(code, created, platform, view.platform)
    print("Split counts", Counter(code.tolist()), "EUW training ends before", cutoff, flush=True)
    return spec, dict(zip(ids, code.tolist())), cutoff


def development_split(code, created, platform, scoring_platform):
    cutoff = int(created[code == 1].min()) // DAY * DAY
    train = (code == 0) | (code == views.EXTRA)
    overlap = train & (platform == scoring_platform) & (created >= cutoff)
    return np.where(overlap, -1, np.where(train, 0, code)), cutoff


def read_game(path):
    game, reason = ph.read_archive(path, performance=True, platforms=(path.name.split("_")[0],))
    if reason:
        raise ValueError(f"Ineligible archive: {reason}")
    return game


def histories(games, split):
    scales = ph.performance_scales([g for g in games if split[g.match_id] == 0])
    past = defaultdict(
        lambda: ph.History(performance=ph.Performance(), performance_detail=ph.PerformanceDetail())
    )
    pending = []
    values = np.empty((len(games), 10, 33), np.float32)
    for i, game in enumerate(games):
        while pending and pending[0][0] <= game.start:
            end, j = heapq.heappop(pending)
            done = games[j]
            for slot, (player, champ, role, win) in enumerate(done.players):
                mean, std = scales[role]
                past[done.platform, player].add(champ, role, win, end, (done.performance[slot] - mean) / std)
        for slot, (player, champ, _, _) in enumerate(game.players):
            history = past[game.platform, player]
            # Never condition on the current match's retrospective Riot lane label.
            row = history.features(champ, "", game.start)
            roles = [(history.roles[r] + 1) / (history.games + 5) for r in sf.ROLE_ORDER]
            values[i, slot] = row[:4] + roles + row[6:]
        heapq.heappush(pending, (game.end, i))
    return values


def history(root, split, cutoff, out):
    paths = [root / "all" / f"{mid}.json.gz" for mid, code in split.items() if code in (0, 1, 2)]
    games = []
    with Pool(3) as pool:
        for i, game in enumerate(pool.imap(read_game, paths, chunksize=48)):
            if game.platform == "EUW1" and split[game.match_id] == 0 and game.end >= cutoff:
                continue
            games.append(game)
            if i % 5000 == 0:
                print(i, "archives read", flush=True)
    games.sort(key=lambda g: (g.start, g.match_id))
    for code in (0, 1, 2):
        group = [g for g in games if split[g.match_id] == code]
        print(
            code,
            Counter(g.platform for g in group),
            "distinct players",
            len({p[0] for g in group for p in g.players}),
            flush=True,
        )
    np.savez(
        out / "local.npz",
        ids=[g.match_id for g in games],
        champion=[[p[1] for p in g.players] for g in games],
        features=histories(games, split),
    )


def frame_features(players, team, minute, fields, clocks, events, frame_game, event_game):
    p = players.reshape(len(players), 2, 5, -1)
    (
        x,
        y,
        level,
        xp,
        gold,
        bank,
        cs,
        jungle,
        dealt,
        taken,
        _,
        hp,
        max_hp,
        ad,
        ap,
        armor,
        mr,
        haste,
        kills,
        deaths,
        assists,
        dead,
        timer,
        wards,
        cleared,
    ) = p.transpose(3, 0, 1, 2)
    elapsed = minute[:, None, None]
    econ = np.stack(
        [
            v.sum(2)
            for v in [
                gold,
                xp,
                gold - bank,
                bank,
                cs,
                jungle,
                level,
                kills,
                deaths,
                assists,
                ad,
                ap,
                max_hp,
                armor,
                mr,
                haste,
                dealt,
                taken,
                wards,
                cleared,
                gold / elapsed,
                xp / elapsed,
            ]
        ],
        axis=2,
    )
    lead = np.sort(gold, axis=2)
    signals = np.concatenate([team, econ, lead], axis=2)
    # Compare both sides in coordinates relative to the enemy base.
    bx, by = x.copy(), y.copy()
    bx[:, 1], by[:, 1] = 14870 - y[:, 1], 14870 - x[:, 1]
    dist = np.hypot(13400 - bx, 13400 - by)
    live = (dead == 0) & (x + y > 0) & (hp > 0)
    health = hp / np.maximum(max_hp, 1)
    gold_share = gold / np.maximum(gold.mean(2, keepdims=True), 1)
    force = live * gold_share * (0.4 + 0.6 * health)
    danger = np.stack(
        [
            v.sum(2)
            for v in [
                live,
                live * health,
                force,
                live * (health < 0.25),
                (timer > 15000),
                (timer > 30000),
                timer * gold_share,
                force * (dist < 2000),
                force * (dist < 4500),
                force * (dist < 8000),
                force * np.exp(-dist / 3500),
                live * (bx + by < 6000),
                live * (np.hypot(bx - 5000, by - 10400) < 2800),
                live * (np.hypot(bx - 9900, by - 4500) < 2800),
            ]
        ],
        axis=2,
    )
    # Timestamp and game together form a strictly increasing clock across games.
    combat = np.zeros((len(minute), 2, 4), np.float32)
    hit = events[:, 1] == fields["eventTypes"]["CHAMPION_KILL"]
    clock = (frame_game << 32) + clocks
    times = (event_game[hit] << 32) + events[hit, 0]
    for i, seconds in enumerate([10, 30, 60, 120]):
        for side in range(2):
            at = times[events[hit, 2] == side]
            combat[:, side, i] = np.searchsorted(at, clock, "right") - np.searchsorted(
                at, np.maximum(clock - seconds * 1000, frame_game << 32), "right"
            )
    return signals, np.concatenate([danger, combat], axis=2)


def frames(root, spec, split, out):
    for i, shard in enumerate(spec["shards"]):
        with np.load(root / "packed" / shard["file"]) as stored:
            data = {key: stored[key] for key in stored.files}
        if content_sha256(data) != shard["contentSha256"]:
            raise ValueError(f"Shard hash mismatch: {i}")
        take = np.array([split[mid] in (0, 1, 2) for mid in data["match_id"]])
        lengths = np.diff(data["frame_start"])
        fg = np.repeat(np.arange(len(take)), lengths)
        eg = np.repeat(np.arange(len(take)), np.diff(data["event_start"]))
        frames, events = take[fg], take[eg]
        if not take.any():
            continue
        minute = data["minute"][frames]
        base, fight = frame_features(
            data["players"][frames],
            data["team"][frames],
            minute,
            spec["fields"],
            data["frame_ms"][frames],
            data["events"][events],
            fg[frames],
            eg[events],
        )
        np.savez(
            out / f"day-{i:02}.npz",
            ids=data["match_id"][take],
            length=lengths[take],
            y=data["blue_win"][take],
            minute=minute,
            base=base,
            fight=fight,
            champion=data["champion"][take],
            smite=(data["spells"][take] == 11).any(2),
        )
        print(shard["file"], int(take.sum()), flush=True)


def encode(x, fit):
    if not np.isfinite(x).all():
        raise ValueError("Non-finite features")
    training = x[fit].reshape(-1, x.shape[-1])
    mean = training.mean(0, dtype=np.float64)
    std = training.std(0, dtype=np.float64)
    np.subtract(x, mean, out=x)
    np.divide(x, np.maximum(std, 1e-6), out=x)
    return np.rint(np.clip(x * 16, -127, 127)).astype(np.int8), mean, std


def align(champ, past_champ, features):
    order = np.argsort(champ.reshape(-1, 2, 5), axis=2)
    order[:, 1] += 5
    order = order.reshape(-1, 10)
    pick = np.arange(len(order))[:, None]
    sorted_champ = champ[pick, order]
    rows = sorted_champ[:, :, None] == past_champ[:, None, :]
    if not (rows.sum(1) == 1).all() or not (rows.sum(2) == 1).all():
        raise ValueError("Champion sets differ")
    return sorted_champ, features[pick, rows.argmax(2)], order


def bundle(split, out):
    with np.load(out / "local.npz") as data:
        idx = {mid: i for i, mid in enumerate(data["ids"])}
        champs, features = data["champion"], data["features"]
    columns = defaultdict(list)
    for path in sorted(out.glob("day-*.npz")):
        with np.load(path) as d:
            take = np.array([mid in idx for mid in d["ids"]])
            frames = np.repeat(take, d["length"])
            for k in ("ids", "champion", "length", "y", "smite"):
                columns[k].append(d[k][take])
            columns["minute"].append(d["minute"][frames])
            base = d["base"][frames]
            resources = base[:, :, 22:25]
            diff = resources - resources[:, ::-1]
            share = diff / np.maximum(resources.sum(1, keepdims=True), 1)
            columns["x"].append(
                np.concatenate(
                    [base, diff, share, d["fight"][frames]], axis=2, dtype=np.float32, casting="same_kind"
                )
            )
    data = {k: np.concatenate(v) for k, v in columns.items()}
    columns.clear()
    ids, length, minute, y = [data[k] for k in ("ids", "length", "minute", "y")]
    code = np.array([split[mid] for mid in ids], np.int8)
    if (
        len(ids) != len(idx)
        or set(ids) != set(idx)
        or set(code) != {0, 1, 2}
        or not all(mid in idx for mid, c in split.items() if c in (1, 2))
    ):
        raise ValueError("Incorrect development coverage")
    rows = [idx[mid] for mid in ids]
    champ, h, order = align(data["champion"], champs[rows], features[rows])
    smite = np.take_along_axis(data["smite"], order, axis=1)
    h = np.concatenate([h, smite[..., None]], axis=2)
    for c in range(3):
        print(
            c,
            len(ids[code == c]),
            length[code == c].sum(),
            "frames, observed history share",
            (h[code == c, :, 0] > 0).mean(),
        )
    print("max length", length.max(), "max champion", champ.max())
    x, xm, xs = encode(data.pop("x"), np.repeat(code == 0, length))
    h, hm, hs = encode(h, code == 0)
    np.savez(out / "scales.npz", xm=xm, xs=xs, hm=hm, hs=hs)
    np.savez(out / "keys.npz", ids=ids, length=length, minute=minute, y=y, code=code)
    np.savez_compressed(
        out / "inputs.npz",
        x=x,
        h=h,
        champ=champ.astype(np.int16),
        length=length,
        minute=minute,
        code=code,
        y=np.where(code == 2, -1, y),
    )
    print("inputs SHA-256", sha256_file(out / "inputs.npz"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("frozen", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("stage", choices=["history", "frames", "bundle"])
    args = parser.parse_args()
    spec, split, cutoff = partition(args.root / "packed", args.frozen)
    if args.stage == "history":
        history(args.root, split, cutoff, args.out)
    elif args.stage == "frames":
        frames(args.root, spec, split, args.out)
    else:
        bundle(split, args.out)
