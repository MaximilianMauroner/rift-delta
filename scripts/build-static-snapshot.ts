import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replaceDirectory } from './replace-directory.ts'
import { retainTournamentReportInput, tournamentReportFamily, type TournamentReportInput, createStaticRankingData, parseProPublication } from '../src/domains/rankings/build.ts'
import type { PlayerLifecycleEvent, PlayerLifecycleReleaseEvent } from '../src/domains/rankings/types.ts'
import type { RankingModelOutput } from '../src/domains/rankings/build.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'
import type { TournamentInstanceId } from '../src/domains/rankings/evidence.ts'
import { createPublicArtifactWritePlan, PUBLIC_ARTIFACT_PATHS } from '../src/domains/rankings/artifact-write.ts'
import { canonicalTeamNameFor, resolveCanonicalSeries } from '../src/domains/rankings/evidence.ts'
import { scoutingFamily } from '../src/domains/scouting/build.ts'
import { appendRefreshStages, createRefreshMetrics } from './refresh-metrics.mjs'
import { importRankingSourceData, type RankingSourceImport } from './rankings/source-input.ts'
import { collectRefreshGarbage, readProcessPeakRssBytes } from './refresh-worker-memory.mjs'

export type StaticSnapshotBuildOptions = {
  output?: string
  publicDataDir?: string
  reconciliationOutput?: string
  manifestPath?: string
  oracleCsvPaths?: string[]
  leaguepediaJsonPaths?: string[]
  lolEsportsJsonPaths?: string[]
  generatedAt?: string
  precomputedGlobalRanking?: RankingModelOutput
  affectedLogicalPaths?: ReadonlySet<string>
  retainedLogicalPaths?: ReadonlySet<string>
  affectedSnapshotKeys?: ReadonlySet<string>
  affectedTournamentIds?: ReadonlySet<TournamentInstanceId>
  previousArtifacts?: Readonly<Record<string, unknown>>
  writeFullSnapshot?: boolean
  writePublicFiles?: boolean
  replacePublicDirectory?: boolean
  env?: NodeJS.ProcessEnv
  sourceData?: RankingSourceImport
  tournamentReportInput?: TournamentReportInput
  importedMatchCount?: number
  releaseImportAuditBeforeSnapshot?: boolean
  compactPlayerDirectory?: boolean
  silent?: boolean
  pro?: Parameters<typeof createStaticRankingData>[0]['pro']
  proJsonPath?: string
}

export type FullSnapshotDescriptor = {
  artifactKind: 'full-ranking-artifact'
  schemaVersion: number
  generatedAt: string
  source: string
  sources: Array<{ name: string }>
  model: { version: string; configHash: string }
  sha256: string
  bytes: number
}

