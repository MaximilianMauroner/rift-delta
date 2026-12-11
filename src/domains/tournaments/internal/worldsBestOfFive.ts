import { forecastTournamentSeries, hasValidForecastProbabilities, type ForecastReady, type WorldsForecastInput } from './tournamentForecast.ts'
import { validWorldsTime } from './worlds2026Swiss.ts'

type Pair = [string, string]
type Result = { teamIds: Pair; gameWins: [number, number]; observedAt: string }
type EventState = { eventId: string; stateVersion: string }

export function validBestOfFiveResult(result: Result, pair: Pair, asOf: string) {
  const [home, away] = result.gameWins
  return result.teamIds.length === 2 && pair.every(id => result.teamIds.includes(id))
    && result.gameWins.length === 2 && Number.isInteger(home) && Number.isInteger(away)
    && ((home === 3 && away >= 0 && away < 3) || (away === 3 && home >= 0 && home < 3))
    && validWorldsTime(result.observedAt) && Date.parse(result.observedAt) <= Date.parse(asOf)
}

export function bracketForecasts(event: EventState, { basis, seriesSource }: WorldsForecastInput, sideBasis: string) {
  const matchups = new Map<string, ForecastReady>()

  function forecast(slot: string | number, stage: string, pair: Pair): ForecastReady | string {
    const key = JSON.stringify([slot, pair])
    const cached = matchups.get(key)
    if (cached) return cached

    const result = forecastTournamentSeries({
      id: `hypothetical:${JSON.stringify([event.stateVersion, slot, pair])}`,
      eventId: event.eventId, startTime: null, stage, status: 'upcoming', sourceState: 'unstarted', bestOf: 5, vodUrls: [],
      teams: pair.map(id => ({ id, name: null, code: null, gameWins: null, outcome: null })),
    }, basis, { seriesSource, sideAssumption: 'neutral', sideBasis })
    if (result.status === 'unavailable') return `${pair.join(' vs ')}: ${result.reason}: ${result.detail}`
    if (!hasValidForecastProbabilities(result)) {
      return `${pair.join(' vs ')}: The model must return finite, complementary game and series probabilities.`
    }
    matchups.set(key, result)
    return result
  }

  return { forecast, matchups }
}
