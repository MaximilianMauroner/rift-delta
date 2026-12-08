import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  changedRankSnapshots, normalizeRankPollPage, parsePatchUnixBounds, rankAsOf, rankChanged, rankPruneCutoff,
  rankSnapshotsFromPages, timestampMs, type RankSnapshot,
} from "../../scripts/dps/ingestion/rank-snapshots.ts";
import { discoverMatches, rotateSeeds, samplingRegimeForMatch } from "../../scripts/dps/ingestion/seed-sampling.ts";
import { classifyDpsMatch } from "../../scripts/dps/ingestion/match-classification.ts";

const snapshot = (overrides: Partial<RankSnapshot> = {}): RankSnapshot => ({
  puuid: "player", queueType: "RANKED_SOLO_5x5", tier: "MASTER", division: "I",
  lp: 100, wins: 10, losses: 5, capturedAt: "2026-09-10T00:00:00.000Z", ...overrides,
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("prospective rank timestamps", () => {
  test.each([NaN, Infinity, -Infinity, "invalid", "", undefined, null, {}, 9e99])("rejects %s", (value) => {
    expect(() => timestampMs(value)).toThrow("finite");
    expect(() => rankAsOf([], value)).toThrow("finite");
  });

  test("accepts finite epoch and ISO timestamps and chooses only a strictly earlier rank", () => {
    const before = snapshot();
    const equal = snapshot({ lp: 200, capturedAt: "2026-09-11T00:00:00.000Z" });
    const after = snapshot({ lp: 300, capturedAt: "2026-09-12T00:00:00.000Z" });
    expect(timestampMs(before.capturedAt)).toBe(Date.parse(before.capturedAt));
    expect(rankAsOf([after, before, equal], Date.parse(equal.capturedAt))).toBe(before);
    expect(rankAsOf([before], before.capturedAt)).toBeNull();
    expect(rankAsOf([after], equal.capturedAt)).toBeNull();
    expect(() => rankAsOf([snapshot({ capturedAt: "invalid" })], equal.capturedAt)).toThrow();
    expect(() => rankAsOf([snapshot({ capturedAt: NaN as unknown as string })], equal.capturedAt)).toThrow();
  });
});

describe("rank changes and retention", () => {
  test("emits the first observation and each changed field, but no timestamp-only update", () => {
    const previous = snapshot();
    expect(changedRankSnapshots([], [previous])).toEqual([previous]);
    expect(changedRankSnapshots([previous], [snapshot({ capturedAt: "2026-09-11T00:00:00Z" })])).toEqual([]);
    for (const change of [{ tier: "GRANDMASTER" }, { division: "II" }, { lp: 101 }, { wins: 11 }, { losses: 6 }]) {
      const next = snapshot({ ...change, capturedAt: "2026-09-11T00:00:00Z" });
      expect(rankChanged(previous, next)).toBe(true);
      expect(changedRankSnapshots([previous], [next])).toEqual([next]);
    }
  });

  test("diffs by player and queue, orders observations, and rejects conflicting old observations", () => {
    const first = snapshot();
    const second = snapshot({ lp: 101, capturedAt: "2026-09-11T00:00:00Z" });
    expect(changedRankSnapshots([], [second, first])).toEqual([first, second]);
    expect(changedRankSnapshots([first], [snapshot({ puuid: "other" }), snapshot({ queueType: "FLEX" })])).toHaveLength(2);
    expect(changedRankSnapshots([first], [first])).toEqual([]);
    expect(() => changedRankSnapshots([first], [snapshot({ lp: 200 })])).toThrow("advance");
    expect(() => changedRankSnapshots([first], [snapshot({ capturedAt: "invalid" })])).toThrow();
    expect(() => changedRankSnapshots([], [snapshot({ capturedAt: "invalid" })])).toThrow();
    expect(() => changedRankSnapshots([], [snapshot({ capturedAt: NaN as unknown as string })])).toThrow();
  });

  test("prunes from the oldest crawler watermark with retention, independently of wall time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01"));
    const watermarks = ["2026-09-15T00:00:00Z", "2026-09-12T00:00:00Z"];
    expect(rankPruneCutoff(watermarks, 86400_000)).toBe("2026-09-11T00:00:00.000Z");
    vi.setSystemTime(new Date("2040-01-01"));
    expect(rankPruneCutoff(watermarks, 86400_000)).toBe("2026-09-11T00:00:00.000Z");
    expect(rankPruneCutoff([], 86400_000)).toBeNull();
    expect(() => rankPruneCutoff([NaN], 0)).toThrow();
    expect(() => rankPruneCutoff(["invalid"], 0)).toThrow();
    expect(() => rankPruneCutoff(watermarks, -1)).toThrow();
    expect(() => rankPruneCutoff(watermarks, Infinity)).toThrow();
  });
});

