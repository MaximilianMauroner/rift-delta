import { checkpointLabelFromId } from './checkpointLabels'
import { teamKey } from '../../shared/display'
export type { PublicSnapshotState } from './published/resolver'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ArtifactMeta, PublicPlayerDirectory, PublicRankingManifest, PublicRegionHistoryDirectory, PublicRegionHistoryScope, PublicTeamHistoryIndex, PublicTeamHistoryShard, PublicTournamentMovementIndex, PublicTournamentMovementIndexEntry, PublicTournamentMovementShard, PublicMatchHistoryCatalog, PublicMatchHistoryIndex, PublicMatchHistoryPage, SnapshotCheckpointOption, SnapshotFilter } from '../../domains/rankings/types'
import {
  parsePublicPlayerDirectory,
  parsePublicRegionHistory,
  parsePublicTeamHistoryIndex,
  parsePublicTeamHistoryShard,
  parsePublicTournamentMovementIndex,
  parsePublicTournamentMovementShard,
  parsePublicMatchHistoryCatalog,
  parsePublicMatchHistoryIndex,
  parsePublicMatchHistoryPage,
  snapshotKey,
} from '../../domains/rankings/published-read'
import {
  resolvePublicSnapshotState,
  validatePublicTeamHistoryShard,
  validatePublicTournamentMovementIndex,
  validatePublicTournamentMovementShard,
} from './published/resolver'
import { tournamentEntriesForScope, type TournamentInstanceId } from '../../domains/rankings/evidence'
import { snapshotsFor } from './published/snapshotStore'
import { loadRankingManifest, RANKING_MANIFEST_URL } from './published/rankingManifest'
import {
  assertGenerationMapping,
  fetchPublicArtifact,
  PublicArtifactRequestError,
} from './published/artifactIdentity'
import { resolvePublicArtifactUrl } from './published/urlResolver'

/** `retry` is set when a request failed, not when the data was never published. */
type Failure<Status> = { status: Status; message: string; retry?: () => void }
export type ArtifactFailure = Failure<'missing'> | Failure<'error'>

export type PublicArtifactState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | ArtifactFailure

export type TeamHistoryArtifact = PublicTeamHistoryShard
export type TeamHistoryArtifactState = PublicArtifactState<TeamHistoryArtifact>
export type PlayerDirectoryState = PublicArtifactState<PublicPlayerDirectory>
export type RegionHistoryScopeState = PublicArtifactState<PublicRegionHistoryScope>
export type TournamentMovementIndexState = PublicArtifactState<PublicTournamentMovementIndex>
export type TournamentMovementState = PublicArtifactState<PublicTournamentMovementShard>
export type MatchHistoryPageState = PublicArtifactState<PublicMatchHistoryPage>
export type MatchHistoryState = PublicArtifactState<{
  catalog: PublicMatchHistoryCatalog
  pages: Record<number, MatchHistoryPageState>
}>

type TeamHistoryRoot = PublicTeamHistoryIndex
type PublicArtifactLoadOptions = {
  playerBoard?: boolean
  loadPlayers?: boolean
  loadTeamHistory?: boolean
  loadRegionHistory?: boolean
  loadTournamentMovements?: boolean
  matchHistoryYear?: string
  teamHistoryTeams?: readonly string[]
  loadMatchHistory?: boolean
  prefetchFirstMatchPage?: boolean
  tournamentId?: TournamentInstanceId
}

type TeamHistoryCacheEntry =
  | { status: 'loading' }
  | { status: 'ready'; shard: PublicTeamHistoryShard }
  | ArtifactFailure

type TournamentMovementCacheEntry =
  | { status: 'loading' }
  | { status: 'ready'; shard: PublicTournamentMovementShard }
  | { status: 'missing'; message: string }
  | { status: 'error'; message: string }

const PLAYERS_URL = import.meta.env.VITE_PLAYER_DATA_URL || '/data/entities/players.json'
const TEAM_HISTORY_INDEX_URL = import.meta.env.VITE_TEAM_HISTORY_INDEX_URL || import.meta.env.VITE_TEAM_HISTORY_URL || '/data/history/team-series/index.json'
const REGION_HISTORY_URL = import.meta.env.VITE_REGION_HISTORY_URL || '/data/history/region-series.json'
const TOURNAMENT_MOVEMENT_INDEX_URL = import.meta.env.VITE_TOURNAMENT_MOVEMENT_INDEX_URL || '/data/history/tournament-moves/index.json'
const MATCH_HISTORY_INDEX_URL = import.meta.env.VITE_MATCH_HISTORY_INDEX_URL || '/data/matches/index.json'

const RECENT_MATCH_PAGES = 16

/** A counter that restarts a load effect, and the function that raises it. */
function useAttempt() {
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  return [attempt, retry] as const
}
const subscribeToNothing = () => () => {}

