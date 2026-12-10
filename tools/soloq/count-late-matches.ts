/**
 * Counts archived matches that reach minute 40, for the pre-registered v5 check
 * (docs/soloq/evaluation/registry.md). Reads match headers and timeline frame
 * timestamps only. It never loads or scores a model, and it prints no outcome.
 *
 * pnpm exec tsx tools/soloq/count-late-matches.ts --archive <dir with matches/> \
 *   --platform EUW1 --patch 16.24 --after 1796787705339 [--log <jsonl>] [--cache <json>]
 */
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constants as zlibConstants, gunzipSync } from 'node:zlib'

const LATE_MINUTE = 40
const FRAME_TOLERANCE_MS = 5_000
const MIN_DURATION_SECONDS = 300
const RANKED_SOLO_QUEUE = 420
const SUMMONERS_RIFT = 11

type Verdict = { kind: 'excluded'; reason: string } | { kind: 'eligible'; late: boolean }

interface RawInfo {
  platformId?: string
  gameVersion?: string
  queueId?: number
  mapId?: number
  gameCreation?: number
  gameDuration?: number
  endOfGameResult?: string
  gameEndedInEarlySurrender?: boolean
  participants?: { gameEndedInEarlySurrender?: boolean }[]
  teams?: { earlySurrender?: boolean }[]
}

interface Options { platform: string; patch: string; after: number }

export function classifyArchive(doc: unknown, options: Options): Verdict {
  const root = doc as { match?: { info?: RawInfo }; info?: RawInfo; timeline?: { info?: { frames?: { timestamp?: number }[] } } }
  const info = root.match?.info ?? root.info
  if (!info) return { kind: 'excluded', reason: 'malformed' }
  if (info.platformId !== options.platform) return { kind: 'excluded', reason: 'otherPlatform' }
  if (info.queueId !== RANKED_SOLO_QUEUE || (info.mapId !== undefined && info.mapId !== SUMMONERS_RIFT)) return { kind: 'excluded', reason: 'otherQueue' }
  const patch = String(info.gameVersion ?? '').split('.').slice(0, 2).join('.')
  if (patch !== options.patch) return { kind: 'excluded', reason: 'otherPatch' }
  if (typeof info.gameCreation !== 'number' || info.gameCreation <= options.after) return { kind: 'excluded', reason: 'beforeCutoff' }
  const earlySurrender = info.gameEndedInEarlySurrender === true
    || (info.participants ?? []).some((p) => p?.gameEndedInEarlySurrender === true)
    || (info.teams ?? []).some((t) => t?.earlySurrender === true)
  if (earlySurrender) return { kind: 'excluded', reason: 'earlySurrender' }
  if ((typeof info.endOfGameResult === 'string' && info.endOfGameResult !== 'GameComplete') || (info.gameDuration ?? 0) < MIN_DURATION_SECONDS) {
    return { kind: 'excluded', reason: 'remakeOrShort' }
  }
  const frames = root.timeline?.info?.frames
  if (!Array.isArray(frames) || frames.length < 2) return { kind: 'excluded', reason: 'noTimeline' }
  // The last frame is the game-end snapshot, which the dataset extractor drops.
  const late = frames.slice(0, -1).some(({ timestamp }) => {
    if (typeof timestamp !== 'number') return false
    const minute = Math.round(timestamp / 60_000)
    return minute >= LATE_MINUTE && Math.abs(timestamp - minute * 60_000) <= FRAME_TOLERANCE_MS
  })
  return { kind: 'eligible', late }
}

const HEADER_BYTES = 8_192

/**
 * Rules a file out from its first compressed bytes. `gameCreation` and `gameVersion` come before
 * the participants in Riot's match JSON, so a partial inflate reaches them without parsing the
 * timeline. Returns undefined when the file needs the full check.
 */
export function headerExclusion(bytes: Buffer, file: string, options: Options): Verdict | undefined {
  if (!file.startsWith(`${options.platform}_`)) return { kind: 'excluded', reason: 'otherPlatform' }
  let head: string
  try {
    head = gunzipSync(bytes.subarray(0, HEADER_BYTES), { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString('utf8')
  } catch {
    return undefined
  }
  const version = /"gameVersion":"(\d+)\.(\d+)\./.exec(head)
  const creation = /"gameCreation":(\d+)/.exec(head)
  if (!version || !creation) return undefined
  if (`${version[1]}.${version[2]}` !== options.patch) return { kind: 'excluded', reason: 'otherPatch' }
  if (Number(creation[1]) <= options.after) return { kind: 'excluded', reason: 'beforeCutoff' }
  return undefined
}

async function saveCache(path: string, key: string, verdicts: Record<string, Verdict>) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(`${path}.tmp`, JSON.stringify({ key, verdicts }))
  await rename(`${path}.tmp`, path)
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

async function main(args: string[]) {
  const archive = flag(args, '--archive')
  const platform = flag(args, '--platform')
  const patch = flag(args, '--patch')
  const after = Number(flag(args, '--after'))
  if (!archive || !platform || !patch || !Number.isFinite(after)) {
    throw new Error('Usage: tsx tools/soloq/count-late-matches.ts --archive <dir> --platform EUW1 --patch 16.24 --after <gameCreation ms> [--log <jsonl>] [--cache <json>]')
  }
  const options = { platform, patch, after }
  const cachePath = flag(args, '--cache')
  const cacheKey = JSON.stringify(options)
  let cache: Record<string, Verdict> = {}
  if (cachePath) {
    try {
      const stored = JSON.parse(await readFile(cachePath, 'utf8')) as { key: string; verdicts: Record<string, Verdict> }
      if (stored.key === cacheKey) cache = stored.verdicts
    } catch { /* first run */ }
  }
  const dir = join(archive, 'matches')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json.gz')).sort()
  let sinceSave = 0
  for (const file of files) {
    if (cache[file]) continue
    try {
      const bytes = await readFile(join(dir, file))
      const skip = headerExclusion(bytes, file, options)
      cache[file] = skip ?? classifyArchive(JSON.parse(gunzipSync(bytes).toString('utf8')), options)
    } catch {
      cache[file] = { kind: 'excluded', reason: 'malformed' }
    }
    if (cachePath && ++sinceSave >= 5_000) {
      await saveCache(cachePath, cacheKey, cache)
      sinceSave = 0
    }
  }
  const verdicts = files.map((file) => cache[file])
  const eligible = verdicts.filter((v) => v.kind === 'eligible')
  const row = {
    countedAt: new Date().toISOString(),
    ...options,
    filesScanned: files.length,
    eligibleMatches: eligible.length,
    lateMatches: eligible.filter((v) => v.kind === 'eligible' && v.late).length,
    trigger: 700,
    fallbackFloor: 440,
  }
  if (cachePath) await saveCache(cachePath, cacheKey, cache)
  const logPath = flag(args, '--log')
  if (logPath) {
    await mkdir(dirname(logPath), { recursive: true })
    await appendFile(logPath, `${JSON.stringify(row)}\n`)
  }
  console.log(JSON.stringify(row))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
