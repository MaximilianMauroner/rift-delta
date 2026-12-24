import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { availableParallelism, freemem, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createChampionAccumulator, DEFAULT_PRIOR_MIN_GAMES } from '../../src/domains/champions/analyze.ts'
import { PLATFORMS } from '../../src/domains/champions/personal.ts'
import { CHAMPION_METHODS_VERSION, PUBLISHED_CHAMPIONS_VERSION } from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { loadStaticChampionCatalog, serializeCatalog } from './catalog.ts'
import {
  convertArchiveToChampions,
  DEFAULT_DURATION_WINDOWS,
  normalizeArchiveMatch,
  parsePatchMajorMinor,
} from './convert-archive.ts'
import { readGames, updateGames, type StoredGame } from './games.ts'
import { DEFAULT_VALIDATION_PERMUTATIONS, publishChampions } from './publish.ts'
import { addQuestions, Experience, EXPERIENCE_DAYS, measureLane, PlayerHistory, type Questions } from './questions.ts'
import { defaultCaveat, loadOrCreatePlayerKeySecret, loadSamplingFrame } from './sampling-frame.ts'
import {
  computePeriodWeights,
  freezeLadderPopulation,
  latestLadderPopulation,
  loadLadderPopulation,
  loadMatchRankSources,
  type LadderPopulation,
  type MatchRankSources,
  type PeriodWeightingResult,
} from './weighting.ts'

const inputSchema = z.strictObject({
  platform: z.enum(PLATFORMS),
  archives: z.array(z.strictObject({ dir: z.string().min(1), remote: z.string().optional() })).min(1),
})
const configSchema = z.strictObject({
  inputs: z.array(inputSchema).min(1),
  asOf: z.iso.datetime().default(() => new Date().toISOString()),
  minGames: z.int().positive(),
  playerKeySecretPath: z.string().min(1),
  cacheDir: z.string().min(1),
  outputDir: z.string().min(1),
  workers: z.int().positive().optional(),
  skipUpdate: z.boolean().optional(),
  reuseCache: z.boolean().optional(),
  rankWeighting: z.boolean().optional(),
})
export type Input = z.infer<typeof inputSchema>
export type BuildOptions = Omit<z.infer<typeof configSchema>, 'inputs'>

export interface Game { id: string; design: StoredGame['design']; patch: string; start: number }

const day = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()
const CACHE_DAYS = 3
const DEFAULT_MIN_ROLE_GAMES = 50
const DEFAULT_MIN_CELL_GAMES = 20
const DEFAULT_CONCENTRATION_THRESHOLD = 0.8
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const CODE_HASH_FILES = [
  'src/domains/champions/analyze.ts',
  'src/domains/champions/coverage.ts',
  'src/domains/champions/published.ts',
  'src/domains/champions/types.ts',
  'src/domains/champions/validation.ts',
  'src/domains/champions/internal/duration.ts',
  'src/domains/champions/internal/inference.ts',
  'src/domains/champions/internal/poolEvidence.ts',
  'src/domains/champions/internal/preparation.ts',
  'src/domains/champions/internal/spread.ts',
  'src/domains/champions/internal/statistics.ts',
  'src/domains/champions/internal/validate.ts',
  'src/shared/codeUnitOrder.mjs',
  'src/shared/statistics.ts',
  'tools/champions/catalog.ts',
  'tools/champions/convert-archive.ts',
  'tools/champions/games.ts',
  'tools/champions/publish.ts',
  'tools/champions/sampling-frame.ts',
  'tools/champions/weighting.ts',
  'tools/champions/windows.ts',
  'tools/collect/sample-labels.ts',
]

let cachedCodeHash: Promise<string> | null = null

/** SHA-256 of the champion build pipeline source files, so any code or method change invalidates cached sets. */
export function computeCodeHash(): Promise<string> {
  if (!cachedCodeHash) {
    cachedCodeHash = (async () => {
      const hash = createHash('sha256')
      hash.update(`${CHAMPION_METHODS_VERSION}:${PUBLISHED_CHAMPIONS_VERSION}\n`)
      for (const rel of CODE_HASH_FILES) {
        const content = await readFile(join(REPO_ROOT, rel))
        hash.update(`${rel}\0`)
        hash.update(content)
        hash.update('\0')
      }
      return hash.digest('hex')
    })()
  }
  return cachedCodeHash
}

