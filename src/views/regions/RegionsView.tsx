import { SectionSummary } from '../../components/ui/text-toggle'
import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { Segmented } from '../../components/ui/segmented'
import { ArrowLeftRight, ArrowRight, ChevronLeft, ChevronRight, Globe2, X } from 'lucide-react'
import {
  displayRegionTotalTeamRating,
  isRegionPowerTeam,
  type RegionStrength,
} from '../../domains/rankings/read'
import type { PublicMatchHistoryEntry, PublicRegionHistorySeries, PublicTeamStanding } from '../../domains/rankings/types'
import type { MatchHistoryState, RegionHistoryScopeState } from '../../browser/rankings/usePublicArtifacts'
import { currentQuery, queryEnum, queryParam, subscribeToVisits, useQuerySync } from '../../browser/navigation'
import { useHistoryDetail } from '../../hooks/useHistoryDetail'
import {
  formatDate,
  formatEventName,
  formatNumber,
  formatRating,
  formatRatio,
  formatRecord,
  formatSigned,
} from '../../shared/display'
import { LoadFailure } from '../../components/ui/load-failure'
import { DataState } from '../../components/ui/data-state'
import { LeagueDot } from '../../components/ui/league'
import { FieldStrip, FieldStripKey } from '../../components/FieldStrip'
import { fieldPosition, type Better } from '../../domains/rankings/field-statistics'
import { LoadingState } from '../../components/ui/loading'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { PageShell } from '../../components/ui/page-shell'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { leagueColor } from '../../shared/teamColor'
import { cn } from '../../shared/utils'
import { TeamMark } from '../../components/TeamMark'
import { TeamLink } from '../../components/TeamLink'
import { LineChart, type ChartSeries } from '../../components/LineChart'
import { RegionMovement } from './RegionMovement'
import { International } from './International'
import { RegionPowerHistory } from './RegionPowerHistory'
import { CompareToggle } from '../rankings/CompareToggle'
import { formatSignedDecimal, regionPower, regionRankLabel } from '../rankings/compareAnalysisData'
import { isUnresolvedSeries, seriesFormat, seriesWinner } from '../matches/seriesOutcome'
import './regions.css'
import { BELOW_XL_QUERY } from '../../shared/breakpoints'

const SECTIONS = ['Standings', 'Head to head', 'International'] as const
type Section = typeof SECTIONS[number]
const SECTION_PARAMS = { Standings: '', 'Head to head': 'head-to-head', International: 'international' } as const satisfies Record<Section, string>
/** Teams counted in Head to head: 0 is all of them. */
const DEPTHS = [1, 3, 4, 0]

/** The section, and the two sides and team count of Head to head, as the address has them. */
function readView() {
  const depth = queryParam('seeds')
  return {
    section: SECTIONS.find((name) => SECTION_PARAMS[name] === queryEnum('view', Object.values(SECTION_PARAMS), '')) ?? 'Standings',
    pair: queryParam('sides')?.split(',') ?? [],
    depth: DEPTHS.find((value) => String(value) === depth) ?? 3,
  }
}
/** Teams at these positions in `topTeams` make up the region score. */
const SCORED_TEAM_COUNT = 3

/**
 * Regions has three views, each complete on its own:
 * - Standings: one table, a row per region with its Power, the spread of all
 *   its ranked teams on a shared axis and its international record, then
 *   Power over time.
 * - Head to head: two chosen regions seed by seed, and how the gap moved.
 * - International: every cross-league series record.
 * A row opens the region detail beside the table, or as its own page below xl.
 */
