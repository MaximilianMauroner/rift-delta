import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type ReactNode } from 'react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { TeamMark } from '../../components/TeamMark'
import { cn } from '../../shared/utils'
import { hasUnresolvedResult, type TournamentSeries } from '../../domains/tournaments/read'
import {
  seriesWinner, teamKey, tournamentSections,
  type BracketMatch, type EliminationSection, type GroupSection, type Standing, type SwissSection, type TournamentSection,
} from '../../domains/tournaments/read'
import { PHONE_QUERY } from '../../shared/breakpoints'

/** Bracket geometry in rem, so cards and connectors scale with the root font size together. */
const CARD_W = 13.25
/** The widest a card grows when a short bracket has room to fill its frame. */
const CARD_W_MAX = 22
/** Meta row (1.25) + two team rows (2.25 each) + bottom padding (0.25). */
const CARD_H = 6
/** Team rows in a roomy card (2.75 each), for a short bracket in a wide frame. */
const CARD_H_ROOMY = 7
const COL_GAP = 2.75
const ROW_GAP = 0.75
const HEADER_H = 2
const LANE_LABEL_H = 1.875
const FADE_W = 2.5
/** Cards off the traced path. Any fainter and their muted text drops under 4.5:1. */
const DIMMED = 'opacity-70'
/** Frame padding and the border the cards sit inside. */
const FRAME_INSET = 0.75
type Geometry = { cardW: number; cardH: number; columnW: number; roomy: boolean }
const BASE_GEOMETRY: Geometry = { cardW: CARD_W, cardH: CARD_H, columnW: CARD_W + COL_GAP, roomy: false }

/**
 * A bracket that fits its frame widens its cards to fill it (up to CARD_W_MAX),
 * and a few-round bracket gets taller team rows, so a three-series final does
 * not sit in a thin strip with the rest of the page empty.
 */
function fitGeometry(columns: number, availableRem: number | undefined): Geometry {
  if (!availableRem || columns < 1) return BASE_GEOMETRY
  const fill = (availableRem - FRAME_INSET - (columns - 1) * COL_GAP) / columns
  if (fill <= CARD_W) return BASE_GEOMETRY
  const cardW = Math.min(CARD_W_MAX, fill)
  const roomy = cardW >= CARD_W * 1.25
  return { cardW, cardH: roomy ? CARD_H_ROOMY : CARD_H, columnW: cardW + COL_GAP, roomy }
}

