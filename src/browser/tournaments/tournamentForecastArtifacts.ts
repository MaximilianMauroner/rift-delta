import { RANKING_MANIFEST_URL } from '../rankings/published/rankingManifest'
import { createPublicRankingManifestLoader } from '../rankings/published/manifestLoader'
import { fetchPublicSnapshotShard } from '../rankings/published/resolver'
import { resolvePublicArtifactUrl } from '../rankings/published/urlResolver'
import { isForecastLedger, isTournamentTeamIdentityMap, type ForecastBasis, type ForecastLedger } from '../../domains/tournaments/forecast'

const IDENTITY_URL = '/tournament-data/forecasts/team-ids.json'
const LEDGER_URL = '/tournament-data/forecasts/ledger.json'

export function forecastFetch(fetcher: typeof fetch, signal?: AbortSignal, timeoutMs = 15_000): typeof fetch {
  return (input, init) => {
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    if (init?.signal) signals.push(init.signal)
    return fetcher(input, { ...init, signal: AbortSignal.any(signals) })
  }
}

/** Optional read-only artifacts. The schedule remains usable if they are missing. */
export async function loadTournamentForecastArtifacts(fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<{
  basis: ForecastBasis | null; reason?: string
}> {
  try {
    const boundedFetch = forecastFetch(fetcher, signal)
    const identityResponse = await boundedFetch(IDENTITY_URL, { cache: 'no-store' })
    if (!identityResponse.ok) throw new Error('No reviewed source-to-ranking team ID map is published.')
    const identityValue: unknown = await identityResponse.json()
    if (!isTournamentTeamIdentityMap(identityValue)) throw new Error('The source-to-ranking team ID map is invalid.')
    const { manifest, key, snapshot } = await loadCurrentRatingSnapshot(boundedFetch)
    return { basis: {
      snapshotId: `${manifest.artifactMeta?.runId ?? manifest.generatedAt}/${key}`,
      ratingDataAsOf: manifest.coverage.latestMatchDate ?? '', ratingPublishedAt: manifest.generatedAt,
      dataMode: manifest.dataMode, model: manifest.model, snapshot, identityMap: identityValue,
    } }
  } catch (error) {
    return { basis: null, reason: error instanceof Error ? error.message : 'Forecast inputs are unavailable.' }
  }
}

export async function loadCurrentRatingSnapshot(fetcher: typeof fetch = fetch) {
  const manifest = await createPublicRankingManifestLoader(RANKING_MANIFEST_URL, fetcher)()
  const key = manifest.defaultSnapshotKey
  const entry = manifest.snapshotIndex[key]
  if (!entry) throw new Error('The current default rating snapshot is unavailable.')
  const snapshot = await fetchPublicSnapshotShard(resolvePublicArtifactUrl(entry.url, RANKING_MANIFEST_URL), key, entry, manifest, { fetcher })
  return { manifest, key, snapshot }
}

export async function loadTournamentForecastLedger(fetcher: typeof fetch = fetch, timeoutMs = 15_000, signal?: AbortSignal): Promise<ForecastLedger> {
  const response = await forecastFetch(fetcher, signal, timeoutMs)(LEDGER_URL, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Forecast ledger returned HTTP ${response.status}`)
  const value: unknown = await response.json()
  if (!isForecastLedger(value)) throw new Error('Forecast ledger schema is invalid')
  return value
}
