import { useCallback } from 'react'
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
  | { status: 'ready'; datasets: GameStateDatasetSummary[]; datasetId: string; products: GameStateProducts }

async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`${GAME_STATE_DATA_ROOT}/${path}`, { signal })
  if (response.status === 404 || response.status === 410) return null
  if (!response.ok) throw new Error(`${path} is unavailable. HTTP ${response.status}.`)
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
  return { datasets, datasetId: dataset.datasetId, products: parseGameStateProducts(dataset.datasetId, files) }
}

export function useGameStateProducts(requestedDatasetId: string | undefined) {
  const load = useCallback((signal: AbortSignal) => loadProducts(requestedDatasetId, signal), [requestedDatasetId])
  const { state, retry } = useResource(load, 'Game-state data could not be loaded.')
  const result: GameStateState = state.status === 'ready' ? { status: 'ready', ...state.data } : state
  return { state: result, retry }
}
