import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import { createGunzip } from 'node:zlib'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import type { ChampionMatch, DurationWindow, Participant, Role, Scope } from '../../src/domains/champions/types.ts'
import type { PublishedWeighting } from '../../src/domains/champions/published.ts'
import {
  entryFromRawMatchName,
  loadStaticChampionCatalog,
  serializeCatalog,
  type ChampionCatalogEntry,
} from './catalog.ts'
import {
  countSample,
  emptySamplingMix,
  findSamplesDir,
  formatSamplingMix,
  parseExcludedRegimes,
  readSampleLabels,
  sortedSamplingMix,
  type SamplingMix,
} from '../collect/sample-labels.ts'
import {
  defaultCaveat,
  loadOrCreatePlayerKeySecret,
  loadSamplingFrame,
  playerKeyHasher,
  type SamplingFrame,
} from './sampling-frame.ts'

export type ExclusionReason =
  | 'wrongPlatform'
  | 'wrongPatch'
  | 'wrongQueue'
  | 'earlySurrender'
  | 'remakeOrShort'
  | 'invalidTimestamps'
  | 'duplicate'
  | 'malformed'
  | 'excludedRegime'

export interface ArchiveConversionStats {
  filesScanned: number
  matchesKept: number
  roleConflictsCleared: number
  excluded: Record<ExclusionReason, number>
  /** Regime and tier mix of kept matches from the collector's sample labels; "unknown" when unlabelled. */
  sampling: SamplingMix & { excludedRegimes: string[] }
  /** Kept games that ended early or by surrender; early surrenders (remakes) are already excluded. */
  shortGames: {
    under15Minutes: number
    surrendered: number
    surrenderedUnder15Minutes: number
  }
}

export const SHORT_GAME_SECONDS = 900

export interface NormalizedStreamMeta {
  kind: 'meta'
  version: 1
  source: {
    kind: 'riot'
    id: string
    collectedAt: string
    selectionDescription: string
  }
  scope: Scope
  window: { start: string; end: string }
  analysis: {
    minCellGames: number
    concentrationThreshold: number
    durationWindows: DurationWindow[]
  }
  caveat: string
  samplingFrame: SamplingFrame
  weighting?: PublishedWeighting
  champions: Record<string, ChampionCatalogEntry>
  archiveStats: ArchiveConversionStats
}

export interface NormalizedStreamHeaderLine {
  kind: 'header'
  version: 1
  scope: Scope
  analysis: {
    minCellGames: number
    concentrationThreshold: number
    durationWindows: DurationWindow[]
  }
}

export interface NormalizedStreamMatchLine {
  kind: 'match'
  match: ChampionMatch
}

export const DEFAULT_DURATION_WINDOWS: DurationWindow[] = [
  { label: '<20m', minSeconds: 0, maxSeconds: 1200 },
  { label: '20-25m', minSeconds: 1200, maxSeconds: 1500 },
  { label: '25-30m', minSeconds: 1500, maxSeconds: 1800 },
  { label: '30-35m', minSeconds: 1800, maxSeconds: 2100 },
  { label: '35m+', minSeconds: 2100, maxSeconds: null },
]

