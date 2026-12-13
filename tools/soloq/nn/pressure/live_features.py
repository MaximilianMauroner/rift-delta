"""Strictly causal, side-symmetric live timeline features for minute-by-minute win probability."""

from __future__ import annotations

import numpy as np

# League of Legends base respawn wait (seconds) for levels 1..18 (index 0 unused).
_BASE_RESPAWN_WAIT = np.array(
    [0.0, 6.0, 6.0, 8.0, 8.0, 10.0, 12.0, 16.0, 21.0, 26.0, 32.5, 35.0, 37.5, 40.0, 42.5, 45.0, 47.5, 50.0, 52.5],
    dtype=np.float32,
)
BARON_BUFF_MS = 180_000.0
INHIB_RESPAWN_MS = 300_000.0
MAP_SIZE = 14870.0


def death_timer_multiplier(minute: np.ndarray) -> np.ndarray:
    """Time Increase Factor (TIF) scaling League death timers after minute 15."""
    m = np.asarray(minute, dtype=np.float32)
    tif = np.ones_like(m, dtype=np.float32)
    m1 = (m >= 15.0) & (m < 30.0)
    tif[m1] = 1.0 + 0.00425 * (2.0 * (m[m1] - 15.0))
    m2 = (m >= 30.0) & (m < 45.0)
    tif[m2] = 1.1275 + 0.003 * (2.0 * (m[m2] - 30.0))
    m3 = m >= 45.0
    tif[m3] = np.minimum(1.50, 1.2175 + 0.0145 * (2.0 * (m[m3] - 45.0)))
    return tif