export function RegionsView({
  regions,
  standings,
  regionHistoryState,
  matchHistoryState,
  onRequestMatchHistoryPages,
  pickedIds,
  onToggle,
  onCompare,
  onRequestRegionHistory,
}: {
  regions: RegionStrength[]
  standings: RegionStanding[]
  regionHistoryState: RegionHistoryScopeState
  matchHistoryState: MatchHistoryState
  onRequestMatchHistoryPages: (pages: number[]) => void
  pickedIds: Set<string>
  onToggle: (region: RegionStrength) => void
  onCompare: (pair: [RegionStrength, RegionStrength]) => void
  onRequestRegionHistory?: () => void
}) {
  const { value: selectedRegionId, open: openRegionDetail, close: closeHistoryDetail } = useHistoryDetail('regionDetail')
  // The address changes before the view renders, so a second press can still arrive here.
  const closeRegionDetail = () => { if (currentQuery().has('regionDetail')) closeHistoryDetail() }
  const [{ section, pair, depth }, setView] = useState(readView)
  // An address outside Head to head names no pair, so the last one stays for the way back.
  useEffect(() => subscribeToVisits(() => setView((view) => {
    const next = readView()
    return next.section === 'Head to head' ? next : { ...view, section: next.section }
  })), [])
  const headToHead = section === 'Head to head'
  useQuerySync('regions', {
    view: SECTION_PARAMS[section],
    sides: headToHead ? pair.join(',') : undefined,
    seeds: headToHead && depth !== 3 ? String(depth) : undefined,
  })
  // Compare works as on Team rankings: a Compare switch shows a tick on each
  // row, and the tray appears once a region is ticked.
  const [comparing, setComparing] = useState(pickedIds.size > 0)
  const boardRef = useRef<HTMLDivElement>(null)
  const previousRegionId = useRef<string | null>(null)
  const boardScroll = useRef(0)
  useEffect(() => {
    const previous = previousRegionId.current
    previousRegionId.current = selectedRegionId
    const ownPage = window.matchMedia(BELOW_XL_QUERY).matches
    if (selectedRegionId && !previous && ownPage) window.scrollTo({ top: 0, behavior: 'auto' })
    if (!selectedRegionId && previous) {
      if (ownPage) window.scrollTo({ top: boardScroll.current, behavior: 'auto' })
      const row = boardRef.current?.querySelector<HTMLElement>(`[data-region="${CSS.escape(previous)}"]`)
      // Head to head and International have no row for it, so focus goes to the view's own tab.
      const target = row ?? boardRef.current?.querySelector<HTMLElement>('[aria-pressed=true]')
      target?.focus({ preventScroll: true })
      // A region opened from a link has no saved position, so its row can be below the screen or the phone's tab bar.
      const box = target?.getBoundingClientRect()
      if (box && (box.top < 0 || box.bottom > window.innerHeight * 0.9)) target?.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
  }, [selectedRegionId])
  const selectedRegion = useMemo(
    () => regions.find((region) => region.region === selectedRegionId) ?? null,
    [regions, selectedRegionId],
  )
  const selectedRegionTeams = useMemo(
    () => selectedRegion ? flagshipTeamsForRegion(selectedRegion, standings) : [],
    [selectedRegion, standings],
  )
  const historyLines = useMemo(
    () => regions
      .map((region) => ({ region: region.region, color: leagueColor(region.flagshipLeague ?? region.region) }))
      .filter((line) => pickedIds.size === 0 || pickedIds.has(line.region)),
    [pickedIds, regions],
  )
  const axis = useMemo(() => depthAxis(regions), [regions])
  const regionHistory = regionHistoryState.status === 'ready' ? regionHistoryState.data : undefined

  if (regions.length === 0) {
    return (
      <PageShell>
        <Card>
          <DataState icon={<Globe2 size={26} aria-hidden="true" />} titleAs="h2" title="No regional data in this scope">
            Try a broader scope.
          </DataState>
        </Card>
      </PageShell>
    )
  }

  const [leader, runnerUp] = regions.filter((region) => region.topTeams.length > 0)
  const openRegion = (region: RegionStrength) => {
    boardScroll.current = window.scrollY
    onRequestRegionHistory?.()
    openRegionDetail(region.region)
  }

  return (
    <PageShell className={cn('regions-view', selectedRegion && 'regions-view--selected')}>
      <div ref={boardRef} className="regions-board">
        <Segmented kind="view" ariaLabel="Region views" fill="phone" className="sm:w-fit" value={section} onChange={(next) => setView((view) => ({ ...view, section: next }))}
          options={SECTIONS.map(name => ({ value: name, label: name }))} />

        {section === 'Standings' ? <>
          <header className="regions-answer" data-first-answer="regions">
            <h2 className="section-title">
              {runnerUp ? `${leader.region} leads ${runnerUp.region} by ${formatRating(regionPower(leader)! - regionPower(runnerUp)!)} Power` : leader ? `${leader.region} · ${formatRating(regionPower(leader))} Power` : 'No region has a ranked team in this scope'}
            </h2>
            <p>A region’s Power is the average of its top three ranked teams. International series test it against the other regions.</p>
          </header>

          <Panel className="regions-standings">
            <PanelHeader title="Regional standings" actions={
              <Button variant="ghost" aria-pressed={comparing} onClick={() => setComparing(!comparing)} title="Compare regions">
                <ArrowLeftRight aria-hidden="true" />{comparing ? 'Done' : 'Compare'}
              </Button>} />
            {/* Phones show the compare box without its word, so the hint says what it does. */}
            {comparing && <p className="pb-2 text-xs text-muted sm:hidden">Tick two regions to compare them side by side.</p>}
            <Table className="regions-ladder" aria-label="Regional standings">
              <TableHeader className="bg-transparent">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="regions-col-rank">#</TableHead>
                  <TableHead className="regions-col-region">Region</TableHead>
                  <TableHead className="regions-col-power">Power</TableHead>
                  <TableHead className="regions-col-spread"><span className="sr-only">Team spread</span><DepthAxis axis={axis} /></TableHead>
                  <TableHead className="regions-col-intl">International</TableHead>
                  <TableHead className="regions-col-expected" title="International wins minus the wins the ratings expected">vs expected</TableHead>
                  {comparing && <TableHead className="regions-col-compare"><span className="sr-only">Compare</span></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {regions.map((region) => {
                  const picked = pickedIds.has(region.region)
                  const league = region.flagshipLeague ?? region.region
                  const open = selectedRegionId === region.region
                  const expected = region.winsOverExpected
                  return (
                    <TableRow key={region.region} league={league} data-picked={comparing && picked ? '' : undefined} data-selected={open ? '' : undefined} className="regions-row">
                      <TableCell className="regions-col-rank">{region.topTeams.length ? region.rank : '—'}</TableCell>
                      <TableRowHead className="regions-col-region">
                        <button
                          type="button"
                          data-region={region.region}
                          className="regions-row-open"
                          title={`Open ${region.region} region detail`}
                          aria-expanded={open}
                          onClick={() => openRegion(region)}
                          onFocus={onRequestRegionHistory}
                          onPointerEnter={onRequestRegionHistory}
                        >
                          <LeagueDot league={league} />
                          <span>{region.region}</span>
                          {region.region !== league ? <small>{league}</small> : null}
                        </button>
                        <span className="regions-top-teams">
                          {region.topTeams.length > 0 && <span className="sr-only">Top three ranked: </span>}
                          {region.topTeams.slice(0, SCORED_TEAM_COUNT).map((team) => (
                            <span className="regions-top-team" key={team.team} title={`${team.team} · Power ${formatRating(team.rating)}`}>
                              <TeamMark team={team.team} code={team.code} className="size-4 border-0 bg-transparent" imageClassName="p-0" />
                              <span>{team.code ?? team.team}</span>
                            </span>
                          ))}
                        </span>
                      </TableRowHead>
                      <TableCell className="regions-col-power">{formatRating(regionPower(region))}</TableCell>
                      <TableCell className="regions-col-spread"><DepthStrip region={region} league={league} axis={axis} /></TableCell>
                      <TableCell className="regions-col-intl">
                        {formatRecord(region.internationalWins, region.internationalLosses)}
                        <small>{formatRatio(region.internationalWinRate)}</small>
                      </TableCell>
                      <TableCell className={cn('regions-col-expected', typeof expected === 'number' && expected >= 0.05 ? 'text-up' : typeof expected === 'number' && expected <= -0.05 ? 'text-down' : undefined)}>
                        {formatSignedDecimal(expected)}
                      </TableCell>
                      {comparing && <TableCell className="regions-col-compare">
                        <CompareToggle picked={picked} onToggle={() => onToggle(region)} label={region.region} />
                      </TableCell>}
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <DepthLegend />
          </Panel>

          <Panel>
            <PanelHeader title="Region power over time" description={pickedIds.size > 0 ? 'Ticked regions · top three ranked teams · daily average' : 'Top three ranked teams · daily average'} />
            <PanelBody className="px-0 pt-0 pb-1">
              <RegionPowerHistory state={regionHistoryState} lines={historyLines} standings={standings} />
            </PanelBody>
          </Panel>
        </> : section === 'Head to head' ? (
          <RegionHeadToHead regions={regions} standings={standings} movement={regionHistoryState} onCompare={onCompare}
            pair={pair} depth={depth} onView={(next) => setView((view) => ({ ...view, ...next }))} />
        ) : (
          <International regions={regions} standings={standings} state={matchHistoryState} request={onRequestMatchHistoryPages} />
        )}
      </div>

      <RegionDossier
        region={selectedRegion}
        regions={regions}
        teams={selectedRegionTeams}
        historyState={regionHistoryState}
        series={selectedRegion ? regionHistory?.regionPowerSeries[selectedRegion.region] : undefined}
        matchHistoryState={matchHistoryState}
        onRequestMatchHistoryPages={onRequestMatchHistoryPages}
        onClose={closeRegionDetail}
        onCompare={onCompare}
      />
    </PageShell>
  )
}

type RegionStanding = Pick<PublicTeamStanding, 'team' | 'code' | 'region' | 'league' | 'rating' | 'rank' | 'eligibility'>

type RegionTeam = {
  team: string
  code?: string
  rating: number
  rank?: number
  /** Counted in the region score. Others are listed, but have no rank yet. */
  ranked: boolean
}

type DepthAxisScale = { min: number; max: number; ticks: number[] }

/** One Power axis for every region, padded so edge dots stay inside, with round ticks. */
function depthAxis(regions: RegionStrength[]): DepthAxisScale {
  const ratings = regions.flatMap((region) => region.topTeams.map((team) => team.rating)).filter(Number.isFinite)
  const low = ratings.length ? Math.min(...ratings) : 1500
  const high = ratings.length ? Math.max(...ratings) : 2000
  const padding = Math.max(high - low, 100) * 0.04
  const min = low - padding
  const max = high + padding
  const ticksFor = (step: number) => {
    const values: number[] = []
    for (let value = Math.ceil(min / step) * step; value <= max; value += step) values.push(value)
    return values
  }
  const ticks = [50, 100, 200, 250, 500, 1000].map(ticksFor).find((values) => values.length <= 5) ?? ticksFor(1000)
  return { min, max, ticks }
}

const axisAt = (axis: DepthAxisScale, value: number) => ((value - axis.min) / (axis.max - axis.min)) * 100

function DepthAxis({ axis }: { axis: DepthAxisScale }) {
  return (
    <span className="depth-axis" aria-hidden="true">
      {axis.ticks.map((tick) => <span key={tick} style={{ left: `${axisAt(axis, tick)}%` }}>{formatRating(tick)}</span>)}
    </span>
  )
}

/**
 * Every ranked team of a region as a dot on the shared Power axis. The three
 * that make up the region score are larger and in the league colour; the
 * tick is the region score.
 */
function DepthStrip({ region, league, axis }: { region: RegionStrength; league: string; axis: DepthAxisScale }) {
  const teams = region.topTeams.filter((team) => Number.isFinite(team.rating))
  const score = regionPower(region)
  if (!teams.length || score === undefined) return <span className="text-xs text-muted">No ranked teams</span>
  const ratings = teams.map((team) => team.rating)
  const low = Math.min(...ratings)
  const high = Math.max(...ratings)
  const label = `${region.region}: ${teams.length} ranked ${teams.length === 1 ? 'team' : 'teams'} from ${formatRating(low)} to ${formatRating(high)} Power. Region power ${formatRating(score)}.`
  return (
    <span className="depth-strip" role="img" aria-label={label} style={{ '--league-color': leagueColor(league) } as CSSProperties}>
      {axis.ticks.map((tick) => <i key={tick} className="depth-strip-grid" style={{ left: `${axisAt(axis, tick)}%` }} />)}
      <span className="depth-strip-span" style={{ left: `${axisAt(axis, low)}%`, width: `${axisAt(axis, high) - axisAt(axis, low)}%` }} />
      {/* Scoring teams last, so other dots never cover them. */}
      {teams.map((team, index) => ({ team, counts: index < SCORED_TEAM_COUNT })).reverse().map(({ team, counts }) => (
        <span key={team.team} className="depth-strip-dot" data-counts={counts ? '' : undefined} style={{ left: `${axisAt(axis, team.rating)}%` }} />
      ))}
      <span className="depth-strip-score" style={{ left: `${axisAt(axis, score)}%` }} />
    </span>
  )
}

function DepthLegend() {
  return (
    <ul className="depth-legend" aria-label="Team spread legend">
      <li><span className="depth-strip-dot" data-counts="" aria-hidden="true" />Top three ranked, counted in Power</li>
      <li><span className="depth-strip-dot" aria-hidden="true" />Other ranked team</li>
      <li><span className="depth-strip-score" aria-hidden="true" />Region power</li>
    </ul>
  )
}

/**
 * Two regions seed by seed: each region's best team against the other's
 * best, and so on, then how the gap between them moved over the season.
 */
function RegionHeadToHead({ regions, standings, movement, onCompare, pair, depth, onView }: {
  regions: RegionStrength[]
  standings: RegionStanding[]
  movement: RegionHistoryScopeState
  onCompare: (pair: [RegionStrength, RegionStrength]) => void
  pair: string[]
  depth: number
  onView: (next: { pair?: string[]; depth?: number }) => void
}) {
  const leagues = regions.map(region => {
    // The teams behind the published region score, so three teams give the number Standings shows.
    const field = region.topTeams.slice(0, depth || undefined)
    const score = depth === 3 ? regionPower(region)
      : !field.length ? undefined
      : depth === 0 ? displayRegionTotalTeamRating(region)
      : field.reduce((sum, team) => sum + team.rating, 0) / field.length
    return { region, name: region.region, field, score: Math.round(score ?? NaN), color: leagueColor(region.flagshipLeague ?? region.region) }
  })
  if (!leagues.length) return null
  const left = leagues.find(l => l.name === pair[0]) ?? leagues[0]
  const right = leagues.find(l => l.name === pair[1] && l !== left) ?? leagues.find(l => l !== left)
  if (!right) return <h2 className="section-title" data-first-answer="regions">{left.name} · {formatRating(left.score)} Power</h2>

  const sideColors = { '--left': left.color, '--right': right.color } as CSSProperties
  const gap = left.score - right.score
  const unranked = [left, right].filter(l => !l.field.length).map(l => l.name)
  const counted = depth === 1 ? 'best ranked team' : depth ? `top ${depth === 3 ? 'three' : 'four'} ranked teams` : 'ranked teams'
  const rows = Array.from({ length: Math.max(left.field.length, right.field.length) }, (_, i) => {
    const a = left.field[i], b = right.field[i]
    return { a, b, delta: a && b ? a.rating - b.rating : 0 }
  })
  const scale = Math.max(1, ...rows.map(row => Math.abs(row.delta)))
  const club = (team?: RegionStrength['topTeams'][number]) => <span className="region-seed-team" title={team?.team}>
    {team && <>
      <TeamMark team={team.team} code={team.code} className="size-6" />
      <TeamLink team={team.team}>{team.code ?? team.team}</TeamLink><b>{formatRating(team.rating)}</b>
    </>}
  </span>
  const choose = (side: 0 | 1, next: string) => {
    const other = side ? left.name : right.name
    const current = side ? right.name : left.name
    const remaining = next === other ? current : other
    onView({ pair: side ? [remaining, next] : [next, remaining] })
  }

  return <section className="region-h2h" style={sideColors} aria-label="Two regions head to head">
    <div className="region-h2h-bar">
      <div className="region-sides">
        <Select aria-label="First region" value={left.name} onChange={event => choose(0, event.target.value)}>
          {leagues.map(l => <option key={l.name}>{l.name}</option>)}
        </Select>
        <span aria-hidden="true">vs</span>
        <Select aria-label="Second region" value={right.name} onChange={event => choose(1, event.target.value)}>
          {leagues.map(l => <option key={l.name}>{l.name}</option>)}
        </Select>
      </div>
      <Segmented size="sm" ariaLabel="Teams counted" value={String(depth)} onChange={value => onView({ depth: Number(value) })}
        options={DEPTHS.map(n => ({ value: String(n), label: n === 1 ? 'Best team' : n ? 'Top ' + n : 'All teams' }))} />
      <Button variant="outline" size="sm" className="region-h2h-full" onClick={() => onCompare([left.region, right.region])}>
        Full comparison<ArrowRight aria-hidden="true" />
      </Button>
    </div>

    <header className="regions-answer" data-first-answer="regions">
      <h2 className="section-title">{unranked.length ? `${unranked.join(' and ')} ${unranked.length === 1 ? 'has' : 'have'} no ranked team to compare` : gap ? depth === 0 && left.field.length !== right.field.length
        // Averages over different numbers of teams do not rank the regions.
        ? `${(gap > 0 ? left : right).name} teams average ${formatRating(Math.abs(gap))} Power more than ${(gap > 0 ? right : left).name} teams`
        : `${(gap > 0 ? left : right).name} leads ${(gap > 0 ? right : left).name} by ${formatRating(Math.abs(gap))} Power` : 'Equal Power'}</h2>
      <p>Average Power of each region’s {counted}. {!unranked.length && left.field.length !== right.field.length ? `${left.name} counts ${formatCountWithUnit(left.field.length, 'team')}, ${right.name} ${formatNumber(right.field.length)}. ` : ''}{unranked.length ? '' : 'Each bar is one seed’s lead and points to the stronger team.'}</p>
    </header>

    <div className="region-pair">
      <div className="region-pair-score">
        <span data-side="left"><b>{left.name}</b><strong>{formatRating(left.score)}</strong></span>
        <span data-side="right"><strong>{formatRating(right.score)}</strong><b>{right.name}</b></span>
      </div>
      {rows.map(({ a, b, delta }, i) => <div key={i} className="region-seed">
        {club(a)}
        <span className="seed-gap" data-right={delta < 0} style={{ '--lead': Math.abs(delta) / scale } as CSSProperties} title={a && b ? `${formatRating(Math.abs(delta))} Power lead for ${(delta < 0 ? b : a).code ?? (delta < 0 ? b : a).team}` : undefined}>
          <i />
          <small>#{i + 1}</small>
          {a && b && delta !== 0 ? <em className="seed-lead">+{formatRating(Math.abs(delta))}<span className="sr-only"> Power lead for {(delta < 0 ? b : a).code ?? (delta < 0 ? b : a).team}</span></em> : null}
        </span>
        {club(b)}
      </div>)}
    </div>

    <section className="region-movement" aria-label={`${left.name} and ${right.name} Power over time`}>
      <RegionMovement left={left.name} right={right.name} colors={[left.color, right.color]} state={movement} standings={standings} />
    </section>
  </section>
}

function RegionPowerTrend({ state, series, region, league }: { state: RegionHistoryScopeState; series?: PublicRegionHistorySeries; region: string; league: string }) {
  const chartSeries = useMemo<ChartSeries[]>(() => series && series.points.length >= 2 ? [{
    id: region,
    label: region,
    color: leagueColor(league),
    points: series.points.map((point) => ({ t: Date.parse(point[0]), y: point[1] })),
  }] : [], [league, region, series])
  const first = series?.points[0]
  const last = series?.points.at(-1)
  const delta = first && last ? last[1] - first[1] : undefined
  const deltaTone = typeof delta === 'number' && delta < 0
    ? 'down'
    : typeof delta === 'number' && delta > 0
      ? 'up'
      : undefined

  return (
    <section className="min-w-0 border-t border-line" aria-label={`${region} power trajectory`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-4 pt-3 max-sm:px-3">
        <h3 className="group-title">Power trajectory</h3>
        {first && last && chartSeries.length > 0 ? (
          <span className="text-sm text-muted tabular-nums">
            <b className={deltaTone === 'up' ? 'text-up' : deltaTone === 'down' ? 'text-down' : 'text-text'}>{formatSignedDecimal(delta)}</b>
            {' '}from {formatDate(first[0])} to {formatDate(last[0])}
          </span>
        ) : null}
      </div>
      {chartSeries.length > 0 ? (
        <LineChart series={chartSeries} height={240} yLabel="Region power" yFormat={formatRating} />
      ) : (
        state.status === 'missing' || state.status === 'error' ? <LoadFailure className="px-4 pt-2 pb-4 max-sm:px-3" failure={state} /> :
        <p className="px-4 pt-2 pb-4 text-sm text-muted max-sm:px-3">
          {state.status === 'ready' ? 'Not enough history in this scope.' : 'Loading history'}
        </p>
      )}
    </section>
  )
}


const internationalSeries = (region: RegionStrength) => region.internationalWins + region.internationalLosses

const REGION_STATS: Array<{
  label: string
  hint: string
  better: Better
  value: (region: RegionStrength) => number | undefined
  sample: (region: RegionStrength) => number
  unit: string
  format: (value: number) => string
}> = [
  { label: 'Adjusted win rate', hint: 'International win rate after opponent strength. 50% means as expected.', better: 'higher', value: (region) => region.opponentAdjustedWinRate, sample: internationalSeries, unit: 'international series', format: formatRatio },
  { label: 'Wins vs expected', hint: 'International wins minus the wins the ratings expected.', better: 'higher', value: (region) => region.winsOverExpected, sample: internationalSeries, unit: 'international series', format: formatSignedDecimal },
  { label: 'Best team', hint: 'Power of its strongest ranked team.', better: 'higher', value: (region) => region.topTeams.length ? region.topTeamRating : undefined, sample: (region) => region.topTeams.length, unit: 'teams', format: formatRating },
  { label: 'Average team', hint: 'Average Power of all its ranked flagship teams. Context, because regions have different numbers of them.', better: null, value: (region) => region.topTeams.length ? displayRegionTotalTeamRating(region) : undefined, sample: (region) => region.topTeams.length, unit: 'teams', format: formatRating },
  { label: 'Opponent strength', hint: 'Average Power of its international opponents. Context, not better or worse.', better: null, value: (region) => region.averageOpponentRating, sample: internationalSeries, unit: 'international series', format: formatRating },
  { label: 'International sample', hint: 'How much the region score rests on its own international games. More games give a higher share.', better: null, value: (region) => region.connectivity, sample: internationalSeries, unit: 'international series', format: formatRatio },
]

function RegionDossier({
  region,
  regions,
  teams,
  historyState,
  series,
  matchHistoryState,
  onRequestMatchHistoryPages,
  onClose,
  onCompare,
}: {
  region: RegionStrength | null
  regions: RegionStrength[]
  teams: RegionTeam[]
  historyState: RegionHistoryScopeState
  series?: PublicRegionHistorySeries
  matchHistoryState: MatchHistoryState
  onRequestMatchHistoryPages: (pages: number[]) => void
  onClose: () => void
  onCompare: (pair: [RegionStrength, RegionStrength]) => void
}) {
  const headingRef = useRef<HTMLHeadingElement>(null)
  const regionId = region?.region
  useEffect(() => {
    if (regionId) headingRef.current?.focus({ preventScroll: true })
  }, [regionId])
  if (!region) return null
  const displayedTeams: RegionTeam[] = teams.length > 0 ? teams : region.topTeams.map((team) => ({ ...team, ranked: true }))

  return (
    <Panel
      className="region-dossier"
      role="region"
      aria-label={`${region.region} region detail`}
      league={region.flagshipLeague ?? region.region}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        onClose()
      }}
    >
      <nav className="region-dossier-header" aria-label="Region pages">
        <Button type="button" variant="ghost" className="region-dossier-back" onClick={onClose} aria-label="Back to regions"><ChevronLeft size={16} aria-hidden="true" />Regions</Button>
        <Button type="button" variant="ghost" className="region-dossier-close" onClick={onClose}><X size={16} aria-hidden="true" />Close</Button>
      </nav>
      <div className="region-dossier-body">
        <section className="flex flex-wrap items-start justify-between gap-4 p-1" aria-label={`${region.region} summary`}>
          <div>
            <h2 ref={headingRef} tabIndex={-1} className="region-dossier-heading section-title">{region.region}</h2>
            <p className="mt-2 flex max-w-[72ch] flex-wrap gap-x-3 gap-y-1 text-sm text-muted [&>span]:inline-flex [&>span]:min-w-0 [&>span]:items-center [&>span:not(:last-child)::after]:ml-3 [&>span:not(:last-child)::after]:text-muted [&>span:not(:last-child)::after]:content-['·']">
              <span>{region.topTeams.length ? `Rank ${region.rank}` : 'No rank: no ranked team'}</span>
              <span>{region.flagshipLeague ?? 'Multiple flagship leagues'}</span>
              <span>{formatTier(region.tier)}</span>
              <span>{formatCountWithUnit(region.teamCount, 'flagship team')}</span>
            </p>
          </div>
          <strong className="grid justify-items-end gap-1 text-3xl leading-none text-text tabular-nums max-sm:justify-items-start">
            {formatRating(regionPower(region))}
            <span className="text-sm font-semibold text-muted">Region power</span>
          </strong>
        </section>

        {regions.length > 1 ? (
          <label className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm font-semibold">
            Compare with
            <Select
              aria-label={`Compare ${region.region} with`}
              value=""
              onChange={(event) => {
                const other = regions.find((entry) => entry.region === event.target.value)
                if (other) onCompare([region, other])
              }}
            >
              <option value="" disabled>Choose region</option>
              {regions.filter((other) => other !== region).map((other) => (
                <option key={other.region} value={other.region}>{other.region} · {regionRankLabel(other)}</option>
              ))}
            </Select>
          </label>
        ) : null}
        <RegionPowerTrend state={historyState} series={series} region={region.region} league={region.flagshipLeague ?? region.region} />

        <dl className="region-dossier-stats">
          <DetailStat label="International" value={formatRecord(region.internationalWins, region.internationalLosses)} description={`${formatRatio(region.internationalWinRate)} won · Bo2 ties count half`} />
          <DetailStat label="Wins vs expected" value={formatSignedDecimal(region.winsOverExpected)} description="Against what the ratings expected" />
          <DetailStat label="Opponent Power" value={formatRating(region.averageOpponentRating)} description="Average international opponent" />
          <DetailStat label="All ranked teams" value={region.topTeams.length ? formatRating(displayRegionTotalTeamRating(region)) : '—'} description={`Average of ${formatCountWithUnit(region.topTeams.length, 'team')}`} />
        </dl>
        <details className="border-t border-line p-3">
          <SectionSummary>Compared with other regions</SectionSummary>
          <div className="mt-2 grid gap-2">
            <ol className="grid min-w-0 divide-y divide-line" aria-label={`${region.region} compared with other regions`}>
              {REGION_STATS.map((stat) => (
                <FieldStrip
                  key={stat.label}
                  label={stat.label}
                  hint={stat.hint}
                  subject={region.region}
                  subjectId={region.region}
                  position={fieldPosition(
                    regions.map((entry) => ({ id: entry.region, value: stat.value(entry) ?? null, n: stat.sample(entry) })),
                    region.region,
                    1,
                    stat.better,
                  )}
                  format={stat.format}
                  nameFor={(id) => id}
                  within="of all regions"
                  minSamples={1}
                  sampleUnit={stat.unit}
                  note={stat.unit === 'teams' ? formatCountWithUnit(stat.sample(region), 'ranked team') : `${formatNumber(stat.sample(region))} ${stat.unit}`}
                />
              ))}
            </ol>
            <FieldStripKey subject={region.region} others="Other regions" ticks={regions.length < 10} />
          </div>
        </details>

        <details className="border-t border-line p-3">
          <SectionSummary>Matches and score history</SectionSummary>
          <RegionMatchHistory key={region.region} region={region} teams={displayedTeams} series={series} state={matchHistoryState} onRequestPages={onRequestMatchHistoryPages} />
        </details>

        <section className="grid gap-3 border-t border-line px-4 py-4 max-sm:px-3" aria-label={`${region.region} teams`}>
          <h3 className="group-title">Teams</h3>
          <div className="grid">
            {displayedTeams.length > 0 ? (
              displayedTeams.map((team) => (
                <div className="region-dossier-team grid grid-cols-[2.5rem_1.75rem_minmax(0,1fr)_auto] items-center gap-3 border-t border-line py-2 first:border-t-0 max-sm:gap-2" key={team.team}>
                  <span className="text-sm text-muted">{team.ranked && team.rank ? `#${team.rank}` : '—'}</span>
                  <TeamMark team={team.team} code={team.code} className="size-7" />
                  <div>
                    <b className="block text-sm text-text [overflow-wrap:anywhere]"><TeamLink team={team.team}>{team.team}</TeamLink></b>
                    {team.code || !team.ranked ? <small className="block text-xs text-muted">{[team.code, team.ranked ? '' : 'Not ranked in this scope'].filter(Boolean).join(' · ')}</small> : null}
                  </div>
                  <strong className="text-text tabular-nums">{formatRating(team.rating)}</strong>
                </div>
              ))
            ) : (
              <p className="text-muted">No teams in this scope.</p>
            )}
          </div>
        </section>
      </div>
    </Panel>
  )
}

const REGION_MATCH_PAGE_SIZE = 15

type RegionMatchSeries = {
  id: string
  games: PublicMatchHistoryEntry[]
  summary: PublicMatchHistoryEntry
}

function RegionMatchHistory({
  region,
  teams,
  series,
  state,
  onRequestPages,
}: {
  region: RegionStrength
  teams: RegionTeam[]
  series?: PublicRegionHistorySeries
  state: MatchHistoryState
  onRequestPages: (pages: number[]) => void
}) {
  const [page, setPage] = useState(1)
  const heading = useRef<HTMLHeadingElement>(null)
  /** The list shrinks while a page loads and then pushes the pager away, so a new page is read from its top. */
  function showPage(next: number) {
    setPage(next)
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }
  const teamNames = useMemo(() => new Set(teams.map((team) => team.team)), [teams])
  const refs = useMemo(
    () => state.status === 'ready' ? state.data.catalog.series.filter((match) => teamNames.has(match.teamA.name) || teamNames.has(match.teamB.name)) : [],
    [state, teamNames],
  )
  const movements = useMemo(() => regionMovementsByDate(series), [series])
  const pageCount = Math.max(1, Math.ceil(refs.length / REGION_MATCH_PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const pageStart = (currentPage - 1) * REGION_MATCH_PAGE_SIZE
  const visibleRefs = refs.slice(pageStart, pageStart + REGION_MATCH_PAGE_SIZE)
  const neededPages = useMemo(() => [...new Set(visibleRefs.map((entry) => entry.page))], [visibleRefs])
  const neededPagesKey = neededPages.join(',')
  const loadedMatches = useMemo(() => state.status === 'ready' ? neededPages.flatMap((pageNumber) => {
    const pageState = state.data.pages[pageNumber]
    return pageState?.status === 'ready' ? pageState.data.matches : []
  }) : [], [neededPages, state])
  const loadedSeries = useMemo(() => new Map(regionMatchSeries(loadedMatches, teamNames).map((entry) => [entry.id, entry])), [loadedMatches, teamNames])
  const visibleMatches = visibleRefs.map((entry) => loadedSeries.get(entry.id)).filter((entry): entry is RegionMatchSeries => Boolean(entry))
  const pageFailure = state.status === 'ready' ? neededPages.map((pageNumber) => state.data.pages[pageNumber]).find((entry) => entry?.status === 'error' || entry?.status === 'missing') : undefined
  const pageLoading = state.status === 'ready' && neededPages.some((pageNumber) => {
    const pageState = state.data.pages[pageNumber]
    return !pageState || pageState.status === 'idle' || pageState.status === 'loading'
  })

  useEffect(() => {
    if (!neededPagesKey) return
    onRequestPages(neededPagesKey.split(',').map(Number))
  }, [neededPagesKey, onRequestPages])

  return (
    <section className="overflow-hidden rounded-lg border border-line bg-surface" aria-label={`${region.region} match and score history`}>
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line px-4 py-4 max-sm:p-3">
        <h3 ref={heading} tabIndex={-1} className="group-title scroll-mt-4">Matches</h3>
      </div>

      {state.status === 'idle' ? (
        <p className="px-4 py-5 text-sm text-muted">Not loaded.</p>
      ) : state.status === 'loading' ? (
        <LoadingState presentation="rows" className="m-3" label={`Loading ${region.region} match history`} />
      ) : state.status === 'missing' || state.status === 'error' ? (
        <LoadFailure className="px-4 py-5" failure={state} />
      ) : refs.length === 0 ? (
        <p className="px-4 py-5 text-sm text-muted">No matches in this scope.</p>
      ) : (
        <>
          {visibleMatches.length > 0 ? (
            <div>
              {visibleMatches.map((match) => (
                <RegionMatchRow
                  key={match.id}
                  match={match}
                  teamNames={teamNames}
                  movement={movements.get(match.summary.date)}
                />
              ))}
            </div>
          ) : null}
          {pageLoading ? <LoadingState presentation="rows" className="m-3" rowCount={6} label={`Loading ${region.region} matches`} /> : null}
          {pageFailure?.status === 'error' || pageFailure?.status === 'missing' ? (
            <LoadFailure className="px-4 py-5" failure={{ message: pageFailure.message, retry: () => onRequestPages(neededPages) }} />
          ) : null}
          {pageCount > 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm text-muted max-sm:px-3" aria-label={`${region.region} match history pagination`}>
              <span>{formatNumber(pageStart + 1)}–{formatNumber(pageStart + visibleRefs.length)} of {formatNumber(refs.length)}</span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="icon" onClick={() => showPage(Math.max(1, currentPage - 1))} disabled={currentPage === 1} aria-label={`Previous ${region.region} match history page`}><ChevronLeft /></Button>
                <span className="min-w-20 text-center font-semibold text-text">Page {currentPage} of {pageCount}</span>
                <Button type="button" variant="outline" size="icon" onClick={() => showPage(Math.min(pageCount, currentPage + 1))} disabled={currentPage === pageCount} aria-label={`Next ${region.region} match history page`}><ChevronRight /></Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

function RegionMatchRow({
  match,
  teamNames,
  movement,
}: {
  match: RegionMatchSeries
  teamNames: Set<string>
  movement?: RegionDailyMovement
}) {
  const { summary } = match
  const teamAIsRegional = teamNames.has(summary.teamA.name)
  const teamBIsRegional = teamNames.has(summary.teamB.name)
  const regionalClash = teamAIsRegional && teamBIsRegional
  const winner = seriesWinner(summary)
  const outcome: 'clash' | 'incomplete' | 'draw' | 'win' | 'loss' = isUnresolvedSeries(summary) ? 'incomplete' : regionalClash ? 'clash' : winner === undefined ? 'draw' : winner === (teamAIsRegional ? 'A' : 'B') ? 'win' : 'loss'
  const outcomeClass = {
    clash: 'bg-line text-muted',
    incomplete: 'bg-line text-muted',
    draw: 'bg-line text-muted',
    win: 'bg-[var(--up-wash)] text-up',
    loss: 'bg-[var(--down-wash)] text-down',
  }[outcome]
  const outcomeLabel = { clash: 'Regional matchup', incomplete: 'Result incomplete', draw: 'Region draw', win: 'Region win', loss: 'Region loss' }[outcome]
  const impactParts = [
    teamAIsRegional && typeof summary.impact.teamA === 'number' ? `${summary.teamA.code} ${formatSigned(summary.impact.teamA)}` : undefined,
    teamBIsRegional && typeof summary.impact.teamB === 'number' ? `${summary.teamB.code} ${formatSigned(summary.impact.teamB)}` : undefined,
  ].filter((part): part is string => Boolean(part))
  const contributors = movement?.context?.contributingTeams ?? []
  const contributingTeam = [summary.teamA.name, summary.teamB.name].find((team) => teamNames.has(team) && contributors.includes(team))
  const contributorImpacts = [
    ...(teamAIsRegional && contributors.includes(summary.teamA.name) ? [summary.impact.teamA] : []),
    ...(teamBIsRegional && contributors.includes(summary.teamB.name) ? [summary.impact.teamB] : []),
  ]
  const directRegionEffect = summary.impact.unit === 'series-applied' && contributorImpacts.length > 0
    && contributorImpacts.every((impact): impact is number => typeof impact === 'number' && Number.isFinite(impact))
    ? contributorImpacts.reduce((total, impact) => total + impact, 0) / contributors.length
    : undefined

  return (
    <article className="grid gap-3 border-t border-line px-4 py-4 first:border-t-0 max-sm:px-3">
      <div className="text-sm text-muted">
        <span className="block">{formatDate(summary.datetimeUtc ?? summary.date)}</span>
        <span className="mt-1 block">{[seriesFormat(summary.bestOf, summary.seriesWinsA, summary.seriesWinsB), formatCountWithUnit(match.games.length, 'game')].filter(Boolean).join(' · ')}</span>
      </div>
      <div className="min-w-0">
        <p className="text-sm text-muted [overflow-wrap:anywhere]">{formatEventName(summary.event)}</p>
        <div className="mt-1.5 grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 text-sm">
          <strong className={cn('[overflow-wrap:anywhere]', teamAIsRegional && 'text-text')}>{summary.teamA.name}</strong>
          <span className="shrink-0 font-bold text-text tabular-nums">{summary.seriesWinsA}–{summary.seriesWinsB}</span>
          <strong className={cn('[overflow-wrap:anywhere]', teamBIsRegional && 'text-text')}>{summary.teamB.name}</strong>
        </div>
      </div>
      <div>
        <span className={cn(
          'inline-flex items-center rounded-full px-2 py-1 text-xs font-bold',
          outcomeClass,
        )}>
          {outcomeLabel}
        </span>
        <p className="mt-1.5 text-sm text-muted tabular-nums">
          {impactParts.length > 0 ? `Team Power ${impactParts.join(' · ')}` : '—'}
        </p>
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 border-t border-line pt-3">
        <ArrowRight className="size-4 text-muted" aria-hidden="true" />
        <div>
          <span className="block text-xs text-muted">Series</span>
          <strong className={cn('block text-sm tabular-nums', typeof directRegionEffect === 'number' && directRegionEffect > 0 ? 'text-up' : typeof directRegionEffect === 'number' && directRegionEffect < 0 ? 'text-down' : 'text-text')}>
            {typeof directRegionEffect === 'number'
              ? directRegionEffect === 0 ? 'No change' : `≈ ${formatSignedDecimal(directRegionEffect)} pts`
              : contributingTeam ? 'Unavailable' : 'Not top three'}
          </strong>
          <small className="mt-0.5 block text-xs text-muted">
            {movement
              ? `Day total ${formatSignedDecimal(movement.delta)} → ${formatRating(movement.score)}${contributingTeam ? ` · ${contributingTeam}` : ''}`
              : '—'}
          </small>
        </div>
      </div>
    </article>
  )
}

type RegionDailyMovement = {
  score: number
  delta: number
  context?: PublicRegionHistorySeries['points'][number][3]
}

function regionMovementsByDate(series?: PublicRegionHistorySeries) {
  const movements = new Map<string, RegionDailyMovement>()
  const points = [...(series?.points ?? [])].sort((left, right) => left[0].localeCompare(right[0]))
  points.forEach((point, index) => {
    const previous = points[index - 1]
    movements.set(point[0], {
      score: point[1],
      delta: previous ? Number((point[1] - previous[1]).toFixed(1)) : 0,
      context: point[3],
    })
  })
  return movements
}

function regionMatchSeries(matches: PublicMatchHistoryEntry[], teamNames: Set<string>): RegionMatchSeries[] {
  const groups = new Map<string, PublicMatchHistoryEntry[]>()
  for (const match of matches) {
    if (!teamNames.has(match.teamA.name) && !teamNames.has(match.teamB.name)) continue
    groups.set(match.seriesId, [...(groups.get(match.seriesId) ?? []), match])
  }
  return [...groups.entries()]
    .map(([id, games]) => {
      const sortedGames = games.toSorted((left, right) => left.gameNumber - right.gameNumber || left.id.localeCompare(right.id))
      const summary = sortedGames.findLast((game) => game.impact.unit === 'series-applied') ?? sortedGames.at(-1)
      if (!summary) throw new Error(`Cannot display empty regional match series ${id}`)
      return { id, games: sortedGames, summary }
    })
    .sort((left, right) => (right.summary.datetimeUtc ?? right.summary.date).localeCompare(left.summary.datetimeUtc ?? left.summary.date) || right.id.localeCompare(left.id))
}

function flagshipTeamsForRegion(region: RegionStrength, standings: RegionStanding[]): RegionTeam[] {
  const ranked = new Set(region.topTeams.map((team) => team.team))
  return standings
    .filter((team) => isRegionPowerTeam(region, team))
    .slice()
    .sort((left, right) => right.rating - left.rating)
    .map((team) => ({
      team: team.team,
      code: team.code,
      rating: team.rating,
      rank: team.rank,
      ranked: ranked.has(team.team),
    }))
}

function DetailStat({ label, value, description }: { label: string; value: string; description?: string }) {
  return (
    <div className="grid min-w-0 content-start gap-1">
      <dt className="text-xs font-semibold text-muted">{label}</dt>
      <dd className="text-lg font-bold text-text tabular-nums [overflow-wrap:anywhere]">{value}</dd>
      {description ? <dd className="text-xs leading-snug text-muted">{description}</dd> : null}
    </div>
  )
}

function formatTier(value?: string) {
  if (!value) return 'Unknown tier'
  return value
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ')
}

function formatCountWithUnit(value: number | undefined, singular: string) {
  const unit = value === 1 ? singular : `${singular}s`
  return `${formatNumber(value)} ${unit}`
}
