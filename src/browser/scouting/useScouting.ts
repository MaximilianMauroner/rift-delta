import { useCallback } from 'react'
import { useResource, type Resource } from '../useResource'
import { fetchPublicArtifact } from '../rankings/published/artifactIdentity'
import { RANKING_MANIFEST_URL, loadRankingManifest } from '../rankings/published/rankingManifest'
import { parseScoutingIndex, parseScoutingShard, type ScoutingIndex, type ScoutingPlayer } from '../../domains/scouting/report'

export type Loadable<T> = Resource<T>

async function loadScoutingIndex(signal: AbortSignal) {
  const manifest = await loadRankingManifest()
  if (!manifest.scoutingIndexUrl || signal.aborted) return
  return fetchPublicArtifact(manifest, manifest.scoutingIndexUrl, RANKING_MANIFEST_URL, parseScoutingIndex, { signal })
}

export function useScoutingIndex() {
  return useResource(loadScoutingIndex, 'Scouting reports could not be loaded.')
}

export function usePlayerGames(index: ScoutingIndex, player: ScoutingPlayer | undefined) {
  const load = useCallback(async (signal: AbortSignal) => {
    if (!player) return
    return fetchPublicArtifact(index, player.url, RANKING_MANIFEST_URL, value => parseScoutingShard(value, player), { signal })
  }, [index, player])
  return useResource(player && load, 'The player report could not be loaded.')
}
