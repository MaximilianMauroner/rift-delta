import { Radar } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { backToOpener, currentQuery, profileScope, readMode, routeHref, scopedHref, subscribeToAddress, writeAddress } from '../../browser/navigation'
import { canonicalProfileQuery, changeProfileQuery, profileSelection } from '../../browser/style/navigation'
import { useStyleProfiles } from '../../browser/style/useStyleProfiles'
import { Button, buttonVariants } from '../../components/ui/button'
import { DataState } from '../../components/ui/data-state'
import { Segmented, type SegmentedOption } from '../../components/ui/segmented'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import {
  buildStyleCohorts, MIN_GAMES, STYLE_SCOPES, playerKey, styleMeasures, stylePeers, stylePopulation,
  type StyleEntity, type StyleProfileArtifact,
} from '../../domains/style/profile'
import { ModeHeader, PlayerViews, RouteFrame } from '../AppShell'
import { useFocusHandoff } from '../matches/useFocusHandoff'
import { StyleAxisInspector } from './StyleAxisInspector'
import { StyleMeasuresTable } from './StyleMeasuresTable'
import { StyleDiscovery } from './StyleDiscovery'
import { StyleRadar } from './StyleRadar'
import { StyleTeamPhases } from './StyleTeamPhases'
import { StyleThreats } from './StyleThreats'
import { formatStyleValue, gameCount, PAIRS_PER_PAGE, profileReading, stylePairKey } from './presentation'
import './style-profiles.css'
import { formatDate } from '../../shared/display'
import { plainError } from '../../shared/errors'

const VIEW_OPTIONS: SegmentedOption<'player' | 'team'>[] = [{ value: 'player', label: 'Players' }, { value: 'team', label: 'Teams' }]

function entityKey(entity: StyleEntity) {
  return 'role' in entity ? playerKey(entity) : entity.id
}
function optionLabel(entity: StyleEntity) {
  return `${entity.name} (${'role' in entity ? `${entity.team}, ` : ''}${gameCount(entity.games)}${entity.games < MIN_GAMES ? ', no percentiles' : ''})`
}

export function EntityStyle({ id, role, scope }: { id: string; role?: string; scope: string }) {
  const { state, retry } = useStyleProfiles()
  const [query, setQuery] = useState(() => new URLSearchParams(role
    ? { scope, view: 'player', role, pa: `${id}|${role}` }
    : { scope, view: 'team', ta: id }))
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('.style-controls select, [data-style-retry], [data-style-empty]'))
  if (state.status === 'loading') return <LoadingState presentation="inline" className="px-5" label="Loading style…" />
  if (state.status !== 'ready') return <DataState className="mx-4" title="Style data unavailable" action={<Button variant="outline" data-style-retry onClick={event => { handOffFocus(event); retry() }}>Retry</Button>}>{state.status === 'error' ? plainError(state.message) : 'Style profiles are not published yet.'}</DataState>
  return <Profiles artifact={state.data} query={query} onChange={params => {
    const next = new URLSearchParams(query)
    for (const [key, value] of Object.entries(params)) next.set(key, value)
    setQuery(next)
  }} />
}