export function useRankingManifest() {
  const [manifestState, setManifestState] = useState<PublicArtifactState<PublicRankingManifest>>(() => {
    const cached = loadRankingManifest.getCached()
    return cached ? { status: 'ready', data: cached } : { status: 'loading' }
  })
  const data = manifestState.status === 'ready' ? manifestState.data : undefined
  useEffect(() => {
    if (data) return
    let active = true
    async function load() {
      try {
        const next = await loadRankingManifest()
        if (!active) return
        setManifestState({ status: 'ready', data: next })
      } catch (error) {
        if (!active) return
        setManifestState({ status: 'error', message: error instanceof Error ? error.message : 'Unable to load snapshot' })
      }
    }
    void load()
    return () => { active = false }
  }, [data])

  return manifestState
}

export function useRankingSnapshot(data: PublicRankingManifest | undefined, filter: SnapshotFilter) {
  const snapshots = data && snapshotsFor(data)
  const key = snapshotKey(filter)
  const cachedSnapshot = useSyncExternalStore(snapshots?.subscribe ?? subscribeToNothing, () => snapshots?.get(key))
  const snapshotState = useMemo(
    () => resolvePublicSnapshotState(data, filter, cachedSnapshot ? { [key]: cachedSnapshot } : {}),
    [data, filter, key, cachedSnapshot],
  )
  useEffect(() => { snapshots?.load(key) }, [snapshots, key])
  return useMemo(
    () => snapshotState.status === 'error' ? { ...snapshotState, retry: () => snapshots?.load(key) } : snapshotState,
    [key, snapshotState, snapshots],
  )
}

export function usePlayerDirectory(data: PublicRankingManifest | undefined, loadPlayers: boolean) {
  const [playersState, setPlayersState] = useState<PlayerDirectoryState>({ status: 'idle' })
  const [attempt, startAttempt] = useAttempt()
  const retry = useCallback(() => {
    setPlayersState({ status: 'loading' })
    startAttempt()
  }, [startAttempt])
  useEffect(() => {
    if (!data || !loadPlayers) return
    const manifest = data
    const controller = new AbortController()
    const url = resolvePublicArtifactUrl(data.playerDirectoryUrl ?? PLAYERS_URL, RANKING_MANIFEST_URL)
    async function load() {
      try {
        const players = await fetchPublicArtifact(manifest, url, RANKING_MANIFEST_URL, parsePublicPlayerDirectory, { signal: controller.signal })
        setPlayersState({ status: 'ready', data: players })
      } catch (error) {
        if (isAbortError(error)) return
        setPlayersState({
          status: requestStatus(error) === 404 ? 'missing' : 'error',
          message: error instanceof Error ? error.message : 'Unable to load players',
          retry,
        })
      }
    }
    void load()
    return () => controller.abort()
  }, [data, loadPlayers, attempt, retry])

  return requestedState(loadPlayers, playersState)
}

