import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { importRankingSourceData } from '../../scripts/rankings/source-input.ts'
import { buildRankingModel } from '../../src/domains/rankings/build.ts'
import { seriesWinProbability } from '../../src/domains/rankings/read.ts'
import { deriveTournamentInstances } from '../../src/domains/rankings/evidence.ts'
import { buildEvaluationData, requireEvaluationGeneratedAt } from './lib/rankingEvaluationData.ts'
import { neuralHistory } from './lib/proNeuralHistory.ts'
import { developmentPayload, residualColumns, residualFeatures } from './lib/proResidualFeatures.ts'
import { compareEvaluationExports, summarizeEvaluation, type EvaluationRow } from './lib/rankingEvaluation.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const [command, manifestPath, output, lockPath] = process.argv.slice(2)
const neural = command === 'prepare-neural' || command === 'score-neural'
const mode = neural ? command.split('-')[0] : command
if (!manifestPath || !output || (mode !== 'prepare' && !(mode === 'score' && lockPath))) {
  throw new Error('Expected prepare[-neural] <manifest> <dev.json> or score[-neural] <manifest> <report.json> <lock.json>')
}
const protocol = JSON.parse(await readFile(new URL('./ranking-accuracy-protocol.json', import.meta.url), 'utf8'))
const source = await importRankingSourceData({ manifestPath, includeMatch: m => m.date < (mode === 'prepare' ? '2026-01-01' : '2027-01-01') })
const { matches, teams } = source
if (!matches.length || matches.some(m => m.sourceProvider === 'seed')) throw new Error('Expected retained games')
const generatedAt = requireEvaluationGeneratedAt(source.manifest?.generatedAt)
const instances = deriveTournamentInstances({ matches, scheduleReferences: source.tournamentScheduleReferences, generatedAt })
const byId = new Map(instances.map(i => [i.id, { status: i.status, boundaryDate: i.boundaryDate,
  ratedThroughDate: i.ratedThroughDate, dataLag: i.dataLag, resultCoverageComplete: i.resultCoverageComplete }]))
const model = buildRankingModel(matches, teams, { tournamentLifecycles: byId })
const sourceIdentity = sha(JSON.stringify(matches))
const data = buildEvaluationData({ matches, teams, tournamentLifecycles: { generatedAt, byId } }, model.predictions,
  { sourceIdentity, scoreStart: '2025-01-01' })
const { x: features, series } = residualFeatures(matches, model.predictions, data)
const raw = mode === 'score' ? await readFile(lockPath, 'utf8') : ''
const fitted = raw ? JSON.parse(raw) : undefined
if (mode === 'score' && (!fitted?.lock || !Array.isArray(fitted.columns) ||
  !Array.isArray(fitted.trials) || !fitted.trials.length)) throw new Error('Expected a fitted report with trials')
