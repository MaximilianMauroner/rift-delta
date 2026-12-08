import type { PublishedSupportedCell, PublishedTierRow } from '../../domains/champions/published'

export type TierSortKey = 'winRate' | 'lowerCi' | 'games' | 'pickShare' | 'blindRisk' | 'name'

/**
 * Blind-pick risk ranks by the 95% upper bound of the lane matchup spread: the most spread the
 * data cannot rule out. A clipped zero estimate with a wide interval therefore never ranks as safe.
 */
function blindRiskKey(row: PublishedTierRow): number | null {
  const bp = row.blindPick
  if (bp.status !== 'estimated') return null
  return bp.spread95?.[1] ?? bp.spread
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