/** Picks a safe default worker count from free CPU cores and available RAM (~1.5 GiB per concurrent period). */
export function defaultWorkers(requested?: number): number {
  if (requested !== undefined) return Math.max(1, requested)
  const byCpu = Math.max(1, availableParallelism() - 1)
  const byMem = Math.max(1, Math.floor(freemem() / (1.5 * 1024 ** 3)))
  return Math.max(1, Math.min(4, byCpu, byMem))
}

/** Every distinct ranked game that started before `asOf`. Adds each one to `history` when given. */
export async function scanGames(platform: Input['platform'], path: string, asOf: number, history?: PlayerHistory) {
  const seenMatchIds = new Set<string>()
  const games: Game[] = []
  for await (const { id, design, match, at14 } of readGames(path)) {
    const info = match?.info
    if (info?.mapId !== 11 || typeof info.gameVersion !== 'string') continue
    const patch = parsePatchMajorMinor(info.gameVersion)
    if (!patch) continue
    const normalized = normalizeArchiveMatch(match, {
      scope: { platform, patch, queueId: 420, population: 'solo-queue' },
      seenMatchIds, minDurationSeconds: 300, playerKey: key => key,
    })
    if (normalized.status !== 'kept') continue
    const start = Date.parse(normalized.match.startedAt)
    if (start >= asOf) continue
    games.push({ id, design, start, patch })
    history?.add(id, start, normalized.match, at14)
  }
  return games
}

/** Says so when a period mixes archives that chose their games differently, and reflects whether rates are weighted. */
async function samplingFrame({ platform, archives }: Input, games: Game[], weighting?: PeriodWeightingResult) {
  const counts = new Map<Game['design'], number>()
  for (const { design } of games) counts.set(design, (counts.get(design) ?? 0) + 1)
  const frames = (await Promise.all(archives.map(async ({ dir }) => (await loadSamplingFrame(resolve(dir), platform)).frame)))
    .filter((frame, i, all) => counts.has(frame.design) && all.findIndex(other => other.design === frame.design) === i)
  const weighted = weighting?.weighted === true
  const limitNote = weighting?.summary.limits ? ` ${weighting.summary.limits}` : ''
  if (frames.length === 1) {
    const base = frames[0]!
    if (weighted) {
      return {
        frame: {
          ...base,
          description: `${base.description} Published rates are post-stratified to ${platform}'s estimated ranked ladder game share (active accounts × forward play rate).`,
        },
        caveat: `Rates are weighted to ${platform}'s ranked ladder game share; game counts remain raw distinct games.${limitNote}`,
      }
    }
    return { frame: base, caveat: defaultCaveat(base) }
  }
  const parts = frames.map(frame => `${counts.get(frame.design)} games: ${frame.label}.`).join(' ')
  if (weighted) {
    return {
      frame: {
        design: 'unspecified' as const,
        label: `Mixed sample of ${platform} ranked players`,
        description: `${parts} Published rates are post-stratified to ${platform}'s estimated ranked ladder game share (Master+ pooled across both archives).`,
        collectorSchema: null,
        allocation: null,
      },
      caveat: `Combines samples drawn in different ways and post-stratifies rates to ${platform}'s ranked ladder game share (Master+ pooled). ${parts}${limitNote}`,
    }
  }
  return {
    frame: { design: 'unspecified' as const, label: `Mixed sample of ${platform} ranked players`, description: parts, collectorSchema: null, allocation: null },
    caveat: `Combines samples drawn in different ways, so ranks are not weighted by the ladder population. ${parts}`,
  }
}