export function usePublicArtifacts(scope: string, options: PublicArtifactLoadOptions = {}) {
  const {
    playerBoard = false,
    loadPlayers = false,
    loadTeamHistory = false,
    loadRegionHistory = false,
    loadTournamentMovements = false,
    loadMatchHistory = false,
    prefetchFirstMatchPage = false,
    matchHistoryYear,
    teamHistoryTeams,
    tournamentId,
  } = options
  const manifestState = useRankingManifest()
  const [teamHistoryRootState, setTeamHistoryRootState] = useState<PublicArtifactState<TeamHistoryRoot>>({ status: 'idle' })
  const [teamHistoryCache, setTeamHistoryCache] = useState<Record<string, TeamHistoryCacheEntry>>({})
  const teamHistoryCacheRef = useRef(teamHistoryCache)
  const [teamHistoryAttempt, retryTeamHistory] = useAttempt()
  const [regionHistoryAttempt, retryRegionHistory] = useAttempt()
  const [regionHistoryState, setRegionHistoryState] = useState<PublicArtifactState<PublicRegionHistoryDirectory>>({ status: 'idle' })
  const [tournamentMovementIndexState, setTournamentMovementIndexState] = useState<TournamentMovementIndexState>({ status: 'idle' })
  const [tournamentMovementIndexAttempt, setTournamentMovementIndexAttempt] = useState(0)
  const [tournamentMovementCache, setTournamentMovementCache] = useState<Record<string, TournamentMovementCacheEntry>>({})
  const tournamentMovementCacheRef = useRef(tournamentMovementCache)
  // The prefetch writes only into the cache of the index it started for.
  const tournamentMovementIndexRef = useRef<PublicTournamentMovementIndex | undefined>(undefined)
  const [matchHistoryAttempt, retryMatchHistory] = useAttempt()
  const [matchHistoryIndexState, setMatchHistoryIndexState] = useState<PublicArtifactState<PublicMatchHistoryIndex>>({ status: 'idle' })
  const [matchHistoryCatalogState, setMatchHistoryCatalogState] = useState<PublicArtifactState<{ catalog: PublicMatchHistoryCatalog; year?: string }>>({ status: 'idle' })
  const [matchHistoryPages, setMatchHistoryPages] = useState<Record<number, MatchHistoryPageState>>({})
  const matchHistoryCatalogRef = useRef<PublicMatchHistoryCatalog | undefined>(undefined)
  const matchHistoryPagesRef = useRef(new Map<number, MatchHistoryPageState>())

  const data = manifestState.status === 'ready' ? manifestState.data : undefined
  const effectiveScope = useMemo(() => {
    if (!data) return scope
    const normalized = normalizeScopeForData(scope, data)
    return playerBoard ? publishedPlayerScope(data, normalized) : normalized
  }, [data, scope, playerBoard])
  const filter = useMemo(() => scopeToFilter(effectiveScope), [effectiveScope])
  const snapshotState = useRankingSnapshot(data, filter)
  const playersState = usePlayerDirectory(data, loadPlayers && !(playerBoard && filter.checkpoint))
  const selectedTeamsKey = (teamHistoryTeams?.length ? [...teamHistoryTeams] : snapshotState.status === 'ready'
    ? snapshotState.snapshot.standings.slice(0, 5).map(teamKey) : []).sort().join('\u0000')
  const teamHistoryState = useMemo(
    () => requestedState(loadTeamHistory, resolveTeamHistoryState(teamHistoryRootState, teamHistoryCache, filter, effectiveScope, selectedTeamsKey)),
    [effectiveScope, filter, loadTeamHistory, teamHistoryCache, teamHistoryRootState, selectedTeamsKey],
  )
  const scopedRegionHistoryState = useMemo(
    () => requestedState(loadRegionHistory, resolveRegionHistoryState(regionHistoryState, filter, effectiveScope)),
    [effectiveScope, filter, loadRegionHistory, regionHistoryState],
  )
  const seasonYears = useMemo(() => (data ? orderedSeasonYears(data) : []), [data])
  const tournamentMovementEntries = useMemo(
    () => tournamentMovementIndexState.status === 'ready' && data
      ? compatibleTournamentMovementEntries(tournamentMovementIndexState.data.tournaments, filter, data)
      : [],
    [data, filter, tournamentMovementIndexState],
  )
  const tournamentMovementState = useMemo<TournamentMovementState>(
    () => resolveTournamentMovementState(tournamentMovementIndexState, tournamentMovementCache, tournamentId),
    [tournamentId, tournamentMovementCache, tournamentMovementIndexState],
  )
  const matchHistoryYears = matchHistoryIndexState.status === 'ready' ? matchHistoryIndexState.data.scopeIndex[snapshotKey(filter)]?.years ?? [] : []
  const selectedMatchYear = matchHistoryYear && matchHistoryYear !== 'All' && (matchHistoryIndexState.status !== 'ready' || matchHistoryYears.includes(matchHistoryYear)) ? matchHistoryYear : undefined
  const matchHistoryState = useMemo<MatchHistoryState>(() => {
    if (matchHistoryCatalogState.status !== 'ready') return requestedState(loadMatchHistory, matchHistoryCatalogState)
    const { catalog, year } = matchHistoryCatalogState.data
    // Effects replace the catalog after navigation. The previous selection cannot clamp the new address.
    if (snapshotKey(catalog.filter) !== snapshotKey(filter) || year !== selectedMatchYear) return { status: 'loading' }
    return { status: 'ready', data: { catalog, pages: matchHistoryPages } }
  }, [filter, loadMatchHistory, matchHistoryCatalogState, matchHistoryPages, selectedMatchYear])

  useEffect(() => {
    if (!data || !loadTeamHistory) return
    const manifest = data
    const controller = new AbortController()
    const url = resolvePublicArtifactUrl(data.teamHistoryIndexUrl ?? TEAM_HISTORY_INDEX_URL, RANKING_MANIFEST_URL)
    setTeamHistoryRootState({ status: 'loading' })
    setTeamHistoryCache({})
    async function load() {
      try {
        const artifact = await fetchPublicArtifact(manifest, url, RANKING_MANIFEST_URL, parseTeamHistoryRoot, { signal: controller.signal })
        if (artifact.artifactKind === 'team-history-index') {
          Object.values(artifact.scopeIndex).forEach((entry) => assertGenerationMapping(artifact, entry.url))
        }
        setTeamHistoryRootState({ status: 'ready', data: artifact })
      } catch (error) {
        if (isAbortError(error)) return
        setTeamHistoryRootState({
          status: requestStatus(error) === 404 ? 'missing' : 'error',
          message: error instanceof Error ? error.message : 'Unable to load team history',
          retry: retryTeamHistory,
        })
      }
    }
    void load()
    return () => controller.abort()
  }, [data, loadTeamHistory, teamHistoryAttempt, retryTeamHistory])

  useEffect(() => {
    if (!data || !loadRegionHistory) return
    const manifest = data
    const controller = new AbortController()
    const url = resolvePublicArtifactUrl(data.regionHistoryUrl ?? REGION_HISTORY_URL, RANKING_MANIFEST_URL)
    setRegionHistoryState({ status: 'loading' })
    async function load() {
      try {
        const regionHistory = await fetchPublicArtifact(manifest, url, RANKING_MANIFEST_URL, parsePublicRegionHistory, { signal: controller.signal, archiveSelection: { records: { '/scopes': [snapshotKey(filter)] } } })
        setRegionHistoryState({ status: 'ready', data: regionHistory })
      } catch (error) {
        if (isAbortError(error)) return
        setRegionHistoryState({
          status: requestStatus(error) === 404 ? 'missing' : 'error',
          message: error instanceof Error ? error.message : 'Unable to load region history',
          retry: retryRegionHistory,
        })
      }
    }
    void load()
    return () => controller.abort()
  }, [data, loadRegionHistory, filter, regionHistoryAttempt, retryRegionHistory])

  useEffect(() => {
    if (!data || !loadTournamentMovements) return
    const manifest = data
    const controller = new AbortController()
    const url = resolvePublicArtifactUrl(manifest.tournamentMovementIndexUrl ?? TOURNAMENT_MOVEMENT_INDEX_URL, RANKING_MANIFEST_URL)
    setTournamentMovementIndexState({ status: 'loading' })
    setTournamentMovementCache({})
    tournamentMovementCacheRef.current = {}
    tournamentMovementIndexRef.current = undefined
    async function load() {
      try {
        const next = await fetchPublicArtifact(manifest, url, RANKING_MANIFEST_URL, parsePublicTournamentMovementIndex, {
          signal: controller.signal,
          cache: 'no-cache',
        })
        if (controller.signal.aborted) return
        validatePublicTournamentMovementIndex(next, manifest)
        next.tournaments.forEach((entry) => assertGenerationMapping(next, entry.url))
        tournamentMovementIndexRef.current = next
        setTournamentMovementIndexState({ status: 'ready', data: next })
      } catch (error) {
        if (isAbortError(error)) return
        setTournamentMovementIndexState({
          status: requestStatus(error) === 404 ? 'missing' : 'error',
          message: error instanceof Error ? error.message : 'Unable to load tournament movement index',
        })
      }
    }
    void load()
    return () => controller.abort()
  }, [data, loadTournamentMovements, tournamentMovementIndexAttempt])

  useEffect(() => {
    if (!data || !loadMatchHistory) return
    const manifest = data
    const controller = new AbortController()
    setMatchHistoryIndexState({ status: 'loading' })
    async function load() {
      try {
        const logicalUrl = manifest.matchHistoryIndexUrl ?? MATCH_HISTORY_INDEX_URL
        const index = await fetchPublicArtifact(manifest, logicalUrl, RANKING_MANIFEST_URL, parsePublicMatchHistoryIndex, {
          signal: controller.signal,
          cache: 'no-cache',
          archiveSelection: { records: { '/scopeIndex': [snapshotKey(filter)] }, ...(matchHistoryYear && matchHistoryYear !== 'All' ? { years: [matchHistoryYear] } : {}) },
        })
        if (controller.signal.aborted) return
        assertActiveRankingRun('Match history index', index, manifest)
        Object.values(index.scopeIndex).forEach((entry) => assertGenerationMapping(index, entry.url))
        setMatchHistoryIndexState({ status: 'ready', data: index })
      } catch (error) {
        if (isAbortError(error)) return
        setMatchHistoryIndexState({
          status: requestStatus(error) === 404 ? 'missing' : 'error',
          message: error instanceof Error ? error.message : 'Unable to load match history index',
          retry: retryMatchHistory,
        })
      }
    }
    void load()
    return () => controller.abort()
  }, [data, loadMatchHistory, matchHistoryAttempt, retryMatchHistory, filter, matchHistoryYear])

  useEffect(() => {
    if (!loadMatchHistory) return
    matchHistoryCatalogRef.current = undefined
    if (matchHistoryIndexState.status !== 'ready') {
      setMatchHistoryCatalogState(matchHistoryIndexState)
      return
    }
    const index = matchHistoryIndexState.data
    const key = snapshotKey(filter)
    const expected = index.scopeIndex[key]
    if (!expected) {
      setMatchHistoryCatalogState({ status: 'missing', message: `No generated match history exists for ${scopeLabel(effectiveScope)}.` })
      return
    }
    const controller = new AbortController()
    setMatchHistoryCatalogState({ status: 'loading' })
    matchHistoryPagesRef.current.clear()
    setMatchHistoryPages({})
    async function load() {
      try {
        const catalog = await fetchPublicArtifact(index, expected.url, RANKING_MANIFEST_URL, parsePublicMatchHistoryCatalog, { signal: controller.signal, ...(selectedMatchYear ? { archiveSelection: { years: [selectedMatchYear] } } : {}) })
        if (controller.signal.aborted) return
        validateMatchHistoryCatalog(key, expected, catalog, index, Boolean(selectedMatchYear))
        catalog.pages.forEach((entry) => assertGenerationMapping(catalog, entry.url))
        matchHistoryCatalogRef.current = catalog
        setMatchHistoryCatalogState({ status: 'ready', data: { catalog, year: selectedMatchYear } })
      } catch (error) {
        if (isAbortError(error)) return
        setMatchHistoryCatalogState({ status: 'error', message: error instanceof Error ? error.message : 'Unable to load match history', retry: retryMatchHistory })
      }
    }
    void load()
    return () => controller.abort()
  }, [effectiveScope, filter, loadMatchHistory, matchHistoryIndexState, selectedMatchYear, matchHistoryAttempt, retryMatchHistory])

  const requestMatchHistoryPages = useCallback((pageNumbers: number[]) => {
    const catalog = matchHistoryCatalogRef.current
    if (!catalog) { retryMatchHistory(); return }
    const pages = matchHistoryPagesRef.current
    const requested = new Set(pageNumbers)
    for (const pageNumber of requested) {
      const current = pages.get(pageNumber)
      pages.delete(pageNumber)
      if (current?.status === 'ready' || current?.status === 'loading') {
        pages.set(pageNumber, current)
        continue
      }
      const expected = catalog.pages.find(page => page.page === pageNumber)
      if (!expected) {
        pages.set(pageNumber, { status: 'missing', message: `Match history page ${pageNumber} is not in the catalog.` })
        continue
      }
      const loading: MatchHistoryPageState = { status: 'loading' }
      pages.set(pageNumber, loading)
      void loadMatchHistoryPage(catalog, expected, pageNumber).then(state => {
        if (matchHistoryCatalogRef.current !== catalog || pages.get(pageNumber) !== loading) return
        pages.set(pageNumber, state)
        setMatchHistoryPages(Object.fromEntries(pages))
      })
    }
    const limit = Math.max(RECENT_MATCH_PAGES, requested.size)
    for (const page of pages.keys()) {
      if (pages.size <= limit) break
      pages.delete(page)
    }
    setMatchHistoryPages(Object.fromEntries(pages))
  }, [retryMatchHistory])

  useEffect(() => {
    if (!prefetchFirstMatchPage || matchHistoryCatalogState.status !== 'ready') return
    const { catalog } = matchHistoryCatalogState.data
    if (matchHistoryCatalogRef.current !== catalog || matchHistoryPagesRef.current.size) return
    const firstPage = catalog.series.slice(0, 25).map(series => series.page)
    if (firstPage.length) requestMatchHistoryPages(firstPage)
  }, [matchHistoryCatalogState, prefetchFirstMatchPage, requestMatchHistoryPages])

  useEffect(() => {
    teamHistoryCacheRef.current = teamHistoryCache
  }, [teamHistoryCache])

  useEffect(() => {
    tournamentMovementCacheRef.current = tournamentMovementCache
  }, [tournamentMovementCache])

  useEffect(() => {
    if (!tournamentId || tournamentMovementIndexState.status !== 'ready') return
    const selectedTournamentId = tournamentId
    const index = tournamentMovementIndexState.data
    const expected = index.tournaments.find((entry) => entry.id === selectedTournamentId)
    const cached = tournamentMovementCacheRef.current[selectedTournamentId]
    if (cached?.status === 'ready' || cached?.status === 'loading') return
    if (!expected) {
      setTournamentMovementCache((current) => ({
        ...current,
        [selectedTournamentId]: { status: 'missing', message: `No generated tournament movement exists for ${selectedTournamentId}.` },
      }))
      return
    }
    const expectedEntry = expected
    const controller = new AbortController()
    const loadingEntry: TournamentMovementCacheEntry = { status: 'loading' }
    tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [selectedTournamentId]: loadingEntry }
    setTournamentMovementCache((current) => ({ ...current, [selectedTournamentId]: loadingEntry }))
    async function load() {
      try {
        const shard = await fetchPublicArtifact(index, expectedEntry.url, RANKING_MANIFEST_URL, parsePublicTournamentMovementShard, {
          signal: controller.signal,
        })
        validatePublicTournamentMovementShard(expectedEntry, shard, index)
        const readyEntry: TournamentMovementCacheEntry = { status: 'ready', shard }
        tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [selectedTournamentId]: readyEntry }
        setTournamentMovementCache((current) => ({ ...current, [selectedTournamentId]: readyEntry }))
      } catch (error) {
        if (isAbortError(error)) {
          if (tournamentMovementCacheRef.current[selectedTournamentId]?.status === 'loading') {
            tournamentMovementCacheRef.current = omitCacheEntry(tournamentMovementCacheRef.current, selectedTournamentId)
            setTournamentMovementCache((current) => current[selectedTournamentId]?.status === 'loading'
              ? omitCacheEntry(current, selectedTournamentId)
              : current)
          }
          return
        }
        const errorEntry: TournamentMovementCacheEntry = { status: 'error', message: error instanceof Error ? error.message : 'Unable to load tournament movement' }
        tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [selectedTournamentId]: errorEntry }
        setTournamentMovementCache((current) => ({ ...current, [selectedTournamentId]: errorEntry }))
      }
    }
    void load()
    return () => controller.abort()
  }, [tournamentId, tournamentMovementIndexState])

  const prefetchScope = useCallback((nextScope: string) => {
    if (data) snapshotsFor(data).load(snapshotKey(scopeToFilter(normalizeScopeForData(nextScope, data))))
  }, [data])

  const prefetchTournament = useCallback((id: TournamentInstanceId) => {
    if (tournamentMovementIndexState.status !== 'ready') return
    const index = tournamentMovementIndexState.data
    // An effect in the same pass as an index reload still sees the old index. Its cache is gone, so start nothing for it.
    if (tournamentMovementIndexRef.current !== index) return
    const expected = index.tournaments.find((entry) => entry.id === id)
    const cached = tournamentMovementCacheRef.current[id]
    if (!expected || cached?.status === 'ready' || cached?.status === 'loading') return
    const loadingEntry: TournamentMovementCacheEntry = { status: 'loading' }
    tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [id]: loadingEntry }
    setTournamentMovementCache((current) => ({ ...current, [id]: loadingEntry }))
    // A response for a replaced index takes back only the loading entry that this request wrote.
    const dropIfStale = () => {
      if (tournamentMovementIndexRef.current === index) return false
      if (tournamentMovementCacheRef.current[id] === loadingEntry) {
        tournamentMovementCacheRef.current = omitCacheEntry(tournamentMovementCacheRef.current, id)
        setTournamentMovementCache((current) => current[id] === loadingEntry ? omitCacheEntry(current, id) : current)
      }
      return true
    }
    void fetchPublicArtifact(index, expected.url, RANKING_MANIFEST_URL, parsePublicTournamentMovementShard)
      .then((shard) => {
        if (dropIfStale()) return
        validatePublicTournamentMovementShard(expected, shard, index)
        const readyEntry: TournamentMovementCacheEntry = { status: 'ready', shard }
        tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [id]: readyEntry }
        setTournamentMovementCache((current) => ({ ...current, [id]: readyEntry }))
      })
      .catch((error: unknown) => {
        if (dropIfStale()) return
        const errorEntry: TournamentMovementCacheEntry = { status: 'error', message: error instanceof Error ? error.message : 'Unable to load tournament movement' }
        tournamentMovementCacheRef.current = { ...tournamentMovementCacheRef.current, [id]: errorEntry }
        setTournamentMovementCache((current) => ({ ...current, [id]: errorEntry }))
      })
  }, [tournamentMovementIndexState])

  const retryTournamentMovements = useCallback(() => {
    setTournamentMovementIndexState({ status: 'loading' })
    setTournamentMovementCache({})
    tournamentMovementCacheRef.current = {}
    tournamentMovementIndexRef.current = undefined
    setTournamentMovementIndexAttempt((attempt) => attempt + 1)
  }, [])

  useEffect(() => {
    if (!loadTeamHistory || teamHistoryRootState.status !== 'ready' || teamHistoryRootState.data.artifactKind !== 'team-history-index') return
    const index = teamHistoryRootState.data
    const key = snapshotKey(filter)
    const cacheKey = `${key}\u0001${selectedTeamsKey}`
    const cacheEntry = teamHistoryCacheRef.current[cacheKey]
    if (cacheEntry?.status === 'ready') return
    const expected = index.scopeIndex[key]
    if (!expected) {
      setTeamHistoryCache((current) => ({
        ...current,
        [cacheKey]: { status: 'missing', message: `No generated team history exists for ${scopeLabel(effectiveScope)}.` },
      }))
      return
    }
    const url = resolvePublicArtifactUrl(expected.url, RANKING_MANIFEST_URL)
    const controller = new AbortController()
    setTeamHistoryCache((current) => rememberTeamHistory(current, cacheKey, { status: 'loading' }))
    async function load() {
      try {
        const next = await fetchPublicArtifact(index, url, RANKING_MANIFEST_URL, parsePublicTeamHistoryShard, { signal: controller.signal, archiveSelection: { records: { '/series': selectedTeamsKey ? selectedTeamsKey.split('\u0000') : [] } } })
        validatePublicTeamHistoryShard(key, expected, next, index, selectedTeamsKey ? selectedTeamsKey.split('\u0000') : [])
        if (!controller.signal.aborted) setTeamHistoryCache((current) => rememberTeamHistory(current, cacheKey, { status: 'ready', shard: next }))
      } catch (error) {
        if (isAbortError(error)) return
        setTeamHistoryCache((current) => ({
          ...current,
          [cacheKey]: { status: 'error', message: error instanceof Error ? error.message : 'Unable to load team history', retry: retryTeamHistory },
        }))
      }
    }
    void load()
    return () => controller.abort()
  }, [effectiveScope, filter, loadTeamHistory, teamHistoryRootState, selectedTeamsKey, retryTeamHistory])

  return {
    data,
    manifestState,
    effectiveScope,
    filter,
    seasonYears,
    snapshotState,
    snapshot: snapshotState.status === 'ready' ? snapshotState.snapshot : undefined,
    playersState,
    teamHistoryState,
    regionHistoryState: scopedRegionHistoryState,
    tournamentMovementIndexState: requestedState(loadTournamentMovements, tournamentMovementIndexState),
    tournamentMovementEntries,
    tournamentMovementState,
    matchHistoryState,
    matchHistoryYears,
    selectedMatchYear,
    requestMatchHistoryPages,
    retryTournamentMovements,
    prefetchScope,
    prefetchTournament,
  }
}

