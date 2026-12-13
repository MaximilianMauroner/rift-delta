import { groupBy } from '../../shared/groupBy'
import { z } from 'zod'
import { regionName } from '../../domains/champions/personal'
import { mergeIndexes } from './mergeIndexes'
import { loadChampionsIndex } from './championData'

const patch = z.string().regex(/^\d+\.\d+$/)
const date = z.iso.datetime()
const windowSet = z.object({
  platform: z.string().regex(/^[A-Z0-9]+$/),
  kind: z.enum(['7d', '14d', '30d', 'patch']),
  patch: patch.nullable(),
  asOf: date,
  patches: z.array(patch),
  firstStart: date.nullable(),
  lastStart: date.nullable(),
  eligibleGames: z.int().nonnegative(),
  heldOutGames: z.int().nonnegative(),
  available: z.boolean(),
  reason: z.string().nullable(),
  indexUrl: z.string().nullable(),
})
type RegionalSet = z.infer<typeof windowSet>
export type ChampionSet = RegionalSet & { sources?: RegionalSet[] }

export const windowKey = (set: ChampionSet) => set.patch ?? set.kind
const byPatch = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

function validCoverage(set: ChampionSet, minGames: number) {
  if (!set.firstStart || !set.lastStart || set.eligibleGames < minGames || !set.patches.length) return false
  const first = Date.parse(set.firstStart)
  const last = Date.parse(set.lastStart)
  const cutoff = Date.parse(set.asOf)
  if (first > last || last >= cutoff) return false
  if (set.kind === 'patch') return set.patches.length === 1 && set.patches[0] === set.patch
  const days = parseInt(set.kind)
  return first >= cutoff - days * 86_400_000
}

export function parseInventory(input: unknown) {
  const { sets, asOf, minGames } = z.object({
    asOf: date, minGames: z.int().positive(), sets: z.array(windowSet).min(1),
  }).parse(input)
  const seen = new Set<string>()
  for (const set of sets) {
    const url = '/data/champions/' + set.platform + '/' + (set.patch ?? set.kind) + '/index.json'
    if (seen.has(url) || set.platform === 'ALL' || set.asOf !== asOf || (set.kind === 'patch') !== Boolean(set.patch)
      || (set.available && (set.indexUrl !== url || !validCoverage(set, minGames)))) {
      throw new Error('Champion statistics and coverage do not agree.')
    }
    seen.add(url)
  }
  return sets
}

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

export async function loadWindow(set: ChampionSet, signal: AbortSignal) {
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