def remaining_death_timer_seconds(
    level: np.ndarray,
    minute: np.ndarray,
    last_death_age_ms: np.ndarray,
    hp: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Reconstruct remaining respawn timer (seconds) and dead mask from strictly past kills."""
    lvl_idx = np.clip(np.asarray(level, dtype=np.int32), 1, 18)
    tif = death_timer_multiplier(np.maximum(np.asarray(minute, dtype=np.float32), 1.0))
    while tif.ndim < lvl_idx.ndim:
        tif = tif[..., None]
    respawn_s = _BASE_RESPAWN_WAIT[lvl_idx] * tif
    age_s = np.asarray(last_death_age_ms, dtype=np.float32) / 1000.0
    rem = np.maximum(0.0, respawn_s - age_s)
    hp_arr = np.asarray(hp, dtype=np.float32)
    is_dead = (hp_arr <= 0.0) | (rem > 0.5)
    rem = np.where(is_dead, np.maximum(rem, 1.0), 0.0)
    return rem.astype(np.float32), is_dead


def classify_tower_lane(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Classify a tower coordinate into 0=TOP, 1=MID, 2=BOT, 3=BASE (inhib/nexus)."""
    xf = np.asarray(x, dtype=np.float32)
    yf = np.asarray(y, dtype=np.float32)
    is_base = (np.hypot(xf, yf) < 3600.0) | (np.hypot(MAP_SIZE - xf, MAP_SIZE - yf) < 3600.0)
    lane = np.where(np.abs(xf - yf) < 2600.0, 1, np.where(yf > xf, 0, 2))
    return np.where(is_base, 3, lane).astype(np.int32)


def side_symmetric_coordinates(x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Rotate Red side (index 1) across the Summoner's Rift anti-diagonal so both sides face (13400, 13400)."""
    bx = np.asarray(x, dtype=np.float32).copy()
    by = np.asarray(y, dtype=np.float32).copy()
    if bx.ndim < 2 or bx.shape[1] != 2 or by.shape != bx.shape:
        raise ValueError("Expected shape (F, 2, ...) for per-side coordinates")
    bx[:, 1] = MAP_SIZE - y[:, 1]
    by[:, 1] = MAP_SIZE - x[:, 1]
    return bx, by


def living_force_pressure(
    x: np.ndarray,
    y: np.ndarray,
    gold: np.ndarray,
    hp: np.ndarray,
    max_hp: np.ndarray,
    rem_timer_s: np.ndarray,
    is_dead: np.ndarray,
) -> np.ndarray:
    """Compute 14 side-symmetric living-force proximity & death-timer channels shaped (F, 2, 14)."""
    bx, by = side_symmetric_coordinates(x, y)
    dist_enemy_base = np.hypot(13400.0 - bx, 13400.0 - by)
    hp_f = np.asarray(hp, dtype=np.float32)
    max_hp_f = np.maximum(np.asarray(max_hp, dtype=np.float32), 1.0)
    hp_frac = np.clip(hp_f / max_hp_f, 0.0, 1.0)
    gold_f = np.asarray(gold, dtype=np.float32)
    gold_share = gold_f / np.maximum(gold_f.mean(axis=2, keepdims=True), 1.0)

    is_alive = (~np.asarray(is_dead, dtype=bool)) & ((np.asarray(x) + np.asarray(y)) > 0.0) & (hp_f > 0.0)
    live = is_alive.astype(np.float32)
    force = live * gold_share * (0.4 + 0.6 * hp_frac)
    timer = np.asarray(rem_timer_s, dtype=np.float32)

    return np.stack(
        [
            live.sum(axis=2),
            (live * hp_frac).sum(axis=2),
            force.sum(axis=2),
            (live * (hp_frac < 0.25)).sum(axis=2),
            (timer > 15.0).sum(axis=2),
            (timer > 30.0).sum(axis=2),
            (timer * gold_share).sum(axis=2) / 30.0,
            (force * (dist_enemy_base < 2000.0)).sum(axis=2),
            (force * (dist_enemy_base < 4500.0)).sum(axis=2),
            (force * (dist_enemy_base < 8000.0)).sum(axis=2),
            (force * np.exp(-dist_enemy_base / 3500.0)).sum(axis=2),
            (live * ((bx + by) < 6000.0)).sum(axis=2),
            (live * (np.hypot(bx - 5000.0, by - 10400.0) < 2800.0)).sum(axis=2),
            (live * (np.hypot(bx - 9900.0, by - 4500.0) < 2800.0)).sum(axis=2),
        ],
        axis=2,
    ).astype(np.float32)


def _pack_clocks(games: np.ndarray, ts: np.ndarray) -> np.ndarray:
    g = np.asarray(games, dtype=np.int64)
    t = np.asarray(ts, dtype=np.int64)
    if (g < 0).any() or (t < 0).any() or (t >= (1 << 32)).any():
        raise ValueError("Expected non-negative game IDs and timestamps < 2^32 ms")
    return (g << 32) + t


def causal_window_counts(
    frame_game: np.ndarray,
    frame_ts: np.ndarray,
    event_game: np.ndarray,
    event_ts: np.ndarray,
    windows_ms: tuple[int | None, ...],
) -> list[np.ndarray]:
    """Count events in (frame_ts - window, frame_ts] strictly within the same game (`event_ts <= frame_ts`)."""
    fg = np.asarray(frame_game, dtype=np.int64)
    f_clock = _pack_clocks(fg, frame_ts)
    f_g0 = fg << 32
    e_clock = np.sort(_pack_clocks(event_game, event_ts))

    hi = np.searchsorted(e_clock, f_clock, side="right")
    results: list[np.ndarray] = []
    for w in windows_ms:
        if w is None:
            lo = np.searchsorted(e_clock, f_g0, side="left")
        else:
            lo = np.searchsorted(e_clock, np.maximum(f_clock - int(w), f_g0), side="right")
        results.append((hi - lo).astype(np.float32))
    return results


def active_buff_remaining_fraction(
    frame_game: np.ndarray,
    frame_ts: np.ndarray,
    event_game: np.ndarray,
    event_ts: np.ndarray,
    duration_ms: float = BARON_BUFF_MS,
) -> np.ndarray:
    """Fraction of a timed objective buff remaining at `frame_ts` using strictly past/current events."""
    fg = np.asarray(frame_game, dtype=np.int64)
    f_clock = _pack_clocks(fg, frame_ts)
    e_clock = np.sort(_pack_clocks(event_game, event_ts))

    hi = np.searchsorted(e_clock, f_clock, side="right") - 1
    valid = hi >= 0
    prev = np.where(valid, e_clock[np.maximum(hi, 0)], -1)
    same_game = valid & ((prev >> 32) == fg)
    age = np.where(same_game, (f_clock - prev).astype(np.float32), 1e9)
    return np.clip(1.0 - age / float(duration_ms), 0.0, 1.0).astype(np.float32)
