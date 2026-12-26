import { TextToggle } from '../../components/ui/text-toggle'
import { AlertTriangle, Search, Users } from 'lucide-react'
import { Segmented } from '../../components/ui/segmented'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { addressWithParam, backToOpener, currentQuery, queryEnum, queryParam, useQuerySync, writeAddress } from '../../browser/navigation'
import type { PlayerDirectoryState } from '../../browser/rankings/usePublicArtifacts'
import { TeamMark } from '../../components/TeamMark'
import { DataState } from '../../components/ui/data-state'
import { RegionBadge } from '../../components/ui/league'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { LoadingState } from '../../components/ui/loading'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { providerFreshness } from '../../domains/rankings/evidence'
import { losingStandout, playerDiscovery, playersForScope } from '../../domains/rankings/read'
import type { CompactPlayer, PublicRankingManifest, PublicTeamStanding, SnapshotFilter } from '../../domains/rankings/types'
import { formatDate, formatNumber } from '../../shared/display'
import { focusIfLost } from '../../browser/focus'
import { plainError } from '../../shared/errors'
import { RetryButton } from '../../components/ui/load-failure'
import { PlayerContext, PlayerMetric } from './PlayerSignal'
import { PlayerRoleProfile } from './PlayerRoleProfile'
import { RoleIcon, RoleLeaders } from './RoleLeaders'
import { roleGroups } from './roleGroups'
import { playerLeague } from './playerData'
import { ROLES } from '../../domains/rankings/observed-rosters'
import './players.css'

const ROLE_FILTERS = ['All', ...ROLES] as const
const PLAYER_BATCH_SIZE = 25
const VIEWS = { directory: 'A–Z', standouts: 'Standouts', losing: 'On losing teams' } as const
type View = keyof typeof VIEWS
const viewKeys = Object.keys(VIEWS) as View[]

function readFilters(query: URLSearchParams, defaultView: View) {
  return {
    view: queryEnum('view', viewKeys, defaultView, query),
    role: queryEnum('role', ROLE_FILTERS, 'All', query),
    region: queryParam('region', query) ?? 'All',
    profile: queryParam('profile', query) ?? '',
  }
}

/**
 * The player list for Players and Scouting. Season, period and league sit in
 * the page's scope summary; sort and role are the one row here; the search is
 * the app's search (rail or app bar), passed in as `search`.
 */
