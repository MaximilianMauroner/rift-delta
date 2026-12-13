import type { TeamStanding } from '../../../src/domains/rankings/types'
import { initialTeamRating } from '../../../src/domains/rankings/policy'

export const boardLayerNames = ['current', 'noRoster', 'noMomentum', 'spine'] as const
export type BoardState = { teamRating: number; leagueScore: number; rosterOffset: number; momentum: number }

export function ablatedBoardRating(standing: TeamStanding, raw: BoardState, layer: typeof boardLayerNames[number]) {
  const base = raw.teamRating + raw.leagueScore - initialTeamRating
  const rating = base + (layer === 'noRoster' ? 0 : raw.rosterOffset) + (layer === 'noMomentum' ? 0 : raw.momentum)
  const score = Number((rating + (layer === 'spine' ? 0 : standing.ratingComponents.contextAdjustment)).toFixed(2))
  if (layer === 'current' && score !== standing.rating) throw new Error('Public board composition mismatch')
  return score
}