/** Takes the element itself (from a callback ref), so it measures whenever the frame mounts, even after a stacked phone layout. */
function useWidthRem(element: HTMLElement | null) {
  const [width, setWidth] = useState<number>()
  useLayoutEffect(() => {
    if (!element) return
    const measure = () => setWidth(element.clientWidth / parseFloat(getComputedStyle(document.documentElement).fontSize))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return width
}
const rem = (value: number) => `${value}rem`

type Trace = { active: string | null; pinned: string | null; hover: (team: string | null) => void; toggle: (team: string) => void }

/** Brackets, Swiss pools and group tables inferred from the event's schedule. Key it by event so a trace does not carry over. */
export function TournamentBracket({ series, timezone }: { series: TournamentSeries[]; timezone: string }) {
  const sections = useMemo(() => tournamentSections(series), [series])
  const [pinned, setPinned] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  useEffect(() => {
    if (!pinned) return
    // Also drop the focus trace, or a still-focused team keeps the bracket dimmed.
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setPinned(null); setHovered(null) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pinned])
  const trace: Trace = {
    active: hovered ?? pinned, pinned,
    hover: setHovered,
    toggle: (team) => setPinned((current) => current === team ? null : team),
  }
  const status = useRef<HTMLDivElement>(null)
  const names = useMemo(() => new Map(series.flatMap((entry) => entry.teams.map((team) => [teamKey(team), team.name] as const))), [series])

  return <div className="grid min-w-0 gap-4">
    {sections.map((section, index) => <section key={index} className="grid min-w-0 gap-2" aria-label={sectionTitle(section, sections)}>
      {sections.length > 1 ? <h3 className="group-title">{sectionTitle(section, sections)}</h3> : null}
      {section.kind === 'elimination' ? <EliminationView section={section} trace={trace} timezone={timezone} />
        : section.kind === 'swiss' ? <SwissView section={section} trace={trace} timezone={timezone} />
          : <GroupsView section={section} trace={trace} names={names} />}
    </section>)}
    <div ref={status} tabIndex={-1} className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted" aria-live="polite">
      {pinned
        ? <><span>Tracing <strong className="text-text">{displayName(names.get(pinned) ?? pinned)}</strong></span>
          <Button variant="outline" size="xs" onClick={() => {
            // Clear goes away with the trace. Focusing the team instead would start tracing it again.
            status.current?.focus()
            setPinned(null)
          }}>Clear</Button></>
        : <span>Bracket inferred from schedule results. Select a team to trace its path.</span>}
    </div>
  </div>
}

function sectionTitle(section: TournamentSection, all: TournamentSection[]) {
  if (section.kind === 'swiss') return 'Swiss stage'
  if (section.kind === 'groups') return 'Group stage'
  return section.hasLower ? 'Double-elimination bracket' : all.length > 1 ? 'Knockout bracket' : 'Bracket'
}

type Placed = { match: BracketMatch; x: number; y: number }

/** Each series sits level with the series that feed it, so connectors stay short and straight. */
function layoutElimination(section: EliminationSection, geometry: Geometry = BASE_GEOMETRY) {
  const { cardH: CARD_H, columnW: COLUMN_W } = geometry
  const placed = new Map<string, Placed>()
  const place = (side: 'upper' | 'lower', top: number) => {
    let bottom = top
    section.columns.forEach((_, column) => {
      let cursor = top
      for (const match of section.matches.filter((entry) => entry.side === side && entry.column === column)) {
        const centers = match.feeders.map((id) => placed.get(id)).filter((entry): entry is Placed => Boolean(entry)).map((entry) => entry.y + CARD_H / 2)
        const wanted = centers.length ? centers.reduce((sum, value) => sum + value, 0) / centers.length - CARD_H / 2 : cursor
        const y = Math.max(cursor, wanted)
        placed.set(match.series.id, { match, x: column * COLUMN_W, y })
        cursor = y + CARD_H + ROW_GAP
        bottom = Math.max(bottom, y + CARD_H)
      }
    })
    return bottom
  }
  const upperBottom = place('upper', HEADER_H)
  const lowerTop = upperBottom + LANE_LABEL_H + ROW_GAP
  const lowerBottom = section.hasLower ? place('lower', lowerTop) : upperBottom
  for (const match of section.matches.filter((entry) => entry.side === 'final')) {
    const centers = match.feeders.map((id) => placed.get(id)).filter((entry): entry is Placed => Boolean(entry)).map((entry) => entry.y + CARD_H / 2)
    const y = centers.length ? centers.reduce((sum, value) => sum + value, 0) / centers.length - CARD_H / 2 : HEADER_H
    placed.set(match.series.id, { match, x: match.column * COLUMN_W, y })
  }
  // Third place sits under everything else in its column.
  const third = section.matches.filter((entry) => entry.side === 'third')
  const thirdTop = Math.max(lowerBottom, ...[...placed.values()].map((entry) => entry.y + CARD_H)) + LANE_LABEL_H + ROW_GAP
  third.forEach((match, index) => placed.set(match.series.id, { match, x: match.column * COLUMN_W, y: thirdTop + index * (CARD_H + ROW_GAP) }))
  // Only a real final crowns a winner; a lone series in a partial bracket may be a quarterfinal.
  const lastColumn = section.matches.filter((entry) => entry.column === section.columns.length - 1 && entry.side !== 'third')
  const isFinal = section.hasLower ? lastColumn[0]?.side === 'final' : /\bfinals?\b/i.test(section.columns.at(-1) ?? '')
  const decider = lastColumn.length === 1 && isFinal ? placed.get(lastColumn[0]!.series.id) ?? null : null
  const winner = decider ? seriesWinner(decider.match.series) : null
  return {
    placed: [...placed.values()],
    lowerTop: section.hasLower ? lowerTop : null,
    thirdLabel: third[0] ? { x: third[0].column * COLUMN_W, top: thirdTop } : null,
    champion: decider && winner !== null ? { from: decider, team: decider.match.series.teams[winner]! } : null,
    width: (section.columns.length + (decider && winner !== null ? 1 : 0)) * COLUMN_W - COL_GAP,
    height: Math.max(lowerBottom, ...[...placed.values()].map((entry) => entry.y + CARD_H)) + 0.25,
  }
}


function subscribeToWidth(notify: () => void) {
  const media = window.matchMedia(PHONE_QUERY)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

function useStackedRounds() {
  return useSyncExternalStore(subscribeToWidth, () => window.matchMedia(PHONE_QUERY).matches, () => false)
}

function EliminationView({ section, trace, timezone }: { section: EliminationSection; trace: Trace; timezone: string }) {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null)
  const available = useWidthRem(frame)
  const base = useMemo(() => layoutElimination(section), [section])
  const geometry = fitGeometry(section.columns.length + (base.champion ? 1 : 0), available)
  const layout = useMemo(() => geometry === BASE_GEOMETRY ? base : layoutElimination(section, geometry), [base, geometry, section])
  const { cardW, cardH, columnW } = geometry
  const byId = new Map(layout.placed.map((entry) => [entry.match.series.id, entry]))
  const focusColumn = currentColumn(section.columns.map((_, column) => section.matches.filter((match) => match.column === column).map((match) => match.series)))
  const stacked = useStackedRounds()
  if (stacked) return <div className="grid min-w-0 gap-4">
    {section.columns.map((title, column) => {
      const matches = section.matches.filter(match => match.column === column)
      return <section key={column} className="grid min-w-0 gap-2">
        <ColumnHeader title={title} current={column === focusColumn} series={matches.map(match => match.series)} timezone={timezone} />
        {matches.map(({ series, side }) => <div key={series.id} className="grid min-w-0 gap-1">
          {side === 'third' || side === 'lower' ? <span className="text-xs text-muted">{side === 'third' ? 'Third place' : 'Lower bracket'}</span> : null}
          <SeriesCard series={series} trace={trace} timezone={timezone} />
        </div>)}
      </section>
    })}
    {layout.champion && <ChampionCard team={layout.champion.team} trace={trace} />}
  </div>
  return <div ref={setFrame} className="min-w-0"><BracketScroller columns={layout.champion ? [...section.columns, 'Winner'] : section.columns}
    focusColumn={focusColumn} columnWidth={columnW}>
    <div className="relative" style={{ width: rem(layout.width), height: rem(layout.height) }}>
      {section.columns.map((title, column) => <ColumnHeader key={title} x={column * columnW} width={cardW} title={title} current={column === focusColumn}
        series={section.matches.filter((match) => match.column === column).map((match) => match.series)} timezone={timezone} />)}
      {layout.champion ? <ColumnHeader x={section.columns.length * columnW} width={cardW} title="Winner" series={[]} timezone={timezone} /> : null}
      {layout.lowerTop !== null ? <p className="absolute left-0 text-xs font-semibold text-muted" style={{ top: rem(layout.lowerTop - LANE_LABEL_H + 0.375) }}>Lower bracket</p> : null}
      {layout.thirdLabel ? <p className="absolute text-xs font-semibold text-muted" style={{ left: rem(layout.thirdLabel.x), top: rem(layout.thirdLabel.top - LANE_LABEL_H + 0.375) }}>Third place</p> : null}
      <svg className="pointer-events-none absolute inset-0 overflow-visible" style={{ width: rem(layout.width), height: rem(layout.height) }}
        viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
        {layout.placed.flatMap((target) => target.match.feeders.map((id) => {
          const from = byId.get(id)
          if (!from) return null
          const lit = trace.active !== null && winnerKey(from.match.series) === trace.active && target.match.series.teams.some((team) => teamKey(team) === trace.active)
          return <Connector key={`${id}>${target.match.series.id}`} from={from} toX={target.x} toY={target.y + cardH / 2} lit={lit} geometry={geometry} />
        }))}
        {layout.champion ? <Connector from={layout.champion.from} toX={section.columns.length * columnW} toY={layout.champion.from.y + cardH / 2}
          lit={trace.active !== null && teamKey(layout.champion.team) === trace.active} geometry={geometry} /> : null}
      </svg>
      {layout.placed.map(({ match, x, y }) => <div key={match.series.id} className="absolute" style={{ left: rem(x), top: rem(y), width: rem(cardW) }}>
        <SeriesCard series={match.series} trace={trace} timezone={timezone} height={cardH} roomy={geometry.roomy} />
      </div>)}
      {layout.champion ? <ChampionCard team={layout.champion.team} trace={trace}
        x={section.columns.length * columnW} y={layout.champion.from.y + cardH / 2} width={cardW} /> : null}
    </div>
  </BracketScroller></div>
}

function Connector({ from, toX, toY, lit, geometry }: { from: Placed; toX: number; toY: number; lit: boolean; geometry: Geometry }) {
  const x1 = from.x + geometry.cardW
  const y1 = from.y + geometry.cardH / 2
  const xm = toX - COL_GAP / 2
  return <path d={`M ${x1} ${y1} H ${xm} V ${toY} H ${toX}`} fill="none" strokeWidth={lit ? 2 : 1} vectorEffect="non-scaling-stroke"
    className={cn('motion-safe:transition-[stroke]', lit ? 'stroke-focus' : 'stroke-field-line')} />
}

function ChampionCard({ team, trace, x, y, width = CARD_W }: { team: TournamentSeries['teams'][number]; trace: Trace; x?: number; y?: number; width?: number }) {
  const key = teamKey(team)
  const dimmed = trace.active !== null && key !== trace.active
  return <div className={cn('flex items-center gap-3 rounded-lg border border-[var(--lit-edge)] bg-[var(--lit-plate)] px-3 py-3 motion-safe:transition-opacity', dimmed && DIMMED)}
    style={x === undefined || y === undefined ? undefined : { position: 'absolute', left: rem(x), top: rem(y - 1.5), width: rem(width) }}>
    {team.name ? <TeamMark team={team.name} className="size-7" /> : null}
    <div className="grid min-w-0">
      <span className="text-xs font-semibold text-text">Event winner</span>
      <span className="line-clamp-2 break-words text-sm leading-4 font-semibold text-text">{displayName(team.name)}</span>
    </div>
  </div>
}

function ColumnHeader({ x, width = CARD_W, title, series, timezone, current = false }: { x?: number; width?: number; title: string; series: TournamentSeries[]; timezone: string; current?: boolean }) {
  return <div className={cn('flex items-baseline justify-between gap-2 border-b pb-1.5', current ? 'border-text' : 'border-line')} style={x === undefined ? undefined : { position: 'absolute', top: 0, left: rem(x), width: rem(width) }}
    aria-current={current ? 'step' : undefined}>
    <span className={cn('truncate text-xs font-semibold', current ? 'text-text' : 'text-muted')}>{title}{current ? <span className="sr-only"> (current round)</span> : null}</span>
    <span className="shrink-0 text-xs text-muted tabular-nums">{dateRange(series, timezone)}</span>
  </div>
}

/** Scrolls sideways inside its own frame, which is positioned so hidden labels scroll with it and cannot widen the page. Opens with the current round and the one after it in view, and as much history as fits. */
function BracketScroller({ columns, focusColumn, columnWidth, children }: {
  columns: string[]; focusColumn: number; columnWidth: number; children: ReactNode
}) {
  const id = useId()
  const ref = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ start: false, end: false })
  const focusX = focusColumn * columnWidth
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    if (element.scrollWidth > element.clientWidth) {
      const px = parseFloat(getComputedStyle(document.documentElement).fontSize)
      element.scrollLeft = Math.max(0, Math.min(focusX * px, (focusX + 2 * columnWidth) * px - element.clientWidth) - FADE_W * px)
    }
    const measure = () => setMore({ start: element.scrollLeft > 1, end: element.scrollLeft + element.clientWidth < element.scrollWidth - 1 })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    element.addEventListener('scroll', measure, { passive: true })
    return () => { observer.disconnect(); element.removeEventListener('scroll', measure) }
  }, [columnWidth, focusX])
  /** Browsers leave a focused team where it is when part of it shows. A click must not move the bracket. */
  function showFocused({ target }: FocusEvent<HTMLElement>) {
    const element = ref.current
    if (!element || target === element || !target.matches(':focus-visible')) return
    const fade = FADE_W * parseFloat(getComputedStyle(document.documentElement).fontSize)
    const frame = element.getBoundingClientRect()
    const item = target.getBoundingClientRect()
    const before = item.left - frame.left - fade
    const after = item.right - frame.right + fade
    if (before < 0) element.scrollLeft += before
    else if (after > 0) element.scrollLeft += Math.min(after, before)
  }
  return <div className="grid min-w-0 gap-1.5">
    {more.start || more.end ? <div role="group" aria-label="Jump to a bracket round" className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p id={`${id}-hint`} className="text-xs text-muted">Scroll sideways or jump to a round.</p>
      <div className="flex min-w-0 flex-wrap gap-1">
        {columns.map((title, column) => <Button key={column} variant="outline" size="sm" aria-controls={id}
          className="h-auto min-h-control max-w-full py-1 whitespace-normal"
          onClick={() => {
            const px = parseFloat(getComputedStyle(document.documentElement).fontSize)
            ref.current?.scrollTo({ left: Math.max(0, column * columnWidth - FADE_W) * px })
          }}>{title}</Button>)}
      </div>
    </div> : null}
    <div ref={ref} id={id} tabIndex={0} role="region" aria-label="Bracket, scrolls sideways" onFocus={showFocused}
      aria-describedby={more.start || more.end ? `${id}-hint` : undefined} data-more-start={more.start} data-more-end={more.end}
      className="bracket-frame relative min-w-0 overflow-x-auto overscroll-x-contain border-y border-line px-1 pt-1 pb-3 outline-none focus-visible:ring-1 focus-visible:ring-focus">
      {children}
    </div>
  </div>
}

