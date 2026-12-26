import { AlertTriangle, ArrowLeft, Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type RefObject, type SyntheticEvent } from 'react'
import { backToOpener, currentQuery, readMode, readScope, routeHref, scopedHref, subscribeToVisits, useAddressParam, writeAddress } from '../../browser/navigation'
import { canonicalScoutingQuery, changeScoutingQuery, scoutingHref, scoutingSelection } from '../../browser/scouting/navigation'
import { scopeLabel, usePublicArtifacts } from '../../browser/rankings/usePublicArtifacts'
import { PlayersView } from '../rankings/PlayersView'
import { usePlayerGames, useScoutingIndex } from '../../browser/scouting/useScouting'
import { Alert } from '../../components/ui/alert'
import { DataState } from '../../components/ui/data-state'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { currentSeasonScope, playersForScope } from '../../domains/rankings/read'
import { SCOUTING_RULES, reportKey, scoutingField, scoutingMeasures, scoutingReport, type ScoutingIndex, type ScoutingPlayer } from '../../domains/scouting/report'
import type { Role } from '../../domains/rankings/types'
import { FilterSummary, LeagueFilter, ModeHeader, PlayerViews, RouteFrame } from '../AppShell'
import { playerLeague } from '../rankings/playerData'
import { Freshness } from '../rankings/ScopeBar'
import { useFocusHandoff, useHeldFocus, useRemountRetry } from '../matches/useFocusHandoff'
import { Facts } from './Facts'
import { Consistency, TargetedBans } from './ScoutingEvidence'
import { FormList } from './FormList'
import { LanePanel } from './LanePanel'
import { PoolTable } from './PoolTable'
import { RankStrips } from './RankStrips'
import { PoolStrip, ScoutingHero, type ListedPlayer } from './ScoutingHero'
import { gameCount, roleWord } from './presentation'
import { formatDate } from '../../shared/display'
import './scouting.css'
import { plainError } from '../../shared/errors'

export function PlayerScouting({ id, role }: { id: string; role: Role }) {
  const { state, retry } = useScoutingIndex()
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-scouting-retry], .sc-page'))
  if (state.status === 'loading') return <LoadingState presentation="inline" className="px-5" label="Loading scouting report…" />
  if (state.status !== 'ready') return <DataState className="mx-4" title="Scouting data unavailable" action={<Button variant="outline" data-scouting-retry onClick={event => { handOffFocus(event); retry() }}>Retry</Button>}>{state.status === 'error' ? plainError(state.message) : 'Scouting reports are not published yet.'}</DataState>
  const player = state.data.players.find(row => row.id === id && row.role === role)
  if (!player || player.games < SCOUTING_RULES.minGames) return <DataState className="mx-4" title="Too few games for a report">A report needs {SCOUTING_RULES.minGames} recorded games in this role.</DataState>
  return <div className="sc-page"><div className="sc-body">
    <PlayerReportView index={state.data} player={player} role={role} />
  </div></div>
}

/** The team and games the players list and the player's profile show in the page's scope. */
function useListedPlayer({ id, role }: ScoutingPlayer): ListedPlayer | undefined {
  const { effectiveScope, filter, playersState, snapshot } = usePublicArtifacts(readScope() ?? currentSeasonScope(), { loadPlayers: true, playerBoard: true })
  return useMemo(() => {
    const rows = snapshot?.checkpointPlayers ?? playersForScope(playersState.status === 'ready' ? playersState.data : undefined, filter)
    const row = rows.find(player => player.id === id && player.role === role)
    return row && { scope: scopeLabel(effectiveScope), team: row.team, games: row.games }
  }, [effectiveScope, filter, id, playersState, role, snapshot])
}

/** `page` gives a failed report the page title its hero would have. */
function PlayerReportView({ index, player, role, page = false }: { index: ScoutingIndex; player: ScoutingPlayer; role: Role; page?: boolean }) {
  const { state, retry } = usePlayerGames(index, player)
  const report = useMemo(() => state.status === 'ready' && index.through ? scoutingReport(player, state.data, index.through) : undefined, [state, player, index])
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-report-retry], .sc-hero h1, .sc-hero h2'))
  const listed = useListedPlayer(player)
  const field = useMemo(() => scoutingField(index.players, role), [index, role])
  const measures = useMemo(() => scoutingMeasures(player, field), [player, field])
  const baseline = index.roles[role]
  if (state.status === 'loading') return <LoadingState presentation="page" layout="board" label={`Loading the report for ${player.name}`} />
  if (state.status !== 'ready' || !report || !index.through) return <>{page ? <h1 className="page-title">{player.name}</h1> : null}<Panel><DataState icon={<AlertTriangle size={26} aria-hidden="true" />} titleAs={page ? 'h2' : 'h3'} title={`The report for ${player.name} could not be loaded`}
    action={<Button variant="outline" data-report-retry onClick={event => { handOffFocus(event); retry() }}>Retry</Button>}>{state.status === 'error' ? plainError(state.message) : 'The published data has no games for this player.'}</DataState></Panel></>
  return <>
    <ScoutingHero player={report} roles={index.roles} through={index.through} first={state.data.games[0]?.date} measures={measures} listed={listed} />
    <RankStrips role={role} measures={measures} />
    <div className="sc-cols">
      <div className="sc-col">
        <PoolStrip player={report} />
        <PoolTable key={reportKey(report)} pool={report.pool} />
        <TargetedBans games={state.data.games} through={index.through} />
        <FormList form={report.form} />
      </div>
      <div className="sc-col">
        <LanePanel name={report.name} role={roleWord(role)} lane={report.lane} behind={report.facts.behind} ahead={report.facts.ahead} baseline={baseline} />
        <Consistency key={reportKey(player)} index={index} player={player} games={state.data.games} />
        <Facts facts={report.facts} baseline={baseline} />
      </div>
    </div>
    <p className="sc-source">Oracle’s Elixir · Lane stats at 15 min</p>
  </>
}