function requestedState<T>(requested: boolean, state: PublicArtifactState<T>): PublicArtifactState<T> {
  return requested && state.status === 'idle' ? { status: 'loading' } : state
}

function assertActiveRankingRun(
  label: string,
  artifact: { modelVersion: string; modelConfigHash: string; generatedAt: string; artifactMeta?: ArtifactMeta },
  manifest: PublicRankingManifest,
) {
  if (artifact.modelVersion !== manifest.model.version || artifact.modelConfigHash !== manifest.model.configHash || artifact.generatedAt !== manifest.generatedAt) {
    throw new Error(`${label} does not match the active ranking run`)
  }
  if (manifest.artifactMeta && artifact.artifactMeta && artifact.artifactMeta.runId !== manifest.artifactMeta.runId) throw new Error(`${label} runId mismatch`)
}

function validateMatchHistoryCatalog(key: string, expected: PublicMatchHistoryIndex['scopeIndex'][string], catalog: PublicMatchHistoryCatalog, index: PublicMatchHistoryIndex, projected = false) {
  if (snapshotKey(catalog.filter) !== key) throw new Error(`Match history catalog key mismatch for ${key}`)
  if (!projected && (catalog.gameCount !== expected.gameCount || catalog.seriesCount !== expected.seriesCount || catalog.pages.length !== expected.pageCount)) throw new Error(`Match history catalog counts mismatch for ${key}`)
  if (catalog.modelVersion !== index.modelVersion || catalog.modelConfigHash !== index.modelConfigHash || catalog.generatedAt !== index.generatedAt || catalog.artifactMeta.runId !== index.artifactMeta.runId) {
    throw new Error(`Match history catalog run mismatch for ${key}`)
  }
}

