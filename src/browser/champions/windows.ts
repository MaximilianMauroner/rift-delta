import { groupBy } from '../../shared/groupBy'
import { parseInventory, type InventorySet as RegionalSet } from '../../domains/champions/inventory'
import { regionName } from '../../domains/champions/personal'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { mergeIndexes } from './mergeIndexes'
import { loadChampionsIndex } from './championData'

export type ChampionSet = RegionalSet & { sources?: RegionalSet[] }

export const windowKey = (set: ChampionSet) => set.patch ?? set.kind
const byPatch = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

export async function loadInventory(signal: AbortSignal) {
  const response = await fetch('/data/champions/inventory.json', { signal })
  if (response.status === 204 || response.status === 404 || response.headers.get('content-type')?.includes('text/html')) return []
  if (!response.ok) throw new Error('Could not load available periods.')
  return parseInventory(await response.json())
}

function combinedWindow(group: RegionalSet[]): ChampionSet {
  const sources = group.filter(set => set.available)
    .sort((a, b) => b.eligibleGames - a.eligibleGames || a.platform.localeCompare(b.platform))
  const included = sources.length ? sources : group
  const dates = (key: 'firstStart' | 'lastStart') => included.flatMap(set => set[key] ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
  return {
    ...included[0], platform: 'ALL', indexUrl: null, sources,
    firstStart: dates('firstStart')[0] ?? null, lastStart: dates('lastStart').at(-1) ?? null,
    patches: [...new Set(included.flatMap(set => set.patches))].sort(byPatch),
    eligibleGames: included.reduce((sum, set) => sum + set.eligibleGames, 0),
    heldOutGames: included.reduce((sum, set) => sum + set.heldOutGames, 0),
  }
}

export function selectWindow(sets: ChampionSet[], region: string | null, period: string | null) {
  const regions = [...new Set(sets.filter(set => set.available).map(set => regionName(set.platform)))]
  const selectedRegion = region ?? regions[0]
  const choices = selectedRegion === 'ALL'
    ? [...groupBy(sets, windowKey).values()].map(combinedWindow)
    : sets.filter(set => regionName(set.platform) === selectedRegion)
  choices.sort((a, b) => a.patch && b.patch ? byPatch(b.patch, a.patch) : Number(Boolean(a.patch)) - Number(Boolean(b.patch)))
  const preferred = choices.find(set => set.available && set.patch) ?? choices.find(set => set.available)
  const value = period ?? (preferred ? windowKey(preferred) : '')
  const selected = choices.find(set => windowKey(set) === value)
  return { choices, regions: ['ALL', ...regions], selectedRegion, selected, preferred, value }
}

export async function loadWindow(set: ChampionSet, signal: AbortSignal): Promise<PublishedChampionsIndex | ReturnType<typeof mergeIndexes> | undefined> {
  if (!set.available) return
  if (!set.sources) return loadRegion(set, signal)
  const indexes = await Promise.all(set.sources.map(source => loadRegion(source, signal)))
  return mergeIndexes(indexes, set)
}

async function loadRegion(set: RegionalSet, signal: AbortSignal) {
  if (!set.indexUrl) throw new Error('Missing champion index URL.')
  const index = await loadChampionsIndex(signal, set.indexUrl)
  if (index.meta.scope.platform !== set.platform || index.meta.scope.patch !== set.patches.join(', ')
    || index.meta.coverage.distinctGames !== set.eligibleGames
    || index.detailBaseUrl !== set.indexUrl.replace('/index.json', '/champions')) {
    throw new Error('Champion statistics changed. Reload to update the available periods.')
  }
  return index
}

export function periodName(value: string) {
  return /^\d+d$/.test(value) ? value.slice(0, -1) + ' days' : value
}

const DAY_MS = 86_400_000

/** Returns the all-ranks start timestamp when a period starts more than 24h before active all-ranks coverage, else null. */
export function allRanksGapStart(meta: PublishedChampionsIndex['meta'], selected?: ChampionSet): string | null {
  const since = meta.weighting?.weighted ? meta.weighting.allRanksSince : undefined
  if (!since) return null
  const sinceMs = Date.parse(since)
  if (!Number.isFinite(sinceMs)) return null
  const requestedStartMs = selected && selected.kind !== 'patch'
    ? Date.parse(selected.asOf) - Number.parseInt(selected.kind, 10) * DAY_MS
    : Date.parse(selected?.firstStart ?? meta.window.start)
  if (!Number.isFinite(requestedStartMs)) return null
  return sinceMs - requestedStartMs >= DAY_MS ? since : null
}
