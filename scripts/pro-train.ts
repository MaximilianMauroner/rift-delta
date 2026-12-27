import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertProPublication, parseProPublication } from '../src/domains/rankings/build.ts'
import { canonicalTeamNameFor } from '../src/domains/rankings/internal/evidence/teamIdentity.ts'
import { compareCodeUnits } from '../src/shared/codeUnitOrder.mjs'

type ProPublication = ReturnType<typeof parseProPublication>
import {
  loadProModelByDigest,
  PRO_MODEL_POINTER_KEY,
  readProModelPointer,
  uploadProModel,
  type BucketJsonReader,
  type ProModelPointer,
} from './pro-model-release.ts'
import {
  bucketConfigFromEnv,
  createBucketClient,
  readActiveRawSourceAuthority,
  readBucketJson,
  writeBucketJson,
  type BucketClient,
  type BucketStorageConfig,
} from './railway-bucket.mjs'
import {
  materializeRawSourceReceipt,
  type RawSourceReceipt,
  type ReconstructedRawSources,
} from './raw-source-storage.mjs'
import { readProcessPeakRssBytes } from './refresh-worker-memory.mjs'

/**
 * Cadence for scheduled P1 retraining: the Railway cron runs daily, and the job exits
 * immediately after reading pro-models/current.json unless at least 71 hours have elapsed
 * since trainedAt (allowing up to 1 hour of cron start-time jitter on a 3-day schedule).
 */
export const PRO_TRAIN_CADENCE_HOURS = 71
export const PRO_TRAIN_TIMEOUT_MS = 10 * 60_000

/**
 * Automatic gate limits for candidate P1 publications.
 * Every limit lives here with the reason it exists so rejections are transparent and reviewable.
 */
export const PRO_MODEL_CHECK_LIMITS = {
  /** Elo-scale predictive ratings outside [0, 4000] indicate divergence or corrupt scaling (real teams sit ~800..2200). */
  minRating: 0,
  maxRating: 4000,
  /** 1-sigma predictive uncertainty above 1000 Elo indicates a broken variance update (typical range 20..300). */
  maxUncertainty: 1000,
  /**
   * Oracle sometimes deletes duplicate or voided games. Losing up to 0.5% of the known games is a correction,
   * losing more means a truncated archive. A strict "never fewer games" rule would block every training in a break.
   */
  maxMissingGameShare: 0.005,
  /** Deleting the newest game moves the end of the data back. Three days covers one match weekend. */
  maxThroughRollbackMs: 3 * 24 * 60 * 60_000,
  /** The match files know nearly every result. Below 90% the files and the model do not belong together, so nothing can be scored. */
  minScoredGameShare: 0.9,
  /** Allow at most 2% of previously known teams to vanish (covers rare team renames or upstream removals without hiding a truncated archive). */
  maxMissingTeamShare: 0.02,
  /**
   * Walk-forward pre-game predictions on overlapping games should be nearly identical across retrains.
   * Up to 0.02 mean absolute difference and at most 5% of overlapping games shifting by > 0.05 allows
   * minor upstream Oracle corrections while catching broken or mismatched model runs.
   */
  maxSharedPredictionMeanAbsDiff: 0.02,
  sharedPredictionOutlierDiff: 0.05,
  maxSharedPredictionOutlierShare: 0.05,
  /** Log loss on overlapping games must not worsen by more than 0.005 nats compared with the currently selected file. */
  maxLogLossRegression: 0.005,
  /** Accuracy on overlapping games must not drop by more than 0.005 (0.5 pp) compared with the currently selected file. */
  maxAccuracyRegression: 0.005,
  /** Clip probability away from 0/1 when computing log loss so an exact 0 or 1 never produces Infinity/NaN. */
  probabilityEpsilon: 1e-12,
} as const

export type ProModelCheckLimits = typeof PRO_MODEL_CHECK_LIMITS