export function scopes(games: Game[], asOf: number) {
  const patches = [...new Set(games.map(game => game.patch))].sort()
  return [
    ...([7, 14, 30] as const).map(days => {
      const start = asOf - days * day
      return {
        kind: `${days}d` as const, patch: null,
        window: { start: iso(start), end: iso(asOf) },
        games: games.filter(game => game.start >= start && game.start < asOf),
      }
    }),
    ...patches.map(patch => ({
      kind: 'patch', patch, window: undefined, games: games.filter(game => game.patch === patch),
    })),
  ]
}

/** A patch is finished once a later patch has enough games to publish. */
export function isFinishedPatch(patch: string, periods: ReturnType<typeof scopes>, minGames: number) {
  const order = (value: string) => value.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0)
  return periods.some(period => period.patch && period.games.length >= minGames && order(period.patch) > order(patch))
}

/** Streams only matches in `ids` from the platform store, skipping JSON.parse on non-matching lines. */
async function* selectMatches(path: string, ids: Set<string>) {
  let header = true
  const rl = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (header) {
      header = false
      continue
    }
    const id = /^\{"id":"([^"]+)"/.exec(line)?.[1]
    if (!id || !ids.has(id)) continue
    yield (JSON.parse(line) as StoredGame).match
  }
}

interface CacheManifest {
  reuseKey: string
  files: Array<{ path: string; sha256: string; bytes: number }>
}

async function listFilesSorted(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter(e => e.isFile())
    .map(e => relative(dir, join(e.parentPath, e.name)))
    .sort(compareCodeUnits)
}

async function hashDirectoryFiles(dir: string): Promise<CacheManifest['files']> {
  const rels = await listFilesSorted(dir)
  const files: CacheManifest['files'] = []
  for (const rel of rels) {
    const buf = await readFile(join(dir, rel))
    files.push({ path: rel, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length })
  }
  return files
}

async function copyOrLinkTree(srcDir: string, destDir: string): Promise<void> {
  const rels = await listFilesSorted(srcDir)
  const createdDirs = new Set<string>()
  await mkdir(destDir, { recursive: true })
  createdDirs.add(destDir)
  for (const rel of rels) {
    const dest = join(destDir, rel)
    const parent = dirname(dest)
    if (!createdDirs.has(parent)) {
      await mkdir(parent, { recursive: true })
      createdDirs.add(parent)
    }
    try {
      await link(join(srcDir, rel), dest)
    } catch {
      await copyFile(join(srcDir, rel), dest)
    }
  }
}

/** Verifies every cached file against its manifest SHA-256 before staging into `targetDir`. Never reuses a partial match. */
async function tryReuseCachedSet(cacheDir: string, reuseKey: string, targetDir: string): Promise<boolean> {
  const setsRoot = join(cacheDir, 'sets')
  const manifestPath = join(setsRoot, `${reuseKey}.manifest.json`)
  const cachedDir = join(setsRoot, reuseKey)
  let manifest: CacheManifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CacheManifest
  } catch {
    return false
  }
  if (manifest.reuseKey !== reuseKey || !Array.isArray(manifest.files) || manifest.files.length === 0) return false

  let actualRels: string[]
  try {
    actualRels = await listFilesSorted(cachedDir)
  } catch {
    return false
  }
  if (actualRels.length !== manifest.files.length) return false
  for (let i = 0; i < manifest.files.length; i++) {
    const expected = manifest.files[i]!
    if (actualRels[i] !== expected.path) return false
    try {
      const buf = await readFile(join(cachedDir, expected.path))
      if (buf.length !== expected.bytes) return false
      if (createHash('sha256').update(buf).digest('hex') !== expected.sha256) return false
    } catch {
      return false
    }
  }

  const stageDir = `${targetDir}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await mkdir(dirname(targetDir), { recursive: true })
  try {
    await copyOrLinkTree(cachedDir, stageDir)
    await rm(targetDir, { recursive: true, force: true })
    await rename(stageDir, targetDir)
    await utimes(manifestPath, new Date(), new Date())
    return true
  } catch {
    await rm(stageDir, { recursive: true, force: true })
    return false
  }
}

/** Atomically saves a completed period directory and its verified SHA-256 manifest into `<cacheDir>/sets/`. */
async function saveCachedSet(cacheDir: string, reuseKey: string, builtDir: string): Promise<void> {
  const setsRoot = join(cacheDir, 'sets')
  await mkdir(setsRoot, { recursive: true })
  const cachedDir = join(setsRoot, reuseKey)
  const manifestPath = join(setsRoot, `${reuseKey}.manifest.json`)
  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`
  const stageDir = join(setsRoot, `.stage-${reuseKey}-${nonce}`)
  const manifestTmp = join(setsRoot, `.manifest-${reuseKey}-${nonce}.tmp`)
  try {
    await copyOrLinkTree(builtDir, stageDir)
    const files = await hashDirectoryFiles(stageDir)
    await rm(cachedDir, { recursive: true, force: true })
    try {
      await rename(stageDir, cachedDir)
    } catch (error) {
      // Another worker may have populated the identical content-addressed key concurrently.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      await rm(stageDir, { recursive: true, force: true })
    }
    const manifest: CacheManifest = { reuseKey, files }
    await writeFile(manifestTmp, JSON.stringify(manifest) + '\n', 'utf8')
    await rename(manifestTmp, manifestPath)
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true })
    await rm(manifestTmp, { force: true })
    throw error
  }
}

