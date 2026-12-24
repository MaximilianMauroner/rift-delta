import type { PublishedBlindPickMatchups, PublishedSupportedCell, PublishedTierRow } from '../../domains/champions/published'

export type TierSortKey = 'adjusted' | 'winRate' | 'lowerCi' | 'games' | 'pickShare' | 'banRate' | 'blindRisk' | 'name'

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
    ? [{ id: row.championId, score: row.wilson95[0] }]
    : [])
  return scoreTiers(ranked)
}

export function scoreTiers(rows: { id: number; score: number }[]) {
  const ranked = rows.toSorted((a, b) => b.score - a.score)
  const tiers = new Map<number, ChampionTier>()
  for (let first = 0; first < ranked.length;) {
    let end = first + 1
    while (end < ranked.length && ranked[end].score === ranked[first].score) end++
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
    } else if (sortKey === 'adjusted') {
      const x = a.adjustedWinRate, y = b.adjustedWinRate
      if (x == null || y == null) return Number(x == null) - Number(y == null)
      cmp = x - y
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

export const tierLists = {
  games: 'Tier list',
  lane: 'Lane bullies',
  blind: 'Safe blinds',
  experience: 'First-time or main?',
  practice: 'Worth the grind',
}
export type TierList = keyof typeof tierLists
export type ResearchKey = 'lane' | 'practice' | 'firstAttempt' | 'firstObserved' | 'mains'

export function researchRanking(rows: PublishedTierRow[], key: ResearchKey) {
  const ranked = rows.flatMap(row => {
    if (!row.supported) return []
    let score: number | undefined
    if (key === 'lane') {
      if (row.lane14) score = row.lane14.gold + row.lane14.xp
    } else if (key === 'practice') {
      if (row.practice?.dropoutAdjusted && row.practice.players > 1) score = row.practice.withinPlayerPp
    } else if (row[key]?.games) score = row[key].winRate
    return score !== undefined && Number.isFinite(score) ? [{ id: row.championId, score, row }] : []
  }).sort((a, b) => b.score - a.score)
  const tiers = scoreTiers(ranked)
  return ranked.map(entry => ({ ...entry, tier: tiers.get(entry.id) }))
}

/** The lists the published rows can fill. The nightly build does not measure every question yet. */
export function availableTierLists(rows: PublishedTierRow[] = []) {
  const needs: Partial<Record<TierList, ResearchKey[]>> = {
    lane: ['lane'], experience: ['firstAttempt', 'firstObserved', 'mains'], practice: ['practice'],
  }
  return (Object.keys(tierLists) as TierList[])
    .filter(list => needs[list]?.some(key => researchRanking(rows, key).length > 0) ?? true)
}

export function gameTiers(rows: PublishedTierRow[], role: PublishedTierRow['role']) {
  const adjusted = rows.filter(row => row.role === role && row.supported && Number.isFinite(row.adjustedWinRate))
  return adjusted.length
    ? scoreTiers(adjusted.map(row => ({ id: row.championId, score: row.adjustedWinRate! })))
    : championTiers(rows, role)
}

export function blindOutlook(lane: PublishedBlindPickMatchups, cross?: NonNullable<PublishedTierRow['blindPick']['crossRole']>) {
  const worst = cross && cross.tough < lane.tough ? cross : lane
  const typical = cross ? (lane.typical + cross.typical) / 2 : lane.typical
  return { ...worst, typical, drop: typical - worst.tough, cross, hardestRole: worst === cross ? cross.hardestRole : undefined }
}
