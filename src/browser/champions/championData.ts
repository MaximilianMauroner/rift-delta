import {
  parsePublishedBlindPicks,
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
  type PublishedBlindPickRow,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'
import { parseEarlyOrLate, type EarlyOrLateData } from '../../domains/champions/earlyOrLate'
import type { Role } from '../../domains/champions/types'

export type WindowIndex = PublishedChampionsIndex & { regionalIndexes?: PublishedChampionsIndex[] }

const details = new WeakMap<PublishedChampionsIndex, Map<number, PublishedChampionDetail>>()
let previewIndex: { url: string; until: number; index: PublishedChampionsIndex } | undefined

async function fetchJson(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) {
    throw Object.assign(new Error('The server could not send this data. Retry in a moment.'), { status: response.status })
  }
  return response.json() as Promise<unknown>
}

const blindPicks = new Map<string, Promise<Map<string, PublishedBlindPickRow> | undefined>>()

export const blindPickKey = (role: Role, championId: number) => role + championId

/**
 * Every role's blind-pick rates in one request. Role changes share it, so leaving a role does not cancel it.
 * Resolves to undefined when the summary is unavailable; the caller then reads champion details.
 */
export function loadBlindPicks(index: PublishedChampionsIndex) {
  const base = index.detailBaseUrl.replace(/\/$/, '')
  const key = base + ' ' + index.meta.generatedAt
  let loading = blindPicks.get(key)
  if (!loading) {
    loading = fetchJson(base + '/blind-picks.json', AbortSignal.timeout(10_000))
      .then(raw => new Map(parsePublishedBlindPicks(raw, index).rows.map(row => [blindPickKey(row.role, row.championId), row])))
      .catch(() => {
        blindPicks.delete(key)
        return undefined
      })
    blindPicks.set(key, loading)
  }
  return loading
}

let earlyOrLate: EarlyOrLateData | undefined

/** One small file for every role, published once per patch and independent of the chosen period, region and rank. */
export async function loadEarlyOrLate(signal: AbortSignal) {
  return earlyOrLate ??= parseEarlyOrLate(await fetchJson('/data/champions/early-or-late.json', signal))
}

export async function loadChampionsIndex(signal: AbortSignal, url = '/data/champions/index.json') {
  const switching = import.meta.env?.DEV && document.documentElement.dataset.sheet
  if (switching && previewIndex?.url === url && previewIndex.until > Date.now()) return previewIndex.index
  const index = parsePublishedChampionsIndex(await fetchJson(url, signal))
  if (switching) previewIndex = { url, index, until: Date.now() + 60_000 }
  return index
}

export function cachedChampionDetail(index: PublishedChampionsIndex, championId: number) {
  return details.get(index)?.get(championId)
}

export async function loadChampionDetail(index: WindowIndex, championId: number, signal: AbortSignal, role?: Role): Promise<PublishedChampionDetail> {
  if (index.regionalIndexes) {
    const observed = index.regionalIndexes.filter(source => source.tierRows.some(row => row.championId === championId))
    const preferred = (source: PublishedChampionsIndex) => source.tierRows.some(row => row.championId === championId && row.role === role)
    if (role) observed.sort((a, b) => Number(preferred(b)) - Number(preferred(a)))
    for (const source of observed) {
      try {
        return await loadChampionDetail(source, championId, signal)
      } catch (error) {
        if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error
      }
    }
    throw Object.assign(new Error('No regional champion detail available.'), { status: 404 })
  }
  const cached = cachedChampionDetail(index, championId)
  if (cached) return cached
  const base = index.detailBaseUrl.replace(/\/$/, '')
  const raw = await fetchJson(`${base}/${championId}.json`, signal)
  signal.throwIfAborted()
  const detail = parsePublishedChampionDetail(raw, championId)
  if (detail.scope.platform !== index.meta.scope.platform || detail.scope.patch !== index.meta.scope.patch) {
    throw new Error('Champion detail belongs to a different region or patch.')
  }
  let cache = details.get(index)
  if (!cache) {
    cache = new Map()
    details.set(index, cache)
  }
  cache.set(championId, detail)
  return detail
}