/** Deletes cached sets that no run has used for a few days. Rolling periods get a new key every run. */
export async function pruneCachedSets(cacheDir: string, now = Date.now()): Promise<number> {
  const setsRoot = join(cacheDir, 'sets')
  const names = await readdir(setsRoot).catch(() => [])
  let removed = 0
  for (const name of names) {
    const key = /^([0-9a-f]{64})\.manifest\.json$/.exec(name)?.[1]
    if (!key || now - (await stat(join(setsRoot, name))).mtimeMs < CACHE_DAYS * day) continue
    await rm(join(setsRoot, name))
    await rm(join(setsRoot, key), { recursive: true, force: true })
    removed++
  }
  return removed
}

export async function computeReuseKey(params: {
  input: Input
  options: BuildOptions
  scope: ReturnType<typeof scopes>[number]
  patches: string[]
  frame: Awaited<ReturnType<typeof samplingFrame>>['frame']
  caveat: string
  weightsHash?: string
}): Promise<string> {
  const { input, options, scope, patches, frame, caveat, weightsHash = 'unweighted' } = params
  const { platform } = input
  const { kind, patch, window, games } = scope
  const name = `${platform}/${patch ?? kind}`
  const url = `/data/champions/${name}`

  const [codeHash, secret, catalog] = await Promise.all([
    computeCodeHash(),
    loadOrCreatePlayerKeySecret(options.playerKeySecretPath),
    loadStaticChampionCatalog(resolve(input.archives[0]!.dir), patches.join(', ')),
  ])
  const playerKeyFingerprint = createHash('sha256').update(secret).digest('hex').slice(0, 16)
  const catalogHash = createHash('sha256').update(JSON.stringify(serializeCatalog(catalog))).digest('hex')

  const gameHash = createHash('sha256')
  const sortedGames = [...games].sort((a, b) => compareCodeUnits(a.id, b.id))
  let lastStart = -Infinity
  for (const g of sortedGames) {
    gameHash.update(`${g.id}\t${g.design}\t${g.patch}\t${g.start}\n`)
    if (g.start > lastStart) lastStart = g.start
  }
  const effectiveCollectedAt = patch && Number.isFinite(lastStart) ? iso(lastStart) : options.asOf

  const keyInput = {
    version: 1,
    codeHash,
    methodsVersion: CHAMPION_METHODS_VERSION,
    publishedVersion: PUBLISHED_CHAMPIONS_VERSION,
    platform,
    kind,
    patch,
    patches,
    window: window ?? null,
    collectedAt: effectiveCollectedAt,
    gameCount: games.length,
    gameSetHash: gameHash.digest('hex'),
    weightsHash,
    catalogHash,
    playerKeyFingerprint,
    settings: {
      minGames: options.minGames,
      minRoleGames: DEFAULT_MIN_ROLE_GAMES,
      minCellGames: DEFAULT_MIN_CELL_GAMES,
      priorMinGames: DEFAULT_PRIOR_MIN_GAMES,
      concentrationThreshold: DEFAULT_CONCENTRATION_THRESHOLD,
      validationPermutations: DEFAULT_VALIDATION_PERMUTATIONS,
      durationWindows: DEFAULT_DURATION_WINDOWS,
      detailBaseUrl: `${url}/champions`,
      samplingFrame: frame,
      caveat,
    },
  }
  return createHash('sha256').update(JSON.stringify(keyInput)).digest('hex')
}

