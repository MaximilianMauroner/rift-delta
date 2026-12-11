import { database } from "../db/client.ts";

export const GLOBAL_RIOT_REQUEST_CEILING = 5000;

export async function acquireRiotBudget(configuredMaxRequests: number, reserve: number) {
  if (![configuredMaxRequests, reserve].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Riot request budgets must be non-negative integers");
  }
  const client = await database().connect();
  try {
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(707420, 1) AS locked",
    );
    if (!lock.rows[0]?.locked) throw new Error("Another crawler or rank poll owns the Riot request budget");
    const history = await client.query<{ used: string }>(
      `SELECT (
        (SELECT COALESCE(SUM(CASE WHEN cursor->>'requestCount' ~ '^[0-9]+$'
          THEN (cursor->>'requestCount')::bigint ELSE 0 END),0) FROM lol_dps.ingestion_runs)
        + (SELECT COALESCE(SUM(request_count),0) FROM lol_dps.rank_poll_runs)
       )::text AS used`,
    );
    const maxRequests = Math.min(configuredMaxRequests,
      Math.max(0, GLOBAL_RIOT_REQUEST_CEILING - Number(history.rows[0]?.used ?? 0) - reserve));
    if (!maxRequests) throw new Error("The global Riot request ceiling is exhausted");
    let requestCount = 0;
    return {
      maxRequests,
      recordRequest: async (kind: "ingestion" | "rank-poll", runId: string) => {
        if (requestCount >= maxRequests) throw new Error(`Riot request ceiling reached (${maxRequests}).`);
        requestCount += 1;
        if (kind === "ingestion") {
          await client.query(
            `UPDATE lol_dps.ingestion_runs SET cursor=cursor || $2::jsonb WHERE run_id=$1`,
            [runId, JSON.stringify({ requestCount })],
          );
        } else {
          await client.query("UPDATE lol_dps.rank_poll_runs SET request_count=$2 WHERE poll_run_id=$1", [runId, requestCount]);
        }
        return requestCount;
      },
      release: async () => {
        try {
          await client.query("SELECT pg_advisory_unlock(707420, 1)");
          client.release();
        } catch (error) {
          client.release(true);
          throw error;
        }
      },
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

export async function checkPostgresSize(ceiling: number, additionalBytes = 0): Promise<void> {
  const result = await database().query<{ bytes: string }>(
    `SELECT COALESCE(SUM(pg_total_relation_size(c.oid)),0)::text AS bytes
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','m')`,
  );
  if (Number(result.rows[0]?.bytes ?? 0) + additionalBytes > ceiling) {
    throw new Error("Postgres total relation size ceiling reached");
  }
}
