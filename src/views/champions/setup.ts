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
    pages: (Entry & { primary: number; secondary: number; perks: number[] })[]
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

const base = '/api/champion-setup/'
export const patchPath = (patch: string) => base + patch + '.1/'
const catalogs = new Map<string, Promise<Catalog>>()

async function load<T>(url: string, signal?: AbortSignal): Promise<T> {
  const result = await fetch(url, { signal })
  if (!result.ok) throw new Error('Setup unavailable')
  return result.json()
}

function catalogFor(patch: string) {
  let promise = catalogs.get(patch)
  if (!promise) {
    promise = load<Catalog>(patchPath(patch) + 'setup.json')
      .catch(() => load<Catalog>('/data/champions/setup/' + patch + '.1/setup.json'))
      .catch(error => {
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
    const [data, catalog] = await Promise.all([
      load<Setup>(base + path, signal).catch(() => {
        signal.throwIfAborted()
        return load<Setup>('/data/champions/setup/' + path, signal).catch(() => undefined)
      }),
      catalogFor(patch).catch(() => undefined),
    ])
    const matches = data?.version === 1 && data.platform === platform && data.patch === patch
      && data.championId === championId && data.role === role && data.queueId === 420 && !data.synthetic
    const setup = matches && data.eligibleGames > 0 && data.items && data.runes && catalog ? { data, catalog } : undefined
    return { setup, catalog, compact: matches ? data : undefined }
  }, [platform, patch, championId, role])
  const { state } = useResource(fetchSetup, 'Setup unavailable')
  return state.status === 'ready' ? state.data : undefined
}