async function loadMatchHistoryPage(
  catalog: PublicMatchHistoryCatalog,
  expected: PublicMatchHistoryCatalog['pages'][number],
  pageNumber: number,
): Promise<MatchHistoryPageState> {
  try {
    const page = await fetchPublicArtifact(catalog, expected.url, RANKING_MANIFEST_URL, parsePublicMatchHistoryPage)
    if (snapshotKey(page.filter) !== snapshotKey(catalog.filter) || page.page !== pageNumber) throw new Error(`Match history page ${pageNumber} scope mismatch`)
    if (page.seriesCount !== expected.seriesCount || page.gameCount !== expected.gameCount) throw new Error(`Match history page ${pageNumber} counts mismatch`)
    if (page.modelVersion !== catalog.modelVersion || page.modelConfigHash !== catalog.modelConfigHash || page.generatedAt !== catalog.generatedAt || page.artifactMeta.runId !== catalog.artifactMeta.runId) throw new Error(`Match history page ${pageNumber} run mismatch`)
    return { status: 'ready', data: page }
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : `Unable to load match history page ${pageNumber}` }
  }
}

function parseTeamHistoryRoot(value: unknown): TeamHistoryRoot {
  return parsePublicTeamHistoryIndex(value)
}

function requestStatus(error: unknown) {
  return error instanceof PublicArtifactRequestError ? error.status : undefined
}