function Profiles({ artifact, query, onChange }: { artifact: StyleProfileArtifact; query: URLSearchParams; onChange?: (params: Record<string, string>) => void }) {
  const state = useMemo(() => profileSelection(artifact, query), [artifact, query])
  const { view, scope, table, role, league } = state
  const change = (params: Record<string, string>) => onChange ? onChange(params) : changeProfileQuery(params, artifact)
  const population = useMemo(() => stylePopulation(table, view === 'player'
    ? { kind: 'player', role: role ?? 'Jungle' } : { kind: 'team', league: league || null }), [table, view, role, league])
  const cohorts = useMemo(() => buildStyleCohorts(population), [population])
  const entity = view === 'player' ? state.pa : state.ta
  const comparison = view === 'player' ? state.pb : state.tb
  const measures = useMemo(() => entity ? styleMeasures(entity, cohorts) : [], [entity, cohorts])
  const compare = useMemo(() => comparison ? styleMeasures(comparison, cohorts) : undefined, [comparison, cohorts])
  const hasRadarPercentiles = [...measures, ...(compare ?? [])].some(measure => measure.metric.axis && measure.percentile !== null)
  const axisKey = view === 'player' ? state.paxis : state.taxis
  const selected = measures.find(m => m.metric.key === axisKey) ?? measures[0]
  const selectedCompare = compare?.find(m => m.metric.key === selected?.metric.key)
  const onSelect = (key: string) => change({ [view === 'player' ? 'paxis' : 'taxis']: key })
  const options = [...population].sort((a, b) => a.name.localeCompare(b.name) || entityKey(a).localeCompare(entityKey(b)))
  const peerLabel = view === 'player' ? `${role?.toLowerCase()} players` : league ? `${league} teams` : 'teams from all leagues'

  useEffect(() => {
    if (readMode() !== 'profiles') return
    const canonical = routeHref('profiles', canonicalProfileQuery(artifact, query))
    writeAddress(canonical, 'replace')
  }, [artifact, query])

  if (onChange && (!entity || entityKey(entity) !== query.get(view === 'player' ? 'pa' : 'ta'))) {
    return <p className="px-5" data-style-empty>No style data for this profile in the selected period.</p>
  }
  return <div className="style-profiles">
    {!onChange && <a className="style-back" href={routeHref('profiles', { scope, view })} onClick={event => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && backToOpener()) event.preventDefault()
    }}>← Back</a>}
    <div className="style-controls" data-scope={scope}>
      {onChange ? null : <>
      <div className="style-field style-field-view"><span aria-hidden="true">View</span>
        <Segmented fill="phone" ariaLabel="Profile view" value={view} options={VIEW_OPTIONS} onChange={next => change({ view: next })} /></div>
      <label className="style-field"><span>Scope</span><Select data-wrap aria-label="Scope" value={scope} onChange={e => change({ scope: e.target.value })}>
        {STYLE_SCOPES.map(scope => <option key={scope} value={scope}>{scope === 'all' ? 'All recorded years' : scope.slice(7)}</option>)}
      </Select></label>
      {view === 'player' ? <label className="style-field"><span>Role</span><Select aria-label="Role" value={role ?? ''} disabled={!state.roles.length} onChange={e => change({ role: e.target.value })}>
        {state.roles.map(role => <option key={role}>{role}</option>)}
      </Select></label> : <label className="style-field"><span>League</span><Select data-wrap aria-label="League" value={league} onChange={e => change({ league: e.target.value })}>
        <option value="">All leagues</option>{state.leagues.map(league => <option key={league}>{league}</option>)}
      </Select></label>}
      <label className="style-field style-field-grow"><span>{view === 'player' ? 'Player' : 'Team'}</span>
        <Select data-wrap aria-label={view === 'player' ? 'Player' : 'Team'} value={entity ? entityKey(entity) : ''} disabled={!entity} onChange={e => change({ [view === 'player' ? 'pa' : 'ta']: e.target.value })}>
          {options.map(entity => <option value={entityKey(entity)} key={entityKey(entity)}>{optionLabel(entity)}</option>)}
        </Select></label>
      </>}
      <label className="style-field style-field-grow"><span>Compare with</span>
        <Select data-wrap aria-label="Compare with" value={comparison ? entityKey(comparison) : ''} disabled={!entity} onChange={e => change({ [view === 'player' ? 'pb' : 'tb']: e.target.value })}>
          <option value="">No comparison{view === 'player' ? ' (same role only)' : ''}</option>
          {options.filter(row => entity && entityKey(row) !== entityKey(entity)).map(row => <option value={entityKey(row)} key={entityKey(row)}>{optionLabel(row)}</option>)}
        </Select></label>
      <div className="style-scope-summary">
        <p className="style-scope">{table.through ? `Historical ${hasRadarPercentiles ? 'percentiles' : 'records'} through ${formatDate(table.through)}.` : 'Historical records. No counted games.'}</p>
      </div>
    </div>
    {entity && selected ? <>
      {compare && comparison && hasRadarPercentiles && <section className="style-lines" aria-labelledby="style-lines-title">
        <h2 id="style-lines-title" className="sr-only">Style percentiles</h2>
        {measures.map((measure, index) => {
          const other = compare[index]
          if (!measure.metric.axis || !other || (measure.percentile === null && other.percentile === null)) return null
          const values = stylePeers(entity, measure.metric.key, cohorts).map(peer => peer.value).sort((a, b) => a - b)
          const median = (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2
          return <div key={measure.metric.key} className="style-meter">
            <h3>{measure.metric.label} <small>Median {formatStyleValue(measure.metric, median)}</small></h3>
            {[measure, other].map((row, i) => <div key={i}>
              <b>{i ? comparison.name : entity.name}</b>
              <span className="style-scale" role="img" aria-label={row.percentile === null ? 'No percentile' : 'Percentile ' + row.percentile}>
                {row.percentile !== null && <i style={{ width: row.percentile + '%' }} />}
              </span>
              <strong>{formatStyleValue(row.metric, row.value)}</strong>
              <small>{gameCount(row.games)}</small>
            </div>)}
          </div>
        })}
      </section>}
      <div className="style-stage">
        <Panel className="style-radar-panel" aria-labelledby="style-entity-title">
          <header className="style-entity-head"><div className="style-series-a"><h2 id="style-entity-title"><span className="style-swatch" aria-hidden="true" />{entity.name}</h2>
            <p className="style-muted">{'role' in entity ? `${entity.role}, ${entity.team}. ` : `${entity.league ?? 'Home league not recorded'}. `}{gameCount(entity.games)}.</p>
            {entity.games < MIN_GAMES ? <p className="style-sample-note">Under 20 games. No percentiles.</p> : null}</div>
            {comparison ? <div className="style-comparison-head style-series-b"><p className="style-muted">Compared with</p><h3><span className="style-swatch" aria-hidden="true" />{comparison.name}</h3>
              <p className="style-muted">{'role' in comparison ? `${comparison.team}. ` : ''}{gameCount(comparison.games)}.</p>
              {comparison.games < MIN_GAMES ? <p className="style-sample-note">Under 20 games. No percentiles.</p> : null}</div> : null}
          </header>
          {!comparison && <p className="style-reading">{profileReading(measures)}</p>}
          <StyleRadar measures={measures} compare={compare} selected={selected.metric.key} onSelect={onSelect} name={entity.name} compareName={comparison?.name} />
          <div className="style-legend"><span className="style-series-a"><span className="style-swatch" aria-hidden="true" />{entity.name}</span>
            {comparison ? <span className="style-series-b"><span className="style-swatch" aria-hidden="true" />{comparison.name}</span> : null}
            <p>{hasRadarPercentiles ? `Percentiles vs. ${peerLabel} · Middle ring = median` : 'Raw values only'}</p>
          </div>
        </Panel>
        <StyleAxisInspector entity={entity} measure={selected} compareEntity={comparison} compare={selectedCompare}
          peers={stylePeers(entity, selected.metric.key, cohorts)} peerLabel={peerLabel} />
      </div>
      {view === 'team' && state.ta ? <StyleTeamPhases teams={[state.ta, ...(state.tb ? [state.tb] : [])]} measures={[measures, ...(compare ? [compare] : [])]} /> : null}
      {view === 'team' && state.ta ? <StyleThreats team={state.ta} scope={scope} source={artifact.sourceSha256} /> : null}
      <StyleMeasuresTable measures={measures} compare={compare} name={entity.name} compareName={comparison?.name} selected={selected.metric.key} onSelect={onSelect} peerLabel={peerLabel} />
    </> : <Panel><DataState icon={null} titleAs="h2" title="No profiles in this scope">Choose another scope.</DataState></Panel>}
  </div>
}