function SeriesCard({ series, trace, timezone, compact = false, height = CARD_H, roomy = false }: { series: TournamentSeries; trace: Trace; timezone: string; compact?: boolean; height?: number; roomy?: boolean }) {
  const winner = seriesWinner(series)
  const live = series.status === 'live'
  const traced = trace.active !== null && series.teams.some((team) => teamKey(team) === trace.active)
  const dimmed = trace.active !== null && !traced
  const teams = series.teams.length ? series.teams : [undefined, undefined]
  const unresolved = hasUnresolvedResult(series)
  const status = <span className={cn('flex min-w-0 items-center gap-1.5 truncate', unresolved && 'text-text')}>{live ? <Badge variant="emphasis" className="h-4 px-1.5 py-0 leading-none">Live</Badge> : null}{statusText(series, timezone)}</span>
  // Compact Swiss cards skip dates to stay dense, but still say when a series is live, postponed, cancelled or missing its result.
  const flagged = live || unresolved || series.status === 'postponed' || series.status === 'cancelled'
  return <article aria-label={seriesLabel(series)} data-first-answer="tournaments"
    className={cn('grid overflow-hidden rounded-lg border bg-surface motion-safe:transition-[opacity,border-color]',
      live ? 'border-[var(--live)]' : 'border-line',
      traced && 'border-focus', dimmed && DIMMED, compact ? 'py-1' : 'pb-1')}
    style={compact ? undefined : { height: rem(height) }}>
    {!compact ? <div className="flex h-5 items-center justify-between gap-2 px-3 pt-0.5 text-xs text-muted tabular-nums">
      {status}
      {series.bestOf ? <span className="shrink-0">Bo{series.bestOf}</span> : null}
    </div> : flagged ? <div className="flex h-5 items-center px-3 text-xs text-muted">{status}</div> : null}
    {teams.slice(0, 2).map((team, index) => <TeamLine key={index} team={team} won={winner === null ? null : winner === index} trace={trace} roomy={roomy} />)}
  </article>
}

