import type { MouseEvent } from 'react'
import { ChevronDown, Info, Zap } from 'lucide-react'
import type { ChampionPicks as RolePicks, PublicMatchHistoryEntry, PublicMatchHistoryTeam } from '../../domains/rankings/types'
import { formatDate, formatDecimal, formatRatio } from '../../shared/display'
import { matchEventLabel } from '../../domains/rankings/read'
import { impactReportUrl } from '../../browser/rankings/impactReport'
import { cn } from '../../shared/utils'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { LeagueDot } from '../../components/ui/league'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'
import { TeamMark } from '../../components/TeamMark'
import { TeamLink } from '../../components/TeamLink'
import { ChampionPicks } from './ChampionPicks'
import { ProDraftGradePanel } from './ProDraftGradePanel'
import { patchLabel } from '../../shared/patch'
import { seriesRatingChange, seriesWinner, isUnresolvedSeries, type SeriesRatingChange, type SeriesSide } from './seriesOutcome'
import { upsetChanceLabel } from '../rankings/upset'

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
  /** False when the publication's Power applies no event multiplier, so a stored weight would mislead. */
  eventWeights?: boolean
}

type TeamResult = 'won' | 'lost' | 'level'

const MISSING_NOTE = 'Power changes for this series do not reconcile.'

function byEvent(series: MatchSeries[]) {
  const groups = new Map<string, MatchSeries[]>()
  for (const entry of series) groups.set(entry.summary.event, [...(groups.get(entry.summary.event) ?? []), entry])
  return groups
}

function byDay(series: MatchSeries[]) {
  const groups = new Map<string, MatchSeries[]>()
  for (const entry of series) {
    const { date, datetimeUtc } = entry.summary
    const day = formatDate(datetimeUtc ?? date)
    groups.set(day, [...(groups.get(day) ?? []), entry])
  }
  return groups
}

