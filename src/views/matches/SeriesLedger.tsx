import { Fragment, type MouseEvent } from 'react'
import { ChevronDown, Info } from 'lucide-react'
import type { PublicMatchHistoryEntry, PublicMatchHistoryTeam } from '../../domains/rankings/types'
import { formatDate, formatDecimal, formatRatio } from '../../shared/display'
import { matchEventLabel } from '../../domains/rankings/read'
import { impactReportUrl } from '../../browser/rankings/impactReport'
import { cn } from '../../shared/utils'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { RegionBadge } from '../../components/ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import { TeamMark } from '../../components/TeamMark'
import { ChampionPicks } from './ChampionPicks'
import { ProDraftGradePanel } from './ProDraftGradePanel'
import { patchLabel } from '../../shared/patch'
import { deltaBarWidth, seriesRatingChange, seriesWinner, isUnresolvedSeries, type SeriesRatingChange, type SeriesSide } from './seriesOutcome'

export type MatchSeries = {
  id: string
  games: PublicMatchHistoryEntry[]
  summary: PublicMatchHistoryEntry
}

type SeriesListProps = {
  series: MatchSeries[]
  expanded: ReadonlySet<string>
  onToggle: (id: string) => void
  publication: string
}

type TeamResult = 'won' | 'lost' | 'level'

const DELTA_BAR_WIDTH = 36
const MISSING_NOTE = 'Power changes for this series do not reconcile.'

function byDay(series: MatchSeries[]) {
  const groups = new Map<string, MatchSeries[]>()
  for (const entry of series) {
    const { date, datetimeUtc } = entry.summary
    const day = formatDate(datetimeUtc ?? date)
    groups.set(day, [...(groups.get(day) ?? []), entry])
  }
  return groups
}

export function SeriesTable({ series, expanded, onToggle, publication }: SeriesListProps) {
  return (
    <Table className="matches-table table-fixed">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="matches-date-column">Date</TableHead>
          <TableHead className="matches-event-column">Event</TableHead>
          <TableHead className="text-center">Result</TableHead>
          <TableHead className="matches-impact-column">Power change</TableHead>
          <TableHead className="matches-expand-column"><span className="sr-only">Games</span></TableHead>
        </TableRow>
      </TableHeader>
      {Array.from(byDay(series), ([date, entries]) => <TableBody key={date}>
        {entries.map((entry, index) => (
          <SeriesTableRows
            day={index === 0 ? date : undefined}
            series={entry}
            expanded={expanded.has(entry.id)}
            onToggle={() => onToggle(entry.id)}
            publication={publication}
            key={entry.id}
          />
        ))}
      </TableBody>)}
    </Table>
  )
}

function SeriesTableRows({ day, series, expanded, onToggle, publication }: { day?: string; series: MatchSeries; expanded: boolean; onToggle: () => void; publication: string }) {
  const match = series.summary
  const winner = seriesWinner(match)
  const change = seriesRatingChange(match)
  return (
    <Fragment>
      <TableRow league={match.league} data-first-answer="matches" className="matches-series-row cursor-pointer" onClick={onToggle}>
        <TableCell className="whitespace-normal">
          <div className="matches-date">
            <time className={day ? undefined : 'sr-only'} dateTime={match.datetimeUtc ?? match.date}>{day ?? formatDate(match.datetimeUtc ?? match.date)}</time>
            <RegionBadge region={match.league} size="sm" />
          </div>
        </TableCell>
        <TableCell className="whitespace-normal">
          <EventLine match={match} />
          <span className="mt-1 block text-xs text-muted">{seriesContext(series)}</span>
        </TableCell>
        <TableCell>
          <div className="matches-result grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
            <TeamName team={match.teamA} result={teamResult(winner, 'A')} align="end" mark />
            <Score a={match.seriesWinsA} b={match.seriesWinsB} />
            <TeamName team={match.teamB} result={teamResult(winner, 'B')} align="start" mark />
          </div>
          {change.kind === 'applied' && change.upset ? <div className="mt-1 text-center"><UpsetTag change={change} match={match} /></div> : null}
          <UnresolvedTag match={match} className="mx-auto mt-1 flex w-fit" />
        </TableCell>
        <TableCell className="whitespace-normal">
          {change.kind === 'applied' ? (
            <div className="grid gap-1">
              <div className="grid grid-cols-[3rem_auto] items-center justify-start gap-x-2 gap-y-0.5">
                <span className="truncate text-xs text-muted" aria-label={match.teamA.name}>{match.teamA.code}</span>
                <RatingDelta delta={change.teamA} />
                <span className="truncate text-xs text-muted" aria-label={match.teamB.name}>{match.teamB.code}</span>
                <RatingDelta delta={change.teamB} />
              </div>
              <ChanceLine change={change} match={match} />
            </div>
          ) : <RatingChangeNote change={change} match={match} publication={publication} />}
        </TableCell>
        <TableCell className="pr-3 text-right">
          <ExpandButton expanded={expanded} onToggle={onToggle} match={match} />
        </TableCell>
      </TableRow>
      {expanded ? series.games.map((game) => <GameTableRow game={game} series={series} key={game.id} />) : null}
    </Fragment>
  )
}