function Report({ index, query }: { index: ScoutingIndex; query: URLSearchParams }) {
  const selection = useMemo(() => scoutingSelection(index, query), [index, query])
  const { role, roles, players, player, found } = selection
  const change = (params: Record<string, string>) => changeScoutingQuery(params, index)

  useEffect(() => {
    if (readMode() !== 'scouting' || !selection.found) return
    const canonical = routeHref('scouting', canonicalScoutingQuery(selection))
    writeAddress(canonical, 'replace')
  }, [selection])

  const reported = found && player && role && player.games >= SCOUTING_RULES.minGames
  return <div className="sc-page">
    <div className="sc-controls">
      <label className="sc-field"><span>Role</span>
        <Select aria-label="Role" value={role ?? ''} disabled={!roles.length} onChange={event => change({ role: event.target.value })}>
          {roles.map(option => <option key={option}>{option}</option>)}
        </Select></label>
      <label className="sc-field sc-field-grow"><span>Player</span>
        <Select aria-label="Player" value={player ? reportKey(player) : ''} disabled={!players.length} onChange={event => change({ player: event.target.value })}>
          {!player ? <option value="" disabled>Choose a player</option> : null}
          {players.map(option => <option key={reportKey(option)} value={reportKey(option)}>{option.name} ({option.team}, {gameCount(option.games)})</option>)}
        </Select></label>
      <p className="sc-through">{index.through ? <>Reports use games with complete rosters {index.since ? <>from <b>{formatDate(index.since)}</b> </> : null}through <b>{formatDate(index.through)}</b>{index.since && index.since.slice(0, 4) !== index.through.slice(0, 4) ? ', across seasons' : ''}; a player's sample starts at their own first game. Recent stats cover the {SCOUTING_RULES.windowDays} days ending then.</> : 'No counted games'}</p>
    </div>
    <div className="sc-body">
      {/* The report's hero is the page title; without a report the page still needs one. */}
      {reported ? null : <h1 className="page-title">{found && player ? player.name : 'Scouting report'}</h1>}
      {!found ? <Panel><DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title="No report matches this link.">Choose another player or role.</DataState></Panel>
        : player && role && player.games < SCOUTING_RULES.minGames ? <Panel><DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title={`Too few games for a report on ${player.name}`}>
        {player.name} has {gameCount(player.games)} in the counted data. A report needs {SCOUTING_RULES.minGames}, because fewer games mostly show chance. Choose another player.
      </DataState></Panel>
        : player && role ? <PlayerReportView page index={index} player={player} role={role} />
          : <Panel><DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title={role ? `No ${roleWord(role)} reports` : 'No scouting reports'}>
            {role ? `No ${roleWord(role)} player has enough games for a report. Choose another role.` : 'No player has enough games for a report.'}
          </DataState></Panel>}
    </div>
  </div>
}

type DirectoryProps = {
  index?: ScoutingIndex
  /** Set when the reports could not be loaded, so no player can open one. */
  indexError?: string
  onRetryIndex: (event: SyntheticEvent<HTMLElement>) => void
  reloadIndex: () => void
  scope: string
  query: URLSearchParams
  searchRef: RefObject<HTMLInputElement | null>
  search: string
  onSearchChange: (value: string) => void
}

function ScoutingDirectory(props: DirectoryProps) {
  const { attempt, heldRef, retry } = useRemountRetry()
  return <DirectoryBoard key={attempt} {...props} heldRef={heldRef}
    onRetry={event => { retry(event); if (props.indexError) props.reloadIndex() }} />
}

function DirectoryBoard({ index, indexError, onRetryIndex, scope, query, searchRef, search, onSearchChange, heldRef, onRetry }: DirectoryProps & {
  heldRef: RefObject<boolean>
  onRetry: (event: SyntheticEvent<HTMLElement>) => void
}) {
  const { data, effectiveScope, filter, playersState, snapshot, manifestState, snapshotState } = usePublicArtifacts(scope, { loadPlayers: true, playerBoard: true })
  const league = useAddressParam('region')
  const reports = useMemo(() => new Set(index?.players.filter(player => player.games >= SCOUTING_RULES.minGames).map(reportKey)), [index])
  const failed = manifestState.status === 'error' || snapshotState.status === 'error' || snapshotState.status === 'missing'
  useHeldFocus(heldRef, () => failed || snapshot ? document.querySelector<HTMLElement>(failed ? '[data-board-retry]' : 'main h1') : null)
  if (failed) {
    return <DataState icon={<AlertTriangle size={26} />} title="Scouting board unavailable" action={<Button variant="outline" data-board-retry onClick={onRetry}>Retry</Button>}>The player and team data could not be loaded.</DataState>
  }
  if (!data || !snapshot) return <LoadingState presentation="page" layout="players" label="Loading scouting board" />
  // The same players the directory lists: a checkpoint's own, else the season's player file.
  const players = snapshot.checkpointPlayers ?? playersForScope(playersState.status === 'ready' ? playersState.data : undefined, filter)
  // The same scope summary as Players; Scouting reads one season, so only the league changes here.
  const scopeControls = <FilterSummary summary={`${scopeLabel(effectiveScope)} · ${league || 'All leagues'}`}
    note={<Freshness through={snapshot.rollingWindow?.endDate} published={data.generatedAt} />}>
    <div className="ranking-period" role="group" aria-label="Scouting scope">
      <LeagueFilter mode="scouting" leagues={players.map(playerLeague)} />
    </div>
  </FilterSummary>
  return <>
    <ModeHeader mode="scouting"><PlayerViews mode="scouting" scope={scope} /></ModeHeader>
    {indexError ? <Alert variant="warning" role="alert" className="mx-[var(--page-x)] mt-3 w-auto"><AlertTriangle aria-hidden="true" /><div className="min-w-0">
      Scouting reports could not be loaded, so players do not open one here. {plainError(indexError)}{' '}
      <Button variant="outline" size="sm" data-scouting-retry onClick={onRetryIndex}>Retry</Button>
    </div></Alert> : null}
    <PlayersView checkpointPlayers={snapshot.checkpointPlayers} searchRef={searchRef} search={search} onSearchChange={onSearchChange} scopeControls={scopeControls}
      state={playersState} manifest={data} filter={filter} scopeLabel={scopeLabel(effectiveScope)} addressQuery={query}
      standings={snapshot.standings} scouting={player => !filter.checkpoint && reports.has(reportKey(player)) ? scoutingHref(player) : undefined} />
  </>
}

export function ScoutingRoute() {
  const { state, retry } = useScoutingIndex()
  const [query, setQuery] = useState(currentQuery)
  const searchRef = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState(() => currentQuery().get('search') ?? '')
  useEffect(() => {
    const restore = () => {
      if (readMode() !== 'scouting') return
      setQuery(currentQuery())
      setSearch(currentQuery().get('search') ?? '')
    }
    return subscribeToVisits(restore)
  }, [])
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-scouting-retry]') ?? document.querySelector<HTMLElement>('.sc-controls select, main h1'))
  const retryIndex = (event: SyntheticEvent<HTMLElement>) => { handOffFocus(event); retry() }
  const scope = readScope() ?? currentSeasonScope()
  const directory = !query.has('player')
  return <RouteFrame mode="scouting" scope={scope} nav={directory ? { search, onSearch: setSearch, searchLabel: 'Find a player or team', searchRef } : undefined}
    header={query.has('player') && <nav className="sc-crumb" aria-label="Breadcrumb">
      <a href={scopedHref('scouting', scope)} onClick={event => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && backToOpener()) event.preventDefault()
      }}><ArrowLeft size={15} aria-hidden="true" />Back</a>
      <span aria-hidden="true">/</span><span aria-current="page">Scouting report</span>
    </nav>}>
        {directory ? <ScoutingDirectory searchRef={searchRef} search={search} onSearchChange={setSearch} scope={scope} query={query} index={state.status === 'ready' ? state.data : undefined}
          indexError={state.status === 'error' ? state.message : undefined} onRetryIndex={retryIndex} reloadIndex={retry} />
          : state.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading scouting reports" />
          : state.status === 'missing' ? <section className="grid gap-4 px-[var(--page-x)] pt-[var(--page-top)]"><h1 className="page-title">Scouting report</h1><Panel><DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title="Scouting reports are not published">Scouting reports are not available yet. Use Players to see the available data.</DataState></Panel></section>
          : state.status === 'error' ? <section className="grid gap-4 px-[var(--page-x)] pt-[var(--page-top)]"><h1 className="page-title">Scouting report</h1><Panel><DataState icon={<AlertTriangle size={26} aria-hidden="true" />} titleAs="h2" title="Scouting reports could not be loaded"
            action={<Button variant="outline" data-scouting-retry onClick={retryIndex}>Retry</Button>}>{plainError(state.message)}</DataState></Panel></section>
            : <Report index={state.data} query={query} />}
  </RouteFrame>
}