const KNOWN_ROLES = new Set<Role>(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'])

/** Gitignored (under /data/**). Holds the local secret behind opaque player keys. */
export const DEFAULT_PLAYER_KEY_SECRET = 'data/secrets/champions-player-key'

export interface ConvertArchiveOptions {
  archiveDir: string
  /** Games already read by games.ts, whose account IDs are player keys. Replaces the scan of `archiveDir`. */
  selection?: {
    games: number
    matches: AsyncIterable<unknown>
    patches: string[]
    window?: NormalizedStreamMeta['window']
    samplingFrame: Omit<SamplingFrame, 'rankCheck'>
  }
  outputPath: string
  /** When false, skips writing the normalized file (use with `onMatch` for in-memory publishing). */
  writeOutput?: boolean
  /** Called for each kept match during conversion. */
  onMatch?: (match: ChampionMatch) => void
  platform: string
  patch: string
  queueId?: number
  minDurationSeconds?: number
  minCellGames?: number
  concentrationThreshold?: number
  rankSnapshotLabel?: string
  caveat?: string
  sourceId?: string
  collectedAt?: string
  format?: 'ndjson' | 'json'
  concurrency?: number
  durationWindows?: DurationWindow[]
  /** Optional per-match positive weights (e.g. ladder-population post-stratification). */
  weightsByMatchId?: ReadonlyMap<string, number>
  /** Metadata describing the weighting applied to matches (or explicit unweighted status). */
  weighting?: PublishedWeighting
  /** Collector `samples/` directory; defaults to one beside or inside the archive. */
  samplesDir?: string
  /** Drop matches in these sampling regimes, e.g. retrospective_stratified. */
  excludeRegimes?: readonly string[]
  /**
   * Gitignored file holding the local secret for opaque player keys (created when missing).
   * null drops player identity, and intervals then treat every game as a different player.
   */
  playerKeySecretPath: string | null
}

/**
 * Streams a `.json.gz` or `.json` match archive file and extracts ONLY the top-level `"match"`
 * JSON object without buffering or decompressing `"timeline"`.
 * Falls back cleanly if the file is a bare MatchV5 object (`{ metadata, info }`) without an envelope.
 */
export async function extractMatchFromArchiveFile(filePath: string): Promise<unknown> {
  const isGzip = filePath.endsWith('.gz')
  return new Promise((resolvePromise, rejectPromise) => {
    const fileStream = createReadStream(filePath, { highWaterMark: 32 * 1024 })
    const gunzip = isGzip ? createGunzip({ chunkSize: 32 * 1024 }) : null
    const input = gunzip ? fileStream.pipe(gunzip) : fileStream
    const decoder = new StringDecoder('utf8')

    // Tiny JSON lexical scanner over top-level object keys.
    // States at depth === 1:
    // 0 = before root '{'
    // 1 = expect key or '}'
    // 2 = reading key string
    // 3 = expect ':'
    // 4 = expect value
    // 5 = skipping/capturing nested value (depth >= 2) or string value at depth 1
    // 6 = skipping primitive value at depth 1
    // 7 = after value (expect ',' or '}')
    let state = 0
    let depth = 0
    let inString = false
    let escaped = false
    let currentKey = ''
    let capturingMatch = false
    let sawMatchKey = false
    let sawEnvelopeKey = false
    let matchNull = false
    const matchChunks: string[] = []
    const bareChunks: string[] = []
    let bareTooLarge = false
    let settled = false

    const finish = (value: unknown) => {
      if (settled) return
      settled = true
      fileStream.destroy()
      gunzip?.destroy()
      resolvePromise(value)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      fileStream.destroy()
      gunzip?.destroy()
      rejectPromise(error instanceof Error ? error : new Error(String(error)))
    }

    const processText = (chunk: string) => {
      if (settled || !chunk.length) return
      if (!sawEnvelopeKey && !bareTooLarge) {
        bareChunks.push(chunk)
        if (bareChunks.reduce((sum, s) => sum + s.length, 0) > 512 * 1024) {
          bareTooLarge = true
          bareChunks.length = 0
        }
      }

      let captureStart = capturingMatch ? 0 : -1

      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk.charCodeAt(i)

        if (state === 5) {
          if (inString) {
            if (escaped) {
              escaped = false
            } else if (ch === 92 /* \ */) {
              escaped = true
            } else if (ch === 34 /* " */) {
              inString = false
              if (depth === 1) {
                state = 7
              }
            }
            continue
          }
          if (ch === 34 /* " */) {
            inString = true
          } else if (ch === 123 /* { */ || ch === 91 /* [ */) {
            depth++
          } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
            depth--
            if (depth === 1) {
              if (capturingMatch) {
                if (captureStart >= 0) matchChunks.push(chunk.slice(captureStart, i + 1))
                capturingMatch = false
                try {
                  finish(JSON.parse(matchChunks.join('')))
                } catch (err) {
                  fail(err)
                }
                return
              }
              state = 7
            }
          }
          continue
        }

        if (state === 0) {
          if (ch === 123 /* { */) {
            depth = 1
            state = 1
          }
          continue
        }

        if (state === 1) {
          if (ch === 34 /* " */) {
            currentKey = ''
            escaped = false
            state = 2
          } else if (ch === 125 /* } */) {
            depth = 0
            state = 0
          }
          continue
        }

        if (state === 2) {
          if (escaped) {
            currentKey += String.fromCharCode(ch)
            escaped = false
          } else if (ch === 92 /* \ */) {
            escaped = true
          } else if (ch === 34 /* " */) {
            if (currentKey === 'match' || currentKey === 'timeline' || currentKey === 'schemaVersion') {
              sawEnvelopeKey = true
              bareChunks.length = 0
            }
            if (currentKey === 'match') sawMatchKey = true
            state = 3
          } else {
            currentKey += String.fromCharCode(ch)
          }
          continue
        }

        if (state === 3) {
          if (ch === 58 /* : */) state = 4
          continue
        }

        if (state === 4) {
          // skip whitespace
          if (ch === 32 || ch === 9 || ch === 10 || ch === 13) continue
          if (currentKey === 'match') {
            if (ch === 123 /* { */) {
              capturingMatch = true
              captureStart = i
              depth = 2
              inString = false
              escaped = false
              state = 5
            } else {
              matchNull = true
              finish(null)
              return
            }
          } else if (ch === 123 /* { */ || ch === 91 /* [ */) {
            depth = 2
            inString = false
            escaped = false
            state = 5
          } else if (ch === 34 /* " */) {
            inString = true
            escaped = false
            state = 5
          } else {
            state = 6
          }
          continue
        }

        if (state === 6) {
          if (ch === 44 /* , */) state = 1
          else if (ch === 125 /* } */) {
            depth = 0
            state = 0
          }
          continue
        }

        if (state === 7) {
          if (ch === 44 /* , */) state = 1
          else if (ch === 125 /* } */) {
            depth = 0
            state = 0
          }
        }
      }

      if (capturingMatch && captureStart >= 0) {
        matchChunks.push(chunk.slice(captureStart))
      }
    }

    input.on('data', (buf: Buffer | string) => {
      processText(typeof buf === 'string' ? buf : decoder.write(buf))
    })

    input.on('end', () => {
      if (settled) return
      const tail = decoder.end()
      if (tail) processText(tail)
      if (settled) return
      if (matchNull) {
        finish(null)
        return
      }
      if (!sawMatchKey && !sawEnvelopeKey && bareChunks.length > 0) {
        try {
          finish(JSON.parse(bareChunks.join('')))
        } catch (err) {
          fail(err)
        }
        return
      }
      finish(null)
    })

    const onError = (err: NodeJS.ErrnoException) => {
      if (settled) return
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return
      fail(err)
    }

    fileStream.on('error', onError)
    gunzip?.on('error', onError)
  })
}

