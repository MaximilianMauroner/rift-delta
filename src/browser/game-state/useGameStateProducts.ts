import { useCallback } from 'react'
import { bands, type Strata } from './strata'
import { useResource } from '../useResource'
import {
  GAME_STATE_DATA_ROOT,
  GAME_STATE_FILES,
  parseGameStateIndex,
  parseGameStateProducts,
  type GameStateDatasetSummary,
  type GameStateProducts,
} from '../../domains/game-state/artifacts'

export type GameStateState =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'error'; message: string }
  | { status: 'ready'; datasets: GameStateDatasetSummary[]; datasetId: string; products: GameStateProducts; strata: { [K in keyof GameStateProducts]?: Strata<GameStateProducts[K]> } }

async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`${GAME_STATE_DATA_ROOT}/${path}`, { signal })
  if (response.status === 404 || response.status === 410) return null
  if (!response.ok) throw new Error('The server could not send this data. Retry in a moment.')
  if (!response.headers.get('content-type')?.includes('json')) return null
  return response.json()
}

async function loadProducts(requestedDatasetId: string | undefined, signal: AbortSignal) {
  const index = await readJson('index.json', signal)
  if (index === null) return
  const { datasets } = parseGameStateIndex(index)
  const dataset = datasets.find(row => row.datasetId === requestedDatasetId) ?? datasets[0]
  if (!dataset) return

  const base = encodeURIComponent(dataset.datasetId)
  const entries = await Promise.all(Object.entries(GAME_STATE_FILES).map(async ([key, file]) =>
    [key, await readJson(base + '/' + file, signal)] as const))
  if (entries.some(([, body]) => body === null)) return
  const files = Object.fromEntries(entries) as Record<keyof GameStateProducts, unknown>
  const products = parseGameStateProducts(dataset.datasetId, files)
  function readBands<K extends 'champions' | 'gold' | 'objectives'>(key: K) {
    const file = files[key] as { strata?: Strata<unknown> }
    const results: Strata<GameStateProducts[K]> = {}
    for (const band of bands) {
      const slice = file.strata?.[band]
      if (!slice || typeof slice !== 'object') continue
      const field = key === 'champions' ? 'entries' : key === 'gold' ? 'series' : 'rows'
      if (!(field in slice)) continue
      const candidate = { ...file, ...slice }
      const parsed = parseGameStateProducts(dataset.datasetId, { ...files, [key]: candidate })[key]
      if (parsed.patch === dataset.patch && parsed.platform === dataset.platform) results[band] = parsed
    }
    return results
  }
  const strata = { champions: readBands('champions'), gold: readBands('gold'), objectives: readBands('objectives') }
  return { datasets, datasetId: dataset.datasetId, products, strata }
}

export function useGameStateProducts(requestedDatasetId: string | undefined) {
  const load = useCallback((signal: AbortSignal) => loadProducts(requestedDatasetId, signal), [requestedDatasetId])
  const { state, retry } = useResource(load, 'Game-state data could not be loaded.')
  const result: GameStateState = state.status === 'ready' ? { status: 'ready', ...state.data } : state
  return { state: result, retry }
}
