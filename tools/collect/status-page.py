"""Write a static HTML page with the state and ingestion speed of each collector.

    python3 -B tools/collect/status-page.py --root /home/codex/work/rift-delta --out ~/.local/state/rift-delta-status

Each run appends request counters to `history.jsonl` in the output directory, so the page shows request rates
over at least five minutes. The systemd timer runs it hourly (ops/systemd/rift-delta-status-page.timer).
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import sqlite3
import subprocess
from collections import Counter
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

DEFAULT_ROOT = Path("/home/codex/work/rift-delta")
DEFAULT_SEED_CAP = 8000  # collector.py default for COLLECT_MAX_ACTIVE_SEEDS
BUDGET_PER_MINUTE = 92 / 124 * 60  # development key, per routing host
ARCHIVE_STALL = timedelta(minutes=30)
HISTORY_KEEP = timedelta(days=7)
HOURS = 24
DEV_KEY_LIFETIME = timedelta(hours=24)
TIERS = ("IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER")


def parse_time(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def minutes(delta: timedelta) -> int:
    return int(delta.total_seconds() // 60)


def unit_env(platform: str) -> tuple[str, int]:
    """The systemd state of a platform's collector and its seed cap ("" and the default without systemd)."""
    try:
        result = subprocess.run(
            ["systemctl", "--user", "show", f"rift-delta-collect@{platform}.service", "-p", "ActiveState", "-p", "Environment"],
            capture_output=True, text=True, check=False)
    except FileNotFoundError:
        return "", DEFAULT_SEED_CAP
    state, cap = "", DEFAULT_SEED_CAP
    for line in result.stdout.splitlines():
        if line.startswith("ActiveState="):
            state = line.removeprefix("ActiveState=")
        for item in line.split():
            if item.startswith("COLLECT_MAX_ACTIVE_SEEDS="):
                cap = int(item.split("=", 1)[1])  # later assignments (drop-ins) win
    return state, cap


def update_index(raw: Path, db: sqlite3.Connection) -> None:
    """Index complete lines of the append-only archives, committing offsets with the data."""
    db.execute("PRAGMA cache_size = -1024")
    db.execute("CREATE TABLE IF NOT EXISTS offsets (path TEXT PRIMARY KEY, inode INTEGER, pos INTEGER)")
    db.execute("CREATE TABLE IF NOT EXISTS accounts (id BLOB, platform TEXT, PRIMARY KEY (id, platform)) WITHOUT ROWID")
    db.execute("CREATE TABLE IF NOT EXISTS matches (id TEXT, platform TEXT, PRIMARY KEY (id, platform)) WITHOUT ROWID")
    db.execute("CREATE TABLE IF NOT EXISTS samples (platform TEXT, at REAL, tier TEXT, regime TEXT)")
    db.execute("CREATE INDEX IF NOT EXISTS by_time ON samples(platform, at)")
    files = {str(path): path.stat() for pattern in ("seen_matches.txt", "samples/samples-*.jsonl",
                                                  "lobby-ranks/lobby-ranks-*.jsonl")
             for path in raw.glob("riot-archive*/" + pattern)}
    offsets = {path: (inode, pos) for path, inode, pos in db.execute("SELECT * FROM offsets")}
    if any(path not in files or files[path].st_ino != inode or files[path].st_size < pos
           for path, (inode, pos) in offsets.items()):
        for table in ("accounts", "matches", "samples", "offsets"):
            db.execute(f"DELETE FROM {table}")
        offsets.clear()
    for name, stat in files.items():
        path = Path(name)
        platform = path.relative_to(raw).parts[0].removeprefix("riot-archive-")
        pos = offsets.get(name, (0, 0))[1]
        if pos == stat.st_size:
            continue
        with path.open("rb") as handle:
            handle.seek(pos)
            for line in handle:
                if not line.endswith(b"\n"):
                    break
                pos += len(line)
                if path.name == "seen_matches.txt":
                    db.execute("INSERT OR IGNORE INTO matches VALUES (?, ?)", (line.strip().decode(), platform))
                elif path.parent.name == "lobby-ranks":
                    account = hashlib.blake2b(json.loads(line)["puuid"].encode(), digest_size=16).digest()
                    db.execute("INSERT OR IGNORE INTO accounts VALUES (?, ?)", (account, platform))
                else:
                    row = json.loads(line)
                    if row["kind"] == "archive":
                        db.execute("INSERT INTO samples VALUES (?, ?, ?, ?)",
                                   (platform, parse_time(row["archivedAt"]).timestamp(), row["tier"], row["regime"]))
        db.execute("INSERT OR REPLACE INTO offsets VALUES (?, ?, ?)", (name, stat.st_ino, pos))