export type ProModelCheckSummary = {
  passed: boolean
  games: number
  teams: number
  throughMs: number
  previousGames: number | null
  sharedGames: number | null
  missingTeams: number | null
  missingTeamShare: number | null
  meanAbsPredictionDiff: number | null
  outlierShare: number | null
  scoredSharedGames: number | null
  currentLogLoss: number | null
  candidateLogLoss: number | null
  currentAccuracy: number | null
  candidateAccuracy: number | null
  reason?: string
  detail?: string
}

export type ProTrainMetric = {
  result: 'trained' | 'unchanged' | 'rejected' | 'failed'
  seconds: number
  peakMemoryBytes: number
  games: number | null
  throughMs: number | null
  digest: string | null
  reason: string | null
}

export class ProTrainRejectionError extends Error {
  readonly reason: string
  readonly summary: ProModelCheckSummary

  constructor(reason: string, detail: string, summary: ProModelCheckSummary) {
    super(`Candidate Pro model rejected (${reason}): ${detail}`)
    this.name = 'ProTrainRejectionError'
    this.reason = reason
    this.summary = summary
  }
}

/** Stable digest over only the match files (Oracle, Leaguepedia, LoL Esports) in a raw receipt. */
export function matchFilesDigest(receipt: RawSourceReceipt): string {
  const payload = {
    oracle: [...receipt.oracle]
      .sort((a, b) => compareCodeUnits(a.sourceFileName, b.sourceFileName))
      .map((entry) => ({ sourceFileName: entry.sourceFileName, effectiveOracleDigest: entry.effectiveOracleDigest })),
    leaguepedia: [...receipt.leaguepedia]
      .sort((a, b) => compareCodeUnits(a.sourceFileName, b.sourceFileName))
      .map((entry) => ({ sourceFileName: entry.sourceFileName, contentSha256: entry.contentSha256 })),
    lolesports: [...receipt.lolesports]
      .sort((a, b) => compareCodeUnits(a.sourceFileName, b.sourceFileName))
      .map((entry) => ({ sourceFileName: entry.sourceFileName, contentSha256: entry.contentSha256 })),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export type OracleOutcome = { blueWon: 0 | 1; red: string | undefined }

/** The blue-side result and the red team of every Oracle game, as the match files state them now. */
export function extractOracleOutcomes(reconstructed: Pick<ReconstructedRawSources, 'oracle'>): Map<string, OracleOutcome> {
  const outcomes = new Map<string, OracleOutcome>()
  for (const entry of reconstructed.oracle) {
    const indexes = Object.fromEntries(entry.source.header.map((name, i) => [name.trim().toLowerCase(), i]))
    const sideIdx = indexes.side
    const posIdx = indexes.position
    const resultIdx = indexes.result
    const teamIdx = indexes.teamname
    if (sideIdx === undefined || resultIdx === undefined) continue
    for (const game of entry.source.games) {
      let blueRow: string[] | undefined
      for (const row of game.rows) {
        if (row[sideIdx]?.trim().toLowerCase() !== 'blue') continue
        if (posIdx !== undefined && row[posIdx]?.trim().toLowerCase() === 'team') {
          blueRow = row
          break
        }
        blueRow ??= row
      }
      if (!blueRow) continue
      const raw = blueRow[resultIdx]?.trim()
      const redRow = game.rows.find((row) => row[sideIdx]?.trim().toLowerCase() === 'red')
      const red = teamIdx === undefined ? undefined : redRow?.[teamIdx]?.trim()
      if (raw === '1' || raw === '0') outcomes.set(game.gameId, { blueWon: raw === '1' ? 1 : 0, red })
    }
  }
  return outcomes
}

function emptySummary(overrides: Partial<ProModelCheckSummary> = {}): ProModelCheckSummary {
  return {
    passed: false,
    games: 0,
    teams: 0,
    throughMs: 0,
    previousGames: null,
    sharedGames: null,
    missingTeams: null,
    missingTeamShare: null,
    meanAbsPredictionDiff: null,
    outlierShare: null,
    scoredSharedGames: null,
    currentLogLoss: null,
    candidateLogLoss: null,
    currentAccuracy: null,
    candidateAccuracy: null,
    ...overrides,
  }
}

function checkRange(candidate: ProPublication, limits: ProModelCheckLimits): string | undefined {
  const inRatingRange = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= limits.minRating && value <= limits.maxRating
  const inUncertaintyRange = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= limits.maxUncertainty
  const inProbRange = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1

  const teamEntries: Array<[string, ProPublication['teams'][string]]> = Object.entries(candidate.teams)
  if (candidate.priorDefault) teamEntries.push(['priorDefault', candidate.priorDefault])
  for (const [name, row] of teamEntries) {
    if (!inRatingRange(row.predictiveRating)) return `team ${name} predictiveRating out of range`
    if (!inUncertaintyRange(row.predictiveUncertainty)) return `team ${name} predictiveUncertainty out of range`
    if (row.withinLeagueUncertainty !== undefined && !inUncertaintyRange(row.withinLeagueUncertainty)) {
      return `team ${name} withinLeagueUncertainty out of range`
    }
    if (row.leagueBridgeUncertainty !== undefined && !inUncertaintyRange(row.leagueBridgeUncertainty)) {
      return `team ${name} leagueBridgeUncertainty out of range`
    }
    if (!Number.isFinite(row.leagueVariance) || row.leagueVariance < 0) return `team ${name} leagueVariance out of range`
    if (!Number.isFinite(row.rawLogit)) return `team ${name} rawLogit is not finite`
  }

  const predictions = candidate.gamePredictions
  if (!predictions || typeof predictions !== 'object' || Object.keys(predictions).length === 0) {
    return 'gamePredictions must be non-empty'
  }
  for (const [gameId, entry] of Object.entries(predictions)) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || entry[0].length === 0 || !inProbRange(entry[1])) {
      return `gamePredictions[${gameId}] out of range`
    }
  }

  if (candidate.seriesPredictions) {
    for (const [gameId, entry] of Object.entries(candidate.seriesPredictions)) {
      if (
        !Array.isArray(entry)
        || entry.length !== 3
        || typeof entry[0] !== 'string'
        || entry[0].length === 0
        || (entry[1] !== 1 && entry[1] !== 3 && entry[1] !== 5)
        || !inProbRange(entry[2])
      ) {
        return `seriesPredictions[${gameId}] out of range`
      }
    }
  }

  for (const [team, byDate] of Object.entries(candidate.history ?? {})) {
    for (const [date, rating] of Object.entries(byDate ?? {})) {
      if (!inRatingRange(rating)) return `history[${team}][${date}] out of range`
    }
  }

  for (const [team, byGame] of Object.entries(candidate.gameHistory ?? {})) {
    for (const [gameId, pair] of Object.entries(byGame ?? {})) {
      if (!Array.isArray(pair) || pair.length !== 2 || !inRatingRange(pair[0]) || !inRatingRange(pair[1])) {
        return `gameHistory[${team}][${gameId}] out of range`
      }
    }
  }

  return undefined
}

