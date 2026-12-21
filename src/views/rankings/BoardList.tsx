import { memo, useId } from 'react'
import { ChevronRight } from 'lucide-react'
import { TeamMark } from '../../components/TeamMark'
import { SortHeader } from '../../components/ui/table'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { SortDirection, SortKey } from '../../domains/rankings/read'
import type { RankingSummaryStanding, TeamHistorySeries } from '../../domains/rankings/types'
import { formatDate, formatRating, formatRecord, teamKey } from '../../shared/display'
import { cn } from '../../shared/utils'
import { TeamBoardRank } from './BoardCells'
import { shouldIgnoreTeamRowClick } from './boardEvents'
import { eligibilitySummary, formatUncertaintyBand } from './boardFormat'
import { CompareToggle } from './CompareToggle'
import { powerWaveSegments, teamPowerPoints } from './teamHistoryChart'
import { chartDomain } from '../../shared/chartPoints'
import { formatChartTimestamp } from '../../shared/chartTime'

export function BoardList({
  visibleRows, history, tournament = false, sortKey, sortDirection, onSort, scopeScoreRanks,
  selectedKey, comparing, pickedKeys, onOpen, onToggle, onPrepare,
}: {
  visibleRows: readonly RankingSummaryStanding[]
  history?: Record<string, TeamHistorySeries>
  tournament?: boolean
  sortKey: SortKey
  sortDirection: SortDirection
  onSort: (key: string) => void
  scopeScoreRanks: ReadonlyMap<string, number>
  selectedKey?: string
  comparing: boolean
  pickedKeys: ReadonlySet<string>
  onOpen: (team: RankingSummaryStanding) => void
  onToggle: (team: RankingSummaryStanding) => void
  onPrepare: () => void
}) {
  const sorting = { sortKey, descending: sortDirection === 'descending', onSort, align: 'center' as const }
  return (
    <Table containerClassName="board-list @container/board" className="ranking-table board-grid">
      {/* Card rows (narrow boards) drop the column headings, so this line names the parts. */}
      <caption className="board-legend">{tournament ? 'Power at the event’s end' : 'Power ± uncertainty'} · series won–lost and win rate · last five series, newest on the right</caption>
      <colgroup>
        <col className="board-col-rank" />
        <col />
        <col className="board-col-score" />
        <col className="board-col-form" />
        <col className="board-col-record" />
        <col className="board-col-action" />
      </colgroup>
      <TableHeader>
        <TableRow>
          <SortHeader label="#" columnKey="rank" {...sorting} />
          <TableHead><span className="board-team-heading">Team<span>Power history</span></span></TableHead>
          <SortHeader label="Power" columnKey="rating" {...sorting} />
          <TableHead>Last five</TableHead>
          <SortHeader label="Series" columnKey="wins" {...sorting} />
          <TableHead><span className="sr-only">{comparing ? 'Compare' : 'Details'}</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {visibleRows.map(team => {
          const key = teamKey(team)
          const series = history?.[key]
          const total = team.wins + team.losses
          const rate = total ? `${(100 * team.wins / total).toFixed(1)}%` : '—'
          const excluded = team.eligibility?.eligible === false
          const picked = pickedKeys.has(key)
          const uncertainty = team.ratingComponents?.uncertainty ?? team.uncertainty
          // One rule for the eye and the screen reader. Unranked teams show no band, and
          // an event board shows Power at the event's end, a date with no published uncertainty.
          const band = !tournament && !excluded && typeof uncertainty === 'number' && Number.isFinite(uncertainty) && uncertainty > 0 ? uncertainty : undefined
          const activate = () => comparing ? onToggle(team) : onOpen(team)
          return (
            <TableRow
              key={key}
              data-first-answer="rankings"
              data-team-key={key}
              aria-current={key === selectedKey ? 'true' : undefined}
              className={cn('board-row', picked && 'is-picked', key === selectedKey && 'is-selected', excluded && 'is-excluded')}
              onPointerEnter={onPrepare}
              onTouchStart={onPrepare}
              onClick={event => {
                if (!shouldIgnoreTeamRowClick(event)) activate()
              }}
            >
              <TableCell className="board-col-rank" aria-label={excluded ? 'Unranked' : `Rank ${team.rank}`}>
                <TeamBoardRank team={team} rank={team.rank} rawScoreRank={scopeScoreRanks.get(key)} />
              </TableCell>
              <TableCell className="board-col-team">
                <button type="button" className="team-cell team-cell__button" onClick={activate} onFocus={onPrepare}
                  aria-pressed={comparing ? picked : undefined} title={`${comparing ? 'Compare' : 'Open'} ${team.team}`}>
                  {series && !excluded && series.points.length >= 2 && <PowerWave series={series} tournament={tournament} />}
                  <TeamMark team={team.team} code={team.code} className="team-mark" />
                  <span className="ent">
                    <b>{team.team}</b>
                    <span>{excluded ? `${team.league}, ${eligibilitySummary(team)}` : team.league}</span>
                  </span>
                </button>
              </TableCell>
              <TableCell className="board-col-score" aria-label={`Power ${formatRating(team.rating)}${band === undefined ? '' : `, plus or minus ${formatRating(band)}`}`}>
                <span className="board-power">{formatRating(team.rating)}</span>
                {band === undefined ? null : <small className="board-power-band" title="68% (1σ) uncertainty band: the team's true Power is likely within this range">{formatUncertaintyBand(band)}</small>}
              </TableCell>
              <TableCell className="board-col-form">
                <SeriesScores team={team} series={series} />
              </TableCell>
              <TableCell className="board-col-record" aria-label={`Series wins ${team.wins}, losses ${team.losses}, win rate ${rate}`}>
                <b>{formatRecord(team.wins, team.losses)}</b>
                <small>{rate}</small>
              </TableCell>
              <TableCell className="board-col-action">
                {comparing
                  ? <CompareToggle picked={picked} onToggle={() => onToggle(team)} label={team.team} />
                  : <ChevronRight size={14} aria-hidden="true" />}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

type TeamHistoryProps = { team: RankingSummaryStanding; series?: TeamHistorySeries }

function SeriesScores({ team, series }: TeamHistoryProps) {
  // Tournament standings carry the event's scores in the history points.
  const matches = team.recentMatches?.length ? team.recentMatches.slice(-5)
    : series?.points.flatMap(([date, , , match]) => match?.result ? [{ date, ...match }] : []).slice(-5)
  return (
    <span className="series-scores">
      {matches?.length ? matches.map(({ date, opponent, wins, losses, result }, index) => (
        <span key={index} data-result={result} title={opponent ? `${formatDate(date)} · vs ${opponent}` : formatDate(date)}>
          {wins != null && losses != null ? formatRecord(wins, losses) : result}
        </span>
      )) : team.form.slice(-5).map((result, index) => <span key={index} data-result={result}>{result}</span>)}
    </span>
  )
}

const PowerWave = memo(function PowerWave({ series, tournament }: { series: TeamHistorySeries; tournament: boolean }) {
  const gradient = useId()
  const points = teamPowerPoints(series, tournament)
  const domain = chartDomain([{ points }])
  if (!domain || domain.minT === domain.maxT) return null
  const { minT, maxT, minY, maxY } = domain
  let line = ''
  let fill = ''
  let gaps = ''
  let previous: { x: number; y: number } | undefined
  for (const segment of powerWaveSegments(points)) {
    for (const point of segment) {
      const x = 100 * (point.t - minT) / (maxT - minT)
      const y = 7 + 56 * (maxY - point.y) / (maxY - minY)
      if (!previous) {
        line = fill = `M${x} ${y}`
      } else {
        const mid = (previous.x + x) / 2
        const curve = `C${mid} ${previous.y} ${mid} ${y} ${x} ${y}`
        fill += curve
        if (point === segment[0]) {
          gaps += `M${previous.x} ${previous.y}${curve}`
          line += `M${x} ${y}`
        } else {
          line += curve
        }
      }
      previous = { x, y }
    }
  }
  const description = `Power from ${formatRating(points[0].y)} on ${formatChartTimestamp(minT)} to ${formatRating(points.at(-1)!.y)} on ${formatChartTimestamp(maxT)}`
  return (
    <svg className="power-wave" viewBox="0 0 100 70" preserveAspectRatio="none" aria-hidden="true">
      <title>{description}</title>
      <defs>
        <linearGradient id={gradient} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".18" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${fill}V70H0Z`} fill={`url(#${gradient})`} />
      <path d={line} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeWidth="1.8" />
      {gaps && <path d={gaps} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeDasharray="4 4" strokeOpacity=".7" strokeWidth="1.5" />}
    </svg>
  )
})