export interface NormalizeMatchResult {
  status: 'kept'
  match: ChampionMatch
  champions: Array<{ id: number; rawName?: string }>
  roleConflictsCleared: number
  /** Provider account ids for in-memory checks only. Never written. */
  providerAccountIds: string[]
  endedInSurrender: boolean
}

export interface ExcludeMatchResult {
  status: 'excluded'
  reason: ExclusionReason
}

interface RawParticipant {
  participantId?: unknown
  teamId?: unknown
  championId?: unknown
  championName?: unknown
  teamPosition?: unknown
  win?: unknown
  puuid?: unknown
  gameEndedInEarlySurrender?: unknown
  gameEndedInSurrender?: unknown
  physicalDamageDealtToChampions?: unknown
  magicDamageDealtToChampions?: unknown
  trueDamageDealtToChampions?: unknown
}

export interface RawMatch {
  metadata?: { matchId?: unknown }
  info?: {
    gameVersion?: unknown
    queueId?: unknown
    mapId?: unknown
    platformId?: unknown
    gameCreation?: unknown
    gameStartTimestamp?: unknown
    gameEndTimestamp?: unknown
    gameDuration?: unknown
    endOfGameResult?: unknown
    gameEndedInEarlySurrender?: unknown
    teams?: Array<{ earlySurrender?: unknown; bans?: Array<{ championId?: unknown }> }>
    participants?: RawParticipant[]
  }
}