function TeamLine({ team, won, trace, roomy = false }: { team: TournamentSeries['teams'][number] | undefined; won: boolean | null; trace: Trace; roomy?: boolean }) {
  const key = teamKey(team)
  const score = team?.gameWins
  const body = <>
    {team?.name ? <TeamMark team={team.name} className="size-5 rounded-xs text-xs" imageClassName="p-0.5" fallback="initial" />
      : <span className="size-5 shrink-0 rounded-xs border border-dashed border-line" aria-hidden="true" />}
    <span className={cn('min-w-0 flex-1 line-clamp-2 break-words text-left leading-4', !team?.name && 'text-muted', won === true && 'font-semibold text-text', won === false && 'text-muted')}>
      {displayName(team?.name ?? null)}
    </span>
    <span className={cn('w-4 shrink-0 text-right text-xs tabular-nums', won === true ? 'font-bold text-up' : 'text-muted')}>{score ?? ''}</span>
  </>
  const row = cn('flex min-w-0 items-center gap-2 px-3', roomy ? 'h-11 text-base' : 'h-9 text-sm')
  if (!key) return <div className={row}>{body}</div>
  return <button type="button" data-slot="bracket-team" className={cn(row, 'w-full rounded-md outline-none hover:bg-raised focus-visible:bg-raised focus-visible:ring-1 focus-visible:ring-focus',
    trace.pinned === key && 'bg-[var(--focus-wash)]')}
    aria-pressed={trace.pinned === key}
    onMouseEnter={() => trace.hover(key)} onMouseLeave={() => trace.hover(null)}
    onFocus={() => trace.hover(key)} onBlur={() => trace.hover(null)}
    onClick={() => trace.toggle(key)}>{body}</button>
}

