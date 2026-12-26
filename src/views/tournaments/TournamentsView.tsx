import { TextSummary } from '../../components/ui/text-toggle'
import { Bookmark, TriangleAlert } from 'lucide-react'
import { Segmented } from '../../components/ui/segmented'
import { useEffect, useMemo, useRef, useState } from 'react'
import { addressWithParam, currentQuery, queryParam, readMode, routeHref, routes, subscribeToVisits, useAddressParam, writeAddress } from '../../browser/navigation'
import { eventAddress, resolveEventLink } from '../../browser/tournaments/eventAddress'
import { useTournamentResources, type ForecastArtifacts } from '../../browser/tournaments/resources'
import { worldsFeedEventKey } from '../../browser/tournaments/worldsArtifacts'
import { TeamMark } from '../../components/TeamMark'
import { TeamLink } from '../../components/TeamLink'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Select } from '../../components/ui/select'
import { forecastSourceUnavailable, forecastTournamentSeries, pinnedForecast, scoreConditionedSeriesOdds, type ForecastReceipt, type TournamentForecast } from '../../domains/tournaments/forecast'
import { formatDate } from '../../shared/display'
import { formatTournamentTime, groupTournamentSeries, seriesWinner, type TournamentEvent, type TournamentFeed, type TournamentSeries } from '../../domains/tournaments/read'
import { findSwissEvent } from '../../domains/tournaments/simulation'
import { splitEdition } from '../../shared/competition'
import { upsetAlert } from '../matches/draft'
import { SwissPreview } from './SwissPreview'
import { CompetitionEvidence } from './CompetitionEvidence'
import { useFocusHandoff } from '../matches/useFocusHandoff'
import { TournamentBracket } from './TournamentBracket'
import { WorldsTournamentPanel } from './WorldsTournamentPanel'
import { cn } from '../../shared/utils'
import type { TournamentTab, TournamentTabContext } from '../../browser/tournament-reports/navigation'
import { plainError } from '../../shared/errors'

const MINUTE_MS = 60_000
/** The server rechecks Leaguepedia every five minutes while the hub is viewed. */
const STALE_MS = 15 * MINUTE_MS
const EMPTY_EVENTS: TournamentEvent[] = []

const ZONES = [['UTC', 'UTC'], ['Europe/Vienna', 'Vienna'], ['Asia/Seoul', 'Seoul']] as const

const SAVED_KEY = 'rift.saved-series'
function readSaved(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []
  } catch { return [] }
}

function replaceLegacyEventAlias(requested: string, address: string | undefined): void {
  if (!address || requested === address || !['tournaments', 'matches'].includes(readMode())) return
  const query = currentQuery()
  if (queryParam('event', query) !== requested) return
  query.set('event', address)
  writeAddress(routeHref(query.get('view') === 'schedule' ? 'matches' : 'tournaments', query), 'replace')
}