export interface PlatformRankContext {
  population: LadderPopulation | null
  populationReason: string | null
  rankSources: MatchRankSources | null
}

async function loadPlatformRankContext(input: Input, cacheDir: string): Promise<PlatformRankContext> {
  const primary = input.archives[0]!
  const rankSources = await loadMatchRankSources(primary.dir)
  const { population, reason } = await loadLadderPopulation({
    archive: primary,
    platform: input.platform,
    rankSources,
    cacheDir,
  })
  const usable = await latestLadderPopulation(cacheDir, input.platform, population)
  if (usable && !population) console.log(`${input.platform}: using the last ladder estimate (${reason})`)
  return { population: usable, populationReason: usable ? null : reason, rankSources }
}

export async function buildSet(
  options: BuildOptions,
  input: Input,
  path: string,
  scope: ReturnType<typeof scopes>[number],
  precomputedWeighting?: PeriodWeightingResult,
) {
  const { kind, patch, window, games } = scope
  const { platform } = input
  const { asOf, minGames, outputDir, playerKeySecretPath, cacheDir } = options
  const patches = [...new Set(games.map(game => game.patch))].sort()
  let first = Infinity
  let last = -Infinity
  for (const game of games) {
    first = Math.min(first, game.start)
    last = Math.max(last, game.start)
  }
  const available = games.length >= minGames
  const name = `${platform}/${patch ?? kind}`
  const url = `/data/champions/${name}`
  const row = {
    platform, kind, patch, asOf, patches, window,
    firstStart: games.length ? iso(first) : null,
    lastStart: games.length ? iso(last) : null,
    // Public statistics hold nothing out. The page still reads this field.
    eligibleGames: games.length, heldOutGames: 0,
    available, reason: available ? null : `Fewer than ${minGames} eligible games.`,
    indexUrl: available ? `${url}/index.json` : null,
  }
  if (!available) return { ...row, weighted: false, reused: false as boolean }

  const targetDir = join(outputDir, name)
  const weightingEnabled = options.rankWeighting ?? true
  let weighting: PeriodWeightingResult | undefined = precomputedWeighting
  if (!weighting && weightingEnabled) {
    const ctx = await loadPlatformRankContext(input, cacheDir)
    weighting = computePeriodWeights({
      games,
      population: ctx.population,
      populationReason: ctx.populationReason,
      rankSources: ctx.rankSources,
    })
  }

  // If weighting uses only L or only S (leaving out an unsupported label subset), feed only the
  // included games into analysis so every match has a positive weight and inventory.json agrees
  // with index.meta.coverage.distinctGames, while meta.weighting records rawPeriodGames & excludedGames.
  const activeGames = weighting?.weighted && weighting.weightsByMatchId && (weighting.summary.excludedGames ?? 0) > 0
    ? games.filter(g => weighting.weightsByMatchId!.has(g.id))
    : games
  const activePatches = [...new Set(activeGames.map(game => game.patch))].sort()
  let activeFirst = Infinity
  let activeLast = -Infinity
  for (const game of activeGames) {
    activeFirst = Math.min(activeFirst, game.start)
    activeLast = Math.max(activeLast, game.start)
  }
  const activeAvailable = activeGames.length >= minGames
  const finalRow = {
    ...row,
    patches: activePatches,
    firstStart: activeGames.length ? iso(activeFirst) : null,
    lastStart: activeGames.length ? iso(activeLast) : null,
    eligibleGames: activeGames.length,
    available: activeAvailable,
    reason: activeAvailable ? null : `Fewer than ${minGames} eligible games.`,
    indexUrl: activeAvailable ? `${url}/index.json` : null,
    weighted: weighting?.weighted ?? false,
  }
  if (!activeAvailable) return { ...finalRow, reused: false as boolean }

  const activeScope = activeGames === games ? scope : { ...scope, games: activeGames }
  const { frame, caveat } = await samplingFrame(input, activeGames, weighting)
  const reuseEnabled = options.reuseCache ?? true
  const reuseKey = reuseEnabled
    ? await computeReuseKey({ input, options, scope: activeScope, patches: activePatches, frame, caveat, weightsHash: weighting?.weightsHash ?? 'unweighted' })
    : null

  if (reuseKey && await tryReuseCachedSet(cacheDir, reuseKey, targetDir)) {
    return { ...finalRow, reused: true as boolean }
  }

  const cohort = { platform, patch: activePatches.join(', ') }
  const ids = new Set(activeGames.map(game => game.id))
  const accumulator = createChampionAccumulator({
    minCellGames: DEFAULT_MIN_CELL_GAMES,
    concentrationThreshold: DEFAULT_CONCENTRATION_THRESHOLD,
    durationWindows: DEFAULT_DURATION_WINDOWS,
  })
  const meta = await convertArchiveToChampions({
    ...cohort,
    archiveDir: input.archives[0]!.dir,
    outputPath: '',
    writeOutput: false,
    onMatch: match => accumulator.addMatch(match, { skipSchemaParse: true }),
    playerKeySecretPath,
    collectedAt: patch ? iso(activeLast) : asOf,
    caveat,
    sourceId: `${platform}-${patch ?? kind}`,
    weightsByMatchId: weighting?.weightsByMatchId ?? undefined,
    weighting: weighting?.summary,
    selection: { games: activeGames.length, matches: selectMatches(path, ids), patches: activePatches, window, samplingFrame: frame },
  })
  if (meta.archiveStats.matchesKept !== activeGames.length) throw new Error(`Games changed during build of ${name}`)
  const analysis = accumulator.finalize({
    version: meta.version,
    source: meta.source,
    scope: meta.scope,
    window: meta.window,
  })
  const table = accumulator.table()
  await publishChampions({
    ...cohort,
    precomputed: { analysis, meta, table },
    outputDir: targetDir,
    detailBaseUrl: `${url}/champions`,
  })

  if (reuseKey) {
    await saveCachedSet(cacheDir, reuseKey, targetDir)
  }
  return { ...finalRow, reused: false as boolean }
}

