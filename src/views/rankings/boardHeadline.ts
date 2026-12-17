import { estimatePublicMatchup, type PublicMatchupModel } from '../../domains/rankings/read'
import { NEAR_TIE_WIN_PROBABILITY } from '../../domains/rankings/read'
import type { RankingSummaryStanding } from '../../domains/rankings/types'

/**
 * The sentence at the top of the ranking: who leads and how firmly. Every
 * figure comes from the published standings and the public matchup model, so
 * the copy moves with the data.
 *
 * `ranked` must be the ranked teams on the board, best first. A filtered board
 * passes its filtered teams and a `scope` label, so the sentence never names
 * teams the list below it hides.
 */
export function boardHeadline(ranked: readonly RankingSummaryStanding[], model?: PublicMatchupModel, scope?: string): string | undefined {
  const [leader, runnerUp] = ranked
  if (!leader) return undefined
  const prefix = scope ? `${scope}: ` : ''
  if (!runnerUp) return scope ? `${prefix}${leader.team} is the only ranked team.` : `${leader.team} lead the ranking.`

  const { chance: leaderChance, gap, nearTie } = boardLead(ranked, model)!
  if (nearTie) return `${prefix}${leader.team} lead, but ${runnerUp.team} are close to level: ${leaderChance}% per game.`
  // The P1 odds also weigh each record, so a higher-rated leader can be the underdog per game.
  if (leaderChance < 50) return `${prefix}${leader.team} lead ${runnerUp.team} by ${gap} Power, but ${runnerUp.team} are favoured per game: ${100 - leaderChance}%.`
  return `${prefix}${leader.team} lead ${runnerUp.team} by ${gap} Power with a ${leaderChance}% chance to win a game against them.`
}

/**
 * The top two ranked teams, their whole-Power gap and the leader's neutral
 * single-game chance against the runner-up. The headline and the Power
 * explainer both read it, so they always quote the same numbers.
 */
export function boardLead(ranked: readonly RankingSummaryStanding[], model?: PublicMatchupModel) {
  const [leader, runnerUp] = ranked
  if (!leader || !runnerUp) return undefined
  const chance = estimatePublicMatchup(leader, runnerUp, model, { bestOf: 1 }).homeGameWinProbability
  return {
    leader,
    runnerUp,
    gap: Math.round(leader.rating - runnerUp.rating),
    chance: Math.round(chance * 100),
    // The same rule as isNearTie and leadReading: the favourite's unrounded chance, whichever side it is.
    nearTie: Math.max(chance, 1 - chance) < NEAR_TIE_WIN_PROBABILITY,
  }
}

/** The board filters as a short label, or undefined when the board shows the whole scope. */
export function headlineScope(filters: { region: string; tier: string; search: string; tournament?: string }): string | undefined {
  const search = filters.search.trim()
  const parts = [
    filters.region !== 'All' ? filters.region : undefined,
    filters.tier !== 'All' ? `${filters.tier} tier` : undefined,
    filters.tournament,
    search ? `search "${search}"` : undefined,
  ].filter(Boolean)
  return parts.length ? parts.join(', ') : undefined
}