export async function buildStaticSnapshot(options: StaticSnapshotBuildOptions = {}) {
const env = options.env ?? process.env
const metrics = createRefreshMetrics({
  runId: env.RANKING_REFRESH_RUN_ID ?? `snapshot-${process.pid}`,
  mode: env.RANKING_REFRESH_MODE === 'shadow' ? 'shadow' : 'gated',
  cause: env.RANKING_FORCE_REFRESH === 'true' ? 'manual-force' : 'pending-match',
})

const output = resolve(options.output ?? 'data/derived/ranking-snapshot.full.json')
const publicDataTargetDir = resolve(options.publicDataDir ?? 'public/data')
const reconciliationOutput = options.reconciliationOutput ? resolve(options.reconciliationOutput) : undefined
const publicDataDir = `${publicDataTargetDir}.next-${process.pid}-${Date.now()}`
// Refuse an unusable Pro file before importing or writing anything.
let pro = options.pro
if (!pro && options.proJsonPath) {
  pro = parseProPublication(await readFile(resolve(options.proJsonPath), 'utf8'))
}
const sourceData = options.sourceData ?? await importRankingSourceData({
  manifestPath: options.manifestPath,
  oracleCsvPaths: options.oracleCsvPaths,
  leaguepediaJsonPaths: options.leaguepediaJsonPaths,
  lolEsportsJsonPaths: options.lolEsportsJsonPaths,
})
const { importedMatches, matches, teams } = sourceData
const importedMatchCount = options.importedMatchCount ?? importedMatches.length
const tournamentReportInput = options.tournamentReportInput ?? retainTournamentReportInput(importedMatches, sourceData.mergedTeams)
const generatedAt = options.generatedAt ?? new Date().toISOString()
const playerLifecycleEvents: Array<PlayerLifecycleEvent & { rssBytes: number }> = []
const playerReleaseCollections: Array<PlayerLifecycleReleaseEvent & ReturnType<typeof collectRefreshGarbage>> = []
if (reconciliationOutput) await writeReconciliationOutput({ reconciliationOutput, importedMatches, generatedAt })
if (options.releaseImportAuditBeforeSnapshot) {
  if (importedMatches !== matches) importedMatches.length = 0
  sourceData.mergedTeams = {}
}
if (pro) {
  for (const [name, posterior] of Object.entries(pro.teams)) {
    const canonical = canonicalTeamNameFor(name)
    if (name !== canonical && !Object.hasOwn(pro.teams, canonical)) pro.teams[canonical] = posterior
  }
  if (pro.history) {
    for (const [name, series] of Object.entries(pro.history)) {
      const canonical = canonicalTeamNameFor(name)
      if (name !== canonical && !Object.hasOwn(pro.history, canonical)) pro.history[canonical] = series
    }
  }
  if (pro.gameHistory) {
    for (const [name, games] of Object.entries(pro.gameHistory)) {
      const canonical = canonicalTeamNameFor(name)
      if (name !== canonical && !Object.hasOwn(pro.gameHistory, canonical)) pro.gameHistory[canonical] = games
    }
  }
}
const snapshot = createStaticRankingData({
  matches,
  teams,
  rosters: {},
  source: sourceData.source,
  dataMode: sourceData.dataMode,
  externalSources: sourceData.externalSources,
  tournamentScheduleReferences: sourceData.tournamentScheduleReferences,
  pipelineAudit: { importedMatchCount },
  generatedAt,
  ...(pro ? { pro } : {}),
  ...(options.precomputedGlobalRanking ? { precomputedGlobalRanking: options.precomputedGlobalRanking } : {}),
  ...(options.affectedSnapshotKeys ? { materializeSnapshotKeys: options.affectedSnapshotKeys } : {}),
  ...(options.affectedTournamentIds ? { materializeTournamentIds: options.affectedTournamentIds } : {}),
  compactPlayerDirectory: options.compactPlayerDirectory ?? options.writeFullSnapshot === false,
  onPlayerLifecycleStage: (event) => {
    playerLifecycleEvents.push({
      ...event,
      rssBytes: readProcessPeakRssBytes(),
    })
  },
  onPlayerLifecycleRelease: (event) => {
    playerReleaseCollections.push({ ...event, ...collectRefreshGarbage() })
  },
})

const playerLifecycleStages = (['player-build', 'player-compaction'] as const).flatMap((name) => {
  const events = playerLifecycleEvents.filter((event) => event.name === name)
  if (events.length === 0) return []
  return [{
    name,
    durationMs: events.reduce((total, event) => total + event.durationMs, 0),
    input: { operationCount: events.length },
    output: {
      peakRssBytes: Math.max(...events.map((event) => event.rssBytes)),
      maxPlayerCount: Math.max(...events.map((event) => event.playerCount)),
      scopes: events.map(({ scope, scopeKey, durationMs, playerCount, rssBytes }) => ({
        scope,
        scopeKey,
        durationMs,
        playerCount,
        rssBytes,
      })),
      ...(name === 'player-compaction' ? { releaseCollections: playerReleaseCollections } : {}),
    },
  }]
})
for (const stage of playerLifecycleStages) {
  metrics.recordStage(stage.name, stage)
}

let fullSnapshotDescriptor: FullSnapshotDescriptor | undefined
if (options.writeFullSnapshot !== false) {
  await mkdir(dirname(output), { recursive: true })
  const written = await writeJsonFile(output, snapshot)
  fullSnapshotDescriptor = {
    artifactKind: snapshot.artifactKind,
    schemaVersion: snapshot.schemaVersion,
    generatedAt: snapshot.generatedAt,
    source: snapshot.source,
    sources: snapshot.sources.map(({ name }) => ({ name })),
    model: { version: snapshot.model.version, configHash: snapshot.model.configHash },
    sha256: written.sha256,
    bytes: written.bytes,
  }
}
const serializationFinished = metrics.startStage('public-serialization', {
  importedGameCount: importedMatchCount,
  ratedGameCount: matches.length,
})
const publicPlan = createPublicArtifactWritePlan(snapshot, {
  ...(options.affectedLogicalPaths ? { affectedLogicalPaths: options.affectedLogicalPaths } : {}),
  ...(options.retainedLogicalPaths ? { retainedLogicalPaths: options.retainedLogicalPaths } : {}),
  ...(options.previousArtifacts ? { previousArtifacts: options.previousArtifacts } : {}),
  families: [scoutingFamily(snapshot.matches), tournamentReportFamily({
    observed: tournamentReportInput, ratedMatches: matches, ratedTeams: teams,
    dataMode: sourceData.dataMode,
    modelVersion: snapshot.model.version, modelConfigHash: snapshot.model.configHash,
  })],
})
const summaryOutput = resolve(publicDataTargetDir, PUBLIC_ARTIFACT_PATHS.manifest)
const summarySnapshots = Object.entries(publicPlan.snapshots)
// Validate the canonical values that will be published. Parsing every already
// serialized artifact here used to retain a second object graph briefly; on a
// production-sized incremental refresh that transient graph made peak RSS
// depend on when V8 happened to collect it.
for (const write of publicPlan.writes) {
  write.validate(write.value)
}
const publicWrites = publicPlan.writes
const writePublicFiles = options.writePublicFiles !== false

const bytesByFamily: Record<string, number> = {}
const bytesByYear: Record<string, number> = {}
let largestArtifactBytes = 0
let publicDataBytes = 0
for (const write of publicWrites) {
  const bytes = Buffer.byteLength(write.contents)
  const year = /(?:^|[-/])(\d{4})(?:[-/.]|$)/.exec(write.relativePath)?.[1] ?? 'shared'
  bytesByFamily[write.family] = (bytesByFamily[write.family] ?? 0) + bytes
  bytesByYear[year] = (bytesByYear[year] ?? 0) + bytes
  largestArtifactBytes = Math.max(largestArtifactBytes, bytes)
  publicDataBytes += bytes
}

if (writePublicFiles) {
  await rm(publicDataDir, { recursive: true, force: true })
}
try {
  if (writePublicFiles) {
    const createdDirs = new Set<string>()
    const pendingDirs = new Map<string, Promise<unknown>>()
    const ensureDir = async (dir: string) => {
      if (createdDirs.has(dir)) return
      let pending = pendingDirs.get(dir)
      if (!pending) {
        pending = mkdir(dir, { recursive: true }).then(() => {
          createdDirs.add(dir)
          pendingDirs.delete(dir)
        })
        pendingDirs.set(dir, pending)
      }
      await pending
    }
    const writeConcurrency = Math.max(1, Math.min(16, publicWrites.length || 1))
    let writeCursor = 0
    await Promise.all(Array.from({ length: writeConcurrency }, async () => {
      while (writeCursor < publicWrites.length) {
        const index = writeCursor
        writeCursor += 1
        const write = publicWrites[index]!
        const targetPath = resolve(publicDataDir, write.relativePath)
        await ensureDir(dirname(targetPath))
        await atomicWriteFile(targetPath, write.contents, true)
      }
    }))

    if (options.replacePublicDirectory !== false) {
      await replaceDirectory(publicDataDir, publicDataTargetDir, { publishLast: PUBLIC_ARTIFACT_PATHS.manifest })
    } else {
      await rm(publicDataTargetDir, { recursive: true, force: true })
      await rename(publicDataDir, publicDataTargetDir)
    }
  }
  serializationFinished('completed', {
    importedGameCount: importedMatchCount,
    ratedGameCount: matches.length,
    artifactCount: publicWrites.length,
    outputBytes: publicDataBytes,
    bytesByFamily, bytesByYear, largestLogicalArtifactBytes: largestArtifactBytes,
    processPeakRssBytes: readProcessPeakRssBytes(),
  })
  await appendRefreshStages(env.RANKING_REFRESH_METRICS_PATH, metrics.snapshot({ result: 'running' }))

  if (!options.silent) {
    console.log(`${options.writeFullSnapshot === false ? 'Materialized' : 'Wrote'} ${Object.keys(snapshot.snapshots).length} ranking snapshots${options.writeFullSnapshot === false ? '' : ` to ${output}`}`)
    console.log(`Wrote browser summary to ${summaryOutput}`)
    console.log(`Wrote ${summarySnapshots.length} public ranking scopes to ${resolve(publicDataTargetDir, PUBLIC_ARTIFACT_PATHS.scopeDir)}`)
    console.log(`Public data budget: ${publicDataBytes} bytes`)
  }
  const result = { publicPlan, publicDataBytes, publicDataDir: publicDataTargetDir, playerLifecycleStages }
  if (options.writeFullSnapshot === false) {
    for (const write of publicPlan.writes) write.contents = ''
    return result
  }
  return { snapshot, fullSnapshotDescriptor, ...result, ...sourceData }
} catch (error) {
  if (writePublicFiles) {
    await rm(publicDataDir, { recursive: true, force: true })
  }
  throw error
}
}