function SwissView({ section, trace, timezone }: { section: SwissSection; trace: Trace; timezone: string }) {
  const advanced = section.standings.filter((standing) => standing.status === 'advanced')
  const eliminated = section.standings.filter((standing) => standing.status === 'eliminated')
  const focusColumn = currentColumn(section.rounds.map((round) => round.series))
  const columns = section.rounds.map((round) => round.title)
  if (advanced.length || eliminated.length) columns.push('Outcome')
  const stacked = useStackedRounds()
  const content = <>
    <div className={stacked ? 'grid min-w-0 gap-4' : 'flex items-start gap-4'}>
      {section.rounds.map((round, index) => <div key={round.title} className="grid shrink-0 content-start gap-3" style={stacked ? undefined : { width: rem(CARD_W) }}>
          <div className={cn('flex items-baseline justify-between gap-2 border-b pb-1.5', index === focusColumn ? 'border-text' : 'border-line')} aria-current={index === focusColumn ? 'step' : undefined}>
            <span className={cn('truncate text-xs font-semibold', index === focusColumn ? 'text-text' : 'text-muted')}>{round.title}{index === focusColumn ? <span className="sr-only"> (current round)</span> : null}</span>
            <span className="shrink-0 text-xs text-muted tabular-nums">{dateRange(round.series, timezone)}</span>
          </div>
          {round.pools.some((pool) => pool.pending) ? <p className="px-1 text-xs text-muted">{index === 0 ? 'Waiting for the opening draw' : `Drawn after ${section.rounds[index - 1]!.title}`}</p> : null}
          {round.pools.map((pool) => <div key={pool.label} className="grid gap-1.5 rounded-lg border border-line bg-raised/40 p-1.5">
            <p className="flex items-baseline justify-between px-1 text-xs"><span className="font-semibold tabular-nums text-text">{pool.label}</span>
              <span className="text-xs text-muted">{poolNote(pool.label, section.winsToAdvance)}</span></p>
            {pool.series.map((entry) => <SeriesCard key={entry.id} series={entry} trace={trace} timezone={timezone} compact />)}
            {Array.from({ length: pool.pending }, (_, slot) => <div key={slot} className="grid h-7 place-items-center rounded-md border border-dashed border-line text-xs text-muted">TBD vs TBD</div>)}
          </div>)}
          {round.unpaired.length ? <div className="grid gap-1.5">
            <p className="px-1 text-xs text-muted">Pairings not published</p>
            {round.unpaired.map((entry) => <SeriesCard key={entry.id} series={entry} trace={trace} timezone={timezone} />)}
          </div> : null}
        </div>)}
      {advanced.length || eliminated.length ? <div className="grid shrink-0 content-start gap-3" style={stacked ? undefined : { width: rem(CARD_W) }}>
        <div className="border-b border-line pb-1.5 text-xs font-semibold text-text">Outcome</div>
        <StandingList title="Advanced" standings={advanced} trace={trace} />
        <StandingList title="Eliminated" standings={eliminated} trace={trace} />
      </div> : null}
    </div>
    {!section.standings.length ? <p className="mt-3 text-xs text-muted">Awaiting the opening draw.</p> : null}
  </>
  return stacked ? content : <BracketScroller columns={columns} focusColumn={focusColumn} columnWidth={CARD_W + 1}>{content}</BracketScroller>
}

