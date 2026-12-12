import { canonicalSeriesForMatches } from '../../../src/domains/rankings/evidence.ts'
import type { MatchRecord, PregamePrediction } from '../../../src/domains/rankings/types.ts'
import { compareCodeUnits } from '../../../src/shared/codeUnitOrder.mjs'
import { chronologicalCohorts, groupEvaluationBy, type EvaluationRow } from './rankingEvaluation.ts'
import type { buildEvaluationData } from './rankingEvaluationData.ts'

const horizons = [30, 120]
const signals = ['surprise', 'gold', 'kills', 'early']
export const residualColumns = ['current', 'eloGap', 'glickoGap', 'teamGap', 'curvature', 'uncertainty',
  ...horizons.flatMap(days => signals.map(name => `${name}${days}`))]
const chronological = (a: EvaluationRow, b: EvaluationRow) => compareCodeUnits(a.date, b.date) || compareCodeUnits(a.id, b.id)
const logit = (p: number) => Math.log(p / (1 - p))
type History = { day: number; values: (number | undefined)[] }[]

function form(history: History, day: number) {
  return horizons.flatMap(days => {
    const sums = signals.map(() => 0)
    const counts = signals.map(() => 5)
    for (const past of history) {
      const weight = 2 ** ((past.day - day) / days)
      past.values.forEach((value, i) => {
        if (value === undefined) return
        sums[i] += weight * value
        counts[i] += weight
      })
    }
    return sums.map((sum, i) => sum / counts[i])
  })
}

function pastSignals(match: MatchRecord, row: EvaluationRow) {
  const early = match.teamARoster?.players.map(player => player.stats?.goldDiffAt15)
  const gold = match.teamAGold + match.teamBGold
  return [row.actual - row.probability,
    gold > 0 ? (match.teamAGold - match.teamBGold) / gold : undefined,
    match.teamAKills - match.teamBKills,
    early?.length === 5 && early.every((v): v is number => v !== undefined) ? early.reduce((a, b) => a + b) : undefined]
}

export function residualFeatures(matches: MatchRecord[], predictions: PregamePrediction[],
  data: Pick<ReturnType<typeof buildEvaluationData>, 'rows' | 'variants'>) {
  const games = new Map(matches.map(m => [m.id, m]))
  const forecasts = new Map(predictions.map(p => [p.id, p]))
  const controls = ['elo', 'glicko', 'teamOnly'].map(key =>
    new Map(data.variants[key].rows.map(r => [r.id, logit(r.probability)])))
  const series = canonicalSeriesForMatches(matches)
  const history = new Map<string, History>()
  const completedThrough = new Map<string, number>()
  const x = new Map<string, number[]>()
  const ordered = data.rows.toSorted(chronological)
  for (const [date, rows] of groupEvaluationBy(ordered, r => r.date)) {
    const day = Date.parse(date) / 86_400_000
    for (const row of rows) {
      const forecast = forecasts.get(row.id)!
      const cutoffs = [forecast.dataCutoff, forecast.teamALineupObservedAt, forecast.teamBLineupObservedAt]
      if (cutoffs.some(value => value && value >= date)) throw new Error('Non-causal forecast cutoff')
      const start = Date.parse(series.get(row.id)!.games[0].datetimeUtc ?? date)
      if ([row.teamA, row.teamB].some(team => (completedThrough.get(team) ?? -Infinity) >= start)) {
        throw new Error('Prior completion must precede series start')
      }
      const a = form(history.get(row.teamA) ?? [], day)
      const b = form(history.get(row.teamB) ?? [], day)
      const z = logit(row.probability)
      const values = [z, ...controls.map(c => c.get(row.id)! - z), z * Math.abs(z), z * forecast.uncertaintyPenalty,
        ...a.map((value, i) => value - b[i])]
      if (values.length !== residualColumns.length || !values.every(Number.isFinite)) throw new Error('Invalid feature vector')
      x.set(row.id, values)
    }
    for (const row of rows) {
      const item = series.get(row.id)!
      if (item.state !== 'completed') continue
      if (item.games.some(game => game.date !== date)) throw new Error('Series spans UTC days')
      const match = games.get(row.id)!
      const values = pastSignals(match, row)
      for (const team of [row.teamA, row.teamB]) {
        if (match.gameCompletedAtUtc) {
          completedThrough.set(team, Math.max(completedThrough.get(team) ?? -Infinity, Date.parse(match.gameCompletedAtUtc)))
        }
        const past = history.get(team) ?? []
        past.push({ day, values: team === row.teamA ? values : values.map(v => v === undefined ? undefined : -v) })
        history.set(team, past)
      }
    }
  }
  return { x, series }
}

export function developmentPayload(rows: EvaluationRow[], features: Map<string, number[]>,
  boundaries: { fitThrough: string; validateThrough: string }[], extraColumns: string[] = []) {
  const dev = rows.filter(r => r.date >= '2025-01-01' && r.date < '2026-01-01')
    .sort(chronological)
  const indexes = new Map(dev.map((r, i) => [r.id, i]))
  const index = (r: EvaluationRow) => indexes.get(r.id)!
  const folds = boundaries.map(({ fitThrough, validateThrough }) => {
    const { fit, validation } = chronologicalCohorts(dev, fitThrough, validateThrough)
    return { fit: fit.map(index), validation: validation.map(index) }
  })
  const names = [...residualColumns, ...extraColumns]
  const x = dev.map(row => features.get(row.id)!)
  const y = dev.map(row => row.actual)
  if (x.some(v => v.length !== names.length || !v.every(Number.isFinite)) || y.some(v => v !== 0 && v !== 1)) {
    throw new Error('Expected only finite numeric development data')
  }
  return { columns: names, x, y, folds }
}