export function SeriesList({ series, expanded, onToggle, publication, eventWeights = true }: SeriesListProps) {
  return (
    <div className="sl">
      {eventRuns(series).map((run) => (
        <section key={run.key} className="sl-event" aria-label={matchEventLabel(run.event)}>
          <h3 className="sl-event-head">
            <span className="sl-event-name">
              <LeagueDot league={run.entries[0].series.summary.league} />
              <span className="truncate">{matchEventLabel(run.event)}</span>
            </span>
            <span className="sl-event-cols" aria-hidden="true">
              <span />
              <span className="sl-col-label" title="The model's chance to win the series, before it was played">Chance</span>
              <span />
              <span className="sl-col-label">Power</span>
            </span>
          </h3>
          <ul className="sl-rows">
            {run.entries.map(({ series: entry, day, firstOfDay }) => (
              <SeriesRow
                series={entry}
                day={day}
                firstOfDay={firstOfDay}
                expanded={expanded.has(entry.id)}
                onToggle={() => onToggle(entry.id)}
                publication={publication}
                eventWeights={eventWeights}
                key={entry.id}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

/**
 * Consecutive series of one event form one group, so a run of Worlds days
 * shares one heading. Within a day, series are ordered by event so each league
 * plays out as one block. Every row knows its day; the first of each day in a
 * group shows it.
 */
function eventRuns(series: MatchSeries[]) {
  const runs: { key: string; event: string; entries: { series: MatchSeries; day: string; firstOfDay: boolean }[] }[] = []
  for (const [day, entries] of byDay(series)) {
    for (const [event, list] of byEvent(entries)) {
      let run = runs.at(-1)
      if (run?.event !== event) runs.push(run = { key: `${day}:${event}`, event, entries: [] })
      list.forEach((entry, index) => run.entries.push({ series: entry, day, firstOfDay: index === 0 }))
    }
  }
  return runs
}

function SeriesRow({ series, day, firstOfDay, expanded, onToggle, publication, eventWeights }: { series: MatchSeries; day: string; firstOfDay: boolean; expanded: boolean; onToggle: () => void; publication: string; eventWeights: boolean }) {
  const match = series.summary
  const winner = seriesWinner(match)
  const change = seriesRatingChange(match)
  // Whole percents that add up to 100, so the two lines never read 52% and 49%.
  const chanceA = change.kind === 'applied' && change.chance !== undefined ? Math.round((change.chanceSide === 'A' ? change.chance : 1 - change.chance) * 100) : undefined
  const upset = change.kind === 'applied' && change.upset
  const upsetLabel = upset && change.chance !== undefined ? upsetChanceLabel(change.chance) : undefined
  const flags = <>
    <UnresolvedTag match={match} />
    {change.kind === 'held' ? <Badge>Power held until the series ends</Badge> : null}
  </>
  return (
    <li className="sl-series" data-expanded={expanded}>
      {/* The whole row toggles for pointer users; the chevron is the control for keyboards and screen readers. */}
      <div className="sl-row" data-first-answer="matches" data-first-of-day={firstOfDay} onClick={(event) => { if (!(event.target as Element).closest('a')) onToggle() }}>
        <time className="sl-date" dateTime={match.datetimeUtc ?? match.date}>{day}</time>
        <div className="sl-teams">
          <TeamLine team={match.teamA} result={teamResult(winner, 'A')} score={match.seriesWinsA} chance={chanceA} upset={upset && winner === 'A'} upsetLabel={upsetLabel} delta={change.kind === 'applied' ? change.teamA : undefined} />
          <TeamLine team={match.teamB} result={teamResult(winner, 'B')} score={match.seriesWinsB} chance={chanceA === undefined ? undefined : 100 - chanceA} upset={upset && winner === 'B'} upsetLabel={upsetLabel} delta={change.kind === 'applied' ? change.teamB : undefined} />
        </div>
        <div className="sl-aside">
          <div className="sl-flags">{flags}</div>
          <p className="sl-meta">{seriesContext(series)}{eventWeights && change.kind === 'applied' && change.eventWeight !== undefined ? ` · ${formatDecimal(change.eventWeight)}× event weight` : ''}</p>
        </div>
        <ExpandButton expanded={expanded} onToggle={onToggle} match={match} />
      </div>
      {expanded ? <SeriesDetail series={series} change={change} publication={publication} eventWeights={eventWeights} /> : null}
    </li>
  )
}

/** `chance` is a whole percent. An upset marks the winner's own long-odds chance instead of adding a line. */
function TeamLine({ team, result, score, chance, delta, upset = false, upsetLabel }: { team: PublicMatchHistoryTeam; result: TeamResult; score: number; chance?: number; delta?: number; upset?: boolean; upsetLabel?: string }) {
  const label = upsetLabel ?? `${chance}%`
  return (
    <span className="sl-team" data-result={result}>
      <TeamMark team={team.name} code={team.code} className="size-6" imageClassName="p-0.5" />
      <span className="sl-team-name"><TeamLink team={team.id}>{team.name}</TeamLink>{result === 'won' ? <span className="sr-only"> (won)</span> : null}</span>
      {upset && chance !== undefined ? (
        <span className="sl-team-chance" data-upset title={`Upset: won from a ${label} pre-match chance`}>
          <span className="sr-only">Upset: won from a {label} pre-match chance</span>
          <Zap aria-hidden="true" /><span aria-hidden="true">{label}</span>
        </span>
      ) : (
        <span className="sl-team-chance">{chance === undefined ? null : <>{chance}%<span className="sr-only"> pre-match chance,</span></>}</span>
      )}
      <b className="sl-team-score"><span className="sr-only">Score </span>{score}</b>
      {delta === undefined ? <span className="sl-team-delta text-muted"><span aria-hidden="true">–</span><span className="sr-only">No Power change</span></span> : <RatingDelta delta={delta} />}
    </span>
  )
}

function SeriesDetail({ series, change, publication, eventWeights }: { series: MatchSeries; change: SeriesRatingChange; publication: string; eventWeights: boolean }) {
  const match = series.summary
  return (
    <div className="sl-detail">
      <p className="sl-detail-meta">
        {change.kind === 'applied' ? <ChanceLine change={change} match={match} eventWeights={eventWeights} /> : <RatingChangeNote change={change} match={match} publication={publication} />}
        <span className="sl-detail-context">{seriesContext(series)}</span>
      </p>
      <ol className="sl-games">
        {series.games.map((game) => {
          const gameWinner: SeriesSide = game.winnerId === game.teamA.id ? 'A' : 'B'
          return (
            <li className="sl-game" key={game.id}>
              <p className="sl-game-head">
                <span>Game {game.gameNumber} <span className="sl-game-score"><span className="sr-only">Series score after this game: </span>{game.seriesWinsA}–{game.seriesWinsB}</span></span>
                {game.patch !== match.patch ? <span>{game.patch ? `Patch ${patchLabel(game.patch)}` : 'Patch unknown'}</span> : null}
              </p>
              <GameSide team={game.teamA} won={gameWinner === 'A'} picks={game.picks?.teamA} patch={game.patch} />
              <GameSide team={game.teamB} won={gameWinner === 'B'} picks={game.picks?.teamB} patch={game.patch} />
              <div className="sl-game-grade"><ProDraftGradePanel game={game} series={series.games} /></div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function GameSide({ team, won, picks, patch }: { team: PublicMatchHistoryTeam; won: boolean; picks?: RolePicks; patch: string }) {
  return (
    <span className="sl-game-side" data-result={won ? 'won' : 'lost'}>
      <abbr title={team.name}>{team.code || team.name}</abbr>
      <span className="sl-game-result">{won ? 'Win' : 'Loss'}</span>
      {picks ? <ChampionPicks teamName={team.name} picks={picks} patch={patch} align="start" className="flex-nowrap" /> : <span />}
    </span>
  )
}

function RatingDelta({ delta }: { delta: number }) {
  const rounded = Math.round(delta)
  const tone = rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat'
  const label = rounded > 0 ? `+${rounded}` : rounded < 0 ? `−${Math.abs(rounded)}` : '0'
  return <span className="sl-team-delta" data-tone={tone}>{label}<span className="sr-only"> Power</span></span>
}

function ChanceLine({ change, match, eventWeights }: { change: Extract<SeriesRatingChange, { kind: 'applied' }>; match: PublicMatchHistoryEntry; eventWeights: boolean }) {
  const team = change.chanceSide === 'A' ? match.teamA : match.teamB
  const parts = [
    change.chance !== undefined ? `${team.name} ${seriesWinner(match) ? 'won from' : 'had'} a ${change.upset ? upsetChanceLabel(change.chance) : formatRatio(change.chance)} pre-match chance` : '',
    eventWeights && change.eventWeight !== undefined ? `this event counts ${formatDecimal(change.eventWeight)}× toward Power` : '',
  ].filter(Boolean)
  if (parts.length === 0) return null
  if (change.upset) parts[0] = `upset: ${parts[0]}`
  return (
    <span
      className="text-xs text-muted"
    >
      {capitalise(parts.join('; '))}.
    </span>
  )
}

function UnresolvedTag({ match, className }: { match: PublicMatchHistoryEntry; className?: string }) {
  if (!isUnresolvedSeries(match)) return null
  return <Badge className={className}>Result incomplete</Badge>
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

function capitalise(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