export function PlayersView({ state, checkpointPlayers, manifest, filter, scopeLabel, addressQuery, searchRef, search: searchText, onSearchChange, standings, scouting, scopeControls }: {
  state: PlayerDirectoryState
  checkpointPlayers?: CompactPlayer[]
  standings: readonly PublicTeamStanding[]
  scouting?: (player: CompactPlayer) => string | undefined
  manifest: PublicRankingManifest
  filter: SnapshotFilter
  scopeLabel: string
  addressQuery: URLSearchParams
  searchRef?: RefObject<HTMLInputElement | null>
  search: string
  onSearchChange: (value: string) => void
  /** The page's scope summary, for a page whose route does not place it (Scouting). */
  scopeControls?: ReactNode
}) {
  const searchKey = scouting ? 'search' : 'player'
  const defaultView: View = scouting ? 'losing' : 'directory'
  const [filters, setFilters] = useState(() => readFilters(currentQuery(), defaultView))
  const [batch, setBatch] = useState({ filterKey: '', count: PLAYER_BATCH_SIZE })
  const list = useRef<HTMLDivElement>(null)
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null)
  const compactList = useCompactList(listNode)
  const leaderOpener = useRef<HTMLButtonElement | null>(null)
  const returnFocus = useRef<string | null>(null)
  const firstNewPlayer = useRef<string | null>(null)
  const [appliedQuery, setAppliedQuery] = useState(addressQuery)
  if (addressQuery !== appliedQuery) {
    setAppliedQuery(addressQuery)
    setFilters(readFilters(addressQuery, defaultView))
  }
  // A new search closes the open profile, as typing in the list used to.
  const [appliedSearch, setAppliedSearch] = useState(searchText)
  if (searchText !== appliedSearch) {
    setAppliedSearch(searchText)
    if (filters.profile) setFilters({ ...filters, profile: '' })
  }
  useQuerySync(scouting ? 'scouting' : 'players', {
    view: filters.view === defaultView ? '' : filters.view,
    region: filters.region === 'All' ? '' : filters.region,
    [searchKey]: searchText,
    role: filters.role === 'All' ? '' : filters.role,
    profile: filters.profile,
  })
  const directory = state.status === 'ready' ? state.data : undefined
  const players = useMemo(() => checkpointPlayers
    ? checkpointPlayers.toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    : playersForScope(directory, filter), [checkpointPlayers, directory, filter])
  const signals = useMemo(() => playerDiscovery(players, filter.season === 'All' ? [] : standings), [players, standings, filter.season])
  const hasContext = useMemo(() => {
    for (const signal of signals.values()) {
      if (signal.team) return true
    }
    return false
  }, [signals])
  const view = !signals.size ? 'directory' : filters.view === 'losing' && !hasContext ? 'standouts' : filters.view
  const sortByDifference = useMemo(() => {
    if (view !== 'losing') return false
    for (const signal of signals.values()) {
      if (signal.expected !== undefined) return true
    }
    return false
  }, [signals, view])
  const selectedPlayers = useMemo(
    () => (filters.role === 'All' ? players : players.filter(player => player.role === filters.role)),
    [players, filters.role],
  )
  const clearFilters = () => {
    onSearchChange('')
    setFilters({ view: defaultView, role: 'All', region: 'All', profile: '' })
    focusIfLost('.r8-player-filters input:checked')
  }
  const seeded = manifest.dataMode === 'seeded-sample' || manifest.coverage.seededSample || manifest.playerData.status === 'seeded-demo-rosters'
  const statSource = providerFreshness([], manifest.sources.filter((source) => source.kind !== 'seed'))
    .find((provider) => provider.label === "Oracle's Elixir")
  const search = searchText.trim().toLowerCase()
  const visible = useMemo(() => {
    const filtered = selectedPlayers.filter((player) =>
      (view !== 'losing' || losingStandout(signals.get(player.id))) &&
      (filters.region === 'All' || playerLeague(player) === filters.region) &&
      (!search || [player.name, player.team, player.teamCode ?? ''].some((value) => value.toLowerCase().includes(search))),
    )
    if (view === 'directory') return filtered
    const sortScore = (player: CompactPlayer) => {
      const signal = signals.get(player.id)
      if (!signal) return -1
      if (!sortByDifference) return signal.score
      return signal.expected === undefined ? -1 : signal.score - signal.expected
    }
    return filtered.toSorted((a, b) => sortScore(b) - sortScore(a) || a.name.localeCompare(b.name))
  }, [selectedPlayers, view, signals, filters.region, search, sortByDifference])
  const sortLabel = view === 'directory' ? 'name' : sortByDifference ? 'descriptive points above expectation' : 'descriptive role-stat percentile'
  const filterKey = JSON.stringify([filter, view, searchText, filters.role, filters.region])
  const groups = useMemo(
    () => (!scouting && view === 'standouts' && !search ? roleGroups(visible) : []),
    [scouting, view, search, visible],
  )
  const [measure, setMeasure] = useState({ filterKey: '', selection: '' })
  const defaultMeasure = filters.role !== 'All' && groups.length ? filters.role + groups[0].cards[0].stat : ''
  const active = measure.filterKey === filterKey ? measure.selection : defaultMeasure
  const byMeasure = groups.some(group => group.cards.some(card => group.role + card.stat === active))
  const visibleCount = batch.filterKey === filterKey ? batch.count : PLAYER_BATCH_SIZE

  const profilePlayer = visible.find((player) => player.id === filters.profile)
  const profileOpen = Boolean(profilePlayer)

  useEffect(() => {
    if (profileOpen || returnFocus.current === null) return
    // A search that closed the profile keeps its own focus; only a closed profile hands it back.
    const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
    if (typing) {
      leaderOpener.current = null
      returnFocus.current = null
      return
    }
    const row = list.current?.querySelector<HTMLButtonElement>(`[data-player-profile="${CSS.escape(returnFocus.current)}"]`)
    const target = leaderOpener.current?.isConnected ? leaderOpener.current : row ?? searchRef?.current ?? list.current
    leaderOpener.current = null
    returnFocus.current = null
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
  }, [profileOpen, searchRef])

  useEffect(() => {
    const player = firstNewPlayer.current
    if (!player) return
    firstNewPlayer.current = null
    list.current?.querySelector<HTMLButtonElement>(`[data-player-profile="${CSS.escape(player)}"]`)?.focus()
  }, [visibleCount])

  function selectProfile(profile: string) {
    const player = visible.find(entry => entry.id === profile)
    const report = player && scouting?.(player)
    if (report) {
      writeAddress(report, 'navigate')
      return
    }
    if (!profileOpen) returnFocus.current = profile
    writeAddress(addressWithParam('profile', profile), profileOpen ? 'replace' : 'push')
    setFilters({ ...filters, profile })
  }

  function closeProfile() {
    if (!currentQuery().has('profile')) return
    returnFocus.current = profilePlayer?.id ?? ''
    const index = visible.findIndex((player) => player.id === returnFocus.current)
    if (index >= visibleCount) {
      setBatch({ filterKey, count: Math.ceil((index + 1) / PLAYER_BATCH_SIZE) * PLAYER_BATCH_SIZE })
    }
    const closed = addressWithParam('profile', null)
    if (!backToOpener({ preserveBoardFilters: true, closed })) {
      writeAddress(closed, 'replace')
      setFilters({ ...filters, profile: '' })
    }
  }

  return (
    <section className="r8-players" data-profile-open={profileOpen} aria-label="Player directory">
      {scopeControls}
      <div className="r8-player-filters">
        {signals.size > 0 && <Segmented ariaLabel="Player list" className="r8-player-discovery" value={view}
          onChange={key => setFilters({ ...filters, view: key, profile: '' })}
          options={viewKeys.filter(key => key !== 'losing' || hasContext).map(key => ({ value: key, label: VIEWS[key] }))} />}
        <div className="player-roles" role="radiogroup" aria-label="Role">
          {ROLE_FILTERS.map(role => <label key={role}>
            <input type="radio" name="player-role" className="sr-only" checked={filters.role === role}
              onChange={() => setFilters({ ...filters, role, profile: '' })} />
            {role !== 'All' && <RoleIcon role={role} />}
            {role}
          </label>)}
        </div>
        {searchText.trim() ? <span className="r8-player-search-note text-xs text-muted">Matching “{searchText.trim()}”</span> : null}
        {visible.length > 0 && (searchText || filters.role !== 'All' || filters.region !== 'All') ? <Button variant="ghost" onClick={clearFilters}>Clear filters</Button> : null}
      </div>

      {!checkpointPlayers && (state.status === 'idle' || state.status === 'loading') ? (
        <LoadingState label="Loading player statistics" presentation="rows" rowCount={6} />
      ) : !checkpointPlayers && (state.status === 'error' || state.status === 'missing') ? (
        <Card role="alert">
          <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} titleAs="h2" title="Player statistics unavailable" action={state.retry && <RetryButton onRetry={state.retry} />}>
            {plainError(state.message)}
          </DataState>
        </Card>
      ) : players.length === 0 ? (
        <Card role="status">
          <DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title="No players in this scope">
            No player statistics are published for {scopeLabel}. Select another season or period.
          </DataState>
        </Card>
      ) : (
        <>
          <RoleLeaders groups={groups} active={active} onChange={selection => setMeasure({ filterKey, selection })} onSelect={(id, opener) => {
            leaderOpener.current = opener
            selectProfile(id)
          }} />
          {!byMeasure && <p className="players-count grid gap-0.5 text-xs text-muted" role="status">
            <span><b className="font-semibold text-text">{formatNumber(visible.length)}</b>{visible.length === selectedPlayers.length ? '' : ` of ${formatNumber(selectedPlayers.length)}`} {filters.role === 'All' ? 'players' : `${filters.role} players`} · {scopeLabel}</span>
            <span>{view === 'directory' ? 'A–Z by name. Role score: 50 is a typical player in the role.' : sortByDifference ? 'Ranked by how far role stats beat what the team record predicts.' : 'Ranked by role score. 50 is typical; team context is included.'}{hasContext && !sortByDifference && !(view === 'directory' && compactList) ? <span className="players-rule" data-view={view}> Green, bold “vs expected”: above 50 and above expectation on a losing team.</span> : null}</span>
          </p>}
          <div className="r8-player-layout" data-expanded={byMeasure || (profileOpen && visible.length === 1)}>
            {!byMeasure && <div ref={node => { list.current = node; setListNode(node) }} tabIndex={-1} className="r8-player-list">
              {visible.length === 0 ? (
                <Card role="status" className="players-empty-result">
                  <DataState icon={<Search size={26} aria-hidden="true" />} titleAs="h2" title="No players match these filters" action={<Button variant="outline" onClick={clearFilters}>Clear filters</Button>}>
                    Try another player or team name, or select all roles and leagues.
                  </DataState>
                </Card>
              ) : (
                <Card className="r8-player-board min-w-0 overflow-hidden p-0">
                  <Table role="table" aria-label="Player statistics" className="r8-player-table" data-view={view}>
                    <caption className="sr-only">Player statistics for {scopeLabel}, {filters.role === 'All' ? 'all roles' : `${filters.role} players`}, sorted by {sortLabel}.</caption>
                    <TableHeader role="rowgroup">
                      <TableRow role="row">
                        <TableHead role="columnheader" scope="col" className="player-col-name" aria-sort={view === 'directory' ? 'ascending' : undefined}>Player</TableHead>
                        {signals.size > 0 && <>
                          <TableHead scope="col" className="player-col-score" aria-sort={view !== 'directory' && !sortByDifference ? 'descending' : undefined}>Role score</TableHead>
                          <TableHead scope="col" className="player-col-stat">Strongest stat</TableHead>
                          {hasContext && <TableHead scope="col" className="player-col-team" aria-sort={sortByDifference ? 'descending' : undefined}>{sortByDifference ? 'Above expected' : 'Team W–L'}</TableHead>}
                        </>}
                        <TableHead role="columnheader" scope="col" className="player-col-games text-right">Games</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody role="rowgroup">
                      {visible.slice(0, visibleCount).map((player) => {
                        const league = playerLeague(player)
                        const signal = signals.get(player.id)
                        return (
                          <TableRow data-first-answer="players" role="row" key={player.id} league={league} data-selected={profilePlayer?.id === player.id} onClick={(event) => {
                            if (!(event.target as HTMLElement).closest('button, details, a')) selectProfile(player.id)
                          }}>
                            <TableCell role="cell" className="player-col-name">
                              <div className="r8-player-identity">
                                <TeamMark team={player.team} code={player.teamCode} className="size-7" fallback="initial" />
                                <div>
                                  <button
                                    type="button"
                                    data-player-profile={player.id}
                                    aria-label={`Open profile for ${player.name}`}
                                    aria-current={profilePlayer?.id === player.id ? 'true' : undefined}
                                    onClick={() => selectProfile(player.id)}
                                  >
                                    {player.name}
                                  </button>
                                  <span className="r8-player-affiliation">
                                    {player.teamCode ?? player.team}
                                    <span>{player.role}</span>
                                    <RegionBadge region={league} size="sm" />
                                    <span className="r8-player-games">{formatNumber(player.teamGames ?? player.games)} {(player.teamGames ?? player.games) === 1 ? 'game' : 'games'}</span>
                                  </span>
                                  {signal && <span className="r8-player-compact">
                                    <PlayerMetric signal={signal} />
                                    {signal.team && <PlayerContext signal={signal} emphasizeGap={sortByDifference} />}
                                  </span>}
                                </div>
                              </div>
                            </TableCell>
                            {signals.size > 0 && <>
                              <TableCell className="player-col-score">{signal ? <>
                                <strong>{signal.score.toFixed(1)}</strong>
                                <span className="r8-player-meter"><i style={{ width: `${signal.score}%` }} /></span>
                              </> : '—'}</TableCell>
                              <TableCell className="player-col-stat">{signal ? <PlayerMetric signal={signal} /> : '—'}</TableCell>
                              {hasContext && <TableCell className="player-col-team">{signal ? <PlayerContext signal={signal} emphasizeGap={sortByDifference} /> : '—'}</TableCell>}
                            </>}
                            <TableCell role="cell" className="player-col-games text-right tabular-nums">{formatNumber(player.teamGames ?? player.games)}</TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                  {visibleCount < visible.length ? (
                    <div className="p-3">
                      <TextToggle onClick={() => {
                        firstNewPlayer.current = visible[visibleCount].id
                        setBatch({ filterKey, count: visibleCount + PLAYER_BATCH_SIZE })
                      }}>
                        Show more players ({formatNumber(Math.min(visibleCount, visible.length))} of {formatNumber(visible.length)} shown)
                      </TextToggle>
                    </div>
                  ) : null}
                </Card>
              )}
            </div>}
            {profilePlayer ? <PlayerRoleProfile
              players={players}
              choices={visible}
              selectedId={profilePlayer.id}
              selectedLeague={filters.region}
              signal={signals.get(profilePlayer.id)}
              onSelect={selectProfile}
              onClose={closeProfile}
            /> : null}
          </div>
        </>
      )}
      <p className="players-source break-words text-xs leading-relaxed text-muted" role="status" aria-label="Player-stat freshness">
        {seeded ? 'Seeded sample data. Player-stat freshness is unavailable.' : (
          <>
            {statSource?.publishedThrough
              ? `Oracle's Elixir source coverage through ${formatDate(statSource.publishedThrough)}.`
              : "Oracle's Elixir player-stat coverage is unavailable."}
            {statSource?.failedUpdate === 'failed' ? " Latest Oracle's Elixir update failed." : null}
            {statSource?.failedUpdate === 'partial' ? " Latest Oracle's Elixir update was partial." : null}
          </>
        )}
      </p>

    </section>
  )
}

/**
 * True while the list is at or under the width where its container query
 * (players.css, 42.1875rem) hides the team column. In A–Z that column holds
 * the only "vs expected" values, so the note about them goes with it.
 */
function useCompactList(node: HTMLElement | null) {
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    if (!node) return
    const measure = () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      setCompact(node.clientWidth <= 42.1875 * rem)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])
  return compact
}