function poolNote(label: string, winsToAdvance: number | null) {
  if (winsToAdvance === null) return ''
  const [wins, losses] = label.split('–').map(Number)
  if (wins === winsToAdvance - 1 && losses === winsToAdvance - 1) return 'Decider'
  if (wins === winsToAdvance - 1) return 'Win to advance'
  if (losses === winsToAdvance - 1) return 'Lose and out'
  return ''
}

function StandingList({ title, standings, trace }: { title: string; standings: Standing[]; trace: Trace }) {
  if (!standings.length) return null
  return <div className="grid gap-0.5 border border-line bg-surface py-1">
    <p className="px-3 pb-0.5 text-xs font-semibold text-muted">{title}</p>
    {standings.map((standing) => <StandingRow key={standing.team} standing={standing} trace={trace} />)}
  </div>
}

function StandingRow({ standing, trace, name }: { standing: Standing; trace: Trace; name?: string | null }) {
  const label = name ?? standing.team
  const dimmed = trace.active !== null && trace.active !== standing.team
  return <button type="button" data-slot="bracket-team" aria-pressed={trace.pinned === standing.team}
    className={cn('flex h-9 w-full min-w-0 items-center gap-2 px-3 text-sm outline-none hover:bg-raised focus-visible:bg-raised focus-visible:ring-1 focus-visible:ring-focus motion-safe:transition-opacity',
      trace.pinned === standing.team && 'bg-[var(--focus-wash)]', dimmed && DIMMED)}
    onMouseEnter={() => trace.hover(standing.team)} onMouseLeave={() => trace.hover(null)}
    onFocus={() => trace.hover(standing.team)} onBlur={() => trace.hover(null)}
    onClick={() => trace.toggle(standing.team)}>
    <TeamMark team={label} className="size-5 rounded-xs text-xs" imageClassName="p-0.5" fallback="initial" />
    <span className="min-w-0 flex-1 line-clamp-2 break-words text-left leading-4">{displayName(label)}</span>
    <span className="shrink-0 text-xs text-muted tabular-nums">{standing.wins}–{standing.losses}</span>
  </button>
}

