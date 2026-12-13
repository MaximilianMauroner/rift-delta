import { estimatePublicMatchup } from '../../domains/rankings/read'
import { forecastSourceUnavailable, pinnedForecast, type ForecastBasis, type ForecastLedger } from '../../domains/tournaments/forecast'
import { seriesWinner, type TournamentFeed, type TournamentSeries } from '../../domains/tournaments/read'

type Source = TournamentFeed['source']
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null

export function scheduleDifficulty(series: TournamentSeries[], basis: ForecastBasis | null, source: Source) {
  if (!basis || forecastSourceUnavailable(source)) return null
  const mapped = new Map(basis.identityMap.mappings.map(row => [row.sourceTeamId, row.teamId]))
  const field = basis.snapshot.standings.filter(row => Number.isFinite(row.rating) && Number.isFinite(row.uncertainty) && row.uncertainty >= 0)
  const ratings = new Map(field.map(row => [row.teamId, row]))
  if (!field.length || ratings.size !== field.length || mapped.size !== basis.identityMap.mappings.length) return null
  const reference = { ...field[0], rating: mean(field.map(row => row.rating))!, uncertainty: mean(field.map(row => row.uncertainty))! }
  const schedules = new Map<string, { name: string; completed: number[]; upcoming: number[]; missing: number }>()
  for (const match of series) {
    if (match.status !== 'completed' && match.status !== 'upcoming') continue
    for (const [i, team] of match.teams.entries()) {
      if (!team.id) continue
      const row = schedules.get(team.id) ?? { name: team.name || team.id, completed: [], upcoming: [], missing: 0 }
      schedules.set(team.id, row)
      const opponent = ratings.get(mapped.get(match.teams[1 - i]?.id ?? '') ?? '')
      if (!opponent || ![1, 3, 5].includes(match.bestOf ?? 0)) { row.missing++; continue }
      const odds = estimatePublicMatchup(opponent, reference, basis.model, { bestOf: match.bestOf!, sideAssumption: 'neutral' })
      row[match.status].push(odds.homeSeriesWinProbability)
    }
  }
  return [...schedules.values()].map(row => ({
    name: row.name, missing: row.missing, completed: mean(row.completed), upcoming: mean(row.upcoming),
    played: row.completed.length, remaining: row.upcoming.length,
  })).sort((a, b) => (b.upcoming ?? -1) - (a.upcoming ?? -1) || (b.completed ?? -1) - (a.completed ?? -1))
}

export type ConditionalFixture = {
  teams: [string, string]
  outcomes: [Record<string, number>, Record<string, number>]
}

export function matchImportance(fixtures: ConditionalFixture[], team: string) {
  return fixtures.flatMap(({ teams, outcomes }) => {
    const first = outcomes[0][team]
    const second = outcomes[1][team]
    if (![first, second].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return []
    return [{ teams, first, second, swing: Math.abs(first - second) * 100 }]
  }).sort((a, b) => b.swing - a.swing)
}

export function forecastAccuracy(series: TournamentSeries[], ledger: ForecastLedger, source: Source) {
  const periods = new Map<string, TournamentSeries[]>()
  for (const match of series) {
    if (match.status !== 'completed' || seriesWinner(match) === null) continue
    const month = match.startTime?.slice(0, 7) ?? 'Undated'
    const list = periods.get(month) ?? []
    list.push(match)
    periods.set(month, list)
  }
  return [...periods].sort(([a], [b]) => b.localeCompare(a)).map(([month, matches]) => {
    const missing: string[] = []
    const forecasts = matches.flatMap(match => {
      const receipt = pinnedForecast(ledger, match, source)
      if (receipt.status !== 'ready') { missing.push(receipt.detail); return [] }
      const p = receipt.homeSeriesWinProbability
      const result = Number(seriesWinner(match) === 0)
      return [{ p, result, receipt, loss: -Math.log(result ? p : 1 - p), correct: p === 0.5 ? 0.5 : Number((p > 0.5) === Boolean(result)) }]
    })
    const bins = Array.from({ length: 10 }, () => ({ n: 0, error: 0 }))
    for (const row of forecasts) {
      const bin = bins[Math.min(9, Math.floor(row.p * 10))]
      bin.n++
      bin.error += row.p - row.result
    }
    return {
      month, total: matches.length, forecasts, missing,
      accuracy: mean(forecasts.map(row => row.correct)), logLoss: mean(forecasts.map(row => row.loss)),
      calibration: forecasts.length ? bins.reduce((sum, bin) => sum + Math.abs(bin.error), 0) / forecasts.length : null,
    }
  })
}
