export type RatingContestStatus = 'upcoming' | 'live' | 'completed' | 'postponed' | 'cancelled' | 'unknown'

export type RatingContest = {
  id: string
  eventId: string
  startTime: string | null
  stage: string | null
  status: RatingContestStatus
  sourceState: string
  bestOf: number | null
  teams: Array<{ id: string | null; name: string | null; code: string | null; gameWins: number | null; outcome: string | null }>
  vodUrls: string[]
}


export function ratingContestStatus(source: string): RatingContestStatus {
  switch (source.toLowerCase()) {
    case 'unstarted': case 'scheduled': return 'upcoming'
    case 'inprogress': case 'started': return 'live'
    case 'completed': case 'complete': return 'completed'
    case 'postponed': case 'delayed': return 'postponed'
    case 'cancelled': case 'canceled': case 'nullified': return 'cancelled'
    default: return 'unknown'
  }
}

export function ratingContestStateVersion(series: RatingContest): string {
  return JSON.stringify([series.id, series.eventId, series.startTime, series.status, series.sourceState,
    series.bestOf, series.teams.map((team) => [team.id, team.gameWins, team.outcome])])
}
