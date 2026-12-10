/**
 * Checks the respawn timer in live-state.ts against the timeline. While a champion is dead its
 * frame position stays exactly on the spot where it died; after respawn it is in the fountain or
 * has moved. So for every death and every minute frame within two minutes after it, "the frame
 * position equals the death position" is an observed dead flag to compare with the model's.
 *
 * pnpm exec tsx tools/analytics/validate-respawn-model.ts --archives <matches dir> [--every 10] [--out report.json]
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { buildLiveTimeline, type LiveEvent } from "./live-state.ts";

const WINDOW_MS = 120_000;
const NEAR_BOUNDARY_MS = 4_000;
const MINUTE_EDGES = [15, 25, 30, 35, 40, 45] as const;

interface KillEvent extends LiveEvent {
  position?: { x: number; y: number };
}

interface Frame {
  timestamp: number;
  participantFrames: Record<string, { position?: { x: number; y: number } }>;
  events?: KillEvent[];
}

interface Archive {
  match: { info: { participants: Array<{ participantId: number; teamId: number }> } };
  timeline: { info: { frames: Frame[] } };
}

interface Tally {
  observations: number;
  agree: number;
  /** Checks where the model says the champion is still dead; most checks are easy "alive" calls long after a death. */
  predictedDead: number;
  nearBoundary: number;
  nearBoundaryAgree: number;
  predictedDeadObservedAlive: number;
  predictedAliveObservedDead: number;
}

export interface RespawnValidation {
  matches: number;
  deaths: number;
  overall: Tally;
  /** Share of checks the model calls dead where the champion has already left its death spot. */
  predictedDeadError: number;
  byMinuteOfDeath: Array<{ bucket: string } & Tally>;
  /** Observed dead share by (frame time - predicted respawn), in 1-second bins from -6 s to +6 s. */
  aroundRespawn: Array<{ fromSeconds: number; observations: number; observedDeadShare: number }>;
}

export async function validateArchives(archives: Iterable<Archive> | AsyncIterable<Archive>): Promise<RespawnValidation> {
  const empty = (): Tally => ({ observations: 0, agree: 0, predictedDead: 0, nearBoundary: 0, nearBoundaryAgree: 0, predictedDeadObservedAlive: 0, predictedAliveObservedDead: 0 });
  const overall = empty();
  const buckets = [...MINUTE_EDGES, Infinity].map(() => empty());
  const around = Array.from({ length: 12 }, () => ({ observations: 0, dead: 0 }));
  let deaths = 0;
  let matches = 0;
  for await (const archive of archives) {
    matches += 1;
    const teamByParticipant = new Map(archive.match.info.participants.map((row) => [row.participantId, row.teamId]));
    const frames = [...archive.timeline.info.frames].sort((left, right) => left.timestamp - right.timestamp);
    const events = frames.flatMap((frame) => frame.events ?? []).sort((left, right) => left.timestamp - right.timestamp);
    const timeline = buildLiveTimeline(events, teamByParticipant);
    const kills = events.filter((event) => event.type === "CHAMPION_KILL" && event.victimId && event.position);
    for (const death of timeline.deaths) {
      const kill = kills.find((event) => event.victimId === death.participantId && event.timestamp === death.at);
      if (!kill?.position) continue;
      deaths += 1;
      const bucket = buckets[MINUTE_EDGES.findIndex((edge) => death.at / 60_000 < edge) === -1
        ? MINUTE_EDGES.length
        : MINUTE_EDGES.findIndex((edge) => death.at / 60_000 < edge)]!;
      // The last frame is the game-end snapshot; minute frames are every frame before it.
      for (const frame of frames.slice(0, -1)) {
        if (frame.timestamp <= death.at || frame.timestamp > death.at + WINDOW_MS) continue;
        const position = frame.participantFrames[String(death.participantId)]?.position;
        if (!position) continue;
        const observedDead = Math.hypot(position.x - kill.position.x, position.y - kill.position.y) < 1;
        const predictedDead = frame.timestamp < death.until;
        const offset = frame.timestamp - death.until;
        for (const tally of [overall, bucket]) {
          tally.observations += 1;
          if (predictedDead) tally.predictedDead += 1;
          if (observedDead === predictedDead) tally.agree += 1;
          else if (predictedDead) tally.predictedDeadObservedAlive += 1;
          else tally.predictedAliveObservedDead += 1;
          if (Math.abs(offset) < NEAR_BOUNDARY_MS) {
            tally.nearBoundary += 1;
            if (observedDead === predictedDead) tally.nearBoundaryAgree += 1;
          }
        }
        const bin = Math.floor(offset / 1000) + 6;
        if (bin >= 0 && bin < around.length) {
          around[bin]!.observations += 1;
          if (observedDead) around[bin]!.dead += 1;
        }
      }
    }
  }
  const labels = MINUTE_EDGES.map((edge, index) => `${index === 0 ? 0 : MINUTE_EDGES[index - 1]}-${edge}`);
  labels.push(`${MINUTE_EDGES.at(-1)}+`);
  return {
    matches,
    deaths,
    overall,
    predictedDeadError: overall.predictedDead ? overall.predictedDeadObservedAlive / overall.predictedDead : 0,
    byMinuteOfDeath: buckets.map((tally, index) => ({ bucket: labels[index]!, ...tally })),
    aroundRespawn: around.map((row, index) => ({
      fromSeconds: index - 6,
      observations: row.observations,
      observedDeadShare: row.observations ? row.dead / row.observations : 0,
    })),
  };
}

async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { archives: { type: "string" }, every: { type: "string", default: "10" }, out: { type: "string" } },
    strict: true,
  });
  if (!values.archives) throw new Error("Usage: validate-respawn-model.ts --archives <matches dir> [--every 10] [--out report.json]");
  const every = Math.max(1, Number(values.every));
  const names = (await readdir(values.archives)).filter((name) => name.endsWith(".json") || name.endsWith(".json.gz")).sort();
  const root = values.archives;
  async function* sampled(): AsyncGenerator<Archive> {
    for (const name of names.filter((_, index) => index % every === 0)) {
      const bytes = await readFile(join(root, name));
      const parsed = JSON.parse((name.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8")) as Partial<Archive> & { source?: Archive };
      const archive = parsed.match && parsed.timeline ? (parsed as Archive) : parsed.source;
      if (archive?.timeline?.info?.frames) yield archive;
    }
  }
  const report = await validateArchives(sampled());
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) await writeFile(values.out, text);
  console.log(text);
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  main(process.argv.slice(2).filter((token) => token !== "--")).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
