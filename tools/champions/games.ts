/**
 * Compact local copy of archived games, one NDJSON file per platform. Archives are immutable, so
 * each game is read once and later builds only read new files. The copy keeps the fields that
 * normalizeArchiveMatch reads, with every account ID replaced by its opaque player key, and adds each
 * player's gold and XP at 14 minutes from the timeline.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import type { RawMatch } from './convert-archive.ts'
import { loadOrCreatePlayerKeySecret, loadSamplingFrame, playerKeyHasher, type SamplingFrame } from './sampling-frame.ts'

/** `dir` holds the collector's state, samples and staged matches. `remote` is where it offloads them, as host:/path. */
export interface Archive { dir: string; remote?: string }
/** `at14` holds each participant's total gold and XP at 14 minutes. Games that ended earlier leave it out. */
export interface StoredGame { id: string; design: SamplingFrame['design']; match: RawMatch | null; at14?: Record<string, [gold: number, xp: number]> }

const VERSION = 2
const BATCH = 2000
const READERS = 4
const isMatchFile = (name: string) => /^[^.].*\.json(\.gz)?$/.test(name)
const idOf = (name: string) => basename(name).replace(/\.json(\.gz)?$/, '')
const LANE_MS = 14 * 60_000
const run = promisify(execFile)
const unzip = promisify(gunzip)
const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']

function compact(raw: unknown, playerKey: (id: string) => string): RawMatch | null {
  const { metadata, info } = (raw ?? {}) as RawMatch
  if (!info || typeof info !== 'object') return null
  const { gameVersion, queueId, mapId, platformId, gameCreation, gameStartTimestamp, gameEndTimestamp, gameDuration,
    endOfGameResult, gameEndedInEarlySurrender, teams, participants } = info
  return {
    metadata: { matchId: metadata?.matchId },
    info: {
      gameVersion, queueId, mapId, platformId, gameCreation, gameStartTimestamp, gameEndTimestamp, gameDuration,
      endOfGameResult, gameEndedInEarlySurrender,
      ...(Array.isArray(teams) && { teams: teams.map(team => ({
        earlySurrender: team?.earlySurrender,
        ...(Array.isArray(team?.bans) && { bans: team.bans.map(ban => ({ championId: ban?.championId })) }),
      })) }),
      ...(Array.isArray(participants) && { participants: participants.map(p => p && ({
        participantId: p.participantId, teamId: p.teamId, championId: p.championId, championName: p.championName,
        teamPosition: p.teamPosition, win: p.win,
        puuid: typeof p.puuid === 'string' && p.puuid.trim() ? playerKey(p.puuid.trim()) : undefined,
        gameEndedInEarlySurrender: p.gameEndedInEarlySurrender, gameEndedInSurrender: p.gameEndedInSurrender,
        physicalDamageDealtToChampions: p.physicalDamageDealtToChampions,
        magicDamageDealtToChampions: p.magicDamageDealtToChampions,
        trueDamageDealtToChampions: p.trueDamageDealtToChampions,
      })) }),
    },
  }
}

interface Timeline { info?: { frames?: Array<{ timestamp?: unknown; participantFrames?: Record<string, { totalGold?: unknown; xp?: unknown }> }> } }

/** Every player's gold and XP in the minute frame at 14:00, or undefined unless all ten are there. */
export function goldAndXpAt14(timeline: unknown): StoredGame['at14'] {
  const frame = (timeline as Timeline | null)?.info?.frames?.find(({ timestamp }) => typeof timestamp === 'number' && Math.abs(timestamp - LANE_MS) < 30_000)
  const players = Object.entries(frame?.participantFrames ?? {})
  if (players.length !== 10 || !players.every(([, p]) => Number.isFinite(p.totalGold) && Number.isFinite(p.xp))) return undefined
  return Object.fromEntries(players.map(([id, p]) => [id, [p.totalGold as number, p.xp as number]]))
}

/** Archived files hold `{ match, timeline }`, or the bare match in older ones. */
async function readArchiveFile(file: string): Promise<{ match: unknown; timeline?: unknown }> {
  const bytes = await readFile(file)
  const parsed = JSON.parse((file.endsWith('.gz') ? await unzip(bytes) : bytes).toString('utf8'))
  return parsed && typeof parsed === 'object' && ('match' in parsed || 'schemaVersion' in parsed) ? parsed : { match: parsed }
}

/** Drops a last line that an interrupted run left incomplete. */
async function dropPartialLine(path: string) {
  const file = await open(path, 'r+')
  try {
    let end = (await file.stat()).size
    const chunk = Buffer.alloc(64 * 1024)
    while (end > 0) {
      const from = Math.max(0, end - chunk.length)
      const { bytesRead } = await file.read(chunk, 0, end - from, from)
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(10)
      if (newline >= 0) return await file.truncate(from + newline + 1)
      end = from
    }
    await file.truncate(0)
  } finally {
    await file.close()
  }
}

