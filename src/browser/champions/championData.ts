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

export async function loadChampionsIndex(signal: AbortSignal, url = '/data/champions/index.json') {
  return parsePublishedChampionsIndex(await fetchJson(url, signal))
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
