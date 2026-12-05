import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({
  query: vi.fn(), release: vi.fn(), end: vi.fn(), fetch: vi.fn(),
  createIntent: vi.fn(), markAttempt: vi.fn(), markFailed: vi.fn(), markVerified: vi.fn(),
  upload: vi.fn(), events: [] as string[], bytes: 100, used: 0, locked: true,
  previous: [] as Record<string, unknown>[], watermarks: [{ watermark: "1788912000" }] as { watermark: string | null }[],
}));
vi.mock("../../scripts/dps/db/client.ts", () => ({
  hasDatabase: () => true,
  database: () => ({ query: state.query, end: state.end, connect: async () => ({ query: state.query, release: state.release }) }),
  transaction: async (fn: (client: { query: typeof state.query }) => Promise<unknown>) => fn({ query: state.query }),
}));
vi.mock("../../scripts/dps/storage/manifest.ts", () => ({
  createPendingArchiveIntent: state.createIntent, markArchiveUploadAttempt: state.markAttempt,
  markArchiveFailed: state.markFailed, markArchiveVerified: state.markVerified,
}));
vi.mock("../../scripts/dps/storage/archive.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../scripts/dps/storage/archive.ts")>();
  return { ...actual, archiveEnabled: () => true, putVerifiedRankPollArchive: state.upload };
});

const argv = [...process.argv];
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.events = [];
  state.bytes = 100;
  state.used = 0;
  state.locked = true;
  state.previous = [];
  state.watermarks = [{ watermark: "1788912000" }];
  process.argv = ["node", "poll-ranks.ts"];
  vi.stubEnv("RIOT_API_KEY", "test");
  vi.stubEnv("GLOBAL_REQUEST_RESERVE", "0");
  vi.stubGlobal("fetch", state.fetch);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  state.query.mockImplementation(async (sql: string) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: state.locked }] };
    if (sql.includes("AS used")) return { rows: [{ used: String(state.used) }] };
    if (sql.includes("pg_total_relation_size")) return { rows: [{ bytes: String(state.bytes) }] };
    if (sql.includes("INSERT INTO lol_dps.players")) state.events.push("player");
    if (sql.includes("SELECT player_id FROM lol_dps.players")) return { rows: [{ player_id: 1 }] };
    if (sql.includes("ORDER BY captured_at DESC")) return { rows: state.previous };
    if (sql.includes("INSERT INTO lol_dps.player_rank_snapshots")) state.events.push("snapshot");
    if (sql.includes("AS watermark")) return { rows: state.watermarks };
    return { rows: [], rowCount: 1 };
  });
  state.fetch.mockImplementation(async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ queue: "RANKED_SOLO_5x5", entries: [{ puuid: "player", rank: "I", leaguePoints: 100, wins: 10, losses: 5 }] }),
  }));
  state.createIntent.mockResolvedValue({ archive_object_id: "intent" });
  state.upload.mockImplementation(async (archive) => {
    state.events.push("archive-verified");
    return { key: "rank-poll-key", sha256: archive.sha256, compressedBytes: archive.compressedBytes, uncompressedBytes: archive.uncompressedBytes };
  });
});
afterEach(() => {
  process.argv = [...argv];
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
});

const run = () => import("../../scripts/dps/poll-ranks.ts");

describe("Apex poller with isolated services", () => {
  test("archives all three responses before inserting changed ranks and retains prune predecessors", async () => {
    await run();
    expect(state.fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://euw1.api.riotgames.com/lol/league/v4/challengerleagues/by-queue/RANKED_SOLO_5x5",
      "https://euw1.api.riotgames.com/lol/league/v4/grandmasterleagues/by-queue/RANKED_SOLO_5x5",
      "https://euw1.api.riotgames.com/lol/league/v4/masterleagues/by-queue/RANKED_SOLO_5x5",
    ]);
    expect(state.upload.mock.calls[0]![0].source.pages).toHaveLength(3);
    expect(state.events).toEqual(["archive-verified", "player", "snapshot"]);
    const requestWrites = state.query.mock.calls.filter(([sql]) => sql.includes("SET request_count=$2"));
    expect(requestWrites.map(([, values]) => values[1])).toEqual([1, 2, 3]);
    const prune = state.query.mock.calls.find(([sql]) => sql.includes("DELETE FROM lol_dps.player_rank_snapshots"));
    expect(prune?.[0]).toContain("newer.captured_at > old.captured_at AND newer.captured_at < $1");
    expect(prune?.[1]).toEqual(["2026-09-02T00:00:00.000Z"]);
    expect(state.markVerified).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledOnce();
    expect(state.end).toHaveBeenCalledOnce();
  });

  test("skips unchanged snapshots and disables prune without a crawler watermark", async () => {
    state.previous = [{ puuid: "player", queueType: "RANKED_SOLO_5x5", tier: "MASTER", division: "I", lp: 100, wins: 10, losses: 5, capturedAt: "2026-01-01T00:00:00Z" }];
    state.watermarks = [{ watermark: null }];
    await run();
    expect(state.events).toEqual(["archive-verified", "player"]);
    expect(state.query.mock.calls.some(([sql]) => sql.includes("DELETE FROM"))).toBe(false);
  });

  test("shares the global budget and stops before a third request when only two remain", async () => {
    state.used = 4998;
    await expect(run()).rejects.toThrow("ceiling");
    expect(state.fetch).toHaveBeenCalledTimes(2);
    expect(state.upload).not.toHaveBeenCalled();
    expect(state.query.mock.calls.find(([sql]) => sql.includes("AS used"))?.[0]).toContain("lol_dps.ingestion_runs");
    expect(state.query.mock.calls.find(([sql]) => sql.includes("AS used"))?.[0]).toContain("lol_dps.rank_poll_runs");
    expect(state.events).toEqual([]);
    expect(state.release).toHaveBeenCalledOnce();
  });

  test("fails closed before any write or HTTP request at the Postgres size ceiling", async () => {
    state.bytes = 1024 ** 3;
    await expect(run()).rejects.toThrow("size ceiling");
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.query.mock.calls.some(([sql]) => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
    expect(state.release).toHaveBeenCalledOnce();
  });

  test("archive failure prevents player and snapshot publication", async () => {
    state.upload.mockRejectedValue(new Error("bucket unavailable"));
    await expect(run()).rejects.toThrow("bucket unavailable");
    expect(state.markFailed).toHaveBeenCalledOnce();
    expect(state.events).toEqual([]);
    expect(state.markVerified).not.toHaveBeenCalled();
  });

  test("does not send an HTTP request when its budget reservation fails", async () => {
    const query = state.query.getMockImplementation()!;
    state.query.mockImplementation(async (sql: string, ...args: unknown[]) => {
      if (sql.includes("SET request_count=$2")) throw new Error("request ledger unavailable");
      return query(sql, ...args);
    });
    await expect(run()).rejects.toThrow("request ledger unavailable");
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.release).toHaveBeenCalledOnce();
  });

  test("a held budget lock prevents requests", async () => {
    state.locked = false;
    await expect(run()).rejects.toThrow("owns the Riot request budget");
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.release).toHaveBeenCalledWith(true);
  });
});
