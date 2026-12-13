import { createContext, useCallback } from 'react'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { useResource, type Resource } from '../useResource'
import { cachedChampionDetail, loadChampionDetail, loadChampionsIndex } from './championData'

export const CurrentChampionsIndex = createContext<PublishedChampionsIndex | undefined>(undefined)

export type ChampionsLoadState<T> = Resource<T>

export function useChampionsIndex(enabled = true) {
  return useResource(enabled ? loadChampionsIndex : undefined, 'Champion evidence index could not be loaded.')
}

export function useChampionDetail(index: PublishedChampionsIndex | undefined, championId: number | null, role?: Role) {
  const load = useCallback(async (signal: AbortSignal) => {
    if (!index || championId === null) return
    return loadChampionDetail(index, championId, signal, role)
  }, [index, championId, role])
  const enabled = index && championId !== null
  const cached = enabled ? cachedChampionDetail(index, championId) : undefined
  const result = useResource(enabled && !cached ? load : undefined, 'Champion detail could not be loaded.')
  if (!enabled) return { state: { status: 'missing' as const }, retry: result.retry }
  if (cached) return { state: { status: 'ready' as const, data: cached }, retry: result.retry }
  return result
}
