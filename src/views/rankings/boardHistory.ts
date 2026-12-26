import {
  tournamentBoundaryLabel
} from '../../domains/rankings/evidence'
import {
  deriveMovementPicks,
  deriveTournamentMovementPicks,
  type BoardMovement,
  type RankingMovementPick,
} from '../../domains/rankings/read'
import type { PublicTournamentMovementTeam, RankingSummaryStanding, TeamHistorySeries } from '../../domains/rankings/types'
import { formatRankValue, formatRatingMovement } from './boardFormat'
import { deriveTrajectoryInsight } from './trajectory'
import { type MovementSpotlight, type UpsetSpotlight } from './WhatChanged'

type BoardChanges = { riser?: MovementSpotlight; faller?: MovementSpotlight; upset?: UpsetSpotlight }

/** The riser and faller come from the ranked rows: a team that is not ranked has no places to gain or lose. */
export function boardChanges(movement: BoardMovement, ranked: readonly RankingSummaryStanding[], tournamentTeams: readonly PublicTournamentMovementTeam[] = []): BoardChanges {
  if (movement.kind === 'tournament') {
    const rankedIds = new Set(ranked.map((team) => team.teamId))
    const picks = deriveTournamentMovementPicks(tournamentTeams.filter((team) => rankedIds.has(team.teamId)))
    const spotlight = (team?: PublicTournamentMovementTeam): MovementSpotlight | undefined => team ? {
      team: team.team,
      code: team.code,
      places: team.rankMovement,
      ratingDelta: team.ratingDelta,
      detail: `${team.team}: ${formatRankValue(team.startRank)} to ${formatRankValue(team.endRank)} through ${tournamentBoundaryLabel(movement.status).toLowerCase()}, ${formatRatingMovement(team.ratingDelta)} Power.`,
    } : undefined
    return { riser: spotlight(picks.biggestRiser), faller: spotlight(picks.biggestFaller) }
  }
  const { upset } = movement
  const picks = deriveMovementPicks(ranked)
  return {
    riser: movementSpotlight(picks.biggestRiser),
    faller: movementSpotlight(picks.biggestFaller),
    upset: upset ? { winner: upset.winnerCode || upset.winner, loser: upset.opponentCode ?? upset.opponent, event: upset.event, chance: upset.expectedWinProbability } : undefined,
  }
}

function movementSpotlight(pick: RankingMovementPick | null): MovementSpotlight | undefined {
  if (!pick) return undefined
  return {
    team: pick.team,
    code: pick.code,
    places: pick.movement,
    ratingDelta: pick.ratingDelta,
    detail: `${pick.team}: match-history rank #${pick.previousRank} to #${pick.rank}, ${formatRatingMovement(pick.ratingDelta)} Power.`,
  }
}

export function tournamentTrajectoryInsight(
  team: RankingSummaryStanding,
  series: TeamHistorySeries | undefined,
  exactTournament: boolean,
) {
  const insight = deriveTrajectoryInsight(team, series)
  return insight && exactTournament ? { ...insight, driver: undefined } : insight
}
