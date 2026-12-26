import type { MatchRecord, PregamePrediction } from '../../types.ts'
import { canonicalTeamNameFor } from '../evidence/teamIdentity.ts'
import { canonicalSeriesForMatches } from '../evidence/seriesResolver.ts'
import { evaluationEventId, evaluationHomeLeague, readReplayEvidence, replayInformationAvailability, type ReplayEvidence } from '../queries/replayEvidence.ts'

export function createReplayEvidence({ matches, predictions, model, dataMode, replayIds }: {
  matches: MatchRecord[]
  replayIds?: ReadonlySet<string>
  predictions: PregamePrediction[]
  model: ReplayEvidence['model']
  dataMode: ReplayEvidence['dataMode']
}): ReplayEvidence {
  const canonical = matches.map((match) => ({ ...match, teamA: canonicalTeamNameFor(match.teamA),
    teamB: canonicalTeamNameFor(match.teamB), winner: canonicalTeamNameFor(match.winner) }))
  const series = canonicalSeriesForMatches(canonical)
  // Resolve series against the full schedule before restricting the P1 cohort.
  const cohort = replayIds ? canonical.filter(({ id }) => replayIds.has(id)) : canonical
  const sourceGames = cohort.map((match) => ({ id: match.id, seriesId: series.get(match.id)?.id ?? match.id,
    date: match.date, event: match.event, eventId: evaluationEventId(match), eventLeague: match.league,
    leagueA: evaluationHomeLeague(match, 'A'), leagueB: evaluationHomeLeague(match, 'B'),
    teamA: match.teamA, teamB: match.teamB, winner: match.winner }))
  const eligibleGames = cohort.filter((match) => match.winner === match.teamA || match.winner === match.teamB).length
  return readReplayEvidence({ artifactKind: 'replay-predictions', contractVersion: 1, model, dataMode,
    informationAvailability: replayInformationAvailability,
    coverage: { status: 'complete-relative-to-replay-inputs', sourceGames: cohort.length, predictedGames: predictions.length,
      eligibleGames, unresolvedOutcomeGames: cohort.length - eligibleGames, independentSourceCompleteness: 'unknown' },
    sourceGames, predictions })
}
