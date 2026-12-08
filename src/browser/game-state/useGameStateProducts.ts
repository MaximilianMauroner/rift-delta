import { useCallback, useEffect, useState } from 'react'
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

/** Loads the published dataset list, then every product of the chosen (or first) dataset. */
export function useGameStateProducts(requestedDatasetId: string | undefined) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<GameStateState>({ status: 'loading' })
  useEffect(() => {
    const controller = new AbortController()
    const settle = (next: GameStateState) => {
      if (!controller.signal.aborted) setState(next)
    }
    async function readJson(path: string): Promise<unknown | null> {
      const response = await fetch(`${GAME_STATE_DATA_ROOT}/${path}`, { signal: controller.signal })
      if (response.status === 404 || response.status === 410) return null
      if (!response.ok) throw new Error(`${path} is unavailable. HTTP ${response.status}.`)
      if (!response.headers.get('content-type')?.includes('json')) return null
      return response.json()
    }
    async function load() {
      try {
        const indexJson = await readJson('index.json')
        if (indexJson === null) return settle({ status: 'missing' })
        const datasets = parseGameStateIndex(indexJson).datasets
        const dataset = datasets.find((row) => row.datasetId === requestedDatasetId) ?? datasets[0]
        if (!dataset) return settle({ status: 'missing' })
        const keys = Object.keys(GAME_STATE_FILES) as (keyof typeof GAME_STATE_FILES)[]
        const bodies = await Promise.all(keys.map((key) => readJson(`${encodeURIComponent(dataset.datasetId)}/${GAME_STATE_FILES[key]}`)))
        if (bodies.some((body) => body === null)) return settle({ status: 'missing' })
        const files = Object.fromEntries(keys.map((key, index) => [key, bodies[index]])) as Record<keyof typeof GAME_STATE_FILES, unknown>
        settle({ status: 'ready', datasets, datasetId: dataset.datasetId, products: parseGameStateProducts(dataset.datasetId, files) })
      } catch (error) {
        settle({ status: 'error', message: error instanceof Error ? error.message : 'Game-state data could not be loaded.' })
      }
    }
    void load()
    return () => controller.abort()
  }, [attempt, requestedDatasetId])
  const retry = useCallback(() => {
    setState({ status: 'loading' })
    setAttempt((value) => value + 1)
  }, [])
  return { state, retry }
}
