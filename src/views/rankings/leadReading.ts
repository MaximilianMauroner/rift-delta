import { estimatePublicMatchup, NEAR_TIE_WIN_PROBABILITY, type PublicMatchupModel } from '../../domains/rankings/read'
import type { RankingSummaryStanding } from '../../domains/rankings/types'

/**
 * How firm the gap between two teams is, by the board's near-tie rule: the
 * higher-rated team's neutral single-game chance against the other. The team
 * page and the comparison both read it, so a gap is never "close" in one and
 * firm in the other. Overlapping ± bands are a separate fact (how far each
 * rating could still move) and do not change this reading.
 */
export function leadReading(a: RankingSummaryStanding, b: RankingSummaryStanding, model?: PublicMatchupModel) {
  const [higher, lower] = a.rating >= b.rating ? [a, b] : [b, a]
  const chance = estimatePublicMatchup(higher, lower, model, { bestOf: 1 }).homeGameWinProbability
  return { higher, lower, chance: Math.round(chance * 100), nearTie: Math.max(chance, 1 - chance) < NEAR_TIE_WIN_PROBABILITY }
}

/** The near-tie threshold as a whole percent, for copy. */
export const NEAR_TIE_PERCENT = Math.round(NEAR_TIE_WIN_PROBABILITY * 100)