/** Distinct banned champion IDs of both teams, or undefined when either team lacks a ban list. Riot marks an empty ban as -1. */
function bannedChampions(teams: NonNullable<RawMatch['info']>['teams']): number[] | undefined {
  if (!Array.isArray(teams) || teams.length !== 2 || !teams.every(team => Array.isArray(team?.bans))) return undefined
  const ids = new Set<number>()
  for (const team of teams) {
    for (const ban of team.bans!) {
      const id = ban?.championId
      if (typeof id === 'number' && Number.isInteger(id) && id > 0) ids.add(id)
    }
  }
  return [...ids].sort((a, b) => a - b)
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

export function parsePatchMajorMinor(gameVersion: string): string | null {
  const match = /^(\d+)\.(\d+)\./.exec(gameVersion.trim())
  return match ? `${match[1]}.${match[2]}` : null
}

export function normalizeArchiveMatch(
  raw: unknown,
  options: {
    scope: Scope
    patches?: string[]
    minDurationSeconds: number
    seenMatchIds: Set<string>
    /** Maps a provider account id to an opaque key. Omit to drop player identity. */
    playerKey?: (providerAccountId: string) => string
  },
): NormalizeMatchResult | ExcludeMatchResult {
  if (!raw || typeof raw !== 'object') return { status: 'excluded', reason: 'malformed' }
  const rec = raw as RawMatch
  const matchId = typeof rec.metadata?.matchId === 'string' ? rec.metadata.matchId.trim() : ''
  const info = rec.info
  if (!matchId || !info || typeof info !== 'object') return { status: 'excluded', reason: 'malformed' }

  // Platform filter
  const expectedPrefix = `${options.scope.platform}_`
  if (!matchId.startsWith(expectedPrefix)) return { status: 'excluded', reason: 'wrongPlatform' }
  if (typeof info.platformId === 'string' && info.platformId.trim() && info.platformId.trim() !== options.scope.platform) {
    return { status: 'excluded', reason: 'wrongPlatform' }
  }

  // Patch filter
  if (typeof info.gameVersion !== 'string') return { status: 'excluded', reason: 'malformed' }
  const patch = parsePatchMajorMinor(info.gameVersion)
  if (!patch) return { status: 'excluded', reason: 'malformed' }
  if (!(options.patches ?? [options.scope.patch]).includes(patch)) return { status: 'excluded', reason: 'wrongPatch' }

  // Queue & map filter
  if (info.queueId !== options.scope.queueId) return { status: 'excluded', reason: 'wrongQueue' }
  if (typeof info.mapId === 'number' && info.mapId !== 11) return { status: 'excluded', reason: 'wrongQueue' }

  // Deduplication
  if (options.seenMatchIds.has(matchId)) return { status: 'excluded', reason: 'duplicate' }

  // Participants shape
  if (!Array.isArray(info.participants) || info.participants.length !== 10) {
    return { status: 'excluded', reason: 'malformed' }
  }

  // Early surrender / remake exclusion
  if (info.gameEndedInEarlySurrender === true) return { status: 'excluded', reason: 'earlySurrender' }
  if (info.participants.some(p => p?.gameEndedInEarlySurrender === true)) {
    return { status: 'excluded', reason: 'earlySurrender' }
  }
  if (Array.isArray(info.teams) && info.teams.some(t => t?.earlySurrender === true)) {
    return { status: 'excluded', reason: 'earlySurrender' }
  }
  if (typeof info.endOfGameResult === 'string' && info.endOfGameResult !== 'GameComplete') {
    return { status: 'excluded', reason: 'remakeOrShort' }
  }

  // Timestamps & duration checks
  const startMs = info.gameStartTimestamp
  const endMs = info.gameEndTimestamp
  const durationSeconds = info.gameDuration
  if (
    typeof startMs !== 'number' || !Number.isInteger(startMs) || startMs <= 0
    || typeof endMs !== 'number' || !Number.isInteger(endMs) || endMs <= startMs
    || typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0
  ) {
    return { status: 'excluded', reason: 'invalidTimestamps' }
  }
  if (durationSeconds < options.minDurationSeconds) {
    return { status: 'excluded', reason: 'remakeOrShort' }
  }
  if (Math.abs(endMs - startMs - durationSeconds * 1000) > 120_000) {
    return { status: 'excluded', reason: 'invalidTimestamps' }
  }

  // Validate and build participants. Direct identifiers never reach the record: the PUUID only
  // feeds the keyed player hash, and RiotIDs are dropped.
  const participantIds = new Set<string>()
  const championIds = new Set<number>()
  const winningTeams = new Set<100 | 200>()
  let team100Count = 0
  let team200Count = 0
  const participants: Participant[] = []
  const champions: Array<{ id: number; rawName?: string }> = []
  const providerAccountIds: string[] = []
  let endedInSurrender = false

  for (const p of info.participants) {
    if (!p || typeof p !== 'object') return { status: 'excluded', reason: 'malformed' }
    if (typeof p.participantId !== 'number' || !Number.isInteger(p.participantId) || p.participantId <= 0) {
      return { status: 'excluded', reason: 'malformed' }
    }
    if (p.teamId !== 100 && p.teamId !== 200) return { status: 'excluded', reason: 'malformed' }
    if (typeof p.championId !== 'number' || !Number.isInteger(p.championId) || p.championId <= 0) {
      return { status: 'excluded', reason: 'malformed' }
    }
    if (typeof p.win !== 'boolean') return { status: 'excluded', reason: 'malformed' }

    const pid = String(p.participantId)
    if (participantIds.has(pid) || championIds.has(p.championId)) {
      return { status: 'excluded', reason: 'malformed' }
    }
    participantIds.add(pid)
    championIds.add(p.championId)
    if (p.teamId === 100) team100Count++
    else team200Count++
    if (p.win) winningTeams.add(p.teamId)

    const rawPos = typeof p.teamPosition === 'string' ? p.teamPosition.trim().toUpperCase() : ''
    const role: Role | null = KNOWN_ROLES.has(rawPos as Role) ? (rawPos as Role) : null
    const accountId = typeof p.puuid === 'string' && p.puuid.trim() ? p.puuid.trim() : null
    if (accountId !== null) providerAccountIds.push(accountId)
    if (p.gameEndedInSurrender === true) endedInSurrender = true
    const hasDamage = isFiniteNonNegative(p.physicalDamageDealtToChampions)
      && isFiniteNonNegative(p.magicDamageDealtToChampions)
      && isFiniteNonNegative(p.trueDamageDealtToChampions)

    participants.push({
      participantId: pid,
      teamId: p.teamId,
      championId: p.championId,
      role,
      won: p.win,
      ...(accountId !== null && options.playerKey ? { playerKey: options.playerKey(accountId) } : {}),
      ...(hasDamage
        ? {
            finalDamage: {
              physical: p.physicalDamageDealtToChampions as number,
              magic: p.magicDamageDealtToChampions as number,
              true: p.trueDamageDealtToChampions as number,
            },
          }
        : {}),
    })
    champions.push({
      id: p.championId,
      rawName: typeof p.championName === 'string' ? p.championName : undefined,
    })
  }

  if (team100Count !== 5 || team200Count !== 5 || winningTeams.size !== 1) {
    return { status: 'excluded', reason: 'malformed' }
  }
  const winnerTeamId = [...winningTeams][0]!
  if (participants.some(p => p.won !== (p.teamId === winnerTeamId))) {
    return { status: 'excluded', reason: 'malformed' }
  }

  // Clear duplicate team roles (rare Riot role-detector conflicts) to null so cohort invariants hold
  let roleConflictsCleared = 0
  for (const teamId of [100, 200] as const) {
    const roleCounts = new Map<Role, number>()
    for (const p of participants) {
      if (p.teamId === teamId && p.role !== null) {
        roleCounts.set(p.role, (roleCounts.get(p.role) ?? 0) + 1)
      }
    }
    for (const p of participants) {
      if (p.teamId === teamId && p.role !== null && (roleCounts.get(p.role) ?? 0) > 1) {
        p.role = null
        roleConflictsCleared++
      }
    }
  }

  options.seenMatchIds.add(matchId)
  const bans = bannedChampions(info.teams)
  return {
    status: 'kept',
    match: {
      matchId,
      scope: options.scope,
      startedAt: new Date(startMs).toISOString(),
      durationSeconds,
      winnerTeamId,
      participants,
      ...(bans ? { bans } : {}),
    },
    champions,
    roleConflictsCleared,
    providerAccountIds,
    endedInSurrender,
  }
}

async function readArchiveCollectedAt(archiveDir: string): Promise<string | undefined> {
  try {
    const state = JSON.parse(await readFile(join(archiveDir, 'state.json'), 'utf8')) as { updatedAt?: unknown }
    if (typeof state.updatedAt === 'string' && Number.isFinite(Date.parse(state.updatedAt))) {
      return new Date(Date.parse(state.updatedAt)).toISOString()
    }
  } catch {
    // Archive without state.json is fine.
  }
  return undefined
}

/** Yields each file's match, or null when it cannot be read. */
async function* readMatches(files: string[], concurrency: number): AsyncGenerator<unknown> {
  for (let offset = 0; offset < files.length; offset += concurrency) {
    yield* await Promise.all(files.slice(offset, offset + concurrency).map(file => extractMatchFromArchiveFile(file).catch(() => null)))
  }
}

function writeLine(stream: ReturnType<typeof createWriteStream>, line: string): Promise<void> {
  if (stream.write(line)) return Promise.resolve()
  return new Promise((resolvePromise, rejectPromise) => {
    const onDrain = () => {
      stream.off('error', onError)
      resolvePromise()
    }
    const onError = (err: Error) => {
      stream.off('drain', onDrain)
      rejectPromise(err)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
  })
}

function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    stream.once('finish', resolvePromise)
    stream.once('error', rejectPromise)
    stream.end()
  })
}