export function validateProCandidate({
  candidateText,
  nowMs,
  current,
  gameOutcomes,
  limits = PRO_MODEL_CHECK_LIMITS,
}: {
  candidateText: string
  nowMs: number
  current?: ProPublication
  gameOutcomes: Map<string, OracleOutcome>
  limits?: ProModelCheckLimits
}): { ok: true; candidate: ProPublication; summary: ProModelCheckSummary } | { ok: false; reason: string; detail: string; summary: ProModelCheckSummary } {
  let candidate: ProPublication
  try {
    candidate = parseProPublication(candidateText)
    assertProPublication(candidate, nowMs)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      reason: 'invalid-publication',
      detail,
      summary: emptySummary({ reason: 'invalid-publication', detail }),
    }
  }

  const candidateGames = Object.keys(candidate.gamePredictions ?? {}).length
  const candidateTeamCount = Object.keys(candidate.teams).length
  const base = emptySummary({
    games: candidateGames,
    teams: candidateTeamCount,
    throughMs: candidate.throughMs,
  })

  const rangeIssue = checkRange(candidate, limits)
  if (rangeIssue) {
    return {
      ok: false,
      reason: 'out-of-range',
      detail: rangeIssue,
      summary: { ...base, reason: 'out-of-range', detail: rangeIssue },
    }
  }

  const scorable = Object.keys(candidate.gamePredictions ?? {}).filter((gameId) => gameOutcomes.has(gameId)).length
  if (gameOutcomes.size === 0 || scorable < limits.minScoredGameShare * Math.max(candidateGames, gameOutcomes.size)) {
    const detail = `only ${scorable} of ${candidateGames} predicted and ${gameOutcomes.size} finished games match`
    return { ok: false, reason: 'games-unmatched', detail, summary: { ...base, reason: 'games-unmatched', detail } }
  }

  if (!current) {
    return { ok: true, candidate, summary: { ...base, passed: true } }
  }

  const currentPredictions = current.gamePredictions ?? {}
  const currentGames = Object.keys(currentPredictions).length
  base.previousGames = currentGames

  const candidatePredictions = candidate.gamePredictions ?? {}
  const sharedIds = Object.keys(currentPredictions).filter((gameId) => Object.hasOwn(candidatePredictions, gameId))
  base.sharedGames = sharedIds.length
  const missingGames = currentGames - sharedIds.length
  if (missingGames > limits.maxMissingGameShare * currentGames) {
    const detail = `candidate lost ${missingGames} of ${currentGames} known games`
    return { ok: false, reason: 'games-decreased', detail, summary: { ...base, reason: 'games-decreased', detail } }
  }

  if (candidate.throughMs < current.throughMs - limits.maxThroughRollbackMs) {
    const detail = `candidate throughMs ${candidate.throughMs} precedes current ${current.throughMs}`
    return { ok: false, reason: 'through-ms-regressed', detail, summary: { ...base, reason: 'through-ms-regressed', detail } }
  }

  const currentTeams = Object.keys(current.teams)
  const candidateTeams = new Set(Object.keys(candidate.teams).map(canonicalTeamNameFor))
  const missingTeams = currentTeams.filter((team) => !candidateTeams.has(canonicalTeamNameFor(team))).length
  const missingTeamShare = currentTeams.length > 0 ? missingTeams / currentTeams.length : 0
  base.missingTeams = missingTeams
  base.missingTeamShare = Number(missingTeamShare.toFixed(6))
  if (missingTeamShare > limits.maxMissingTeamShare) {
    const detail = `${missingTeams}/${currentTeams.length} (${(missingTeamShare * 100).toFixed(2)}%) previously known teams missing`
    return { ok: false, reason: 'missing-teams', detail, summary: { ...base, reason: 'missing-teams', detail } }
  }

  let absDiffSum = 0
  let outliers = 0
  let scoredShared = 0
  let currentLossSum = 0
  let candidateLossSum = 0
  let currentCorrect = 0
  let candidateCorrect = 0
  const eps = limits.probabilityEpsilon
  const clip = (p: number) => Math.min(1 - eps, Math.max(eps, p))

  for (const gameId of sharedIds) {
    const [curBlue, rawCurP] = currentPredictions[gameId]!
    const [candBlue, candP] = candidatePredictions[gameId]!
    const result = gameOutcomes.get(gameId)
    // The result and the new prediction both use today's sides. Turn the old one only if its blue team is
    // the red team now. Any other new name is a renamed team on the same side.
    const swapped = result?.red !== undefined && canonicalTeamNameFor(curBlue) !== canonicalTeamNameFor(candBlue)
      && canonicalTeamNameFor(curBlue) === canonicalTeamNameFor(result.red)
    const curP = swapped ? 1 - rawCurP : rawCurP
    const diff = Math.abs(candP - curP)
    absDiffSum += diff
    if (diff > limits.sharedPredictionOutlierDiff) outliers += 1

    if (result) {
      const outcome = result.blueWon
      scoredShared += 1
      const cCur = clip(curP)
      const cCand = clip(candP)
      currentLossSum += -(outcome * Math.log(cCur) + (1 - outcome) * Math.log(1 - cCur))
      candidateLossSum += -(outcome * Math.log(cCand) + (1 - outcome) * Math.log(1 - cCand))
      if ((curP >= 0.5 ? 1 : 0) === outcome) currentCorrect += 1
      if ((candP >= 0.5 ? 1 : 0) === outcome) candidateCorrect += 1
    }
  }

  const meanAbsDiff = sharedIds.length > 0 ? absDiffSum / sharedIds.length : 0
  const outlierShare = sharedIds.length > 0 ? outliers / sharedIds.length : 0
  base.meanAbsPredictionDiff = Number(meanAbsDiff.toFixed(6))
  base.outlierShare = Number(outlierShare.toFixed(6))
  base.scoredSharedGames = scoredShared

  if (scoredShared > 0) {
    base.currentLogLoss = Number((currentLossSum / scoredShared).toFixed(6))
    base.candidateLogLoss = Number((candidateLossSum / scoredShared).toFixed(6))
    base.currentAccuracy = Number((currentCorrect / scoredShared).toFixed(6))
    base.candidateAccuracy = Number((candidateCorrect / scoredShared).toFixed(6))
  }

  if (meanAbsDiff > limits.maxSharedPredictionMeanAbsDiff || outlierShare > limits.maxSharedPredictionOutlierShare) {
    const detail = `shared predictions diverged (meanAbsDiff=${meanAbsDiff.toFixed(4)}, outlierShare=${outlierShare.toFixed(4)})`
    return {
      ok: false,
      reason: 'shared-predictions-diverged',
      detail,
      summary: { ...base, reason: 'shared-predictions-diverged', detail },
    }
  }

  if (scoredShared > 0) {
    const logLossDelta = candidateLossSum / scoredShared - currentLossSum / scoredShared
    if (logLossDelta > limits.maxLogLossRegression) {
      const detail = `shared-game log loss worsened by ${logLossDelta.toFixed(5)} (${(currentLossSum / scoredShared).toFixed(5)} -> ${(candidateLossSum / scoredShared).toFixed(5)})`
      return { ok: false, reason: 'log-loss-regressed', detail, summary: { ...base, reason: 'log-loss-regressed', detail } }
    }
    const accuracyDrop = currentCorrect / scoredShared - candidateCorrect / scoredShared
    if (accuracyDrop > limits.maxAccuracyRegression) {
      const detail = `shared-game accuracy dropped by ${(accuracyDrop * 100).toFixed(2)}pp (${((currentCorrect / scoredShared) * 100).toFixed(2)}% -> ${((candidateCorrect / scoredShared) * 100).toFixed(2)}%)`
      return { ok: false, reason: 'accuracy-regressed', detail, summary: { ...base, reason: 'accuracy-regressed', detail } }
    }
  }

  return { ok: true, candidate, summary: { ...base, passed: true } }
}

