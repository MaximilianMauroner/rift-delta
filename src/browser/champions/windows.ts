import { z } from 'zod'
import { regionName } from '../../domains/champions/personal'
import { loadChampionsIndex } from './championData'

const patch = z.string().regex(/^\d+\.\d+$/)
const date = z.iso.datetime()
const windowSet = z.object({
  platform: z.string().regex(/^[A-Z0-9]+$/),
  kind: z.enum(['7d', '30d', 'patch']),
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
export type ChampionSet = z.infer<typeof windowSet>

function validCoverage(set: ChampionSet, minGames: number) {
  if (!set.firstStart || !set.lastStart || set.eligibleGames < minGames || !set.patches.length) return false
  const first = Date.parse(set.firstStart)
  const last = Date.parse(set.lastStart)
  const cutoff = Date.parse(set.asOf)
  if (first > last || last >= cutoff) return false
  if (set.kind === 'patch') return set.patches.length === 1 && set.patches[0] === set.patch
  const days = set.kind === '7d' ? 7 : 30
  return first >= cutoff - days * 86_400_000
}

export function parseInventory(input: unknown) {
  const { sets, asOf, minGames } = z.object({
    asOf: date, minGames: z.int().positive(), sets: z.array(windowSet).min(1),
  }).parse(input)
  for (const set of sets) {
    const url = '/data/champions/' + set.platform + '/' + (set.patch ?? set.kind) + '/index.json'
    if (set.asOf !== asOf || (set.kind === 'patch') !== Boolean(set.patch)
      || (set.available && (set.indexUrl !== url || !validCoverage(set, minGames)))) {
      throw new Error('Champion statistics and coverage do not agree.')
    }
  }
  return sets
}

export async function loadInventory(signal: AbortSignal) {
  const response = await fetch('/data/champions/inventory.json', { signal })
  if (response.status === 204 || response.status === 404 || response.headers.get('content-type')?.includes('text/html')) return []
  if (!response.ok) throw new Error('Could not load available periods.')
  return parseInventory(await response.json())
}

export function selectWindow(sets: ChampionSet[], region: string | null, period: string | null) {
  const regions = [...new Set(sets.map(set => regionName(set.platform)))]
  const selectedRegion = region ?? regions[0]
  const choices = sets.filter(set => regionName(set.platform) === selectedRegion)
    .sort((a, b) => a.patch && b.patch ? b.patch.localeCompare(a.patch, 'en', { numeric: true }) : Number(Boolean(a.patch)) - Number(Boolean(b.patch)))
  const preferred = choices.find(set => set.available && set.patch) ?? choices.find(set => set.available)
  const value = period ?? preferred?.patch ?? preferred?.kind ?? ''
  const selected = choices.find(set => (set.patch ?? set.kind) === value)
  return { choices, regions, selectedRegion, selected, preferred, value }
}

export async function loadWindow(set: ChampionSet, signal: AbortSignal) {
  if (!set.available || !set.indexUrl) return
  const index = await loadChampionsIndex(signal, set.indexUrl)
  if (index.meta.scope.platform !== set.platform || index.meta.scope.patch !== set.patches.join(', ')
    || index.meta.coverage.distinctGames !== set.eligibleGames
    || index.detailBaseUrl !== set.indexUrl.replace('/index.json', '/champions')) {
    throw new Error('Champion statistics changed. Reload to update the available periods.')
  }
  return index
}