function GameTableRow({ game, series }: { game: PublicMatchHistoryEntry; series: MatchSeries }) {
  const gameWinner: SeriesSide = game.winnerId === game.teamA.id ? 'A' : 'B'
  return (
    <TableRow className="border-dotted border-line bg-[color-mix(in_srgb,var(--raised)_62%,transparent)] hover:bg-raised">
      <TableCell className="text-xs text-muted">
        Game {game.gameNumber}
        <span className="block text-xs">{game.patch ? `Patch ${patchLabel(game.patch)}` : 'Patch unknown'}</span>
      </TableCell>
      <TableCell />
      <TableCell>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-sm">
          <TeamName team={game.teamA} result={teamResult(gameWinner, 'A')} align="end" />
          <span className="text-sm text-muted tabular-nums" aria-label={`Series score after game ${game.gameNumber}`}>
            {game.seriesWinsA}–{game.seriesWinsB}
          </span>
          <TeamName team={game.teamB} result={teamResult(gameWinner, 'B')} align="start" />
          {game.picks ? (
            <>
              <ChampionPicks teamName={game.teamA.name} picks={game.picks.teamA} patch={game.patch} align="end" />
              <span />
              <ChampionPicks teamName={game.teamB.name} picks={game.picks.teamB} patch={game.patch} align="start" />
            </>
          ) : null}
        </div>
        <ProDraftGradePanel game={game} series={series.games} />
      </TableCell>
      <TableCell />
      <TableCell />
    </TableRow>
  )
}

export function SeriesCards({ series, expanded, onToggle, publication }: SeriesListProps) {
  return (
    <div className="matches-cards">
      {Array.from(byDay(series), ([date, entries]) => <section key={date} className="grid gap-2">
        <h3 className="mt-1 text-sm font-semibold">{date}</h3>
        {entries.map((entry) => (
          <SeriesCard
            series={entry}
            expanded={expanded.has(entry.id)}
            onToggle={() => onToggle(entry.id)}
            publication={publication}
            key={entry.id}
          />
        ))}
      </section>)}
    </div>
  )
}