const JSON_FLUSH_THRESHOLD = 256 * 1024
const INDENT_CACHE = Array.from({ length: 16 }, (_, depth) => '  '.repeat(depth))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--seeded-sample')) {
    throw new Error('Seeded sample generation has been removed from the production build path. Provide public source files or use tests/fixtures/rankingFixtures.ts for unit fixtures.')
  }
  await buildStaticSnapshot({
    output: readArg('output'),
    publicDataDir: readArg('public-data-dir'),
    reconciliationOutput: readArg('reconciliation-output'),
    manifestPath: readArg('manifest'),
    oracleCsvPaths: readArgList('oracle-csv'),
    leaguepediaJsonPaths: readArgList('leaguepedia-json'),
    lolEsportsJsonPaths: readArgList('lolesports-json'),
    generatedAt: readArg('generated-at'),
    proJsonPath: readArg('pro-json'),
  })
}

function readArg(name: string) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

function readArgList(name: string) {
  const values: string[] = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== `--${name}`) continue
    const next = process.argv[index + 1]
    if (!next || next.startsWith('--')) continue
    values.push(...next.split(',').map((value) => value.trim()).filter(Boolean))
  }
  return values
}

export async function writeReconciliationOutput({
  reconciliationOutput,
  importedMatches,
  generatedAt,
}: {
  reconciliationOutput: string
  importedMatches: MatchRecord[]
  generatedAt: string
}) {
  const matches = reconciliationEntries(importedMatches)
  await atomicWriteFile(reconciliationOutput, `${JSON.stringify({ schemaVersion: 1, generatedAt, matches }, null, 2)}\n`)
  return matches
}