async function* lines(path: string) {
  yield* createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })
}

export async function* readGames(path: string): AsyncGenerator<StoredGame> {
  let header = true
  for await (const line of lines(path)) {
    if (!header) yield JSON.parse(line) as StoredGame
    header = false
  }
}

async function storedIds(path: string, header: string) {
  const ids = new Set<string>()
  try {
    await dropPartialLine(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(path, header + '\n', { mode: 0o600 })
    return ids
  }
  let first = true
  for await (const line of lines(path)) {
    if (first && line !== header) throw new Error(`${path} was written by another version or player key secret. Use a new cache directory.`)
    if (!first) ids.add(/^\{"id":"([^"]+)"/.exec(line)![1]!)
    first = false
  }
  if (first) await writeFile(path, header + '\n', { mode: 0o600 })
  return ids
}

/** Reads one batch. Files the collector moved away since the listing are left for the remote pass or the next run. */
async function readBatch(files: string[], design: StoredGame['design'], playerKey: (id: string) => string) {
  const rows: string[] = []
  let unreadable = 0
  for (let i = 0; i < files.length; i += READERS) {
    await Promise.all(files.slice(i, i + READERS).map(async file => {
      try {
        const { match, timeline } = await readArchiveFile(file)
        const at14 = goldAndXpAt14(timeline)
        const game: StoredGame = { id: idOf(file), design, match: compact(match, playerKey), ...(at14 && { at14 }) }
        rows.push(JSON.stringify(game) + '\n')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable++
      }
    }))
  }
  return { rows, unreadable }
}

/** Adds games that are not in the platform's copy yet. Unreadable files are counted and tried again on the next run. */
export async function updateGames(options: { platform: string; archives: Archive[]; cacheDir: string; playerKeySecretPath: string }) {
  const { platform, archives, cacheDir, playerKeySecretPath } = options
  const secret = await loadOrCreatePlayerKeySecret(playerKeySecretPath)
  const playerKey = playerKeyHasher(secret)
  await mkdir(cacheDir, { recursive: true })
  const path = join(cacheDir, `${platform}.ndjson`)
  const header = JSON.stringify({ version: VERSION, playerKeys: createHash('sha256').update(secret).digest('hex').slice(0, 12) })
  const known = await storedIds(path, header)
  let added = 0
  let unreadable = 0

  const add = async (names: string[], design: StoredGame['design'], fetch: (batch: string[]) => Promise<{ dir: string; done?: () => Promise<void> }>) => {
    const missing = names.filter(name => isMatchFile(name) && !known.has(idOf(name))).sort(compareCodeUnits)
    for (let i = 0; i < missing.length; i += BATCH) {
      const batch = missing.slice(i, i + BATCH)
      const { dir, done } = await fetch(batch)
      try {
        const read = await readBatch(batch.map(name => join(dir, name)), design, playerKey)
        await appendFile(path, read.rows.join(''))
        for (const row of read.rows) known.add(/^\{"id":"([^"]+)"/.exec(row)![1]!)
        added += read.rows.length
        unreadable += read.unreadable
      } finally {
        await done?.()
      }
      console.log(`${platform}: ${i + batch.length} of ${missing.length} new files read`)
    }
  }

  for (const { dir, remote } of archives) {
    const { design } = (await loadSamplingFrame(resolve(dir), platform)).frame
    const matches = join(resolve(dir), 'matches')
    await add(await readdir(matches), design, async () => ({ dir: matches }))
    if (!remote) continue
    const [host, root] = [remote.slice(0, remote.indexOf(':')), remote.slice(remote.indexOf(':') + 1)]
    if (!/^[\w.-]+$/.test(host) || !/^\/[\w./-]+$/.test(root)) throw new Error(`Invalid remote archive ${remote}`)
    const { stdout } = await run('ssh', [...ssh, host, `ls -f ${root}/matches`], { maxBuffer: 256 * 1024 * 1024 })
    await add(stdout.split('\n'), design, async batch => {
      const scratch = await mkdtemp(join(tmpdir(), 'champion-games-'))
      const done = () => rm(scratch, { recursive: true, force: true })
      try {
        await writeFile(join(scratch, 'files'), batch.join('\n') + '\n')
        await run('rsync', ['-rt', '--whole-file', `--files-from=${join(scratch, 'files')}`, '-e', ['ssh', ...ssh].join(' '), `${host}:${root}/matches/`, scratch])
      } catch (error) {
        await done()
        throw error
      }
      return { dir: scratch, done }
    })
  }
  return { path, added, unreadable, total: known.size }
}