export function TournamentsView({ view, onAvailabilityChange }: {
  view: TournamentPanel
  onAvailabilityChange: (hasEvent: boolean, swiss: boolean | null, schedule?: TournamentTabContext['schedule']) => void
}) {
  const [requestedEvent, setRequestedEvent] = useState(() => queryParam('event') ?? '')
  const { state, now, forecastArtifacts, refresh } = useTournamentResources(view)
  // A refresh can move or remove its own button, between the stale notice and the footer.
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-schedule-refresh]'))
  const events = state.status === 'ready' ? state.feed.events : EMPTY_EVENTS
  useEffect(() => {
    const onVisit = () => {
      const query = currentQuery()
      const requested = queryParam('event', query) ?? ''
      const link = resolveEventLink(events, requested)
      replaceLegacyEventAlias(requested, link.kind === 'resolved' ? link.address : undefined)
      setRequestedEvent(requested)
    }
    return subscribeToVisits(onVisit)
  }, [events])
  const link = resolveEventLink(events, requestedEvent)
  const requestedEdition = queryParam('edition')
  const editionEvent = requestedEdition && link.kind === 'absent' ? scheduleForEdition(events, requestedEdition) : undefined
  const selected = link.kind === 'resolved' ? link.event : link.kind === 'absent' ? (requestedEdition ? editionEvent : nextEvent(events, now)) : undefined
  const address = link.kind === 'resolved' ? link.address : undefined
  useEffect(() => {
    replaceLegacyEventAlias(requestedEvent, address)
  }, [address, requestedEvent])
  const requestedZone = useAddressParam('tz')
  const zone = ZONES.find(([id]) => id === requestedZone)?.[0] ?? ''
  const page = useRef<HTMLDivElement>(null)
  const [saved, setSaved] = useState(readSaved)
  const [savedOnly, setSavedOnly] = useState(false)
  const timezone = (view === 'schedule' && zone) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const grouped = useMemo(() => groupTournamentSeries((selected?.series ?? []).filter(entry =>
    !savedOnly || saved.includes(entry.id))), [selected, savedOnly, saved])
  function toggleSaved(id: string) {
    if (savedOnly) {
      // The row leaves the Saved list, so focus moves to a neighbour first, or to the Saved filter after the last one.
      const buttons = [...page.current?.querySelectorAll<HTMLElement>('[data-save-series]') ?? []]
      const index = buttons.findIndex(button => button.dataset.saveSeries === id)
      const next = buttons[index + 1] ?? buttons[index - 1] ?? page.current?.querySelector<HTMLElement>('.segmented [aria-pressed="true"]')
      next?.focus()
    }
    const next = saved.includes(id) ? saved.filter(key => key !== id) : [...saved, id]
    setSaved(next)
    try { localStorage.setItem(SAVED_KEY, JSON.stringify(next)) } catch { /* Session only when storage is disabled. */ }
  }

  // Unknown until the feed is ready, so a direct Swiss link does not fall back to Bracket while it loads.
  const swissAvailable = state.status === 'ready' ? selected !== undefined && selected === findSwissEvent(events) : null
  const hasEvent = state.status !== 'ready' || selected !== undefined
  const selectedAddress = selected ? address ?? eventAddress(selected) : undefined
  const selectedEdition = selected && eventEdition(selected)
  useEffect(() => {
    onAvailabilityChange(hasEvent, swissAvailable, selectedAddress ? { address: selectedAddress, edition: selectedEdition } : undefined)
  }, [hasEvent, onAvailabilityChange, selectedAddress, selectedEdition, swissAvailable])
  if (state.status === 'loading') return <div className="grid min-w-0 gap-3 px-[var(--page-x)] pt-2"><LoadingState presentation="page" layout="schedule" delay={false} label="Loading tournament schedule" /></div>
  if (state.status === 'error') return <div className="grid min-w-0 gap-3 px-[var(--page-x)] pt-2 pb-6"><Alert variant="warning" role="alert"><TriangleAlert aria-hidden="true" /><div className="min-w-0">Tournament schedule unavailable. {plainError(state.message)} <Button variant="outline" className="ml-2" data-schedule-refresh onClick={(event) => { handOffFocus(event); void refresh() }}>Retry</Button></div></Alert></div>
  const sourceAge = now - Date.parse(state.health?.checkedAt ?? state.feed.fetchedAt)
  const stale = Boolean(state.error) || (state.health
    ? !state.health.complete || !Number.isFinite(sourceAge) || sourceAge > STALE_MS
    : !state.healthPending)
  const fixture = state.feed.dataMode === 'synthetic-fixture'
  const refreshButton = <Button variant="outline" size="sm" data-schedule-refresh onClick={(event) => { handOffFocus(event); void refresh() }}>Refresh</Button>
  const sourceNotice = forecastSourceUnavailable(state.feed.source)
  const worldsPanel = selected?.competition === 'worlds' ? <WorldsTournamentPanel
    key={JSON.stringify([state.feed.source, worldsFeedEventKey(selected), forecastArtifacts.basis?.snapshotId, forecastArtifacts.basis?.model.version,
      forecastArtifacts.basis?.model.configHash, forecastArtifacts.basis?.ratingDataAsOf, forecastArtifacts.basis?.ratingPublishedAt, forecastArtifacts.basis?.identityMap.revision])}
    event={selected} forecast={{ seriesSource: state.feed.source, basis: forecastArtifacts.basis }} timezone={timezone} fixtureFeed={state.feed.dataMode === 'synthetic-fixture'} /> : null
  return (
    <div ref={page} className="grid min-w-0 grid-cols-1 gap-3 px-[var(--page-x)] pt-2 pb-5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <label htmlFor="tournament-event" className="text-sm font-semibold text-muted">Competition</label>
        <Select id="tournament-event" className="max-w-full" value={selected?.id ?? ''} onChange={(event) => {
          const picked = events.find((candidate) => candidate.id === event.target.value)
          if (picked) selectEvent(picked, setRequestedEvent)
        }}>
          {!selected ? <option value="">{events.length === 0 ? 'No supported events' : 'Choose a competition'}</option> : null}
          {events.map((event) => <option key={event.id} value={event.id}>{event.label}{events.some((other) => other !== event && other.label === event.label) ? ` · ${event.sourceTournamentId}` : ''}</option>)}
        </Select>
      </div>
      {link.kind === 'absent' && requestedEdition && !editionEvent ? <p role="status" className="text-sm text-muted">
        No matching competition is available in this schedule.
      </p> : null}
      {/* One notice for everything that makes this schedule less than live and official, with the page's one Refresh. */}
      {fixture || stale ? <Alert variant="warning" role="status"><TriangleAlert aria-hidden="true" /><div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="grid min-w-0 flex-1 gap-0.5">
          {fixture ? <p>Test fixture data. Not official LoL Esports results.</p> : null}
          {stale ? <p className={fixture ? 'text-muted' : undefined}>Schedule may be stale. Feed changed {formatFeedAge(state.feed.fetchedAt, now)}, last checked {state.health ? formatFeedAge(state.health.checkedAt, now) : 'unknown'}.
            {[state.error && plainError(state.error), ...(state.health?.warnings ?? [])].filter(Boolean).map((warning) => ` ${warning}`).join('')}</p> : null}
        </div>
        {refreshButton}
      </div></Alert> : null}
      {!state.feed.coverage.complete || state.feed.coverage.warnings.length ? (
        <details className="text-xs text-[var(--warn)]">
          <TextSummary className="text-[var(--warn)]">Coverage {state.feed.coverage.complete ? 'warnings' : 'incomplete'} · {state.feed.coverage.start.slice(0, 10)} to {state.feed.coverage.end.slice(0, 10)}</TextSummary>
          {state.feed.coverage.warnings.join(' ')}
        </details>
      ) : null}
      {link.kind === 'missing' ? <Alert role="status">This competition link is not in the current schedule. Choose a competition.</Alert>
        : link.kind === 'ambiguous' ? <Alert role="status">This competition link matches more than one event.</Alert>
          : !selected ? <p className="text-sm text-muted">No tournaments in the schedule window.</p> : view === 'bracket' || (view === 'swiss' && !swissAvailable) ? (
        <>
          <h2 className="sr-only">{selected.label}</h2>
          <div className={cn('grid min-w-0 items-start gap-4', selected.competition === 'worlds' && 'lg:grid-cols-[minmax(0,1fr)_20rem]')}>
            {/* Worlds keeps its bracket before play: teams can be traced through it beside the outlook. */}
            {selected.competition !== 'worlds' && selected.series.every((series) => series.status === 'upcoming')
              ? <NotStarted event={selected} timezone={timezone} />
              : <TournamentBracket key={selected.id} series={selected.series} timezone={timezone} />}
            {worldsPanel}
          </div>
        </>
      ) : view === 'swiss' ? (
        <>
          <h2 className="section-title">{selected.label} Swiss preview</h2>
          <SwissPreview event={selected}
            playInEvent={events.find((event) => event.competition === 'worlds' && event.season === selected.season && /\/Play-In$/.test(event.sourceTournamentId))}
            checkedAt={state.health?.checkedAt ?? state.feed.fetchedAt} timezone={timezone} />
        </>
      ) : (
        <>
          <h2 className="sr-only">{selected.label}</h2>
          {forecastArtifacts.ledgerWarning ? <Alert variant="warning" role="status"><TriangleAlert aria-hidden="true" /><div className="min-w-0">{forecastArtifacts.ledgerWarning} <Button variant="outline" size="sm" className="ml-2" data-schedule-refresh onClick={(event) => { handOffFocus(event); void refresh() }}>Retry</Button></div></Alert> : null}
          <div className="flex flex-wrap items-center gap-1">
            <Segmented ariaLabel="Series shown" value={savedOnly ? 'saved' : 'all'} onChange={value => setSavedOnly(value === 'saved')}
              options={[{ value: 'all', label: 'All' }, { value: 'saved', label: 'Saved' }]} />
            <div className="ml-auto min-w-0">
              <Select className="w-auto max-w-full" aria-label="Time zone" value={zone} onChange={event => writeAddress(addressWithParam('tz', event.target.value || null), 'replace')}>
                <option value="">Local time</option>
                {ZONES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </Select>
            </div>
          </div>
          {SECTION_ORDER.some((group) => grouped[group].length > 0) ? null : <p className="text-sm text-muted">{savedOnly ? 'No saved series in this competition.' : 'No series in the schedule window.'}</p>}
          {sourceNotice && SECTION_ORDER.some(group => grouped[group].length) ? <details className="text-xs text-muted">
            <TextSummary>Forecast unavailable</TextSummary>
            <p>{sourceNotice.detail}</p>
          </details> : null}
          {(['live', 'upcoming'] as const).map((group) => <ScheduleSection saved={saved} toggleSaved={toggleSaved} key={group} group={group} series={grouped[group]} timezone={timezone} now={now} seriesSource={state.feed.source} forecasts={forecastArtifacts} />)}
          {worldsPanel}
          {(['results', 'unresolved'] as const).map((group) => <ScheduleSection saved={saved} toggleSaved={toggleSaved} key={group} group={group} series={group === 'results' ? [...grouped.results].reverse() : grouped[group]} timezone={timezone} now={now} seriesSource={state.feed.source} forecasts={forecastArtifacts} />)}
        </>
      )}
      {selected && view !== 'swiss' ? <CompetitionEvidence now={now} event={selected} timezone={timezone} forecasts={forecastArtifacts} source={state.feed.source} /> : null}
      <footer className="mt-2 grid gap-1.5 border-t border-line pt-3 text-xs leading-[1.6] text-muted">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Times in {timezone}.</span>
          <span className="min-w-[min(30ch,100%)]">Checked {state.health ? formatTournamentTime(state.health.checkedAt, timezone) : state.healthPending ? 'checking…' : 'unknown'}.</span>
          {fixture || stale ? null : refreshButton}
        </div>
        <p><SourceNote feed={state.feed} event={selected} /></p>
      </footer>
    </div>
  )
}