export function buildSelectionDescription(params: {
  platform: string
  patch: string
  queueId: number
  minDurationSeconds: number
  samplingLabel: string
  caveat: string
  stats: ArchiveConversionStats
}): string {
  const { platform, patch, queueId, minDurationSeconds, samplingLabel, caveat, stats } = params
  const ex = stats.excluded
  const short = stats.shortGames
  const parts = [
    `${platform} queue ${queueId} patch ${patch}. Sampling frame: ${samplingLabel}.`,
    caveat,
    `Scanned ${stats.filesScanned} archive files; kept ${stats.matchesKept} matches.`,
    `Excluded: ${ex.earlySurrender} early surrenders, ${ex.remakeOrShort} remakes/short (<${minDurationSeconds}s or non-GameComplete), ${ex.wrongPatch} other patches, ${ex.wrongPlatform} other platforms, ${ex.wrongQueue} other queues, ${ex.duplicate} duplicates, ${ex.invalidTimestamps} invalid timestamps, ${ex.malformed} malformed${stats.sampling.excludedRegimes.length > 0 ? `, ${ex.excludedRegime} in excluded sampling regimes (${stats.sampling.excludedRegimes.join(', ')})` : ''}.`,
    `Kept sampling ${formatSamplingMix(stats.sampling)}.`,
    `Kept ${short.under15Minutes} games under 15 minutes (${short.surrenderedUnder15Minutes} of them surrenders) and ${short.surrendered} surrender games in total.`,
    ...(stats.roleConflictsCleared > 0 ? [`Cleared ${stats.roleConflictsCleared} duplicate team-role assignments to unknown role.`] : []),
  ]
  return parts.join(' ')
}