export function orderedSeasonYears(data: PublicRankingManifest) {
  return [...new Set((data.filterOptions?.seasons ?? []).filter(isSeasonYear))].sort((left, right) => Number(right) - Number(left))
}

export function normalizeScopeForData(scope: string, data: PublicRankingManifest) {
  const seasonScope = parseSeasonScope(scope)
  if (!seasonScope) return scope
  const years = orderedSeasonYears(data)
  const fallback = years[0] ? `season:${years[0]}` : 'all'
  if (!years.includes(seasonScope.season)) return fallback
  if (!seasonScope.checkpoint) return `season:${seasonScope.season}`
  const checkpointExists = checkpointOptionsForSeason(data, seasonScope.season).some((checkpoint) => checkpoint.id === seasonScope.checkpoint)
  if (!checkpointExists) return `season:${seasonScope.season}`
  return checkpointScope(seasonScope.season, seasonScope.checkpoint)
}

export function scopeToFilter(scope: string): SnapshotFilter {
  const seasonScope = parseSeasonScope(scope)
  if (seasonScope) {
    return {
      season: seasonScope.season,
      event: 'All',
      region: 'All',
      ...(seasonScope.checkpoint ? { checkpoint: seasonScope.checkpoint } : {}),
    }
  }
  if (scope.startsWith('event:')) return { season: 'All', event: scope.slice(6), region: 'All' }
  return { season: 'All', event: 'All', region: 'All' }
}

