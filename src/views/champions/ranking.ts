import type { PublishedSupportedCell, PublishedTierRow } from '../../domains/champions/published'

export type TierSortKey = 'winRate' | 'lowerCi' | 'games' | 'pickShare' | 'banRate' | 'blindRisk' | 'name'

export const TIER_BANDS = [
  { tier: 'S+', through: 5 },
  { tier: 'S', through: 15 },
  { tier: 'A', through: 35 },
  { tier: 'B', through: 65 },
  { tier: 'C', through: 85 },
  { tier: 'D', through: 100 },
] as const
export type ChampionTier = typeof TIER_BANDS[number]['tier']

type TierInput = Pick<PublishedTierRow, 'championId' | 'role' | 'supported' | 'wilson95'>

export function championTiers(rows: readonly TierInput[], role: TierInput['role']) {
  const ranked = rows.flatMap(row => row.role === role && row.supported && row.wilson95
    ? [{ id: row.championId, lower: row.wilson95[0] }]
    : []).sort((a, b) => b.lower - a.lower)
  const tiers = new Map<number, ChampionTier>()
  for (let first = 0; first < ranked.length;) {
    let end = first + 1
    while (end < ranked.length && ranked[end].lower === ranked[first].lower) end++
    // Use the midpoint of a tie so neither game count nor champion ID can split a tier.
    const midpoint = 100 * (first + end) / (2 * ranked.length)
    const { tier } = TIER_BANDS.find(band => midpoint <= band.through)!
    for (let i = first; i < end; i++) tiers.set(ranked[i].id, tier)
    first = end
  }
  return tiers
}

/**
 * Blind-pick risk ranks by the shrunken estimate of the lane matchup spread. An interval bound
 * would rank by sample size instead: with weak data every bound sits near the role's spread.
 */
function blindRiskKey(row: PublishedTierRow): number | null {
  const bp = row.blindPick
  return bp.status === 'estimated' ? bp.spread : null
}

/** Sorts tier rows. Unresolved blind-pick rows stay last in both directions. */
export function sortTierRows(
  rows: readonly PublishedTierRow[],
  sortKey: TierSortKey,
  sortDir: 'asc' | 'desc',
  nameOf: (championId: number) => string,
  supportedFirst: boolean,
): PublishedTierRow[] {
  const dir = sortDir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    if (supportedFirst && a.supported !== b.supported) return a.supported ? -1 : 1
    let cmp = 0
    if (sortKey === 'name') {
      cmp = nameOf(a.championId).localeCompare(nameOf(b.championId))
    } else if (sortKey === 'winRate') {
      cmp = (a.winRate ?? -1) - (b.winRate ?? -1)
    } else if (sortKey === 'lowerCi') {
      cmp = (a.wilson95?.[0] ?? -1) - (b.wilson95?.[0] ?? -1)
    } else if (sortKey === 'games') {
      cmp = a.distinctGames - b.distinctGames
    } else if (sortKey === 'banRate') {
      if (a.banRate === null || b.banRate === null) return Number(a.banRate === null) - Number(b.banRate === null)
      cmp = a.banRate - b.banRate
    } else if (sortKey === 'pickShare') {
      cmp = a.pickShare - b.pickShare
    } else {
      const va = blindRiskKey(a)
      const vb = blindRiskKey(b)
      if ((va === null) !== (vb === null)) return va === null ? 1 : -1
      if (va !== null && vb !== null) cmp = va - vb
    }
    if (cmp !== 0) return cmp * dir
    return b.distinctGames - a.distinctGames || a.championId - b.championId
  })
}

/** Lists only pairs whose shrunken 95% interval excludes zero, ranked by the shrunken estimate. */
export function clearExtremes(supported: readonly PublishedSupportedCell[], limit = 5) {
  const best = supported.filter(c => c.evidence === 'above')
    .sort((a, b) => b.shrunkAssociation - a.shrunkAssociation || b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId)
    .slice(0, limit)
  const worst = supported.filter(c => c.evidence === 'below')
    .sort((a, b) => a.shrunkAssociation - b.shrunkAssociation || b.distinctGames - a.distinctGames || a.otherChampionId - b.otherChampionId)
    .slice(0, limit)
  return { best, worst }
}