function reconciliationEntries(importedMatches: MatchRecord[]) {
  return resolveCanonicalSeries(importedMatches).flatMap((series) => {
    const officialIds = [...new Set(series.games.map((game) => game.officialMatchId).filter((value): value is string => Boolean(value)))]
    if (officialIds.length !== 1) return []
    return [{
      matchId: officialIds[0],
      status: series.state === 'completed' ? 'exact' : 'unresolved',
      canonicalSeriesId: series.id,
      scoredGameIds: series.games.map((game) => game.officialGameId ?? game.sourceGameId ?? game.id),
    }]
  })
}

async function atomicWriteFile(path: string, contents: string, skipMkdir = false) {
  if (!skipMkdir) {
    await mkdir(dirname(path), { recursive: true })
  }
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tempPath, contents)
  await rename(tempPath, path)
}

function indent(depth: number) {
  return depth < INDENT_CACHE.length ? INDENT_CACHE[depth] : '  '.repeat(depth)
}

function isSimpleLeaf(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return false
  if (Array.isArray(value)) {
    if (value.length > 32) return false
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i]
      if (item !== null && typeof item === 'object') return false
    }
    return true
  }
  const keys = Object.keys(value)
  if (keys.length > 32) return false
  for (let i = 0; i < keys.length; i += 1) {
    const entry = (value as Record<string, unknown>)[keys[i]]
    if (entry !== null && typeof entry === 'object') return false
  }
  return true
}

