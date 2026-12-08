export const APEX_TIERS = ["CHALLENGER", "GRANDMASTER", "MASTER"] as const;
export type ApexTier = (typeof APEX_TIERS)[number];

export interface RankValues {
  tier: string;
  division: string;
  lp: number;
  wins: number;
  losses: number;
}

export interface RankSnapshot extends RankValues {
  puuid: string;
  queueType: string;
  capturedAt: string;
}

export const DIVISION_TIERS = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND"] as const;
export type RankTier = ApexTier | (typeof DIVISION_TIERS)[number];

/**
 * One league-v4 response. Apex pages hold a LeagueListDTO ({ queue, entries }).
 * Division pages hold the raw LeagueEntryDTO[] of entries/{queue}/{tier}/{division}?page=N.
 */
export interface RankPollPage {
  tier: RankTier;
  division?: string;
  page?: number;
  receivedAt: string;
  response: unknown;
}

export function timestampMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed) || !Number.isFinite(new Date(parsed).getTime())) {
    throw new Error("Timestamp must be a finite date or epoch milliseconds");
  }
  return parsed;
}

export function rankAsOf(
  snapshots: readonly RankSnapshot[],
  gameCreation: unknown,
): RankSnapshot | null {
  const before = timestampMs(gameCreation);
  let latest: RankSnapshot | null = null;
  let latestTime = -Infinity;
  for (const snapshot of snapshots) {
    const captured = timestampMs(snapshot.capturedAt);
    if (captured < before && captured > latestTime) {
      latest = snapshot;
      latestTime = captured;
    }
  }
  return latest;
}

export function rankChanged(previous: RankValues | null | undefined, next: RankValues): boolean {
  return !previous || previous.tier !== next.tier || previous.division !== next.division ||
    previous.lp !== next.lp || previous.wins !== next.wins || previous.losses !== next.losses;
}

export function changedRankSnapshots(
  previous: readonly RankSnapshot[],
  incoming: readonly RankSnapshot[],
): RankSnapshot[] {
  const latest = new Map<string, RankSnapshot>();
  const key = (row: RankSnapshot) => JSON.stringify([row.puuid, row.queueType]);
  for (const row of previous) {
    const time = timestampMs(row.capturedAt);
    const current = latest.get(key(row));
    if (!current || time > timestampMs(current.capturedAt)) latest.set(key(row), row);
  }
  const changed: RankSnapshot[] = [];
  for (const row of [...incoming].sort((a, b) => timestampMs(a.capturedAt) - timestampMs(b.capturedAt))) {
    const captured = timestampMs(row.capturedAt);
    const current = latest.get(key(row));
    if (current && captured <= timestampMs(current.capturedAt)) {
      if (rankChanged(current, row)) throw new Error("Rank observation does not advance capturedAt");
      continue;
    }
    if (rankChanged(current, row)) {
      changed.push(row);
      latest.set(key(row), row);
    }
  }
  return changed;
}

export function rankPruneCutoff(
  crawlerWatermarks: readonly unknown[],
  retentionMs: number,
): string | null {
  if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new Error("Invalid rank retention");
  if (!crawlerWatermarks.length) return null;
  const cutoff = Math.min(...crawlerWatermarks.map(timestampMs)) - retentionMs;
  return new Date(timestampMs(cutoff)).toISOString();
}

export function parsePatchUnixBounds(
  startRaw: string | undefined,
  endRaw: string | undefined,
  fallbackStart: number,
  fallbackEnd: number,
): { start: number; end: number } {
  const parse = (raw: string | undefined, fallback: number, label: string): number => {
    if (raw === undefined) {
      if (!Number.isSafeInteger(fallback) || fallback < 0) {
        throw new Error(`${label} must be a non-negative safe integer`);
      }
      return fallback;
    }
    const trimmed = raw.trim();
    if (!trimmed) throw new Error(`${label} must be a non-negative safe integer`);
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`${label} must be a non-negative safe integer`);
    }
    return parsed;
  };
  const start = parse(startRaw, fallbackStart, "PATCH_START_UNIX");
  const end = parse(endRaw, fallbackEnd, "PATCH_END_UNIX");
  if (start > end) {
    throw new Error("PATCH_START_UNIX and PATCH_END_UNIX must be finite safe integers with start <= end");
  }
  return { start, end };
}

export function normalizeRankPollPage(tier: ApexTier, response: unknown, receivedAt: unknown): RankPollPage {
  return { tier, receivedAt: new Date(timestampMs(receivedAt)).toISOString(), response };
}

export function rankSnapshotsFromPages(pages: readonly RankPollPage[], queueType: string): RankSnapshot[] {
  const latest = new Map<string, RankSnapshot>();
  for (const page of pages) {
    const capturedAt = new Date(timestampMs(page.receivedAt)).toISOString();
    for (const entry of pageEntries(page, queueType)) {
      if (typeof entry.puuid !== "string" || !entry.puuid || typeof entry.rank !== "string" ||
          ![entry.leaguePoints, entry.wins, entry.losses].every((value) => Number.isSafeInteger(value)) ||
          Number(entry.leaguePoints) < -32768 || Number(entry.leaguePoints) > 32767 ||
          Number(entry.wins) < 0 || Number(entry.losses) < 0 ||
          Number(entry.wins) > 2147483647 || Number(entry.losses) > 2147483647) {
        throw new Error("Rank poll entry is missing valid PUUID or rank values");
      }
      const snapshot: RankSnapshot = {
        puuid: entry.puuid, queueType, tier: page.tier, division: entry.rank,
        lp: Number(entry.leaguePoints), wins: Number(entry.wins), losses: Number(entry.losses),
        capturedAt,
      };
      const current = latest.get(snapshot.puuid);
      if (!current || timestampMs(snapshot.capturedAt) >= timestampMs(current.capturedAt)) {
        latest.set(snapshot.puuid, snapshot);
      }
    }
  }
  return [...latest.values()];
}

function pageEntries(page: RankPollPage, queueType: string): Record<string, unknown>[] {
  const response = page.response as { queue?: unknown; entries?: unknown } | unknown[] | null;
  if (Array.isArray(response)) {
    const entries = response as Record<string, unknown>[];
    if (entries.some((entry) => entry?.queueType !== queueType || entry?.tier !== page.tier)) {
      throw new Error("Rank poll response has an invalid queue or entries");
    }
    return entries;
  }
  if (response?.queue !== queueType || !Array.isArray(response.entries)) {
    throw new Error("Rank poll response has an invalid queue or entries");
  }
  return response.entries as Record<string, unknown>[];
}
