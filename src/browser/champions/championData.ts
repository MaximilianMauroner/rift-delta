import {
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'

const details = new WeakMap<PublishedChampionsIndex, Map<number, PublishedChampionDetail>>()

async function fetchJson(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) {
    throw Object.assign(new Error(`Request for ${url} failed with HTTP ${response.status}`), { status: response.status })
  }
  return response.json() as Promise<unknown>
}

export async function loadChampionsIndex(signal: AbortSignal) {
  return parsePublishedChampionsIndex(await fetchJson('/data/champions/index.json', signal))
}

export function cachedChampionDetail(index: PublishedChampionsIndex, championId: number) {
  return details.get(index)?.get(championId)
}

export async function loadChampionDetail(index: PublishedChampionsIndex, championId: number, signal: AbortSignal) {
  const cached = cachedChampionDetail(index, championId)
  if (cached) return cached
  const base = index.detailBaseUrl.replace(/\/$/, '')
  const raw = await fetchJson(`${base}/${championId}.json`, signal)
  signal.throwIfAborted()
  const detail = parsePublishedChampionDetail(raw, championId)
  let cache = details.get(index)
  if (!cache) {
    cache = new Map()
    details.set(index, cache)
  }
  cache.set(championId, detail)
  return detail
}