export async function writeInventory(options: BuildOptions, sets: Awaited<ReturnType<typeof buildSet>>[]) {
  const { outputDir, asOf, minGames } = options
  const cleanSets = sets.map(set => ({
    platform: set.platform,
    kind: set.kind,
    patch: set.patch,
    asOf: set.asOf,
    patches: set.patches,
    window: set.window,
    firstStart: set.firstStart,
    lastStart: set.lastStart,
    eligibleGames: set.eligibleGames,
    heldOutGames: set.heldOutGames,
    available: set.available,
    reason: set.reason,
    indexUrl: set.indexUrl,
    weighted: set.weighted,
  }))
  const inventory = { asOf, minGames, sets: cleanSets }
  const invPath = join(outputDir, 'inventory.json')
  const invTmp = `${invPath}.tmp-${process.pid}`
  await writeFile(invTmp, JSON.stringify(inventory, null, 2) + '\n')
  await rename(invTmp, invPath)

  const files = await readdir(outputDir, { recursive: true, withFileTypes: true })
  const paths = files
    .filter(f => f.isFile() && f.name !== 'SHA256SUMS' && !f.name.includes('.tmp-'))
    .map(f => join(f.parentPath, f.name))
    .sort()
  const hashes = []
  for (const file of paths) {
    const hash = createHash('sha256').update(await readFile(file)).digest('hex')
    hashes.push(`${hash}  ${relative(outputDir, file)}`)
  }
  const sumsPath = join(outputDir, 'SHA256SUMS')
  const sumsTmp = `${sumsPath}.tmp-${process.pid}`
  await writeFile(sumsTmp, hashes.join('\n') + '\n')
  await rename(sumsTmp, sumsPath)
}