describe("rank poll page normalization", () => {
  test("retains raw responses and uses each page's receipt time, including duplicates across tiers", () => {
    const response = { queue: "RANKED_SOLO_5x5", entries: [{ puuid: "player", rank: "I", leaguePoints: 100, wins: 10, losses: 5 }] };
    const master = normalizeRankPollPage("MASTER", response, "2026-09-10T00:00:00Z");
    const gm = normalizeRankPollPage("GRANDMASTER", response, "2026-09-10T00:01:00Z");
    expect(master.response).toBe(response);
    expect(master.receivedAt).toBe("2026-09-10T00:00:00.000Z");
    expect(rankSnapshotsFromPages([master, gm], "RANKED_SOLO_5x5")).toEqual([
      snapshot({ tier: "GRANDMASTER", capturedAt: gm.receivedAt }),
    ]);
    expect(() => normalizeRankPollPage("MASTER", response, NaN)).toThrow();
    expect(() => rankSnapshotsFromPages([master], "FLEX")).toThrow("queue");
  });

  test("reads division pages that hold a raw entry list", () => {
    const entry = { queueType: "RANKED_SOLO_5x5", tier: "GOLD", rank: "III", puuid: "player", leaguePoints: 40, wins: 3, losses: 2 };
    const page = { tier: "GOLD" as const, division: "III", page: 4, receivedAt: "2026-09-10T00:00:00.000Z", response: [entry] };
    expect(rankSnapshotsFromPages([page], "RANKED_SOLO_5x5")).toEqual([
      snapshot({ tier: "GOLD", division: "III", lp: 40, wins: 3, losses: 2 }),
    ]);
    expect(rankSnapshotsFromPages([{ ...page, response: [] }], "RANKED_SOLO_5x5")).toEqual([]);
    expect(() => rankSnapshotsFromPages([{ ...page, response: [{ ...entry, queueType: "RANKED_FLEX_SR" }] }], "RANKED_SOLO_5x5"))
      .toThrow("queue");
    expect(() => rankSnapshotsFromPages([{ ...page, response: [{ ...entry, tier: "SILVER" }] }], "RANKED_SOLO_5x5"))
      .toThrow("queue");
  });

  test.each([
    { puuid: undefined }, { leaguePoints: Infinity }, { leaguePoints: 32768 }, { wins: -1 }, { losses: 1.5 }, { rank: null },
  ])("rejects malformed entries %s", (change) => {
    const page = normalizeRankPollPage("MASTER", {
      queue: "RANKED_SOLO_5x5", entries: [{ puuid: "player", rank: "I", leaguePoints: 0, wins: 0, losses: 0, ...change }],
    }, "2026-09-10T00:00:00Z");
    expect(() => rankSnapshotsFromPages([page], "RANKED_SOLO_5x5")).toThrow();
  });
});

describe("seed sampling", () => {
  test("shuffles deterministically without changing input and rotates with another seed", () => {
    const seeds = Array.from({ length: 20 }, (_, index) => index);
    const original = [...seeds];
    expect(rotateSeeds(seeds, "day-1")).toEqual(rotateSeeds(seeds, "day-1"));
    expect(rotateSeeds(seeds, "day-1")).not.toEqual(rotateSeeds(seeds, "day-2"));
    expect(new Set(rotateSeeds(seeds, "day-1"))).toEqual(new Set(seeds));
    expect(seeds).toEqual(original);
    expect(rotateSeeds([], "day-1")).toEqual([]);
  });

  test("caps each seed and counts inclusion across seeds without within-seed duplicates", () => {
    expect(discoverMatches([
      { seedRank: 1, matchIds: ["a", "a", "b", "c"] },
      { seedRank: 2, matchIds: ["b", "d", "a"] },
      { seedRank: 3, matchIds: ["b", "a"] },
    ], 2)).toEqual([
      { matchId: "a", discoverySeedRank: 1, discoveryInclusionCount: 2 },
      { matchId: "b", discoverySeedRank: 1, discoveryInclusionCount: 3 },
      { matchId: "d", discoverySeedRank: 2, discoveryInclusionCount: 1 },
    ]);
    expect(discoverMatches([{ seedRank: 1, matchIds: ["a"] }], 0)).toEqual([]);
    expect(() => discoverMatches([], NaN)).toThrow();
    expect(() => discoverMatches([], -1)).toThrow();
    expect(samplingRegimeForMatch(true, false)).toBe("legacy_enriched");
    expect(samplingRegimeForMatch(false, true)).toBe("apex_full_ladder");
    expect(samplingRegimeForMatch(true, true)).toBe("legacy_mixed");
    expect(samplingRegimeForMatch(false, false)).toBe("apex_full_ladder");
  });
});