export function scopeLabel(scope: string) {
  const seasonScope = parseSeasonScope(scope)
  if (seasonScope) {
    return seasonScope.checkpoint
      ? `${seasonScope.season} ${checkpointLabelFromId(seasonScope.checkpoint)} checkpoint`
      : `${seasonScope.season} source season`
  }
  if (scope.startsWith('event:')) return scope.slice(6)
  return 'All seasons & events'
}

export function publishedPlayerScope(data: PublicRankingManifest, scope: string) {
  const filter = scopeToFilter(scope)
  if (filter.checkpoint && !data.snapshotIndex[snapshotKey(filter)]?.checkpointPlayerCount) return `season:${filter.season}`
  return scope
}

export function hasRankingSnapshot(data: PublicRankingManifest, scope: string) {
  const key = snapshotKey(scopeToFilter(scope))
  return Boolean(data.snapshotIndex[key] || data.snapshots?.[key])
}

export function checkpointOptionsForSeason(data: PublicRankingManifest, season: string | undefined): SnapshotCheckpointOption[] {
  if (!season || !isSeasonYear(season)) return []
  return (data.filterOptions.checkpoints?.[season] ?? []).filter(checkpoint =>
    hasRankingSnapshot(data, checkpointScope(season, checkpoint.id)))
}

