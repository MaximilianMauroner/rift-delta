import { SectionSummary } from '../../../components/ui/text-toggle'
import {
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { memo, useMemo, useState, type ReactNode } from 'react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table'
import { Button } from '../../../components/ui/button'
import { Card, CardContent } from '../../../components/ui/card'
import {
  reportEventSummary,
  type ReportTeamGame,
  type TournamentReport,
} from '../../../domains/rankings/tournament-reports'
import type { Rate } from '../../../domains/rankings/field-statistics'
import { percent, signedGold } from '../../../components/fieldFormat'
import { ReportHighlights } from './ReportHighlights'
import { reportGameTimes, reportStage } from './reportStage'
import { chartRem } from './chartRem'
import { ScatterLabels } from './ScatterLabels'
import { formatDate } from '../../../shared/display'
import { leagueColor } from '../../../shared/teamColor'

const LIST_LENGTH = 5
const CHAMPION_ROWS = 10

export function EventOverview({
  report,
  caption,
  onSelectTeam,
}: {
  report: TournamentReport
  caption: ReactNode
  onSelectTeam: (teamId: string) => void
}) {
  const summary = useMemo(() => reportEventSummary(report), [report])
  const [hiddenLabels, setHiddenLabels] = useState(0)
  const teams = useMemo(() => new Map(report.teams.map((team) => [team.id, team])), [report])
  const times = useMemo(() => reportGameTimes(report), [report])
  const code = (id: string) => teams.get(id)?.code ?? id
  const points = useMemo(() => summary.teams.flatMap(({ team, games, winRate, goldDiffAt15 }) =>
    winRate === null || goldDiffAt15 === null
      ? []
      : [{ id: team.id, code: team.code, games, winRate: winRate * 100, gold: goldDiffAt15 }],
  ), [summary])
  return (
    <section className="grid min-w-0 gap-3" aria-label="Tournament statistics" data-first-answer="tournament-reports">
      <div>
        <h3 className="group-title">Event overview</h3>
        <p className="text-xs text-muted">{caption}</p>
      </div>
      <ul className="grid grid-cols-2 gap-px overflow-hidden border-y border-line bg-line lg:grid-cols-4">
        <RateTile label="Blue side wins" rate={summary.blueSide} />
        <RateTile label="Team ahead at 15 wins" rate={summary.leaderAt15} />
        <Tile
          label="Average game"
          value={summary.minutes.mean === null ? 'Unavailable' : `${summary.minutes.mean.toFixed(1)} min`}
          detail={
            summary.minutes.shortest === null
              ? 'No game lengths'
              : `Shortest ${summary.minutes.shortest.toFixed(1)} min, longest ${summary.minutes.longest!.toFixed(1)} min`
          }
        />
        <Tile
          label="Wins from behind at 15"
          value={`${summary.comebacks.length}`}
          detail={`of ${summary.leaderAt15.trials} ${summary.leaderAt15.trials === 1 ? 'game' : 'games'} with a leader at 15`}
        />
      </ul>
      <ReportHighlights report={report} />
      <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
        <Card className="gap-0 py-0">
          <CardContent className="grid min-w-0 gap-2 py-4">
            <h4 className="text-sm font-bold">Win rate and gold at 15</h4>
            {points.length ? <>
              <p className="text-xs text-muted">The dashed line is the average win rate. Select a team to open it.{hiddenLabels ? ` ${hiddenLabels} crowded ${hiddenLabels === 1 ? 'dot has' : 'dots have'} no label. Team chart values lists every team.` : ''}</p>
              <div className="h-72 min-w-0">
                <TeamScatter points={points} teams={teams} onSelectTeam={onSelectTeam} onHidden={setHiddenLabels} />
              </div>
              <details className="min-w-0 text-sm">
                <SectionSummary>Team chart values</SectionSummary>
                <Table aria-label="Win rate and gold at 15 values">
                  <TableHeader><TableRow><TableHead>Team</TableHead><TableHead className="text-right">Games</TableHead><TableHead className="text-right">Win rate</TableHead><TableHead className="text-right">Gold at 15</TableHead></TableRow></TableHeader>
                  <TableBody>{points.map((point) => <TableRow key={point.id}>
                    <TableHead scope="row"><Button variant="ghost" className="h-auto whitespace-normal text-left" onClick={() => onSelectTeam(point.id)}>{teams.get(point.id)?.name}</Button></TableHead>
                    <TableCell className="text-right tabular-nums">{point.games}</TableCell><TableCell className="text-right tabular-nums">{point.winRate.toFixed(1)}%</TableCell><TableCell className="text-right tabular-nums">{signedGold(point.gold)}</TableCell>
                  </TableRow>)}</TableBody>
                </Table>
              </details>
            </> : <p className="text-xs text-muted">No teams have both win rate and gold at 15.</p>}
          </CardContent>
        </Card>
        <div className="grid min-w-0 content-start gap-3">
          <GameList
            title="Biggest comebacks"
            rows={summary.comebacks.slice(0, LIST_LENGTH)}
            code={code}
            dateOf={(game) => times.get(game.matchId) ?? game.date}
            stage={(phase) => reportStage(report, phase)}
            onSelectTeam={onSelectTeam}
          />
          <GameList
            title="Biggest gold swings after 15"
            rows={summary.swings.slice(0, LIST_LENGTH)}
            code={code}
            dateOf={(game) => times.get(game.matchId) ?? game.date}
            stage={(phase) => reportStage(report, phase)}
            onSelectTeam={onSelectTeam}
          />
        </div>
      </div>
      <Card className="gap-0 py-0">
        <CardContent className="grid min-w-0 gap-2 py-4">
          <h4 className="text-sm font-bold">Most picked champions</h4>
          <Table className="w-full table-fixed text-xs" aria-label="Most picked champions">
            <TableHeader className="text-left text-muted">
              <TableRow>
                <TableHead className="w-[28%] py-1 font-normal sm:w-[34%]">Champion</TableHead>
                <TableHead className="px-1 py-1 text-right font-normal sm:px-2">Picks</TableHead>
                <TableHead className="hidden py-1 text-right font-normal sm:table-cell">Teams</TableHead>
                <TableHead className="px-1 py-1 text-right font-normal sm:px-2">W–L</TableHead>
                <TableHead className="w-[42%] py-1 font-normal whitespace-normal sm:w-[38%] sm:pl-3">Win rate and likely range</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y divide-line">
              {summary.champions.slice(0, CHAMPION_ROWS).map((champion) => (
                <TableRow key={champion.champion}>
                  <TableCell className="truncate py-1.5 font-semibold">{champion.champion}</TableCell>
                  <TableCell className="px-1 py-1.5 text-right tabular-nums sm:px-2">{champion.picks}</TableCell>
                  <TableCell className="hidden py-1.5 text-right tabular-nums sm:table-cell">{champion.teams}</TableCell>
                  <TableCell className="px-1 py-1.5 text-right tabular-nums sm:px-2">
                    {champion.rate.successes}–{champion.rate.trials - champion.rate.successes}
                  </TableCell>
                  <TableCell className="py-1.5 sm:pl-3">
                    <IntervalBar rate={champion.rate} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="text-xs text-muted">The bar shows the likely range of the true win rate.</p>
        </CardContent>
      </Card>
    </section>
  )
}

type TeamPoint = { id: string; code: string; games: number; winRate: number; gold: number }

/** Memoized, because the label count it reports must not render it again: a new axis measurement can change the count. */
const TeamScatter = memo(function TeamScatter({ points, teams, onSelectTeam, onHidden }: {
  points: TeamPoint[]
  teams: ReadonlyMap<string, TournamentReport['teams'][number]>
  onSelectTeam: (teamId: string) => void
  onHidden: (count: number) => void
}) {
  const meanWinRate = points.reduce((sum, point) => sum + point.winRate, 0) / points.length
  return (
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <ScatterChart
        aria-label={`Average gold lead at 15 and win rate for ${points.length} ${points.length === 1 ? 'team' : 'teams'}. Team chart values lists them.`}
        margin={{ top: chartRem(1.5), right: chartRem(1.25), bottom: chartRem(1.25), left: 4 }}
      >
        <CartesianGrid stroke="var(--line)" strokeDasharray="2 4" />
        <XAxis
          type="number"
          dataKey="gold"
          name="Average gold lead at 15"
          height={chartRem(1.875)}
          fontSize="0.75rem"
          tickLine={false}
          tick={{ fill: 'var(--muted)' }}
          tickFormatter={(value: number) => signedGold(value)}
          label={{
            value: 'Average gold lead at 15',
            position: 'insideBottom',
            offset: -chartRem(0.75),
            fontSize: '0.75rem',
            fill: 'var(--muted)',
          }}
        />
        <YAxis
          type="number"
          dataKey="winRate"
          name="Win rate"
          domain={[0, 100]}
          width="auto"
          fontSize="0.75rem"
          tickLine={false}
          tick={{ fill: 'var(--muted)' }}
          tickFormatter={(value: number) => `${value}%`}
        />
        <ReferenceLine x={0} stroke="var(--line)" />
        <ReferenceLine
          y={meanWinRate}
          stroke="var(--line)"
          strokeDasharray="4 4"
        />
        <Tooltip
          cursor={false}
          content={({ payload }) => {
            const point = payload?.[0]?.payload as TeamPoint | undefined
            return point ? (
              <div className="rounded-lg border border-line bg-raised px-3 py-2 text-xs">
                <p className="font-semibold">{teams.get(point.id)?.name}</p>
                <p>
                  {point.winRate.toFixed(0)}% wins · {signedGold(point.gold)} gold at 15 ·{' '}
                  {point.games} {point.games === 1 ? 'game' : 'games'}
                </p>
              </div>
            ) : null
          }}
        />
        <Scatter
          data={points}
          stroke="var(--surface)"
          strokeWidth={2}
          isAnimationActive={false}
          cursor="pointer"
          onClick={(point) => onSelectTeam((point as unknown as { id: string }).id)}
        >
          {points.map((point) => <Cell key={point.id} fill={leagueColor(teams.get(point.id)?.league ?? '')} />)}
        </Scatter>
        <ScatterLabels points={points} onHidden={onHidden} />
      </ScatterChart>
    </ResponsiveContainer>
  )
})

function Tile({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <li className="min-w-0 bg-surface px-3 py-3">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-0.5 text-lg font-bold tabular-nums sm:text-2xl">{value}</p>
      <p className="mt-0.5 text-xs text-muted">{detail}</p>
    </li>
  )
}

function RateTile({ label, rate }: { label: string; rate: Rate }) {
  return (
    <Tile
      label={label}
      value={rate.value === null ? 'Unavailable' : percent(rate.value)}
      detail={`${rate.successes} of ${rate.trials} games`}
    />
  )
}

function IntervalBar({ rate }: { rate: Rate }) {
  if (!rate.interval || rate.value === null) return null
  return (
    <span className="flex items-center gap-2">
      <span className="relative block h-3 min-w-5 flex-1 sm:min-w-8" aria-hidden="true">
        <span className="absolute inset-x-0 top-1/2 border-t border-line" />
        <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-line" />
        <span
          className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-md bg-muted/40"
          style={{
            left: `${rate.interval.low * 100}%`,
            width: `${(rate.interval.high - rate.interval.low) * 100}%`,
          }}
        />
        <span
          className="absolute inset-y-0 w-0.5 bg-text"
          style={{ left: `${rate.value * 100}%` }}
        />
      </span>
      <span className="grid shrink-0 justify-items-end tabular-nums">
        <span>{percent(rate.value)}</span>
        <span className="text-muted">
          <span className="sr-only">likely </span>
          {percent(rate.interval.low)}–{percent(rate.interval.high)}
        </span>
      </span>
    </span>
  )
}

function GameList({
  title,
  rows,
  code,
  dateOf,
  stage,
  onSelectTeam,
}: {
  title: string
  rows: ReportTeamGame[]
  code: (id: string) => string
  dateOf: (game: ReportTeamGame) => string
  stage: (phase: string | null) => string | null
  onSelectTeam: (teamId: string) => void
}) {
  return (
    <Card className="gap-0 py-0">
      <CardContent className="grid min-w-0 gap-2 py-4">
        <div className="flex items-baseline justify-between gap-3">
          <h4 className="text-sm font-bold">{title}</h4>
          <span className="text-xs text-muted">Gold at 15 → end</span>
        </div>
        {rows.length ? (
          <ol className="grid min-w-0 divide-y divide-line">
            {rows.map((row) => (
              <li key={`${row.matchId}|${row.teamId}`}>
                <Button
                  variant="ghost"
                  onClick={() => onSelectTeam(row.teamId)}
                  className="grid h-auto w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 rounded-none px-0 py-2 text-left whitespace-normal text-text hover:bg-raised"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold">
                      {code(row.teamId)} {row.result === 'W' ? 'beat' : 'lost to'} {code(row.opponentId)}
                    </span>
                    <span className="block text-xs font-normal text-muted">
                      <time dateTime={dateOf(row)} className="whitespace-nowrap">{formatDate(dateOf(row))}</time>
                      {row.gameNumber ? ` · Game ${row.gameNumber}` : ''}
                      {stage(row.phase) ? ` · ${stage(row.phase)}` : ''}
                    </span>
                  </span>
                  <span className="self-center text-right text-xs font-semibold tabular-nums">
                    {signedGold(row.goldDiffAt15!)} → {signedGold(row.goldDiff!)}
                  </span>
                  <span className="sr-only">Open {code(row.teamId)} team report</span>
                </Button>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm">No games qualify.</p>
        )}
      </CardContent>
    </Card>
  )
}