export function StyleProfileRoute() {
  const { state, retry } = useStyleProfiles()
  const [query, setQuery] = useState(currentQuery)
  const searchRef = useRef<HTMLInputElement>(null)
  const pair = stylePairKey(query)
  const comparing = pair !== null
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null
    : document.querySelector<HTMLElement>('[data-style-retry], #style-entity-title, .style-discovery-title'))
  /** How far the list was opened. It lives here, so going back from a pair finds that pair again. */
  const [shown, setShown] = useState<{ list: string; limit: number }>()
  const list = JSON.stringify(['scope', 'view', 'role', 'q'].map(key => query.get(key)))
  /** The pair last opened from the list, while its profile is shown. */
  const opened = useRef(pair)
  useEffect(() => {
    if (state.status !== 'ready' || comparing === (opened.current !== null)) return
    const from = opened.current
    opened.current = pair
    // Opening a pair or going back replaces the link that had focus. Focus that is still somewhere stays.
    if (document.activeElement && document.activeElement !== document.body) return
    const row = from === null ? null : document.querySelector<HTMLElement>(`[data-pair="${CSS.escape(from)}"]`)
    const target = row ?? document.querySelector<HTMLElement>(comparing ? '#style-entity-title' : '.style-discovery-title')
    if (target && !row) target.tabIndex = -1
    target?.focus({ preventScroll: comparing })
  }, [comparing, pair, state.status])
  useEffect(() => {
    const restore = () => {
      if (readMode() === 'profiles') setQuery(currentQuery())
    }
    return subscribeToAddress(restore)
  }, [])
  const scope = profileScope(query.get('scope'))
  return <RouteFrame mode="profiles" scope={scope} nav={{ searchRef: comparing ? undefined : searchRef }}
    header={<ModeHeader mode="profiles"><PlayerViews mode="profiles" scope={scope} /></ModeHeader>}>
        {state.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading style profiles" />
          : state.status === 'missing' ? <section className="px-[var(--page-x)] pt-[var(--page-top)]"><Panel><DataState icon={<Radar size={26} aria-hidden="true" />} titleAs="h2" title="Style profiles are not published" action={<a className={buttonVariants({ variant: 'outline' })} href={scopedHref('players', scope)}>Open Players</a>}>Style profiles compare how each player and team plays: lane leads, farm, damage for gold, kill participation, survival and vision. None are published yet. Players and Scouting have the published player stats.</DataState></Panel></section>
          : state.status === 'error' ? <section className="px-[var(--page-x)] pt-[var(--page-top)]"><Panel><DataState icon={null} titleAs="h2" title="Style profiles could not be loaded"
            action={<Button variant="outline" data-style-retry onClick={event => { handOffFocus(event); retry() }}>Retry</Button>}>{plainError(state.message)}</DataState></Panel></section>
            : comparing
              ? <Profiles artifact={state.data} query={query} />
              : <StyleDiscovery limit={shown?.list === list ? shown.limit : PAIRS_PER_PAGE} setLimit={limit => setShown({ list, limit })} searchRef={searchRef} artifact={state.data} query={query} />}
  </RouteFrame>
}
