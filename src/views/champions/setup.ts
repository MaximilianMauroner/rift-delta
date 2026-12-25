import { useCallback } from 'react'
import { useResource } from '../../browser/useResource'
import type { Role } from '../../domains/champions/types'

export type Entry = {
  games: number
  wins: number
  buys?: number
  reference?: string
  preBuyWinChance?: number | null
  forecastGames?: number
  display: boolean
  confidence: 'pending' | 'reference-failed' | 'insufficient-games' | 'unclear' | 'unstable' | 'supported' | 'descriptive'
  adjustedPp: number | null
  interval95Pp: [number, number] | null
}
type RunePage = Entry & { primary: number; secondary: number; perks: number[] }
type Rune = Entry & { id: number }
type Item = Entry & { itemId: number; slot: number | null }
type Group = Entry & { ids: number[] }
type Decision = {
  table: string
  slot: number | null
  mostPlayed: string
  recommendation: null | {
    option: string
    games: number
    referenceOption: string
    referenceGames: number
    differencePp: number
    interval95Pp: [number, number]
  }
}
export type Setup = {
  version: number
  platform: string
  patch: string
  role: Role
  championId: number
  queueId: number
  synthetic?: boolean
  publishedGames: number | null
  eligibleGames: number
  runeGames: number
  items: Record<'starters' | 'boots' | 'completed' | 'components' | 'earlyComponents' | 'consumables' | 'other', Item[]> & { starterSets: Group[] }
  runes: {
    keystones: Rune[]
    primaryTrees: Rune[]
    secondaryTrees: Rune[]
    pages: RunePage[]
    perks: (Rune & { position: 'primary' | 'secondary'; tree: number; slot: number | null })[]
    shards: (Entry & { offense: number; flex: number; defense: number })[]
    shardRows: (Rune & { row: 'offense' | 'flex' | 'defense' })[]
  }
  spells: Group[]
  singleSpells: Rune[]
  builds: (Group & { boots: number; keystone: number | null })[]
  decisions: Decision[]
}

export type Asset = { name: string; icon?: string }
export type Catalog = {
  items: Record<number, Asset & { gold: number; from: number[]; stats: string }>
  trees: Record<number, Asset & { slots: number[][] }>
  perks: Record<number, Asset>
  statShards: Record<number, Asset>
  summonerSpells: Record<number, Asset>
}

export function adjustment(row: Entry) {
  const { adjustedPp, interval95Pp: range, confidence } = row
  if (!row.display || (row.forecastGames ?? row.games) < 20 || row.games < 20 || adjustedPp === null || !Number.isFinite(adjustedPp)
    || !range || range.length !== 2 || !range.every(Number.isFinite) || range[0] > range[1]
    || !['supported', 'unclear', 'unstable'].includes(confidence)) return null
  const clear = confidence === 'supported' && (range[0] > 0 && adjustedPp > 0 || range[1] < 0 && adjustedPp < 0)
  return { value: adjustedPp, range, tone: clear ? adjustedPp > 0 ? 'up' : 'down' : 'uncertain' }
}

export function popular<T extends Entry>(rows: T[]) {
  return rows.toSorted((a, b) => b.games - a.games)
}

/** The game does not order the two secondary runes, so a page is its first four runes and the last two in any order. */
export function runePageKey(runes: readonly (string | number)[]) {
  return [...runes.slice(0, 4), ...runes.slice(4).map(String).sort()].join(' + ')
}

/**
 * Joins the pages the source counts once per order of the secondary runes, under the order played most.
 * Each order was adjusted alone and the players of both overlap, so a joined page has no adjusted estimate.
 */
export function mergeRunePages(pages: RunePage[]): RunePage[] {
  const groups = new Map<string, RunePage[]>()
  for (const page of popular(pages)) {
    const key = runePageKey(page.perks)
    groups.set(key, [...groups.get(key) ?? [], page])
  }
  return [...groups.values()].map(orders => {
    const [{ primary, secondary, perks, confidence }] = orders
    if (orders.length === 1) return orders[0]
    const sum = (key: 'games' | 'wins') => orders.reduce((total, page) => total + page[key], 0)
    return {
      primary, secondary, perks, games: sum('games'), wins: sum('wins'), display: false, adjustedPp: null, interval95Pp: null,
      confidence: orders.every(page => page.confidence === confidence) && confidence === 'reference-failed' ? confidence : 'descriptive',
    }
  })
}

const setupApi = '/api/champion-setup/'
export const patchPath = (patch: string) => setupApi + patch + '.1/'
const catalogs = new Map<string, Promise<Catalog | undefined>>()

/**
 * Reads the first copy of a setup file that exists and passes `accept`. Undefined when
 * there is none. Throws when an address failed to answer, since the file may exist there.
 */
export async function loadSetupFile<T>(file: string, signal?: AbortSignal, accept = (value: unknown) => value as T | undefined): Promise<T | undefined> {
  let failure: unknown
  for (const base of [setupApi, '/data/champions/setup/']) {
    try {
      const response = await fetch(base + file, { signal })
      // The dev server answers a missing file with the app's HTML.
      if (response.ok && response.headers.get('content-type')?.includes('json')) {
        const value = accept(await response.json())
        if (value !== undefined) return value
      } else if (!response.ok && response.status !== 404 && response.status !== 410) {
        failure = new Error('The server could not send this data. Retry in a moment.')
      }
    } catch (error) {
      signal?.throwIfAborted()
      failure = error
    }
  }
  if (failure) throw failure
}

function catalogFor(patch: string) {
  let promise = catalogs.get(patch)
  if (!promise) {
    promise = loadSetupFile<Catalog>(patch + '.1/setup.json').then(catalog => {
      if (!catalog) catalogs.delete(patch)
      return catalog
    }, error => {
      catalogs.delete(patch)
      throw error
    })
    catalogs.set(patch, promise)
  }
  return promise
}

export type Selection = { platform: string; patch: string; championId: number; role: Role }

export function useSetup({ platform, patch, championId, role }: Selection) {
  const fetchSetup = useCallback(async (signal: AbortSignal) => {
    const path = [platform, patch, championId, role].join('/') + '.json'
    // One missing part still leaves model picks to show, so a failure travels beside what did load.
    let failure: string | undefined
    const failed = (error: unknown) => {
      signal.throwIfAborted()
      failure = error instanceof Error ? error.message : 'Setup unavailable'
      return undefined
    }
    const [file, catalog] = await Promise.all([
      loadSetupFile<Setup>(path, signal).catch(failed),
      catalogFor(patch).catch(failed),
    ])
    const data = file?.runes?.pages ? { ...file, runes: { ...file.runes, pages: mergeRunePages(file.runes.pages) } } : file
    const matches = data?.version === 1 && data.platform === platform && data.patch === patch
      && data.championId === championId && data.role === role && data.queueId === 420 && !data.synthetic
    const setup = matches && data.eligibleGames > 0 && data.items && data.runes && catalog ? { data, catalog } : undefined
    return { setup, catalog, compact: matches ? data : undefined, failure }
  }, [platform, patch, championId, role])
  const { state, retry } = useResource(fetchSetup, 'Setup unavailable')
  return state.status === 'ready' ? { ...state.data, retry } : undefined
}