export async function convertArchiveToChampions(options: ConvertArchiveOptions): Promise<NormalizedStreamMeta> {
  const archiveDir = resolve(options.archiveDir)
  const outputPath = resolve(options.outputPath)
  const platform = options.platform.trim().toUpperCase()
  const patch = options.patch.trim()
  const queueId = options.queueId ?? 420
  const minDurationSeconds = options.minDurationSeconds ?? 300
  const minCellGames = options.minCellGames ?? 20
  const concentrationThreshold = options.concentrationThreshold ?? 0.8
  const format = options.format ?? (outputPath.endsWith('.json') ? 'json' : 'ndjson')
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 4))
  const durationWindows = options.durationWindows ?? DEFAULT_DURATION_WINDOWS
  const rankSnapshotLabel = options.rankSnapshotLabel?.trim() || undefined
  const { selection } = options
  const { frame, ladder } = selection ? { frame: selection.samplingFrame, ladder: null } : await loadSamplingFrame(archiveDir, platform)
  const caveat = options.caveat?.trim() || defaultCaveat(frame)
  const playerKey = options.playerKeySecretPath === null
    ? undefined
    : selection ? (key: string) => key : playerKeyHasher(await loadOrCreatePlayerKeySecret(options.playerKeySecretPath))
  const rankCheck = { gamesChecked: 0, participantsChecked: 0, participantsOnApexLadder: 0 }

  const scope: Scope = {
    patch,
    queueId,
    platform,
    population: 'solo-queue',
    ...(rankSnapshotLabel ? { rankSnapshotLabel } : {}),
  }

  const matchesDir = join(archiveDir, 'matches')
  let sourceDir = matchesDir
  try {
    const s = await stat(matchesDir)
    if (!s.isDirectory()) sourceDir = archiveDir
  } catch {
    sourceDir = archiveDir
  }

  const files = selection ? [] : (await readdir(sourceDir))
    .filter(name => name.endsWith('.json.gz') || name.endsWith('.json'))
    .sort(compareCodeUnits)
    .map(name => resolve(sourceDir, name))

  const catalog = await loadStaticChampionCatalog(archiveDir, patch)
  const sampleLabels = (await readSampleLabels(options.samplesDir ? resolve(options.samplesDir) : findSamplesDir(archiveDir))).labels
  const excludeRegimes = new Set(options.excludeRegimes ?? [])
  const keptMix = emptySamplingMix()
  const seenMatchIds = new Set<string>()
  const stats: ArchiveConversionStats = {
    filesScanned: selection?.games ?? files.length,
    matchesKept: 0,
    roleConflictsCleared: 0,
    excluded: {
      wrongPlatform: 0,
      wrongPatch: 0,
      wrongQueue: 0,
      earlySurrender: 0,
      remakeOrShort: 0,
      invalidTimestamps: 0,
      duplicate: 0,
      malformed: 0,
      excludedRegime: 0,
    },
    sampling: { regimes: {}, tiers: {}, excludedRegimes: [...excludeRegimes].sort() },
    shortGames: { under15Minutes: 0, surrendered: 0, surrenderedUnder15Minutes: 0 },
  }

  const writeOutput = options.writeOutput ?? true
  const tempPath = `${outputPath}.tmp-${process.pid}`
  const matchOutputPath = format === 'ndjson' ? tempPath : `${outputPath}.matches.tmp-${process.pid}`
  let writer: ReturnType<typeof createWriteStream> | null = null
  if (writeOutput) {
    await mkdir(dirname(outputPath), { recursive: true })
    writer = createWriteStream(matchOutputPath, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  }

  let minStartMs = Number.POSITIVE_INFINITY
  let maxStartMs = Number.NEGATIVE_INFINITY
  let maxEndMs = Number.NEGATIVE_INFINITY

  try {
    if (writer && format === 'ndjson') {
      const headerLine: NormalizedStreamHeaderLine = {
        kind: 'header',
        version: 1,
        scope,
        analysis: { minCellGames, concentrationThreshold, durationWindows },
      }
      await writeLine(writer, `${JSON.stringify(headerLine)}\n`)
    }
    for await (const raw of selection?.matches ?? readMatches(files, concurrency)) {
      const normalized = normalizeArchiveMatch(raw, { scope, patches: selection?.patches, minDurationSeconds, seenMatchIds, playerKey })
      if (normalized.status === 'excluded') {
        stats.excluded[normalized.reason]++
        continue
      }
      const label = sampleLabels.get(normalized.match.matchId)
      if (excludeRegimes.has(label?.regime ?? 'unknown')) {
        stats.excluded.excludedRegime++
        continue
      }
      countSample(keptMix, label)
      stats.matchesKept++
      stats.roleConflictsCleared += normalized.roleConflictsCleared
      const short = normalized.match.durationSeconds < SHORT_GAME_SECONDS
      if (short) stats.shortGames.under15Minutes++
      if (normalized.endedInSurrender) {
        stats.shortGames.surrendered++
        if (short) stats.shortGames.surrenderedUnder15Minutes++
      }

      const startMs = Date.parse(normalized.match.startedAt)
      if (ladder) {
        const checks = normalized.providerAccountIds.map(id => ladder.onLadderAt(id, startMs))
        if (checks.length > 0 && checks.every(c => c !== null)) {
          rankCheck.gamesChecked++
          rankCheck.participantsChecked += checks.length
          rankCheck.participantsOnApexLadder += checks.filter(Boolean).length
        }
      }
      const endMs = startMs + Math.ceil(normalized.match.durationSeconds * 1000)
      if (startMs < minStartMs) minStartMs = startMs
      if (startMs > maxStartMs) maxStartMs = startMs
      if (endMs > maxEndMs) maxEndMs = endMs

      for (const champ of normalized.champions) {
        if (!catalog.has(champ.id)) {
          catalog.set(champ.id, entryFromRawMatchName(champ.id, champ.rawName))
        }
      }

      if (options.weightsByMatchId) {
        const matchWeight = options.weightsByMatchId.get(normalized.match.matchId)
        // Analysis reads a missing weight as one, which would give this game full weight.
        if (matchWeight === undefined || !Number.isFinite(matchWeight) || matchWeight <= 0) {
          throw new Error(`Game ${normalized.match.matchId} has no positive weight`)
        }
        normalized.match.weight = matchWeight
      }
      options.onMatch?.(normalized.match)
      if (writer) {
        const line = format === 'ndjson'
          ? `${JSON.stringify({ kind: 'match', match: normalized.match })}\n`
          : `${JSON.stringify(normalized.match)}\n`
        await writeLine(writer, line)
      }
    }

    stats.sampling = { ...sortedSamplingMix(keptMix), excludedRegimes: stats.sampling.excludedRegimes }
    const archiveCollected = options.collectedAt ?? (await readArchiveCollectedAt(archiveDir))
    const fallbackNow = Date.now()
    const windowStartMs = Number.isFinite(minStartMs) ? minStartMs : fallbackNow - 3600_000
    const windowEndMs = Number.isFinite(maxStartMs) ? maxStartMs + 1000 : windowStartMs + 3600_000
    const parsedCollectedMs = archiveCollected ? Date.parse(archiveCollected) : fallbackNow
    const safeCollectedMs = Math.max(
      Number.isFinite(parsedCollectedMs) ? parsedCollectedMs : fallbackNow,
      windowEndMs,
      Number.isFinite(maxEndMs) ? maxEndMs : windowEndMs,
    )

    const samplingFrame: SamplingFrame = {
      ...frame,
      rankCheck: ladder
        ? {
            polls: ladder.polls.length,
            firstPollAt: new Date(ladder.polls[0]!.atMs).toISOString(),
            lastPollAt: new Date(ladder.polls[ladder.polls.length - 1]!.atMs).toISOString(),
            ...rankCheck,
          }
        : null,
    }
    const selectionDescription = buildSelectionDescription({
      platform,
      patch,
      queueId,
      minDurationSeconds,
      samplingLabel: frame.label,
      caveat,
      stats,
    })

    const meta: NormalizedStreamMeta = {
      kind: 'meta',
      version: 1,
      source: {
        kind: 'riot',
        id: options.sourceId?.trim() || `${platform.toLowerCase()}-patch-${patch}-archive`,
        collectedAt: new Date(safeCollectedMs).toISOString(),
        selectionDescription,
      },
      scope,
      window: selection?.window ?? {
        start: new Date(windowStartMs).toISOString(),
        end: new Date(windowEndMs).toISOString(),
      },
      analysis: {
        minCellGames,
        concentrationThreshold,
        durationWindows,
      },
      caveat,
      samplingFrame,
      ...(options.weighting ? { weighting: options.weighting } : {}),
      champions: serializeCatalog(catalog),
      archiveStats: stats,
    }

    if (writer) {
      if (format === 'ndjson') {
        await writeLine(writer, `${JSON.stringify(meta)}\n`)
        await closeStream(writer)
        await rename(tempPath, outputPath)
      } else {
        await closeStream(writer)
        const jsonTempPath = `${outputPath}.json.tmp-${process.pid}`
        const jsonWriter = createWriteStream(jsonTempPath, { encoding: 'utf8', highWaterMark: 64 * 1024 })
        try {
          const header = {
            version: meta.version,
            source: meta.source,
            scope: meta.scope,
            window: meta.window,
            analysis: meta.analysis,
          }
          const headerText = JSON.stringify(header)
          await writeLine(jsonWriter, `${headerText.slice(0, -1)},"matches":[`)
          let first = true
          const reader = createReadStream(matchOutputPath, { encoding: 'utf8', highWaterMark: 64 * 1024 })
          let leftover = ''
          for await (const chunk of reader) {
            const text = leftover + (chunk as string)
            const lines = text.split('\n')
            leftover = lines.pop() ?? ''
            for (const line of lines) {
              if (!line) continue
              await writeLine(jsonWriter, `${first ? '' : ','}${line}`)
              first = false
            }
          }
          if (leftover) {
            await writeLine(jsonWriter, `${first ? '' : ','}${leftover}`)
          }
          await writeLine(jsonWriter, ']}\n')
          await closeStream(jsonWriter)
          await rename(jsonTempPath, outputPath)
        } catch (err) {
          jsonWriter.destroy()
          await rm(jsonTempPath, { force: true })
          throw err
        } finally {
          await rm(matchOutputPath, { force: true })
        }
      }
    }

    return meta
  } catch (err) {
    writer?.destroy()
    if (writeOutput) await rm(matchOutputPath, { force: true })
    throw err
  }
}

