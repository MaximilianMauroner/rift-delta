import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'
import type { ChampionPicks, MatchRecord, PublicMatchHistoryEntry, TeamProfile } from '../../types.ts'
import { resolveCanonicalSeries, type CanonicalSeries } from '../evidence/seriesResolver.ts'
import { canonicalTeamNameFor } from '../evidence/teamIdentity.ts'
import { teamIdFor } from '../published/schema.ts'

export type SeriesImpact = { delta: number; expected?: number; chanceSource?: PublicMatchHistoryEntry['impact']['chanceSource']; eventWeight?: number }

const UNKNOWN_PICKS: ChampionPicks = [null, null, null, null, null]

/** Game sides can swap between games of one series, so orient picks to the series teams. */
function picksForSeriesTeams(match: MatchRecord, seriesTeamA: string) {
  if (!match.teamAPicks && !match.teamBPicks) return undefined
  const gamePicksA = match.teamAPicks ?? UNKNOWN_PICKS
  const gamePicksB = match.teamBPicks ?? UNKNOWN_PICKS
  return canonicalTeamNameFor(match.teamA) === seriesTeamA
    ? { teamA: gamePicksA, teamB: gamePicksB }
    : { teamA: gamePicksB, teamB: gamePicksA }
}

export function seriesImpactKey(team: string, seriesId: string) {
  return team + '\u0000' + seriesId
}

function historyTeam(name: string, profile?: TeamProfile) {
  return {
    id: teamIdFor({ team: name, code: profile?.code, region: profile?.region }),
    name,
    code: profile?.code ?? name.slice(0, 4).toUpperCase(),
  }
}

function seriesImpact(a?: SeriesImpact, b?: SeriesImpact): PublicMatchHistoryEntry['impact'] {
  if (!a && !b) return { unit: 'held' }
  return {
    unit: 'series-applied',
    ...(a?.chanceSource && a.chanceSource === b?.chanceSource ? { chanceSource: a.chanceSource } : {}),
    ...(a && { teamA: a.delta }),
    ...(a?.expected !== undefined && { expectedTeamA: a.expected }),
    ...(a && { eventWeight: a.eventWeight }),
    ...(b && { teamB: b.delta }),
    ...(b?.expected !== undefined && { expectedTeamB: b.expected }),
  }
}

export function gameDateRange(games: readonly { date: string }[]) {
  let startUtcDate = games[0]!.date
  let endUtcDate = startUtcDate
  for (const { date } of games) {
    if (date < startUtcDate) startUtcDate = date
    if (date > endUtcDate) endUtcDate = date
  }
  return { startUtcDate, endUtcDate }
}

function projectSeries(
  series: CanonicalSeries,
  teams: Record<string, TeamProfile>,
  impacts: ReadonlyMap<string, SeriesImpact>,
) {
  const teamA = historyTeam(series.teamA, teams[series.teamA])
  const teamB = historyTeam(series.teamB, teams[series.teamB])
  const impact = seriesImpact(
    impacts.get(seriesImpactKey(series.teamA, series.id)),
    impacts.get(seriesImpactKey(series.teamB, series.id)),
  )
  // Score in play order before sorting games for display.
  let seriesWinsA = 0
  let seriesWinsB = 0
  const games = series.games.map((match, index): PublicMatchHistoryEntry => {
    const winner = canonicalTeamNameFor(match.winner)
    if (winner === teamA.name) seriesWinsA++
    if (winner === teamB.name) seriesWinsB++
    const picks = picksForSeriesTeams(match, teamA.name)
    return {
      id: match.officialGameId ?? match.sourceGameId ?? match.id,
      date: match.date,
      ...(match.datetimeUtc ? { datetimeUtc: match.datetimeUtc } : {}),
      event: match.event,
      phase: match.phase,
      league: match.league,
      region: match.region,
      patch: match.patch,
      bestOf: series.format,
      gameNumber: match.gameNumber ?? index + 1,
      seriesId: series.id,
      seriesState: series.state,
      seriesWinsA,
      seriesWinsB,
      teamA,
      teamB,
      winnerId: winner === teamA.name ? teamA.id : winner === teamB.name ? teamB.id : historyTeam(winner, teams[winner]).id,
      ...(picks ? { picks } : {}),
      impact: match.id === series.finalMatch.id ? impact : { unit: 'held' },
      source: {
        provider: match.sourceProvider ?? 'seed',
        ...(match.dataCompleteness ? { completeness: match.dataCompleteness } : {}),
        ...(match.sourceGameId ? { gameId: match.sourceGameId } : {}),
        ...(match.sourceMatchId ? { matchId: match.sourceMatchId } : {}),
        ...(match.officialGameId ? { officialGameId: match.officialGameId } : {}),
        ...(match.sourceUrl ? { url: match.sourceUrl } : {}),
      },
    }
  })
  games.sort((a, b) => a.gameNumber - b.gameNumber || compareCodeUnits(a.id, b.id))
  const summary = games.findLast(game => game.impact.unit === 'series-applied') ?? games.at(-1)!
  return { id: series.id, games, summary, ...gameDateRange(games) }
}

export function matchHistorySeries(
  matches: MatchRecord[],
  teams: Record<string, TeamProfile>,
  impacts: ReadonlyMap<string, SeriesImpact>,
) {
  return resolveCanonicalSeries(matches)
    .map(series => projectSeries(series, teams, impacts))
    .sort(compareMatchHistorySeriesChronologically)
}

function compareMatchHistorySeriesChronologically(
  left: { id: string; summary: PublicMatchHistoryEntry },
  right: { id: string; summary: PublicMatchHistoryEntry },
) {
  return compareCodeUnits(left.summary.datetimeUtc ?? `${left.summary.date}T00:00:00.000Z`, right.summary.datetimeUtc ?? `${right.summary.date}T00:00:00.000Z`)
    || compareCodeUnits(left.id, right.id)
}