function SeriesCard({ series, expanded, onToggle, publication }: { series: MatchSeries; expanded: boolean; onToggle: () => void; publication: string }) {
  const match = series.summary
  const winner = seriesWinner(match)
  const change = seriesRatingChange(match)
  return (
    <div data-first-answer="matches" className="matches-series-card">
      <div className="matches-mobile-score">
        <TeamName team={match.teamA} result={teamResult(winner, 'A')} align="end" mark useCode />
        <Score a={match.seriesWinsA} b={match.seriesWinsB} />
        <TeamName team={match.teamB} result={teamResult(winner, 'B')} align="start" mark useCode />
        <ExpandButton expanded={expanded} onToggle={onToggle} match={match} />
      </div>
      <div className="matches-mobile-event">
        <RegionBadge region={match.league} size="sm" />
        <EventLine match={match} />
        <UnresolvedTag match={match} />
      </div>
      <details className="matches-impact">
        <summary>Power change</summary>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {change.kind === 'applied' ? <>
            {match.teamA.code} <RatingDelta delta={change.teamA} />
            {match.teamB.code} <RatingDelta delta={change.teamB} />
            <ChanceLine change={change} match={match} />
            {change.upset ? <UpsetTag change={change} match={match} /> : null}
          </> : <RatingChangeNote change={change} match={match} publication={publication} />}
          <span className="text-xs text-muted">{seriesContext(series)}</span>
        </div>
      </details>
      {expanded ? (
        <div className="border-t border-line bg-[color-mix(in_srgb,var(--raised)_62%,transparent)] px-3.5 py-1">
          {series.games.map((game) => {
            const gameWinner: SeriesSide = game.winnerId === game.teamA.id ? 'A' : 'B'
            return (
              <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 border-t border-dotted border-line py-2 text-sm first:border-0" key={game.id}>
                <span className="text-xs text-muted">G{game.gameNumber}</span>
                <TeamName team={game.teamA} result={teamResult(gameWinner, 'A')} align="end" useCode />
                <span className="text-xs text-muted tabular-nums" aria-label={`Series score after game ${game.gameNumber}`}>{game.seriesWinsA}–{game.seriesWinsB}</span>
                <TeamName team={game.teamB} result={teamResult(gameWinner, 'B')} align="start" useCode />
                <span className="col-span-4 text-xs text-muted">{game.patch ? `Patch ${patchLabel(game.patch)}` : 'Patch unknown'}</span>
                {game.picks ? (
                  <>
                    <span />
                    <ChampionPicks teamName={game.teamA.name} picks={game.picks.teamA} patch={game.patch} align="end" />
                    <span />
                    <ChampionPicks teamName={game.teamB.name} picks={game.picks.teamB} patch={game.patch} align="start" />
                  </>
                ) : null}
                <ProDraftGradePanel game={game} series={series.games} />
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function EventLine({ match, className }: { match: PublicMatchHistoryEntry; className?: string }) {
  return (
    <span className={cn('block text-xs leading-[1.45] font-semibold text-text', className)}>{matchEventLabel(match.event)}</span>
  )
}

function TeamName({ team, result, align, mark = false, useCode = false }: {
  team: PublicMatchHistoryTeam
  result: TeamResult
  align: 'start' | 'end'
  mark?: boolean
  useCode?: boolean
}) {
  return (
    <span className={cn('flex min-w-0 items-center gap-2', align === 'end' && 'flex-row-reverse text-right')}>
      {mark ? <TeamMark team={team.name} code={team.code} className="size-7" imageClassName="p-0.5" /> : null}
      <span
        className={cn(
          'matches-team-name',
          result === 'won' && 'font-semibold text-text',
          result === 'lost' && 'font-normal text-muted',
          result === 'level' && 'font-normal text-text',
        )}
      >
        {useCode ? <abbr title={team.name}>{team.code || team.name}</abbr> : team.name}
      </span>
    </span>
  )
}

function Score({ a, b }: { a: number; b: number }) {
  return <span className="matches-score"><b data-leading={a > b}>{a}</b>–<b data-leading={b > a}>{b}</b></span>
}

function RatingDelta({ delta }: { delta: number }) {
  const rounded = Math.round(delta)
  const tone = rounded > 0 ? 'var(--up)' : rounded < 0 ? 'var(--down)' : 'var(--muted)'
  const label = rounded > 0 ? `+${rounded}` : rounded < 0 ? `−${Math.abs(rounded)}` : '0'
  return (
    <span className="inline-flex items-center gap-1.5" aria-label={`${label} Power`}>
      <b className="w-8 text-right text-sm font-bold tabular-nums" style={{ color: tone }}>{label}</b>
      <span className="h-1.5 rounded-full" style={{ width: DELTA_BAR_WIDTH }} aria-hidden="true">
        <span className="block h-full rounded-full" style={{ width: deltaBarWidth(delta, DELTA_BAR_WIDTH), background: tone }} />
      </span>
    </span>
  )
}

function ChanceLine({ change, match }: { change: Extract<SeriesRatingChange, { kind: 'applied' }>; match: PublicMatchHistoryEntry }) {
  const team = change.chanceSide === 'A' ? match.teamA : match.teamB
  const parts = [
    change.chance !== undefined ? `${team.code} ${formatRatio(change.chance)} pre-match` : '',
    change.eventWeight !== undefined ? `${formatDecimal(change.eventWeight)}× event weight` : '',
  ].filter(Boolean)
  if (parts.length === 0) return null
  return (
    <span
      className="text-xs text-muted"
      aria-label={change.chance !== undefined ? `Model's pre-match chance for ${team.name}: ${parts.join(', ')}` : undefined}
    >
      {parts.join(' · ')}
    </span>
  )
}

function UnresolvedTag({ match, className }: { match: PublicMatchHistoryEntry; className?: string }) {
  if (!isUnresolvedSeries(match)) return null
  return <Badge variant="warning" className={className}>Result incomplete</Badge>
}

function UpsetTag({ change, match }: { change: Extract<SeriesRatingChange, { kind: 'applied' }>; match: PublicMatchHistoryEntry }) {
  const team = change.chanceSide === 'A' ? match.teamA : match.teamB
  const chance = formatRatio(change.chance)
  return (
    <Badge variant="secondary" className="shrink-0" aria-label={`${team.name} won with a ${chance} pre-match chance`}>
      Upset · {chance}
    </Badge>
  )
}

function RatingChangeNote({ change, match, publication }: { change: Exclude<SeriesRatingChange, { kind: 'applied' }>; match: PublicMatchHistoryEntry; publication: string }) {
  if (change.kind === 'held') return <span className="text-xs text-muted">Held until the series ends</span>
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
      <span className="inline-flex items-center gap-1">
        No rating change recorded
        <Tooltip>
          <TooltipTrigger
            className="grid size-5 place-items-center rounded-md text-muted hover:text-text focus-visible:outline-1 focus-visible:outline-focus"
            aria-label={`Why no rating change: ${MISSING_NOTE}`}
            onClick={stopRowToggle}
          >
            <Info className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{MISSING_NOTE}</TooltipContent>
        </Tooltip>
      </span>
      <a
        className="text-xs text-muted underline underline-offset-2 hover:text-text"
        href={impactReportUrl(match, publication)}
        onClick={stopRowToggle}
        aria-label="Report this series"
      >
        Report
      </a>
    </span>
  )
}

function ExpandButton({ expanded, onToggle, match }: { expanded: boolean; onToggle: () => void; match: PublicMatchHistoryEntry }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="size-7"
      aria-expanded={expanded}
      aria-label={`${expanded ? 'Hide' : 'Show'} games in ${match.teamA.name} versus ${match.teamB.name}`}
      onClick={(event) => { event.stopPropagation(); onToggle() }}
    >
      <ChevronDown className={cn('transition-transform', expanded && 'rotate-180')} />
    </Button>
  )
}

function stopRowToggle(event: MouseEvent) {
  event.stopPropagation()
}

function teamResult(winner: SeriesSide | undefined, side: SeriesSide): TeamResult {
  if (!winner) return 'level'
  return winner === side ? 'won' : 'lost'
}

function seriesContext(series: MatchSeries) {
  const match = series.summary
  const games = `${series.games.length} ${series.games.length === 1 ? 'game' : 'games'}`
  return [`Bo${match.bestOf}`, games, match.patch ? `Patch ${patchLabel(match.patch)}` : 'Patch unknown'].join(' · ')
}
