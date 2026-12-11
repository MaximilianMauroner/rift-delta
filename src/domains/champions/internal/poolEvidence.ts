import { compareCodeUnits } from '../../../shared/codeUnitOrder.mjs'
import type { PairCell, PoolEvidence, Rate, Role } from '../types.ts'
import { rate } from './statistics.ts'

export const championRoleKey = (role: Role, championId: number) => `${role}:${championId}`

export type PoolObservation = Pick<PairCell, 'focalRole' | 'focalChampionId' | 'otherRole' | 'otherChampionId' | 'distinctGames'>

/**
 * Pool evidence from enemy matchup cells: the requested champions' rates and, for each
 * opponent met by any champion in the pool role, how many pool champions reach minCellGames.
 * Published aggregates call this with their stored cells.
 */
export function poolOpponentEvidence(
  pool: { role: Role; championIds: number[] },
  minCellGames: number,
  championRate: (role: Role, championId: number) => Pick<Rate, 'wins' | 'distinctGames'> | undefined,
  enemies: readonly PoolObservation[],
): Omit<PoolEvidence, 'distinctGamesWithPool'> {
  const poolIds = new Set(pool.championIds)
  const requested = pool.championIds.map(championId => {
    const evidence = championRate(pool.role, championId)
    return {
      championId,
      status: evidence ? 'observed' as const : 'unavailable' as const,
      evidence: evidence ? rate(evidence.wins, evidence.distinctGames) : rate(0, 0),
    }
  })
  const dimensions = new Map<string, { opponentRole: Role; opponentChampionId: number; champions: Set<number> }>()
  for (const cell of enemies) {
    if (cell.focalRole !== pool.role) continue
    const key = championRoleKey(cell.otherRole, cell.otherChampionId)
    let dimension = dimensions.get(key)
    if (!dimension) {
      dimension = { opponentRole: cell.otherRole, opponentChampionId: cell.otherChampionId, champions: new Set<number>() }
      dimensions.set(key, dimension)
    }
    if (poolIds.has(cell.focalChampionId) && cell.distinctGames >= minCellGames) {
      dimension.champions.add(cell.focalChampionId)
    }
  }
  return {
    role: pool.role,
    requestedChampions: requested,
    observedRequestedChampions: requested.filter(c => c.status === 'observed').length,
    requestedChampionCount: requested.length,
    opponentCoverage: [...dimensions].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, d]) => ({
      opponentRole: d.opponentRole,
      opponentChampionId: d.opponentChampionId,
      supportedPoolChampions: d.champions.size,
      requestedPoolChampions: requested.length,
    })),
  }
}