const USAGE = [
  'Usage: pnpm exec tsx tools/champions/convert-archive.ts \\',
  '  --archive <dir> --output <file> --platform <EUW1|NA1|...> --patch <16.23> \\',
  '  [--queue-id 420] [--min-duration 300] [--min-cell-games 20] \\',
  '  [--rank-label <verified label>] [--caveat "..."] [--source-id "..."] \\',
  '  [--samples <dir>] [--exclude-regime retrospective_stratified[,...]] \\',
  '  [--player-key-secret data/secrets/champions-player-key | --no-player-keys true] \\',
  '  [--format ndjson|json] [--concurrency 4]',
].join('\n')

function parseCliArgs(args: string[]): ConvertArchiveOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!arg.startsWith('--')) throw new Error(USAGE)
    const value = args[++i]
    if (!value || value.startsWith('--')) throw new Error(USAGE)
    if (values.has(arg)) throw new Error(`Duplicate flag ${arg}\n${USAGE}`)
    values.set(arg, value)
  }
  const archiveDir = values.get('--archive')
  const outputPath = values.get('--output')
  const platform = values.get('--platform')
  const patch = values.get('--patch')
  if (!archiveDir || !outputPath || !platform || !patch) throw new Error(USAGE)

  const intFlag = (name: string) => {
    const raw = values.get(name)
    if (raw === undefined) return undefined
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid integer for ${name}: ${raw}`)
    return parsed
  }

  const format = values.get('--format')
  if (format !== undefined && format !== 'ndjson' && format !== 'json') {
    throw new Error(`Invalid --format: ${format}`)
  }

  return {
    archiveDir,
    outputPath,
    platform,
    patch,
    queueId: intFlag('--queue-id'),
    minDurationSeconds: intFlag('--min-duration'),
    minCellGames: intFlag('--min-cell-games'),
    rankSnapshotLabel: values.get('--rank-label'),
    caveat: values.get('--caveat'),
    sourceId: values.get('--source-id'),
    collectedAt: values.get('--collected-at'),
    format,
    concurrency: intFlag('--concurrency'),
    samplesDir: values.get('--samples'),
    excludeRegimes: [...parseExcludedRegimes(values.get('--exclude-regime'))],
    playerKeySecretPath: values.get('--no-player-keys') === 'true'
      ? null
      : values.get('--player-key-secret') ?? DEFAULT_PLAYER_KEY_SECRET,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  convertArchiveToChampions(parseCliArgs(process.argv.slice(2)))
    .then(meta => {
      process.stdout.write(
        `Converted ${meta.archiveStats.matchesKept}/${meta.archiveStats.filesScanned} matches `
        + `(${meta.scope.platform} ${meta.scope.patch}, ${Object.keys(meta.champions).length} champions)\n`
        + `Sampling ${formatSamplingMix(meta.archiveStats.sampling)}\n`,
      )
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}
