import { TextSummary } from '../../../components/ui/text-toggle'
import { TeamMark } from '../../../components/TeamMark'
import type { TournamentReport, TournamentReportTeam } from '../../../domains/rankings/tournament-reports'
import { formatDate } from '../../../shared/display'
import { reportTeamSeries } from './reportStage'

export function TeamRun({ team, report }: { team: TournamentReportTeam; report: TournamentReport }) {
  const rows = reportTeamSeries(report, team.id)
  if (!rows.length) return null
  const opponents = new Map(report.teams.map(entry => [entry.id, entry]))
  const list = (results: typeof rows) => (
    <ol className="grid min-w-0 gap-2 sm:grid-cols-2 xl:grid-cols-4">
      {results.map(({ date, opponent, wins, losses, unknown }) => {
        const other = opponents.get(opponent)
        return (
          <li key={date + opponent} className="flex min-w-0 items-center gap-3 rounded-lg bg-raised px-3 py-2">
            {other && <TeamMark team={other.name} code={other.code} className="size-8" />}
            <div className="min-w-0 flex-1">
              <time dateTime={date} className="text-xs text-muted">{formatDate(date)}</time>
              <p className="text-sm font-semibold">{other?.name ?? opponent}</p>
            </div>
            <div className="text-right">
              <strong className={unknown || wins === losses ? 'text-text' : wins > losses ? 'text-up' : 'text-down'}>
                {wins}–{losses}
              </strong>
              {unknown > 0 && <p className="text-xs text-muted">{unknown} unknown</p>}
            </div>
          </li>
        )
      })}
    </ol>
  )
  return (
    <section aria-label="Series results" className="grid min-w-0 gap-2" data-first-answer="tournament-reports">
      <h3 className="text-sm font-semibold">Series results</h3>
      {list(rows.slice(-4))}
      {rows.length > 4 && <details>
        <TextSummary className="mb-2">Earlier results ({rows.length - 4})</TextSummary>
        {list(rows.slice(0, -4))}
      </details>}
    </section>
  )
}