describe("ranked solo cohort classification", () => {
  const valid = { queueId: 420, mapId: 11, gameDuration: 900, gameCreation: 1_788_912_000_000, participants: Array.from({ length: 10 }, () => ({})) };
  test("requires explicit numeric solo queue and Rift map identifiers", () => {
    expect(classifyDpsMatch(valid)).toBe("eligible");
    for (const change of [{ queueId: undefined }, { queueId: "420" }, { queueId: 440 }, { mapId: undefined }, { mapId: 12 }, { mapId: "11" }, { gameCreation: undefined }, { gameCreation: NaN }, { gameCreation: Infinity }]) {
      expect(classifyDpsMatch({ ...valid, ...change })).toBe("invalid");
    }
  });

  test("separates valid remakes and short games from malformed sources", () => {
    expect(classifyDpsMatch({ ...valid, gameDuration: 180 })).toBe("excluded-short");
    expect(classifyDpsMatch({ ...valid, gameDuration: 899 })).toBe("excluded-short");
    for (const gameDuration of [NaN, Infinity, undefined, "900", -1]) {
      expect(classifyDpsMatch({ ...valid, gameDuration })).toBe("invalid");
    }
    expect(classifyDpsMatch({ ...valid, gameDuration: 180, queueId: undefined })).toBe("invalid");
    expect(classifyDpsMatch({ ...valid, participants: [] })).toBe("invalid");
    expect(classifyDpsMatch(null)).toBe("invalid");
  });
});

describe("migration 005 replay safety", () => {
  const sql = readFileSync(new URL("../../scripts/dps/migrations/005_prospective_rank_snapshots.sql", import.meta.url), "utf8");
  test("guards creates, column additions and constraint replacement", () => {
    expect(sql.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(3);
    expect(sql.match(/CREATE INDEX IF NOT EXISTS/g)).toHaveLength(1);
    expect(sql).toContain("ON lol_dps.player_rank_snapshots (captured_at)");
    expect(sql).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    expect(sql).toMatch(/IF NOT EXISTS \([\s\S]*pg_constraint[\s\S]*THEN[\s\S]*ADD CONSTRAINT[\s\S]*END IF/);
    expect(sql).toContain("'rank-poll-source'");
    expect(sql).toContain("PRIMARY KEY (player_id, queue_type, captured_at)");
    expect(sql).toContain("ON DELETE CASCADE");
  });

  test("marks only existing unknown rows legacy_mixed and leaves no future regime default", () => {
    expect(sql).toContain("SET sampling_regime = 'legacy_mixed' WHERE sampling_regime IS NULL");
    expect(sql).toContain("ALTER COLUMN sampling_regime DROP DEFAULT");
    expect(sql).toContain("ALTER COLUMN sampling_regime SET NOT NULL");
    expect(sql).toContain("CHECK (sampling_regime IN ('legacy_mixed', 'legacy_enriched', 'apex_full_ladder'))");
    expect(sql).toContain("conname = 'matches_sampling_regime_check'");
    expect(sql).not.toMatch(/sampling_regime[^;]*DEFAULT\s+'/);
    expect(sql).not.toMatch(/pre_match_staleness|stalenessSec/);
  });
});

describe("patch unix bound parsing", () => {
  test("accepts valid non-negative integer bounds and rejects fractional, blank, non-numeric, or reversed bounds", () => {
    expect(parsePatchUnixBounds("1788912000", "1788915600", 0, 10)).toEqual({ start: 1788912000, end: 1788915600 });
    expect(parsePatchUnixBounds(undefined, undefined, 1788912000, 1788915600)).toEqual({ start: 1788912000, end: 1788915600 });
    expect(() => parsePatchUnixBounds("1788912000.9", "1788912000.1", 0, 10)).toThrow("safe integer");
    expect(() => parsePatchUnixBounds("1788912000", "1788912000.5", 0, 10)).toThrow("safe integer");
    expect(() => parsePatchUnixBounds("", "1788915600", 0, 10)).toThrow("safe integer");
    expect(() => parsePatchUnixBounds("nope", "1788915600", 0, 10)).toThrow("safe integer");
    expect(() => parsePatchUnixBounds("-1", "1788915600", 0, 10)).toThrow("safe integer");
    expect(() => parsePatchUnixBounds("1788915601", "1788915600", 0, 10)).toThrow("start <= end");
  });
});