export type PythonTrainerInput = {
  dataDir: string
  outDir: string
  timeoutMs: number
  env: NodeJS.ProcessEnv
}

export type PythonTrainerResult = {
  proJsonPath?: string
  peakRssBytes?: number
}

export async function defaultRunPythonTrainer({ dataDir, outDir, timeoutMs, env }: PythonTrainerInput): Promise<PythonTrainerResult> {
  const pythonBin = env.PRO_TRAIN_PYTHON?.trim() || 'python3'
  const mlRoot = resolve('tools/ml')
  const pythonPath = env.PYTHONPATH ? `${mlRoot}${delimiter}${env.PYTHONPATH}` : mlRoot
  // The trainer only reads local files, so it never receives the bucket credentials.
  const passed = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'RAILWAY_SERVICE_ID', 'RAILWAY_ENVIRONMENT_ID']
  const childEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(passed.filter((name) => env[name] !== undefined).map((name) => [name, env[name]])),
    PYTHONPATH: pythonPath,
    OPENBLAS_NUM_THREADS: '1',
    OMP_NUM_THREADS: '1',
    MKL_NUM_THREADS: '1',
    RIFT_PRO_SCHEDULED_TRAIN: '1',
  }

  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      pythonBin,
      ['-m', 'rift_ml.pro.scheduled', '--data-dir', dataDir, '--out-dir', outDir],
      {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timeout = setTimeout(() => {
      timedOut = true
      killTimer = setTimeout(() => {
        terminateTree(child, 'SIGKILL')
      }, 5_000)
      killTimer.unref()
      terminateTree(child, 'SIGTERM')
    }, timeoutMs)
    timeout.unref()

    child.on('error', (error) => {
      clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
      rejectRun(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
      if (timedOut) {
        rejectRun(new Error(`Pro training child exceeded ${timeoutMs}ms (exited with ${code ?? signal})`))
        return
      }
      if (code !== 0) {
        const detail = stderr.trim().split('\n').slice(-5).join(' | ')
        rejectRun(new Error(`Pro training child exited with ${code ?? signal}${detail ? `: ${detail}` : ''}`))
        return
      }
      const lines = stdout.trim().split('\n').filter(Boolean)
      const lastLine = lines.at(-1)
      let parsed: Record<string, unknown> = {}
      if (lastLine) {
        try {
          parsed = JSON.parse(lastLine) as Record<string, unknown>
        } catch {
          // Ignore non-JSON stdout lines; we read pro.json directly.
        }
      }
      resolveRun({
        proJsonPath: typeof parsed.proJson === 'string' ? parsed.proJson : join(outDir, 'pro.json'),
        peakRssBytes: typeof parsed.peakRssBytes === 'number' && Number.isFinite(parsed.peakRssBytes) ? parsed.peakRssBytes : undefined,
      })
    })
  })
}

function terminateTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals) {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Process group already exited.
    }
  }
  child.kill(signal)
}

function safeNodePeakRssBytes(): number {
  try {
    return readProcessPeakRssBytes()
  } catch {
    return process.memoryUsage().rss
  }
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** Digest of the P1 file behind the live pages, or undefined when they use another model. */
async function liveProModelDigest(
  generationId: string,
  { config, client, readRemote }: { config: BucketStorageConfig; client: BucketClient; readRemote: BucketJsonReader },
): Promise<string | undefined> {
  const manifest = await readRemote(`generations/${generationId}/manifest.json`, { config, client })
  if (!manifest.found) throw new Error('The live generation has no manifest to compare the new Pro model with')
  const model = manifest.value?.model as { version?: string; configHash?: string } | undefined
  return model?.version === 'p1-state-space-v1' ? model.configHash : undefined
}

export type RunProTrainOptions = {
  env?: NodeJS.ProcessEnv
  now?: () => Date
  monotonicNow?: () => number
  logger?: Pick<Console, 'log' | 'warn' | 'error'>
  bucketConfig?: BucketStorageConfig | { enabled: false; missing: string[] }
  bucketClient?: BucketClient | null
  readRemote?: BucketJsonReader
  writeRemote?: typeof writeBucketJson
  readRawAuthority?: typeof readActiveRawSourceAuthority
  materializeRaw?: typeof materializeRawSourceReceipt
  loadCurrentModel?: typeof loadProModelByDigest
  uploadModel?: typeof uploadProModel
  runPython?: (input: PythonTrainerInput) => Promise<PythonTrainerResult>
  beforePointerWrite?: (input: { digest: string; proJsonPath: string }) => void | Promise<void>
  limits?: ProModelCheckLimits
}

export async function runProTrain(options: RunProTrainOptions = {}): Promise<{
  status: 'trained' | 'unchanged'
  reason?: string
  digest?: string
  pointer?: ProModelPointer
  metric: ProTrainMetric
}> {
  const env = options.env ?? process.env
  const now = options.now ?? (() => new Date())
  const monotonicNow = options.monotonicNow ?? (() => performance.now())
  const logger = options.logger ?? console
  const startedAt = monotonicNow()
  const readRemote = options.readRemote ?? readBucketJson
  const writeRemote = options.writeRemote ?? writeBucketJson
  const readRawAuthority = options.readRawAuthority ?? readActiveRawSourceAuthority
  const materializeRaw = options.materializeRaw ?? materializeRawSourceReceipt
  const loadCurrentModel = options.loadCurrentModel ?? loadProModelByDigest
  const uploadModel = options.uploadModel ?? uploadProModel
  const runPython = options.runPython ?? defaultRunPythonTrainer
  const limits = options.limits ?? PRO_MODEL_CHECK_LIMITS
  const minIntervalMs = numberEnv(env, 'PRO_TRAIN_MIN_INTERVAL_HOURS', PRO_TRAIN_CADENCE_HOURS) * 60 * 60_000
  const timeoutMs = numberEnv(env, 'PRO_TRAIN_TIMEOUT_MS', PRO_TRAIN_TIMEOUT_MS)
  const force = env.PRO_TRAIN_FORCE === 'true'

  let result: ProTrainMetric['result'] = 'failed'
  let games: number | null = null
  let throughMs: number | null = null
  let digest: string | null = null
  let reason: string | null = null
  let childPeakRssBytes = 0
  let workDir: string | undefined

  const buildMetric = (): ProTrainMetric => ({
    result,
    seconds: Number(((monotonicNow() - startedAt) / 1000).toFixed(3)),
    peakMemoryBytes: Math.max(safeNodePeakRssBytes(), childPeakRssBytes),
    games,
    throughMs,
    digest,
    reason,
  })

  try {
    const config = options.bucketConfig ?? bucketConfigFromEnv(env)
    const client = options.bucketClient ?? createBucketClient(config)
    if (!config.enabled || !client) {
      reason = 'bucket-unconfigured'
      const missing = 'missing' in config ? config.missing.join(', ') : 'credentials'
      throw new Error(`Ranking bucket is not configured: ${missing}`)
    }
    const storageConfig = config as BucketStorageConfig
    const nowDate = now()
    const nowMs = nowDate.getTime()
    const nowIso = nowDate.toISOString()

    // 1. Read only the pointer first so non-due days exit immediately with a single bucket GET.
    const pointerState = await readProModelPointer({ config: storageConfig, client, readRemote })
    if (pointerState.found) {
      games = pointerState.pointer.games
      throughMs = pointerState.pointer.throughMs
      digest = pointerState.pointer.sha256
      const elapsedMs = nowMs - Date.parse(pointerState.pointer.trainedAt)
      if (!force && elapsedMs < minIntervalMs) {
        result = 'unchanged'
        reason = 'not-due-yet'
        return { status: 'unchanged', reason: 'not-due-yet', digest: pointerState.pointer.sha256, pointer: pointerState.pointer, metric: buildMetric() }
      }
    }

    // 2. Read the live raw source authority and stop without downloading/training if match files are unchanged.
    const activeRaw = await readRawAuthority({ config: storageConfig, client })
    if (!activeRaw.found) {
      reason = 'raw-authority-missing'
      throw new Error(`Active raw source authority is unavailable: ${activeRaw.reason}`)
    }
    const currentMatchDigest = matchFilesDigest(activeRaw.receipt)
    if (pointerState.found && !force) {
      const prevMatchDigest = pointerState.pointer.source.matchFilesDigest
      const sameSource = prevMatchDigest
        ? prevMatchDigest === currentMatchDigest
        : pointerState.pointer.source.rawIdentityDigest === activeRaw.receipt.rawIdentityDigest
      if (sameSource) {
        result = 'unchanged'
        reason = 'match-files-unchanged'
        return { status: 'unchanged', reason: 'match-files-unchanged', digest: pointerState.pointer.sha256, pointer: pointerState.pointer, metric: buildMetric() }
      }
    }

    // 3. Materialize verified raw match files and load the currently selected Pro model for comparison.
    workDir = await mkdtemp(join(tmpdir(), 'pro-train-'))
    const rawDir = join(workDir, 'raw')
    const outDir = join(workDir, 'out')
    const materialized = await materializeRaw({
      receipt: activeRaw.receipt,
      objectResolver: activeRaw.objectResolver,
      destinationDir: rawDir,
      generatedAt: nowIso,
    })
    const gameOutcomes = extractOracleOutcomes(materialized)
    // The first run has no pointer yet, so it compares with the P1 file behind the live pages.
    const baselineDigest = pointerState.found
      ? pointerState.pointer.sha256
      : await liveProModelDigest(activeRaw.receipt.generationId, { config: storageConfig, client, readRemote })
    const currentModel = baselineDigest
      ? await loadCurrentModel(baselineDigest, { config: storageConfig, client })
      : undefined

    // 4. Run Python P1 training in a bounded child process.
    const pyResult = await runPython({ dataDir: workDir, outDir, timeoutMs, env })
    if (pyResult.peakRssBytes && Number.isFinite(pyResult.peakRssBytes)) {
      childPeakRssBytes = pyResult.peakRssBytes
    }
    const proJsonPath = pyResult.proJsonPath ?? join(outDir, 'pro.json')
    const candidateText = await readFile(proJsonPath, 'utf8')

    // 5. Run all automatic checks before uploading or updating the pointer.
    const check = validateProCandidate({
      candidateText,
      nowMs,
      current: currentModel,
      gameOutcomes,
      limits,
    })
    games = check.summary.games
    throughMs = check.summary.throughMs
    if (!check.ok) {
      result = 'rejected'
      reason = check.reason
      throw new ProTrainRejectionError(check.reason, check.detail, check.summary)
    }

    // 6. Upload under SHA-256 first, then conditionally update pro-models/current.json.
    const uploadedDigest = await uploadModel(proJsonPath, { config: storageConfig, client })
    digest = uploadedDigest
    if (options.beforePointerWrite) {
      await options.beforePointerWrite({ digest: uploadedDigest, proJsonPath })
    }

    const nextPointer: ProModelPointer = {
      schemaVersion: 1,
      sha256: uploadedDigest,
      previousSha256: baselineDigest ?? null,
      trainedAt: nowIso,
      throughMs: check.candidate.throughMs,
      games: check.summary.games,
      source: {
        generationId: activeRaw.receipt.generationId,
        rawIdentityDigest: activeRaw.receipt.rawIdentityDigest,
        sourceReceiptDigest: activeRaw.receipt.sourceReceiptDigest,
        matchFilesDigest: currentMatchDigest,
      },
      checks: check.summary,
    }
    const write = await writeRemote(PRO_MODEL_POINTER_KEY, nextPointer, {
      config: storageConfig,
      client,
      ...(pointerState.found && pointerState.etag ? { ifMatch: pointerState.etag } : { ifNoneMatch: '*' }),
    })
    if (!write.written) {
      reason = write.conflict ? 'pointer-conflict' : 'pointer-write-failed'
      throw new Error(write.conflict
        ? `Concurrent update detected while writing ${PRO_MODEL_POINTER_KEY}`
        : `Unable to write ${PRO_MODEL_POINTER_KEY}`)
    }

    result = 'trained'
    reason = null
    return { status: 'trained', digest: uploadedDigest, pointer: nextPointer, metric: buildMetric() }
  } catch (error) {
    if (result !== 'rejected') {
      result = 'failed'
      reason ??= error instanceof Error ? error.name : 'error'
    }
    throw error
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    }
    logger.log(`PRO_TRAIN_METRIC ${JSON.stringify(buildMetric())}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runProTrain().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
