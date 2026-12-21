import { forecastTournamentSeries, type WorldsForecastInput } from '../../domains/tournaments/forecast'
import { resolveScenario, runSwissStats, type SwissBaseline, type SwissStatsInput, type Worlds2026SwissInput } from '../../domains/tournaments/simulation'
import type { ConditionalFixture } from './competitionEvidenceModel'

export type OutlookRequest = { swiss: Worlds2026SwissInput; forecast: WorldsForecastInput }
export const CONDITIONAL_TRIALS = 1500

export function swissOutlook({ swiss, forecast }: OutlookRequest, trials = 4000, conditionalTrials = CONDITIONAL_TRIALS) {
  const { basis, seriesSource } = forecast
  if (!basis || !(Date.parse(basis.ratingDataAsOf) <= Date.parse(basis.ratingPublishedAt)
    && Date.parse(basis.ratingPublishedAt) <= Date.parse(swiss.asOf))) throw new Error('Swiss estimates need ratings published by the event cutoff.')
  const names = new Map<string, string>()
  for (let i = 0; i < swiss.entrants.length; i += 2) {
    const pair = swiss.entrants.slice(i, i + 2)
    const result = forecastTournamentSeries({
      id: 'swiss-rating-check', eventId: swiss.eventId, status: 'upcoming', sourceState: 'unstarted',
      bestOf: 1, startTime: null, stage: 'Swiss', vodUrls: [],
      teams: pair.map(({ id }) => ({ id, name: null, code: null, gameWins: null, outcome: null })),
    }, basis, { seriesSource })
    if (result.status !== 'ready') throw new Error(result.detail)
    for (const team of result.teams) names.set(team.sourceTeamId, team.name)
  }
  const baseline: SwissBaseline = {
    kind: 'live', teams: swiss.entrants.map(team => ({ ...team, label: names.get(team.id)! })),
    rounds: swiss.rounds.toSorted((a, b) => a.round - b.round).map(round => ({
      pairs: round.pairs, winners: round.pairs.map((_, slot) => {
        const result = round.results.find(row => row.slot === slot)
        return result ? result.teamIds[Number(result.gameWins[1] > result.gameWins[0])] : null
      }),
    })),
  }
  const input: SwissStatsInput = {
    teams: baseline.teams, scenario: resolveScenario(baseline, []), standings: basis.snapshot.standings, model: basis.model,
    provenance: { snapshotId: basis.snapshotId, publishedAt: basis.ratingPublishedAt, ratingDataAsOf: basis.ratingDataAsOf,
      dataMode: basis.dataMode, sources: [seriesSource], modelVersion: basis.model.version, modelConfigHash: basis.model.configHash },
  }
  const seed = 20261024
  const result = runSwissStats(input, { trials, seed })
  const fixtures: ConditionalFixture[] = []
  const current = baseline.rounds.at(-1)
  if (current) for (const [slot, teams] of current.pairs.entries()) {
    if (current.winners[slot]) continue
    const condition = (winner: string) => {
      const choices = baseline.rounds.map(round => ({ pairs: round.pairs, winners: [...round.winners] }))
      choices.at(-1)!.winners[slot] = winner
      const scenario = resolveScenario(baseline, choices)
      const row = runSwissStats({ ...input, scenario }, { trials: conditionalTrials, seed })
      return Object.fromEntries(row.teams.map(team => [team.id, team.advanceCount / row.trials]))
    }
    fixtures.push({ teams, outcomes: [condition(teams[0]), condition(teams[1])] })
  }
  return { result, fixtures }
}

export type Outlook = ReturnType<typeof swissOutlook>
