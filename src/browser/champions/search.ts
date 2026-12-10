import { championsHashFor } from './navigation'
import type { PublishedChampionCatalogEntry, PublishedChampionsIndex, PublishedTierRow } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'

type ObservedRole = Pick<PublishedTierRow, 'championId' | 'role' | 'distinctGames'>

export interface ChampionSearchResult {
  champion: PublishedChampionCatalogEntry
  role: Role
  href: string
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function searchChampions(
  index: Pick<PublishedChampionsIndex, 'champions'> & { tierRows: readonly ObservedRole[] },
  query: string,
  preferredRole?: Role,
): ChampionSearchResult[] {
  const needle = normalize(query)
  if (!needle) return []

  const roles = new Map<number, ObservedRole>()
  for (const row of index.tierRows) {
    const previous = roles.get(row.championId)
    if (!previous || row.role === preferredRole || (previous.role !== preferredRole && row.distinctGames > previous.distinctGames)) {
      roles.set(row.championId, row)
    }
  }

  return Object.values(index.champions).flatMap(champion => {
    const observed = roles.get(champion.id)
    const names = [normalize(champion.name), normalize(champion.ddragonId)]
    if (!observed || !names.some(name => name.includes(needle))) return []
    const rank = names.includes(needle) ? 0 : names.some(name => name.startsWith(needle)) ? 1 : 2
    return [{
      rank,
      champion,
      role: observed.role,
      href: championsHashFor({ role: observed.role, championId: champion.id }),
    }]
  }).sort((a, b) => a.rank - b.rank || a.champion.name.localeCompare(b.champion.name))
}
