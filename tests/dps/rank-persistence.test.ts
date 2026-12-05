import { beforeEach, describe, expect, test, vi } from "vitest";
import { persistArchivedMatch, type PersistMatchInput } from "../../scripts/dps/ingestion/persist.ts";
import type { RankSnapshot } from "../../scripts/dps/ingestion/rank-snapshots.ts";

const state = vi.hoisted(() => ({ query: vi.fn(), markVerified: vi.fn() }));
vi.mock("../../scripts/dps/db/client.ts", () => ({
  transaction: async (fn: (client: { query: typeof state.query }) => Promise<unknown>) => fn({ query: state.query }),
}));
vi.mock("../../scripts/dps/storage/manifest.ts", () => ({ markArchiveVerified: state.markVerified }));

const creation = Date.parse("2026-09-10T12:00:00Z");
const rank = (puuid: string, capturedAt: string): RankSnapshot => ({
  puuid, queueType: "RANKED_SOLO_5x5", tier: "MASTER", division: "I", lp: 100, wins: 10, losses: 5, capturedAt,
});
function input(): PersistMatchInput {
  return {
    matchId: "EUW1_1", match: { info: {
      gameCreation: creation, gameStartTimestamp: creation + 60000, queueId: 420, mapId: 11, gameDuration: 1000,
      participants: Array.from({ length: 10 }, (_, index) => ({
        participantId: index + 1, puuid: `player-${index}`, championId: 1, championName: "Annie", teamId: index < 5 ? 100 : 200,
        gameEndedInEarlySurrender: index === 1, gameEndedInSurrender: index === 2,
      })),
    } },
    patch: "26.18", platformRegion: "EUW1", routingRegion: "EUROPE", gameVersion: "16.18.1",
    tierByPuuid: new Map(), archiveObjectId: "archive", archiveObject: { key: "key", sha256: "a".repeat(64), compressedBytes: 10, uncompressedBytes: 20 },
    projection: { levelObservations: [], levelTargets: [], scenarioSamples: [] },
    samplingRegime: "apex_full_ladder", discoverySeedRank: 4, discoveryInclusionCount: 2,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.query.mockResolvedValue({ rows: [], rowCount: 0 });
});

describe("prospective match metadata persistence", () => {
  test("derives staleness from gameCreation and stores only strictly earlier solo ranks", async () => {
    const value = input();
    value.preMatchRanks = new Map([
      ["player-0", rank("player-0", "2026-09-10T11:59:00Z")],
      ["player-1", rank("player-1", "2026-09-10T12:00:00Z")],
      ["player-2", rank("player-2", "2026-09-10T12:00:30Z")],
      ["player-3", { ...rank("player-3", "2026-09-10T11:00:00Z"), queueType: "FLEX" }],
    ]);
    await persistArchivedMatch(value);
    const match = state.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO lol_dps.matches"));
    expect(match?.[1].slice(13)).toEqual(["16.18", "apex_full_ladder", true, true, 1, 60, 4, 2]);
    const participants = state.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO lol_dps.participants"));
    expect(participants).toHaveLength(10);
    expect(participants[0]?.[1].slice(9)).toEqual(["MASTER", "I", 100, 10, 5, "2026-09-10T11:59:00Z"]);
    for (const participant of participants.slice(1)) expect(participant[1].slice(9)).toEqual([null, null, null, null, null, null]);
  });

  test("loads ranks at the strict gameCreation boundary when a caller omits prospective fields", async () => {
    const value = input();
    delete value.samplingRegime;
    await persistArchivedMatch(value);
    const lookup = state.query.mock.calls.find(([sql]) => sql.includes("SELECT DISTINCT ON (p.puuid)"));
    expect(lookup?.[0]).toContain("s.captured_at < to_timestamp($3/1000.0)");
    expect(lookup?.[0]).toContain(`to_char(s.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    expect(lookup?.[1][2]).toBe(creation);
    expect(state.markVerified).toHaveBeenCalledOnce();
  });

  test("rebuild after rank polling fills null coverage and pre-match ranks", async () => {
    const initial = input();
    initial.preMatchRanks = new Map();
    await persistArchivedMatch(initial);
    const firstMatch = state.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO lol_dps.matches"));
    expect(firstMatch?.[1].slice(13)).toEqual(["16.18", "apex_full_ladder", true, true, null, null, 4, 2]);
    expect(firstMatch?.[0]).toContain("lobby_rank_coverage=COALESCE(EXCLUDED.lobby_rank_coverage,lol_dps.matches.lobby_rank_coverage)");
    const firstParticipants = state.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO lol_dps.participants"));
    expect(firstParticipants[0]?.[0]).toContain("pre_match_tier=COALESCE(EXCLUDED.pre_match_tier,lol_dps.participants.pre_match_tier)");
    expect(firstParticipants[0]?.[0]).toContain("pre_match_captured_at=COALESCE(EXCLUDED.pre_match_captured_at,lol_dps.participants.pre_match_captured_at)");
    for (const participant of firstParticipants) expect(participant[1].slice(9)).toEqual([null, null, null, null, null, null]);

    vi.clearAllMocks();
    state.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const rebuild = input();
    rebuild.preMatchRanks = new Map([["player-0", rank("player-0", "2026-09-10T11:59:00Z")]]);
    await persistArchivedMatch(rebuild);
    const secondMatch = state.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO lol_dps.matches"));
    expect(secondMatch?.[1].slice(13)).toEqual(["16.18", "apex_full_ladder", true, true, 1, 60, 4, 2]);
    const secondParticipants = state.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO lol_dps.participants"));
    expect(secondParticipants[0]?.[1].slice(9)).toEqual(["MASTER", "I", 100, 10, 5, "2026-09-10T11:59:00Z"]);
    for (const participant of secondParticipants.slice(1)) expect(participant[1].slice(9)).toEqual([null, null, null, null, null, null]);
  });

  test("rebuild merges retained participant pre-match ranks so match coverage and staleness stay consistent", async () => {
    state.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM lol_dps.participants")) {
        return {
          rows: [
            rank("player-0", "2026-09-10T11:58:00Z"),
            rank("player-1", "2026-09-10T11:55:00Z"),
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const rebuild = input();
    // Rebuild finds only a fresher snapshot for player-0 while player-1 was pruned from snapshots.
    rebuild.preMatchRanks = new Map([["player-0", rank("player-0", "2026-09-10T11:59:00Z")]]);
    await persistArchivedMatch(rebuild);
    const matchCall = state.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO lol_dps.matches"));
    // Coverage must be 2 (player-0 refreshed + player-1 retained), and max staleness must be 300s (player-1 at 11:55:00Z).
    expect(matchCall?.[1].slice(13)).toEqual(["16.18", "apex_full_ladder", true, true, 2, 300, 4, 2]);
    const participants = state.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO lol_dps.participants"));
    expect(participants[0]?.[1].slice(9)).toEqual(["MASTER", "I", 100, 10, 5, "2026-09-10T11:59:00Z"]);
    expect(participants[1]?.[1].slice(9)).toEqual(["MASTER", "I", 100, 10, 5, "2026-09-10T11:55:00Z"]);
  });

  test.each([{ queueId: undefined }, { mapId: undefined }, { gameDuration: 180 }, { gameCreation: NaN }, { gameCreation: undefined }])("rejects unsafe metadata before any DB write %s", async (change) => {
    const value = input();
    Object.assign(value.match.info, change);
    await expect(persistArchivedMatch(value)).rejects.toThrow();
    expect(state.query).not.toHaveBeenCalled();
    expect(state.markVerified).not.toHaveBeenCalled();
  });
});