const SECTION_ORDER = ['live', 'upcoming', 'results', 'unresolved'] as const
const SECTION_TITLES = { live: 'Live now', upcoming: 'Up next', results: 'Latest results', unresolved: 'Results not confirmed' } as const

function formatFeedAge(timestamp: string, now: number) {
  const age = now - Date.parse(timestamp)
  if (!Number.isFinite(age)) return 'age unknown'
  if (age < 0) return 'timestamp is in the future'
  const minutes = Math.floor(age / MINUTE_MS)
  if (minutes < 1) return 'less than a minute ago'
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  const days = Math.floor(hours / 24)
  return `${days} ${days === 1 ? 'day' : 'days'} ago`
}

type ScheduleProps = { saved: string[]; toggleSaved: (id: string) => void; timezone: string; now: number; seriesSource: TournamentFeed['source']; forecasts: ForecastArtifacts }

/** Live first, then what is next, then the newest results. */
function ScheduleSection({ group, series, ...props }: ScheduleProps & { group: typeof SECTION_ORDER[number]; series: TournamentSeries[] }) {
  if (!series.length) return null
  const missingForecast = group === 'results' && !forecastSourceUnavailable(props.seriesSource)
    ? series.map((entry) => pinnedForecast(props.forecasts.ledger, entry, props.seriesSource)).find((forecast) => forecast.status === 'unavailable')
    : undefined
  return <section aria-label={group} className="grid gap-2">
    <h3 className={cn('flex items-baseline gap-2 text-base font-semibold', group === 'live' ? 'text-[var(--live)]' : 'text-text')}>{SECTION_TITLES[group]}{' '}<span className="text-xs font-normal text-muted tabular-nums">{series.length}</span></h3>
    {missingForecast ? <p className="text-xs text-muted">Historical forecasts appear when a verified pre-match forecast is available.</p> : null}
    <SeriesList series={series} {...props} />
  </section>
}