function GroupsView({ section, trace, names }: { section: GroupSection; trace: Trace; names: Map<string | null, string | null> }) {
  return <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
    {section.groups.map((group, index) => <div key={index} className="grid content-start gap-0.5 border border-line bg-surface py-1.5">
      <p className="flex items-baseline justify-between px-3 pb-1 text-xs"><span className="font-semibold text-text">{group.label ?? (section.groups.length > 1 ? `Group ${index + 1}` : 'Standings')}</span>
        <span className="text-xs text-muted">{group.series.length} series</span></p>
      {group.standings.length ? group.standings.map((standing) => <StandingRow key={standing.team} standing={standing} trace={trace} name={names.get(standing.team)} />)
        : <p className="px-3 text-xs text-muted">Teams to be decided.</p>}
    </div>)}
  </div>
}

/** The first round still in play, or the last round once everything is decided. */
function currentColumn(columns: TournamentSeries[][]) {
  const open = columns.findIndex((entries) => entries.some((entry) => entry.status === 'live' || entry.status === 'upcoming' || entry.status === 'postponed'))
  return open === -1 ? Math.max(0, columns.length - 1) : open
}

function statusText(series: TournamentSeries, timezone: string) {
  if (series.status === 'live') return ''
  if (series.status === 'cancelled') return 'Cancelled'
  if (series.status === 'postponed') return 'Postponed'
  const unresolved = hasUnresolvedResult(series)
  if (!series.startTime) return unresolved ? 'Result missing' : 'Time not supplied'
  const options: Intl.DateTimeFormatOptions = series.status === 'completed' || unresolved
    ? { month: 'short', day: 'numeric', timeZone: timezone }
    : { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: timezone }
  const date = new Intl.DateTimeFormat('en-US', options).format(new Date(series.startTime))
  return unresolved ? `${date}, result missing` : date
}

function dateRange(series: TournamentSeries[], timezone: string) {
  const times = series.map((entry) => entry.startTime).filter((value): value is string => Boolean(value)).sort()
  if (!times.length) return ''
  const format = (value: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: timezone }).format(new Date(value))
  const [first, last] = [format(times[0]!), format(times.at(-1)!)]
  return first === last ? first : `${first} to ${last}`
}

function seriesLabel(series: TournamentSeries) {
  const [first, second] = series.teams
  const side = (team: typeof first) => `${team?.name ?? 'TBD'}${team?.gameWins != null ? ` ${team.gameWins}` : ''}`
  const state = series.status === 'completed' ? 'final' : hasUnresolvedResult(series) ? 'result missing' : series.status
  return `${series.stage ?? 'Series'}: ${side(first)}, ${side(second)}, ${state}`
}

function winnerKey(series: TournamentSeries) {
  const winner = seriesWinner(series)
  return winner === null ? null : teamKey(series.teams[winner])
}

/** Leaguepedia disambiguates reused names in brackets, as in "LYON (2024 American Team)". */
function displayName(name: string | null) {
  return name ? name.replace(/\s+\([^)]*\)$/, '') : 'TBD'
}