interface SerializedWeighting {
  weighted: boolean
  weights: Array<[string, number]> | null
  weightsHash: string
  reason: string | null
  summary: PeriodWeightingResult['summary']
}

interface WorkerJob {
  options: BuildOptions
  input: Input
  path: string
  scope: ReturnType<typeof scopes>[number]
  weighting?: SerializedWeighting
}

function serializeWeighting(w: PeriodWeightingResult): SerializedWeighting {
  return {
    weighted: w.weighted,
    weights: w.weightsByMatchId ? [...w.weightsByMatchId.entries()] : null,
    weightsHash: w.weightsHash,
    reason: w.reason,
    summary: w.summary,
  }
}

function deserializeWeighting(w?: SerializedWeighting): PeriodWeightingResult | undefined {
  if (!w) return undefined
  return {
    weighted: w.weighted,
    weightsByMatchId: w.weights ? new Map(w.weights) : null,
    weightsHash: w.weightsHash,
    reason: w.reason,
    summary: w.summary,
  }
}

async function runWorkerJob(job: WorkerJob): Promise<Awaited<ReturnType<typeof buildSet>>> {
  const dir = await mkdtemp(join(tmpdir(), 'champion-worker-'))
  const jobFile = join(dir, 'job.json')
  const outFile = join(dir, 'result.json')
  try {
    await writeFile(jobFile, JSON.stringify(job), 'utf8')
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--worker', jobFile, outFile], {
        stdio: 'inherit',
      })
      child.on('error', rejectPromise)
      child.on('exit', (code, signal) => {
        if (code === 0) resolvePromise()
        else rejectPromise(new Error(`Period worker for ${job.input.platform} ${job.scope.patch ?? job.scope.kind} exited with ${signal ?? code}`))
      })
    })
    return JSON.parse(await readFile(outFile, 'utf8')) as Awaited<ReturnType<typeof buildSet>>
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  if (args[0] === '--worker') {
    const job = JSON.parse(await readFile(args[1]!, 'utf8')) as WorkerJob
    const result = await buildSet(job.options, job.input, job.path, job.scope, deserializeWeighting(job.weighting))
    await writeFile(args[2]!, JSON.stringify(result), 'utf8')
    return
  }

  let configPath: string | undefined
  let cliWorkers: number | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--workers') {
      cliWorkers = Number(args[++i])
      if (!Number.isInteger(cliWorkers) || cliWorkers < 1) throw new Error(`Invalid --workers value: ${args[i]}`)
    } else if (!configPath) {
      configPath = args[i]
    } else {
      throw new Error(`Unexpected argument: ${args[i]}`)
    }
  }
  if (!configPath) throw new Error('Usage: tsx tools/champions/windows.ts <config.json> [--workers N]')

  const config = configSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
  const asOf = Date.parse(config.asOf)
  if (new Set(config.inputs.map(input => input.platform)).size !== config.inputs.length) {
    throw new Error('Group all archives for the same platform in one input')
  }
  await mkdir(config.outputDir, { recursive: true })
  const workers = defaultWorkers(cliWorkers ?? config.workers)
  const weightingEnabled = config.rankWeighting ?? true

  type ScheduledJob = { order: number; job: WorkerJob; weightingResult?: PeriodWeightingResult }
  const scheduled: ScheduledJob[] = []
  const lanes: Questions[] = []
  const experience = new Experience()
  let order = 0
  for (const input of config.inputs) {
    const path = config.skipUpdate
      ? join(config.cacheDir, `${input.platform}.ndjson`)
      : (await updateGames({ ...config, ...input })).path
    if (!config.skipUpdate) {
      console.log(`${input.platform}: store updated at ${path}`)
    }
    const rankCtx = weightingEnabled ? await loadPlatformRankContext(input, config.cacheDir) : null
    if (rankCtx?.population) {
      console.log(`${input.platform}: ladder population ${rankCtx.population.totalPlayers.toLocaleString('en-US')} accounts, est. ${Math.round(rankCtx.population.totalGameVolume).toLocaleString('en-US')} player-games/window (finished seeds; ${rankCtx.population.excludedActiveSeedAppearances} active-seed apps excluded; min transition row ${rankCtx.population.minTransitionRowCount})${rankCtx.population.masterCapped ? ` (Master capped at 10,000, min ${rankCtx.population.masterMinLp} LP)` : ''}`)
    } else if (rankCtx?.populationReason) {
      console.log(`${input.platform}: unweighted (${rankCtx.populationReason})`)
    }
    const history = new PlayerHistory()
    const scanned = await scanGames(input.platform, path, asOf, history)
    history.finish()
    const periods = scopes(scanned, asOf)
    const experienceFrom = asOf - EXPERIENCE_DAYS * day
    experience.add(history, experienceFrom, rankCtx && computePeriodWeights({
      games: scanned.filter(game => game.start >= experienceFrom),
      population: rankCtx.population, populationReason: rankCtx.populationReason, rankSources: rankCtx.rankSources,
    }).weightsByMatchId)
    for (const scope of periods) {
      const enough = scope.games.length >= config.minGames
      const current = rankCtx?.population ?? null
      const population = rankCtx && enough && scope.patch && isFinishedPatch(scope.patch, periods, config.minGames)
        ? await freezeLadderPopulation(config.cacheDir, input.platform, scope.patch, current)
        : current
      const weightingResult = weightingEnabled && enough && rankCtx
        ? computePeriodWeights({
            games: scope.games,
            population,
            populationReason: rankCtx.populationReason,
            rankSources: rankCtx.rankSources,
          })
        : undefined
      lanes[order] = enough ? measureLane(history, new Set(scope.games.map(game => game.id)), weightingResult?.weightsByMatchId) : {}
      scheduled.push({
        order: order++,
        job: {
          options: config,
          input,
          path,
          scope,
          ...(weightingResult ? { weighting: serializeWeighting(weightingResult) } : {}),
        },
        weightingResult,
      })
    }
  }

  // Largest-first scheduling so the heaviest period (e.g. EUW1 30d) starts immediately.
  const queue = [...scheduled].sort((a, b) => b.job.scope.games.length - a.job.scope.games.length || a.order - b.order)
  const results = new Array<Awaited<ReturnType<typeof buildSet>>>(scheduled.length)
  const useWorkers = workers > 1 && queue.filter(item => item.job.scope.games.length >= config.minGames).length > 1
  console.log(`Building ${scheduled.length} periods with concurrency=${useWorkers ? workers : 1}`)

  let next = 0
  const runNext = async () => {
    while (next < queue.length) {
      const item = queue[next++]!
      const { input, path, scope } = item.job
      const t0 = performance.now()
      const set = useWorkers && scope.games.length >= config.minGames
        ? await runWorkerJob(item.job)
        : await buildSet(config, input, path, scope, item.weightingResult)
      const sec = ((performance.now() - t0) / 1000).toFixed(1)
      const weightLabel = item.weightingResult
        ? (item.weightingResult.weighted ? `, weighted (deff=${item.weightingResult.summary.designEffect.toFixed(2)})` : ', unweighted')
        : ''
      const status = !set.available ? ', too few to publish' : ('reused' in set && set.reused ? ', reused' : '')
      console.log(`${set.platform} ${set.patch ?? set.kind}: ${set.eligibleGames} games${weightLabel}${status} (${sec}s)`)
      results[item.order] = set
    }
  }

  await Promise.all(Array.from({ length: useWorkers ? Math.min(workers, queue.length) : 1 }, runNext))
  // Added after the build so that finished patches stay reusable while these results change every night.
  const experienced = experience.results()
  for (const [i, set] of results.entries()) {
    if (set.available) await addQuestions(join(config.outputDir, set.platform, set.patch ?? set.kind, 'index.json'), lanes[i]!, experienced)
  }
  await writeInventory(config, results)
  const removed = await pruneCachedSets(config.cacheDir)
  if (removed) console.log(`Removed ${removed} cached periods unused for ${CACHE_DAYS} days`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli()
}