function SeriesList({ series, ...props }: ScheduleProps & { series: TournamentSeries[] }) {
  const days: Array<{ label: string; series: TournamentSeries[] }> = []
  for (const entry of series) {
    const label = entry.startTime ? formatDay(entry.startTime, props.timezone) : 'Date not supplied'
    const day = days.find((candidate) => candidate.label === label)
    if (day) day.series.push(entry)
    else days.push({ label, series: [entry] })
  }
  return <div className="grid gap-3">
    {days.map((day) => <div key={day.label} className="grid gap-1">
      <h4 className="text-xs font-semibold text-muted">{day.label}</h4>
      <ol className="divide-y divide-line rounded-lg bg-raised">
        {day.series.map((entry) => <SeriesRow key={entry.id} series={entry} {...props} />)}
      </ol>
    </div>)}
  </div>
}

function SeriesRow({ series, saved, toggleSaved, timezone, now, seriesSource, forecasts }: ScheduleProps & { series: TournamentSeries }) {
  const [first, second] = series.teams
  const winner = seriesWinner(series)
  const winningTeam = winner !== null ? series.teams[winner] : undefined
  const scheduledStartPassed = !series.startTime || now >= Date.parse(series.startTime)
  const forecast = useMemo<TournamentForecast | ForecastReceipt | null>(() => {
    if (forecastSourceUnavailable(seriesSource)) return null
    if (series.status === 'upcoming') {
      const estimate = forecastTournamentSeries(series, forecasts.basis, { seriesSource })
      if (scheduledStartPassed) return { status: 'unavailable', reason: 'already-started', detail: 'Scheduled start has passed; a new pre-match estimate is withheld.' }
      return !forecasts.basis && estimate.status === 'unavailable' ? { ...estimate, detail: forecasts.reason ?? estimate.detail } : estimate
    }
    return pinnedForecast(forecasts.ledger, series, seriesSource)
  }, [forecasts, scheduledStartPassed, series, seriesSource])
  const alert = forecast?.status === 'ready' && upsetAlert(series, forecast.homeSeriesWinProbability, forecast.snapshotId, now)
  const scored = first?.gameWins != null || second?.gameWins != null
  const live = series.status === 'live'
  const historical = series.status === 'completed' || series.status === 'cancelled'
  return <li className={cn('grid gap-x-4 first:rounded-t-lg last:rounded-b-lg gap-y-1.5 px-3 py-3 sm:grid-cols-[8rem_minmax(0,1fr)] sm:items-baseline xl:grid-cols-[8rem_minmax(0,1fr)_minmax(0,auto)]', live && 'shadow-[inset_2px_0_0_var(--live)]')}>
    <div className="flex flex-wrap gap-x-2 text-xs text-muted sm:grid sm:gap-0.5">
      <span className="text-text tabular-nums">{series.startTime ? formatClock(series.startTime, timezone) : 'Time not supplied'}</span>
      <span>{series.stage ?? 'Stage not supplied'}</span>
      <span>{series.bestOf ? `Best of ${series.bestOf}` : 'Format not supplied'}</span>
    </div>
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex shrink-0 gap-1" aria-hidden="true">
        {[first, second].map((team, index) => team?.name
          ? <TeamMark key={index} team={team.name} code={team.code ?? undefined} fallback="initial" className="size-6" />
          : <span key={index} className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-dashed border-line text-xs leading-none"><span className="invisible">–</span></span>)}
      </span>
      <p className="min-w-0 text-base text-text">
        <span className={winner === 0 && winningTeam?.name ? 'font-bold' : undefined}>{first?.name ? <TeamLink team={first.name}>{first.name}</TeamLink> : 'TBD'}</span> {scored ? <span className="whitespace-nowrap font-semibold tabular-nums">{score(first?.gameWins)}–{score(second?.gameWins)}</span> : <span className="text-muted">vs</span>} <span className={winner === 1 && winningTeam?.name ? 'font-bold' : undefined}>{second?.name ? <TeamLink team={second.name}>{second.name}</TeamLink> : 'TBD'}</span>
      </p>
    </div>
    <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted sm:col-start-2 xl:col-start-auto xl:justify-end">
      {live ? <Badge variant="emphasis">Live</Badge> : <span>{series.status === 'unknown' ? unknownStateLabel(series.sourceState) : STATUS_LABELS[series.status]}</span>}
      {winningTeam?.name ? <span className="min-w-0 font-semibold text-text">Winner: {winningTeam.name}</span> : null}
      {series.vodUrls.map((url) => <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="text-link">Watch VOD</a>)}
      <Button variant="tab" size="icon" className="ml-auto" data-save-series={series.id} aria-pressed={saved.includes(series.id)} aria-label={`Save ${first?.name ?? 'TBD'} vs ${second?.name ?? 'TBD'} · ${series.stage ?? series.startTime ?? series.id}`} onClick={() => toggleSaved(series.id)}>
        <Bookmark aria-hidden="true" fill={saved.includes(series.id) ? 'currentColor' : 'none'} />
      </Button>
    </p>
    {forecast && (!historical || forecast.status === 'ready') ? <div className="grid min-w-0 gap-2 sm:col-start-2 xl:col-span-2">
      {alert && <div className="grid gap-1 text-sm">
        <p><Badge variant="preview">Pre-match upset alert</Badge> {alert.name} · {percent(alert.raw)} on strength → {percent(alert.adjusted)} adjusted</p>
        <p className="text-xs text-muted">{alert.reason} · {alert.games} games through {alert.asOf.slice(0, 10)}. Alerts require a gain of at least 5 pp.</p>
      </div>}
      <SeriesForecast series={series} forecast={forecast} timezone={timezone} seriesSource={seriesSource} />
    </div> : null}
  </li>
}

/** A model estimate, never a result: the preview role, a dashed line and its own label. */
function SeriesForecast({ series, forecast, timezone, seriesSource }: { series: TournamentSeries; forecast: TournamentForecast | ForecastReceipt; timezone: string; seriesSource: TournamentFeed['source'] }) {
  if (forecast.status !== 'ready') return <p className="text-xs text-muted">Forecast unavailable: {forecast.detail}</p>
  const [first, second] = series.teams
  const receipt = 'receiptKey' in forecast ? forecast : null
  const conditional = receipt && (series.status === 'live' || series.status === 'completed') ? scoreConditionedSeriesOdds(receipt, series, seriesSource) : null
  return <div className="grid min-w-0 gap-1.5 border-l-2 border-dashed border-[var(--forecast)] py-2 pr-2 pl-3 text-sm wrap-anywhere text-muted">
    <strong className="text-xs font-semibold text-[var(--forecast)]">{receipt ? 'Published pre-match forecast' : 'Forecast · Current model estimate · not archived'}</strong>
    <span className="text-text">Series win (Bo{forecast.bestOf}): {first?.name ?? 'Home'} {percent(forecast.homeSeriesWinProbability)} · {second?.name ?? 'Away'} {restPercent(forecast.homeSeriesWinProbability)}</span>
    <span>Game win: {first?.name ?? 'Home'} {percent(forecast.homeGameWinProbability)} · {second?.name ?? 'Away'} {restPercent(forecast.homeGameWinProbability)}</span>
    {conditional?.status === 'ready' ? <span>Score-conditioned series odds: {percent(conditional.homeSeriesWinProbability)} · {restPercent(conditional.homeSeriesWinProbability)}. Uses the frozen pre-series model, not in-game telemetry.</span> : null}
    {conditional?.status === 'unavailable' ? <span>Score-conditioned odds unavailable: {conditional.detail}</span> : null}
    <span className="text-xs">Power data through {formatDate(forecast.ratingDataAsOf.slice(0, 10))} · Published {formatTournamentTime(forecast.ratingPublishedAt, timezone)} · Model {forecast.modelVersion} / {forecast.modelConfigHash} · Snapshot {forecast.snapshotId}</span>
    <span className="text-xs">{forecast.sideBasis} {receipt ? `Receipt published ${formatTournamentTime(receipt.publishedAt, timezone)} before the scheduled start, while source state was upcoming. Not certified for out-of-sample evaluation.` : ''}</span>
    {forecast.warnings.map((warning) => <span key={warning} className="text-xs">{warning}</span>)}
    <a href={routes.matches} className="text-link">Rating evidence ledger</a>
  </div>
}
/** Words for a source state that gives no status, or an end without a confirmed winner. */
function unknownStateLabel(state: string) {
  switch (state.toLowerCase()) {
    case '': case 'unknown': return 'Status not supplied'
    case 'result-missing': return 'Result not supplied'
    case 'complete': case 'completed': return 'Ended, result not confirmed'
    default: return `Status unclear: ${state.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').toLowerCase()}`
  }
}
const STATUS_LABELS = { upcoming: 'Upcoming', live: 'Live', completed: 'Completed', postponed: 'Postponed', cancelled: 'Cancelled', unknown: 'Unknown' } as const
/**
 * Before the first series an all 0-0 standings table says nothing. This says
 * when the event starts, who plays first, and where the full schedule is.
 */
function NotStarted({ event, timezone }: { event: TournamentEvent; timezone: string }) {
  const dated = event.series.filter((series) => series.startTime).toSorted((a, b) => a.startTime!.localeCompare(b.startTime!))
  const first = dated[0]?.startTime
  const firstDay = first ? formatDay(first, timezone) : undefined
  const opening = first ? dated.filter((series) => formatDay(series.startTime!, timezone) === firstDay) : []
  const teams = new Set(event.series.flatMap((series) => series.teams.map((team) => team.name).filter(Boolean))).size
  const schedule = new URLSearchParams(currentQuery())
  schedule.set('view', 'schedule')
  schedule.set('event', eventAddress(event))
  return (
    <section className="grid max-w-[40rem] gap-4 rounded-lg bg-surface p-4" aria-label={`${event.label} has not started`}>
      <div className="grid gap-1">
        <p className="text-xs font-semibold text-muted">Not started</p>
        <p className="section-title">{firstDay ? `${event.label} starts ${firstDay}` : `${event.label} has no start date yet`}</p>
        <p className="text-sm text-muted">{teams} teams · {event.series.length} series scheduled. Standings and the bracket fill in as results arrive.</p>
      </div>
      {opening.length ? <div className="grid gap-1">
        <p className="text-xs font-semibold text-muted">Opening day</p>
        <ul className="grid">
          {opening.map((series) => <li key={series.id} className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2 border-t border-line/60 py-2 text-sm first:border-0">
            <span className="text-muted tabular-nums">{formatClock(series.startTime!, timezone)}</span>
            <span className="flex min-w-0 flex-wrap items-center gap-x-2">
              {series.teams.map((team, index) => <span key={team.name ?? index} className="inline-flex min-w-0 items-center gap-2">
                {index ? <span className="text-muted">vs</span> : null}
                <TeamMark team={team.name ?? 'TBD'} code={team.code ?? undefined} fallback="initial" className="size-5" />
                {team.name ? <TeamLink team={team.name} className="truncate">{team.name}</TeamLink> : <span className="truncate">TBD</span>}
              </span>)}
            </span>
          </li>)}
        </ul>
      </div> : null}
      <a className="text-link" href={routeHref('matches', schedule)}>See the full schedule</a>
    </section>
  )
}

function formatDay(value: string, timezone: string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: timezone }).format(date) : 'Date not supplied'
}
function formatClock(value: string, timezone: string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: timezone, timeZoneName: 'short' }).format(date) : 'Unknown time'
}
function SourceNote({ feed, event }: { feed: TournamentFeed; event: TournamentEvent | undefined }) {
  if (feed.source === 'lolesports-persisted-site-api') return <>Source: LoL Esports public schedule.</>
  return <>Source: <a href={leaguepediaPageUrl(event?.sourceTournamentId ?? 'League of Legends Esports Wiki')} target="_blank" rel="noopener noreferrer" className="underline">Leaguepedia</a> (<a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener noreferrer" className="underline">CC BY-SA 3.0</a>). Live means the start time has passed and no result is in yet.</>
}
function leaguepediaPageUrl(page: string) {
  return `https://lol.fandom.com/wiki/${page.replaceAll(' ', '_').split('/').map(encodeURIComponent).join('/')}`
}
function score(value: number | null | undefined) { return value ?? '–' }
function percent(value: number) { return `${(value * 100).toFixed(1)}%` }
/** The other side of `percent`, so the two printed chances add up to 100. */
function restPercent(value: number) { return `${(100 - parseFloat(percent(value))).toFixed(1)}%` }
/** An event that starts further out than this is not "next" yet: the latest results lead instead. */
const NEXT_EVENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Live first, then one starting within a week, then the one with the latest
 * result, so the off-season opens on a finished bracket rather than an empty
 * 0-0 table. Tracked competitions come before other events.
 */
function nextEvent(events: TournamentEvent[], now: number) {
  const tracked = events.filter((event) => event.competition !== null)
  for (const pool of [tracked, events]) {
    const live = pool.find((event) => event.series.some((series) => series.status === 'live'))
    if (live) return live
    const next = nearestStart(pool, now)
    if (next && next.startsAt - now <= NEXT_EVENT_WINDOW_MS) return next.event
    const latest = latestResult(pool, now)
    if (latest) return latest
    if (next) return next.event
  }
  return events.at(-1)
}
function nearestStart(events: TournamentEvent[], now: number) {
  let nearest: { event: TournamentEvent; startsAt: number } | null = null
  for (const event of events) {
    for (const series of event.series) {
      if (series.status !== 'upcoming') continue
      const startsAt = Date.parse(series.startTime ?? '')
      if (!Number.isFinite(startsAt) || startsAt < now) continue
      if (!nearest || startsAt < nearest.startsAt) nearest = { event, startsAt }
    }
  }
  return nearest
}
function latestResult(events: TournamentEvent[], now: number) {
  let latest: { event: TournamentEvent; at: number } | null = null
  for (const event of events) {
    for (const series of event.series) {
      if (series.status !== 'completed') continue
      const at = Date.parse(series.startTime ?? '')
      if (!Number.isFinite(at) || at > now) continue
      if (!latest || at > latest.at) latest = { event, at }
    }
  }
  return latest?.event
}
function selectEvent(event: TournamentEvent, update: (value: string) => void) {
  const address = eventAddress(event)
  update(address)
  const query = currentQuery()
  query.delete('edition')
  query.set('event', address)
  writeAddress(routeHref(query.get('view') === 'schedule' ? 'matches' : 'tournaments', query), 'navigate')
}
function eventEdition(event: TournamentEvent) {
  const { competition, season } = event
  if (!competition) return
  if (competition === 'worlds' || competition === 'msi' || competition === 'first-stand') return `${competition}:${season}`
  return splitEdition(competition, season, `${event.label} ${event.sourceTournamentId}`)
}

function scheduleForEdition(events: TournamentEvent[], edition: string) {
  const matches = events.filter((event) => eventEdition(event) === edition)
  if (matches.length === 1) return matches[0]
  const main = matches.filter((event) => event.sourceTournamentId.endsWith('/Main Event'))
  return main.length === 1 ? main[0] : undefined
}
type TournamentPanel = Exclude<TournamentTab, 'postmortem'>