const useHistory = neural && (!fitted || fitted.columns.length > residualColumns.length)
const history = useHistory ? neuralHistory(matches, model.predictions, data.rows) : undefined
if (history) {
  for (const [id, values] of history.x) features.get(id)!.push(...values)
}
const dev = developmentPayload(data.rows, features, protocol.folds, history?.columns)
const payload = JSON.stringify(dev)
if (mode === 'prepare') {
  await writeFile(output, payload, { mode: 0o600, flag: 'wx' })
  console.log(sha(payload), dev.x.length, dev.folds.map(f => [f.fit.length, f.validation.length]))
} else {
  const weights: number[] = fitted.lock.weights
  const trials: { name: string; family: string; penalty: number; pooled: { logLoss: number } }[] = fitted.trials
  const best = trials.toSorted((a, b) => a.pooled.logLoss - b.pooled.logLoss)[0]
  const validModel = neural ? best.name === fitted.lock.config?.name && typeof best.name === 'string' :
    Array.isArray(weights) && weights.length === dev.columns.length && weights.every(Number.isFinite) &&
    best.family === fitted.lock.family && best.penalty === fitted.lock.penalty
  if (fitted.inputSha256 !== sha(payload) || fitted.lock.count !== dev.y.length ||
    JSON.stringify(fitted.columns) !== JSON.stringify(dev.columns) || !validModel ||
    trials.length > protocol.maximumJointFitTrials) throw new Error(`Invalid lock or changed development prefix: ${sha(payload)}`)
  const devEvents = new Set(data.rows.filter(r => r.date < '2026-01-01').map(r => r.eventId))
  const target = (row: EvaluationRow) => row.date >= '2026-01-01' && !devEvents.has(row.eventId)
  const games = new Map(matches.map(m => [m.id, m]))
  const predictions = new Map(model.predictions.map(p => [p.id, p]))
  const bySeries = new Map([...series.values()].map(item => [item.id, item]))
  const annotate = (row: EvaluationRow) => {
    const item = bySeries.get(row.seriesId)!
    const match = games.get(row.id) ?? item.games[0]
    const p = predictions.get(match.id)!
    const stable = [p.teamARosterContinuity, p.teamBRosterContinuity].every(c => c === 1)
    const known = [p.teamARosterContinuity, p.teamBRosterContinuity].every(c => c !== undefined)
    const quarter = Math.ceil(Number(row.date.slice(5, 7)) / 3)
    return { ...row, segments: [...new Set([...row.segments, `event:${row.eventId}`, `format:Bo${item.format}`,
      `formatConfidence:${item.formatConfidence}`, `period:Q${quarter}`, `competition:${match.league}`,
      `priorContinuity:${!known ? 'unknown' : stable ? 'both-full' : 'below-full'}`,
      ...[match.teamARegion ?? teams[match.teamA]?.region, match.teamBRegion ?? teams[match.teamB]?.region]
        .map(region => `region:${region ?? 'unknown'}`)])] }
  }
  const rows = data.rows.filter(target).map(annotate)
  const probabilities = new Map<string, number>()
  if (neural) {
    const input = JSON.stringify({ lock: fitted.lock, columns: dev.columns, x: rows.map(row => features.get(row.id)) })
    const script = fileURLToPath(new URL('./pro_neural.py', import.meta.url))
    const result = JSON.parse(execFileSync('python3', [script, '--predict'], { input, encoding: 'utf8' }))
    if (!Array.isArray(result) || result.length !== rows.length || !result.every(p => Number.isFinite(p) && p >= 0 && p <= 1)) {
      throw new Error('Invalid neural predictions')
    }
    rows.forEach((row, i) => probabilities.set(row.id, result[i]))
  }
  const adjust = (id: string) => {
    if (neural) return probabilities.get(id)!
    const x = features.get(id)!
    const z = weights.reduce((sum, w, i) => sum + w * x[i], x[0])
    return 1 / (1 + Math.exp(-z))
  }
  const candidate = { modelVersion: neural ? `neural-${best.name}` : `residual-${fitted.lock.family}`, modelConfigHash: sha(raw) }
  const game = compareEvaluationExports({ ...data, rows }, { ...data, ...candidate,
    rows: rows.map(row => ({ ...row, probability: adjust(row.id) })) }, protocol.bootstrapIterations)
  const seriesRows = data.seriesExport.rows.filter(target).map(annotate)
  const seriesComparison = compareEvaluationExports({ ...data.seriesExport, rows: seriesRows },
    { ...data.seriesExport, ...candidate, rows: seriesRows.map(row => {
      const item = bySeries.get(row.id)!
      return { ...row, probability: seriesWinProbability(adjust(item.games[0].id), item.format) }
    }) }, protocol.bootstrapIterations)
  const baselines = Object.fromEntries(Object.entries(data.variants).map(([name, v]) => {
    const control = v.rows.filter(target)
    if (control.length !== rows.length) throw new Error(`Missing ${name} forecasts`)
    return [name, summarizeEvaluation(control)]
  }))
  const dates = rows.map(r => r.date).sort()
  const excludedSeries = data.exclusions.series.filter(s => bySeries.get(s.id)!.date >= '2026-01-01')
  const report = { protocol, generatedAt, manifestSha256: sha(await readFile(manifestPath, 'utf8')), sourceIdentity,
    developmentSha256: sha(payload), informationAvailability: data.informationAvailability,
    audit: data.audit, importedGames: source.importedMatches.length, ratedGames: matches.length,
    targetRatedGames: matches.filter(m => m.date >= '2026-01-01').length,
    crossingGames: data.rows.filter(r => r.date >= '2026-01-01' && !target(r)).length,
    first: dates[0], last: dates.at(-1),
    excludedSeries: excludedSeries.map(s => s.reason),
    missingCompletionTime: matches.filter(m => !m.gameCompletedAtUtc).length,
    afterGameDate: matches.filter(m => m.gameCompletedAtUtc && m.gameCompletedAtUtc.slice(0, 10) > m.date).length,
    baselines, game, series: seriesComparison,
    ...(neural && { probabilities: Object.fromEntries(probabilities) }) }
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
  console.log(game.pairedPredictions, game.global.logLossDelta, game.failures)
}