export function checkpointScope(season: string, checkpoint: string) {
  return `season:${season}:checkpoint:${checkpoint}`
}

export function seasonFromScope(scope: string) {
  const seasonScope = parseSeasonScope(scope)
  if (seasonScope) return seasonScope.season
  return scope === 'all' ? 'All' : undefined
}

export function checkpointFromScope(scope: string) {
  return parseSeasonScope(scope)?.checkpoint
}

function parseSeasonScope(scope: string) {
  const match = /^season:(\d{4})(?::(?:checkpoint:)?([A-Za-z0-9_-]+))?$/.exec(scope)
  if (!match) return undefined
  return { season: match[1], checkpoint: match[2] }
}

function resolveTeamHistoryState(
  rootState: PublicArtifactState<TeamHistoryRoot>,
  cache: Record<string, TeamHistoryCacheEntry>,
  filter: SnapshotFilter,
  effectiveScope: string,
  selectedTeamsKey: string,
): TeamHistoryArtifactState {
  if (rootState.status !== 'ready') return rootState

  const key = snapshotKey(filter)
  const root = rootState.data
  const cached = cache[`${key}\u0001${selectedTeamsKey}`]
  if (cached?.status === 'ready') return { status: 'ready', data: cached.shard }
  if (cached) return cached
  if (!root.scopeIndex[key]) {
    return { status: 'missing', message: `No generated team history exists for ${scopeLabel(effectiveScope)}.` }
  }
  return { status: 'loading' }
}

function resolveRegionHistoryState(
  state: PublicArtifactState<PublicRegionHistoryDirectory>,
  filter: SnapshotFilter,
  effectiveScope: string,
): RegionHistoryScopeState {
  if (state.status !== 'ready') return state
  const key = snapshotKey(filter)
  const scoped = state.data.scopes[key]
  if (!scoped) return { status: 'missing', message: `No generated region history exists for ${scopeLabel(effectiveScope)}.` }
  return { status: 'ready', data: scoped }
}

function resolveTournamentMovementState(
  indexState: TournamentMovementIndexState,
  cache: Record<string, TournamentMovementCacheEntry>,
  tournamentId: TournamentInstanceId | undefined,
): TournamentMovementState {
  if (!tournamentId) return { status: 'idle' }
  if (indexState.status === 'idle') return { status: 'idle' }
  if (indexState.status === 'loading') return { status: 'loading' }
  if (indexState.status === 'missing' || indexState.status === 'error') return indexState
  if (!indexState.data.tournaments.some((entry) => entry.id === tournamentId)) {
    return { status: 'missing', message: `No generated tournament movement exists for ${tournamentId}.` }
  }
  const cached = cache[tournamentId]
  if (!cached) return { status: 'loading' }
  if (cached.status === 'ready') return { status: 'ready', data: cached.shard }
  return cached.status === 'loading' ? { status: 'loading' } : cached
}

function compatibleTournamentMovementEntries(
  entries: readonly PublicTournamentMovementIndexEntry[],
  filter: SnapshotFilter,
  data: PublicRankingManifest,
) {
  if (filter.season === 'All') return entries
  if (!filter.checkpoint) return tournamentEntriesForScope(entries, filter.season)
  const checkpoint = checkpointOptionsForSeason(data, filter.season).find((entry) => entry.id === filter.checkpoint)
  if (!checkpoint) return []
  return tournamentEntriesForScope(entries, filter.season, checkpoint)
}

function isSeasonYear(value: string) {
  return /^\d{4}$/.test(value)
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

function omitCacheEntry<T>(cache: Record<string, T>, key: string) {
  const next = { ...cache }
  delete next[key]
  return next
}

function rememberTeamHistory(cache: Record<string, TeamHistoryCacheEntry>, key: string, entry: TeamHistoryCacheEntry) {
  const next = { ...cache }
  delete next[key]
  next[key] = entry
  for (const oldest of Object.keys(next).slice(0, -4)) delete next[oldest]
  return next
}
