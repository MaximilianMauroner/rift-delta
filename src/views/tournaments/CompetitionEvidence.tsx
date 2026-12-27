import { SectionSummary, TextSummary } from '../../components/ui/text-toggle'
import { z } from 'zod'
import { useMemo, useState } from 'react'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { ForecastArtifacts } from '../../browser/tournaments/resources'
import { formatTournamentTime, type TournamentEvent, type TournamentFeed } from '../../domains/tournaments/read'
import { formatDate } from '../../shared/display'
import { forecastAccuracy, matchImportance, scheduleDifficulty, type ConditionalFixture } from './competitionEvidenceModel'

function percent(value: number | null) { return value === null ? '—' : (100 * value).toFixed(1) + '%' }

export function MatchImportance({ fixtures, teams, name }: { fixtures: ConditionalFixture[]; teams: string[]; name: (id: string) => string }) {
  const [selected, setSelected] = useState('')
  const team = teams.includes(selected) ? selected : teams[0]
  const rows = matchImportance(fixtures, team)
  return <section className="grid min-w-0 gap-2 text-sm">
    <label className="grid gap-1 text-xs text-muted">Advancement for
      <Select className="w-full min-w-0 max-w-none" value={team} onChange={event => setSelected(event.target.value)}>{teams.map(id => <option value={id} key={id}>{name(id)}</option>)}</Select>
    </label>
    <ol aria-live="polite" className="divide-y divide-line tabular-nums">{rows.map(({ teams: [a, b], first, second, swing }, index) =>
      <li className="grid gap-1 py-2" key={index}>
        <b>{name(a)} vs {name(b)} · {swing.toFixed(1)} pp</b>
        <span className="text-xs text-muted">{percent(first)} if {name(a)} wins · {percent(second)} if {name(b)} wins</span>
      </li>)}</ol>
    {!rows.length && <p>No conditional forecasts for this team.</p>}
  </section>
}

const conditionalOdds = z.record(z.string(), z.number().min(0).max(1))
const advancement = z.object({
  snapshotId: z.string(), milestone: z.string().min(1), rules: z.string().min(1),
  fixtures: z.array(z.object({
    seriesId: z.string(), teams: z.tuple([z.string(), z.string()]),
    outcomes: z.tuple([conditionalOdds, conditionalOdds]),
  })),
})

function PublishedLeverage({ event, snapshotId, now }: { event: TournamentEvent; snapshotId?: string; now: number }) {
  const projection = 'advancement' in event ? advancement.safeParse(event.advancement).data : null
  const names = new Map(event.series.flatMap(match => match.teams.flatMap(team => team.id ? [[team.id, team.name ?? team.id] as const] : [])))
  const upcoming = event.series.filter(match => match.status === 'upcoming' && match.startTime && Date.parse(match.startTime) > now)
  if (!upcoming.length) return null
  const fixtures = projection && projection.snapshotId === snapshotId
    ? projection.fixtures.filter(row => upcoming.some(match =>
      row.seriesId === match.id && row.teams.every((id, i) => match.teams[i]?.id === id)))
    : []
  const teams = [...names.keys()].filter(id => fixtures.some(row => row.outcomes.every(outcome => Object.hasOwn(outcome, id))))
  return <details className="min-w-0 py-3">
    <SectionSummary>Match importance leverage</SectionSummary>
    {projection && teams.length ? <>
      <p className="my-2 text-xs text-muted">{projection.milestone} · {projection.rules} · {fixtures.length}/{upcoming.length} upcoming fixtures with conditional estimates</p>
      <MatchImportance teams={teams} fixtures={fixtures} name={id => names.get(id) ?? id} />
    </> : <p className="mt-2 text-muted">Advancement estimates require verified rules and forecasts for both outcomes of each fixture.</p>}
  </details>
}

export function CompetitionEvidence({ event, forecasts, source, now, timezone }: { now: number; timezone: string; event: TournamentEvent; forecasts: ForecastArtifacts; source: TournamentFeed['source'] }) {
  const { basis, ledger } = forecasts
  const schedule = useMemo(() => scheduleDifficulty(event.series, basis, source), [event, basis, source])
  const accuracy = useMemo(() => forecastAccuracy(event.series, ledger, source), [event, ledger, source])
  return <div className="grid min-w-0 divide-y divide-line text-sm">
    <details className="min-w-0 py-3">
      <SectionSummary>Schedule difficulty · Against the average team</SectionSummary>
      {schedule?.length && basis ? <>
        <p className="my-2 text-xs text-muted">Higher is harder. The percentage shows how often these opponents would beat a team of average strength. Each series counts once, using its scheduled format, neutral sides and ratings through {formatDate(basis.ratingDataAsOf.slice(0, 10))} · {basis.model.version}. Counts show covered series.</p>
        <Table>
          <TableHeader><TableRow><TableHead>Team</TableHead><TableHead>Completed</TableHead><TableHead>Remaining</TableHead><TableHead>Unrated</TableHead></TableRow></TableHeader>
          <TableBody>{schedule.map((row, i) => <TableRow key={i}>
            <TableHead scope="row">{row.name}</TableHead>
            <TableCell>{percent(row.completed)} ({row.played})</TableCell><TableCell>{percent(row.upcoming)} ({row.remaining})</TableCell>
            <TableCell>{row.missing}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
      </> : <p className="mt-2 text-muted">Needs scheduled opponents, reviewed team identities and current ratings.</p>}
    </details>
    {event.competition !== 'worlds' && <PublishedLeverage event={event} snapshotId={basis?.snapshotId} now={now} />}
    <details className="min-w-0 py-3">
      <SectionSummary>Forecast accuracy ledger · {event.label}</SectionSummary>
      <p className="my-2 text-xs text-muted">Published before scheduled play while the source listed the series as upcoming. Historical reconstructions are excluded. Receipts lack independent certification of actual start times. A 50% call earns half credit. Calibration shows mean absolute error across ten probability bands, weighted by series count.</p>
      {forecasts.ledgerWarning ? <p>Coverage is unknown because the receipt ledger could not be refreshed.</p> : accuracy.length ? accuracy.map(row =>
        <section key={row.month} className="grid gap-1 border-t border-line py-2 tabular-nums">
          <h4 className="font-semibold">{row.month} · Coverage {row.forecasts.length}/{row.total} decisive series · {row.missing.length} missing</h4>
          <p>Accuracy {percent(row.accuracy)} · Log loss {row.logLoss?.toFixed(3) ?? '—'} · Calibration error {percent(row.calibration)}</p>
          {[...new Set(row.missing)].map(reason => <p className="text-xs text-muted" key={reason}>{reason}</p>)}
          {!!row.forecasts.length && <details><TextSummary>Published receipts</TextSummary>
            {row.forecasts.map(({ receipt, p, result }) => <p className="py-1 text-xs" key={receipt.receiptKey}>
              {receipt.teams[0].name} vs {receipt.teams[1].name} · {percent(p)} for {receipt.teams[0].name} · {receipt.teams[1 - result].name} won · {formatTournamentTime(receipt.publishedAt, timezone)} · {receipt.modelVersion}
            </p>)}
          </details>}
        </section>) : <p>No completed series with confirmed winners in this window.</p>}
    </details>
  </div>
}
