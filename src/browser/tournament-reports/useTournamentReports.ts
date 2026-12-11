import { useCallback } from 'react'
import { useResource, type Resource } from '../useResource'
import { fetchPublicArtifact } from '../rankings/published/artifactIdentity'
import { createPublicRankingManifestLoader } from '../rankings/published/manifestLoader'
import { RANKING_MANIFEST_URL } from '../rankings/published/rankingManifest'
import {
  parseTournamentReport,
  parseTournamentReportIndex,
  type TournamentReportEntry,
  type TournamentReportIndex,
} from '../../domains/rankings/tournament-reports'

function reportState<T>({ state, retry }: { state: Resource<T>; retry: () => void }) {
  return { state: state.status === 'missing' ? { status: 'unavailable' as const } : state, retry }
}

async function loadCatalog(signal: AbortSignal) {
  // Explicit refresh must be able to pick up a newer generation.
  const loadManifest = createPublicRankingManifestLoader(RANKING_MANIFEST_URL, (resource, options) =>
    fetch(resource, { ...options, signal }))
  const manifest = await loadManifest()
  if (!manifest.tournamentReportIndexUrl || signal.aborted) return
  return fetchPublicArtifact(manifest, manifest.tournamentReportIndexUrl, RANKING_MANIFEST_URL, parseTournamentReportIndex, { signal })
}

export function useTournamentReports() {
  return reportState(useResource(loadCatalog, 'Report request failed.'))
}

export function useTournamentReport(index: TournamentReportIndex, entry: TournamentReportEntry | undefined) {
  const load = useCallback(async (signal: AbortSignal) => {
    if (!entry) return
    return fetchPublicArtifact(index, entry.url, RANKING_MANIFEST_URL, value => {
      const report = parseTournamentReport(value, entry)
      if (report.modelVersion !== index.modelVersion || report.modelConfigHash !== index.modelConfigHash) {
        throw new Error('Report model identity differs from its catalog.')
      }
      return report
    }, { signal })
  }, [index, entry])
  return reportState(useResource(entry && load, 'Report request failed.'))
}