function formatSimpleLeaf(value: unknown, depth: number): string {
  const formatted = JSON.stringify(value, null, 2) ?? 'null'
  if (depth === 0 || !formatted.includes('\n')) return formatted
  const pad = indent(depth)
  return formatted.replaceAll('\n', `\n${pad}`)
}

async function writeJsonFile(path: string, value: unknown) {
  const stream = createWriteStream(path, { encoding: 'utf8' })
  const hash = createHash('sha256')
  let bytes = 0
  let buffer = ''

  async function flush() {
    if (!buffer.length) return
    const chunk = buffer
    buffer = ''
    hash.update(chunk)
    bytes += Buffer.byteLength(chunk)
    if (!stream.write(chunk)) await once(stream, 'drain')
  }

  async function append(text: string) {
    buffer += text
    if (buffer.length >= JSON_FLUSH_THRESHOLD) await flush()
  }

  async function writeValue(current: unknown, depth: number) {
    if (typeof current === 'object' && current !== null && typeof (current as { toJSON?: unknown }).toJSON === 'function') {
      current = (current as { toJSON: () => unknown }).toJSON()
    }
    if (isSimpleLeaf(current)) {
      await append(formatSimpleLeaf(current, depth))
      return
    }
    if (Array.isArray(current)) {
      const childPad = indent(depth + 1)
      await append('[')
      for (let index = 0; index < current.length; index += 1) {
        await append(`${index === 0 ? '\n' : ',\n'}${childPad}`)
        await writeValue(current[index] ?? null, depth + 1)
      }
      if (current.length > 0) await append(`\n${indent(depth)}`)
      await append(']')
      return
    }
    const entries = Object.entries(current as Record<string, unknown>).filter(([, entryValue]) => (
      entryValue !== undefined && typeof entryValue !== 'function' && typeof entryValue !== 'symbol'
    ))
    const childPad = indent(depth + 1)
    await append('{')
    for (let index = 0; index < entries.length; index += 1) {
      const [key, entryValue] = entries[index]
      await append(`${index === 0 ? '\n' : ',\n'}${childPad}${JSON.stringify(key)}: `)
      await writeValue(entryValue, depth + 1)
    }
    if (entries.length > 0) await append(`\n${indent(depth)}`)
    await append('}')
  }

  try {
    await writeValue(value, 0)
    await append('\n')
    await flush()
    stream.end()
    await once(stream, 'finish')
    return { sha256: hash.digest('hex'), bytes }
  } catch (error) {
    stream.destroy()
    throw error
  }
}