def archive_rows(db: sqlite3.Connection, platform: str, now: datetime) -> dict:
    hourly, regimes = [0] * HOURS, Counter()
    tiers = {period: Counter() for period in ("5m", "1h", "24h", "all")}
    end = now.timestamp()
    last = None
    for tier, regime, count, latest in db.execute(
            "SELECT tier, regime, COUNT(*), MAX(at) FROM samples WHERE platform=? AND at<=? GROUP BY tier, regime",
            (platform, end)):
        tiers["all"][tier] += count
        regimes[regime] += count
        last = max(last or latest, latest)
    for at, tier in db.execute("SELECT at, tier FROM samples WHERE platform=? AND at>? AND at<=?",
                               (platform, end - HOURS * 3600, end)):
        age = end - at
        hourly[-1 - int(age // 3600)] += 1
        tiers["24h"][tier] += 1
        if age < 3600:
            tiers["1h"][tier] += 1
        if age < 300:
            tiers["5m"][tier] += 1
    return {"hourly": hourly, "tiers": tiers, "regimes": regimes,
            "lastArchive": datetime.fromtimestamp(last, timezone.utc) if last is not None else None}


def compact_seed(record: dict):
    """Retain only the next check while decoding thousands of seed objects."""
    if "checksAtMs" in record:
        return record["checksAtMs"][0]
    return record


def read_history(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def archive_totals(db: sqlite3.Connection) -> tuple[int, int, int]:
    return db.execute("""SELECT COUNT(*) FILTER (WHERE platform='riot-archive'),
                                COUNT(*) FILTER (WHERE platform!='riot-archive'), COUNT(DISTINCT id)
                         FROM matches""").fetchone()


def collect(root: Path, now: datetime, previous: dict | None, db: sqlite3.Connection, current_key: str) -> tuple[list[dict], int]:
    """Per-platform rows and the number of distinct accounts across all platforms."""
    rows = []
    for out_root in sorted(root.glob("data/raw/riot-archive-*")):
        state_path = out_root / "state.json"
        if not state_path.exists():
            continue
        platform = out_root.name.removeprefix("riot-archive-")
        state = json.loads(state_path.read_text(encoding="utf-8"), object_hook=compact_seed)
        unit, cap = unit_env(platform)
        routing_host = f"{state['routing'].lower()}.api.riotgames.com"
        regional = int(state["requestsByHost"].get(routing_host, 0))
        limited = sum(int(n) for n in state["rateLimitedByHost"].values())
        before = (previous or {}).get("platforms", {}).get(platform)
        rates = None
        if before:
            span = (now - parse_time(previous["at"])).total_seconds() / 60
            if span > 0 and regional >= before["regional"] and limited >= before["rateLimited"]:
                rates = {
                    "regionalPerMinute": (regional - before["regional"]) / span,
                    "rateLimited": limited - before["rateLimited"],
                }
        seeds = state.pop("seeds")
        next_check = min(seeds, default=None)
        seed_count = len(seeds)
        del seeds
        archives = archive_rows(db, platform, now)
        accounts = db.execute("SELECT COUNT(*) FROM accounts WHERE platform = ?", (platform,)).fetchone()[0]
        lobby = (state.get("lobbyRanks") or {}).get("stats", {})
        rows.append({
            **archives, "accounts": accounts,
            "seedsEnrolled": sum(int(stratum.get("seedsEnrolled", 0)) for stratum in state["strata"].values()),
            "lobbyRows": sum(int(lobby.get(f"rows_{source}", 0)) for source in ("ladder", "cache", "lookup")),
            "offloadedBytes": int(state.get("offloadedBytesTotal", 0)), "localBytes": int(state.get("localDiskBytes", 0)),
            "platform": state["platform"], "routingHost": routing_host, "unit": unit, "status": state["status"],
            "stopReason": state.get("lastStopReason"), "keyCurrent": state.get("keyFingerprint") == current_key,
            "matches": state["matchesArchived"], "regional": regional, "rateLimited": limited,
            "seeds": seed_count, "seedCap": cap, "pending": len(state["pending"]),
            "nextCheck": datetime.fromtimestamp(next_check / 1000, timezone.utc) if next_check else None,
            "rates": rates,
        })
        del state
    return rows, db.execute("SELECT COUNT(DISTINCT id) FROM accounts").fetchone()[0]


def diagnose(row: dict, now: datetime) -> tuple[str, list[str]]:
    """("ok" | "warn" | "bad", reasons)."""
    bad, warn = [], []
    if row["unit"] and row["unit"] != "active":
        bad.append(f"service {row['unit']}")
    if row["status"] != "running":
        bad.append(f"stopped: {row['stopReason'] or row['status']}")
    if not row["keyCurrent"]:
        bad.append("running on an older key: restart rift-delta-collect.target")
    if row["seeds"] >= row["seedCap"] and not row["pending"] and row["nextCheck"] and row["nextCheck"] > now:
        warn.append(f"Seed cap reached ({row['seedCap']:,}). Next check {due(row['nextCheck'], now)}.")
    if row["lastArchive"] is None or now - row["lastArchive"] >= ARCHIVE_STALL:
        since = f"{minutes(now - row['lastArchive'])} min" if row["lastArchive"] else "ever"
        warn.append(f"no archived game for {since}")
    rates = row["rates"]
    if rates and not bad and rates["regionalPerMinute"] < BUDGET_PER_MINUTE / 2:
        warn.append(f"used {rates['regionalPerMinute'] / BUDGET_PER_MINUTE:.0%} of the request budget over the rate window")
    return ("bad" if bad else "warn" if warn else "ok"), bad + warn


def bars(hourly: list[int], top: int, now: datetime) -> str:
    width, height, gap = 240, 56, 2
    step = width / HOURS
    parts = []
    for index, count in enumerate(hourly):
        h = 0 if not top else round(count / top * (height - 2))
        hour = (now - timedelta(hours=HOURS - index)).strftime("%H:%M")
        parts.append(f'<rect x="{index * step:.1f}" y="{height - h}" width="{step - gap:.1f}" height="{h}" rx="1">'
                     f'<title>{hour} UTC: {count:,} games</title></rect>')
    return (f'<svg viewBox="0 0 {width} {height}" role="img" aria-label="Games archived per hour, last 24 hours">'
            f'<line x1="0" y1="{height}" x2="{width}" y2="{height}" class="axis"/>{"".join(parts)}</svg>')


def ago(moment: datetime | None, now: datetime) -> str:
    if moment is None:
        return "never"
    m = max(0, minutes(now - moment))
    return f"{m} min ago" if m < 120 else f"{m // 60} h ago"


def due(moment: datetime | None, now: datetime) -> str:
    if moment is None:
        return "none"
    m = minutes(moment - now)
    return f"in {m} min" if m > 0 else f"due now ({-m} min late)" if m < 0 else "due now"


def key_info(root: Path, out: Path) -> dict:
    """Fingerprint of the key in .env and when it was saved: from key.json, which the key form writes, else .env mtime."""
    env_file = root / ".env"
    lines = env_file.read_text().splitlines() if env_file.exists() else []
    value = next((line.split("=", 1)[1].strip().strip('"').strip("'") for line in lines if line.startswith("RIOT_API_KEY=")), "")
    if not value:
        return {"fingerprint": "", "changed": None}
    fingerprint = hashlib.sha256(value.encode()).hexdigest()[:12]
    saved = json.loads((out / "key.json").read_text(encoding="utf-8")) if (out / "key.json").exists() else {}
    if saved.get("fingerprint") == fingerprint:
        return {"fingerprint": fingerprint, "changed": parse_time(saved["savedAt"])}
    return {"fingerprint": fingerprint, "changed": datetime.fromtimestamp(env_file.stat().st_mtime, timezone.utc)}


def gigabytes(count: int) -> str:
    return f"{count / 1e9:.1f} GB"


def card(row: dict, top: int, now: datetime) -> str:
    level, reasons = diagnose(row, now)
    rates = row["rates"]
    request_rate = (f"{rates['regionalPerMinute']:.1f}/min ({rates['regionalPerMinute'] / BUDGET_PER_MINUTE:.0%})"
                    if rates else "next run")
    forward = row["regimes"].get("forward_stratified", 0)
    archived = sum(row["regimes"].values())
    facts = [
        ("Games", f"{row['matches']:,}"),
        ("Last hour", f"{row['hourly'][-1]:,}"),
        ("Last 24 h", f"{sum(row['hourly']):,} ({sum(row['hourly']) / HOURS:.0f}/h)"),
        ("Last game", ago(row["lastArchive"], now)),
        ("Accounts in games", f"{row['accounts']:,}"),
        ("Accounts seeded", f"{row['seedsEnrolled']:,}"),
        ("Forward-window games", f"{forward / archived:.0%}" if archived else "none"),
        ("Lobby ranks recorded", f"{row['lobbyRows'] / (row['matches'] * 10):.0%}" if row["matches"] else "none"),
        (f"Requests on {row['routingHost'].split('.')[0]}", request_rate),
        ("429s in rate window", f"{rates['rateLimited']:,}" if rates else "next run"),
        ("Active seeds", f"{row['seeds']:,} / {row['seedCap']:,}"),
        ("Queued matches", f"{row['pending']:,}"),
        ("Next seed check", due(row["nextCheck"], now)),
        ("Stored", f"{gigabytes(row['offloadedBytes'])} tower, {row['localBytes'] / 1e6:.0f} MB here"),
        ("Service", f"{row['unit'] or 'n/a'}, {'current key' if row['keyCurrent'] else 'old key'}"),
    ]
    reason_html = "".join(f"<li>{html.escape(reason)}</li>" for reason in reasons) or "<li>Collecting on the current key</li>"
    label = {"ok": "OK", "warn": "Check", "bad": "Down"}[level]
    return (f'<section class="card {level}"><header><h2>{html.escape(row["platform"])}</h2>'
            f'<span class="badge">{label}</span></header>'
            f'<ul class="reasons">{reason_html}</ul>{bars(row["hourly"], top, now)}'
            '<p class="axislabel"><span>24 h ago</span><span>now</span></p>'
            '<dl>' + "".join(f"<dt>{html.escape(k)}</dt><dd>{html.escape(v)}</dd>" for k, v in facts) + '</dl></section>')



def render(rows: list[dict], accounts: int, key: dict, now: datetime, inventory: tuple[int, int, int]) -> str:
    backfill, regional, unique = inventory
    top = max((max(row["hourly"]) for row in rows), default=0)
    day = sum(sum(row["hourly"]) for row in rows)
    totals = [
        ("Unique games", f"{unique:,}"),
        ("Total accounts", f"{accounts:,}"),
        ("Games last hour", f"{sum(row['hourly'][-1] for row in rows):,}"),
        ("Games last 24 h", f"{day:,}"),
        ("24 h average", f"{day / HOURS:,.0f}/h"),
    ]
    totals_html = "".join(f"<div>{label}<strong>{value}</strong></div>" for label, value in totals)
    sources = []
    healthy = 0
    for row in rows:
        level, _ = diagnose(row, now)
        healthy += level == "ok"
        sources.append({"name": row["platform"], "level": level, "tiers": row["tiers"],
                        "pending": row["pending"], "hourly": row["hourly"]})
    data = json.dumps({"sources": sources, "tiers": TIERS[::-1]}).replace("<", r"\u003c")
    expires = key["changed"] + DEV_KEY_LIFETIME if key["changed"] else None
    key_label = (f'Key {key["fingerprint"]} · Saved {ago(key["changed"], now)}<br>Estimated expiry {expires:%a %d %b, %H:%M UTC}'
                 if expires else "No Riot API key saved.")
    css = Path(__file__).with_name("status-page.css").read_text()
    script = Path(__file__).with_name("status-page.js").read_text()
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rift Delta collectors</title><style>{css}</style></head><body><main>
<header class="mast">
<h1><svg viewBox="0 0 40 36" aria-hidden="true"><path fill="currentColor" d="M0 34 19 1l4 7-15 26zm13 0 12-22 14 22H21l4-7h2l-2-3-5 10z"/></svg>Rift Delta</h1>
<span class="health {'ok' if healthy == len(rows) and rows else 'warn'}">{healthy}/{len(rows)} healthy</span>
<time title="Refreshes every 30 seconds while visible, {now:%Y-%m-%d}">Updated {now:%H:%M:%S} UTC</time>
<button id="reload" aria-label="Reload snapshot">↻</button>
<button id="theme" aria-label="Switch theme">☼</button>
<button id="key-open">Riot API key{' •' if not expires or expires < now + timedelta(hours=2) else ''}</button></header>
<div class="totals">{totals_html}</div>
<div class="inventory">{backfill:,} EUW1 backfill + {regional:,} regional games − {backfill + regional - unique:,} duplicates</div>
<div class="toolbar"><h2>Regional flow</h2><small id="recent"></small><button id="reset" hidden>All regions ×</button>
<button id="motion"></button><div class="switch"><button data-period="1h">1h</button><button data-period="24h">24h</button><button data-period="all">All time</button></div></div>
<div class="labels"><h3>Collectors <small>{len(rows)}</small></h3><h3>Games by tier <small id="count"></small></h3></div>
<div class="map"><div id="sources"></div><svg id="flow" aria-hidden="true"></svg><div id="tiers"></div></div>
<div class="toolbar details"><h2>Collector details</h2><span>{sum(row['seedsEnrolled'] for row in rows):,} accounts seeded · {gigabytes(sum(row["offloadedBytes"] for row in rows))} offloaded</span></div>
<div class="grid">{"".join(card(row, top, now) for row in rows)}</div>
<footer>Updates every 30 seconds while visible · {now:%d %b %Y, %H:%M:%S UTC}. Dot speed reflects the last five minutes.
The backfill has no tier samples. Total accounts counts only players with recorded lobby ranks. Charts share a 24-hour scale.
Each routing host has a development budget of {BUDGET_PER_MINUTE:.1f} requests/min.</footer>
<dialog><header><h2>Riot API key</h2><button id="close" aria-label="Close">×</button></header>
<p>{key_label}</p>
<form id="key-form" autocomplete="off" method="post" action="cgi-bin/key">
<input id="key-input" type="password" placeholder="RGAPI-…" aria-label="New Riot API key" required>
<button type="submit">Save and restart collectors</button></form><p id="key-result" role="status"></p></dialog>
</main><script type="application/json" id="snapshot">{data}</script><script>{script}</script></body></html>
"""


def atomic_write(path: Path, text: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.chmod(0o644)
    os.replace(tmp, path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT, help="Checkout that holds data/raw and .env")
    parser.add_argument("--out", type=Path, required=True, help="Directory for index.html and history.jsonl")
    parser.add_argument("--cache", type=Path, help="Private SQLite index outside the served directory")
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    args.out.chmod(0o755)
    now = datetime.now(timezone.utc)
    history_path = args.out / "history.jsonl"
    history = read_history(history_path)
    key = key_info(args.root, args.out)
    baseline = next((item for item in reversed(history) if now - parse_time(item["at"]) >= timedelta(minutes=5)), None)
    with closing(sqlite3.connect(args.cache or "")) as db:
        with db:
            update_index(args.root / "data/raw", db)
        rows, accounts = collect(args.root, now, baseline, db, key["fingerprint"])
        inventory = archive_totals(db)
    atomic_write(args.out / "index.html", render(rows, accounts, key, now, inventory))
    entry = {"at": now.isoformat(), "platforms": {
        row["platform"].lower(): {"regional": row["regional"], "rateLimited": row["rateLimited"], "matches": row["matches"]}
        for row in rows}}
    keep = [item for item in history if now - parse_time(item["at"]) < HISTORY_KEEP] + [entry]
    atomic_write(history_path, "".join(json.dumps(item) + "\n" for item in keep))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
