import { TextSummary } from '../../../components/ui/text-toggle'
import { TeamMark } from '../../../components/TeamMark'
import type { TournamentReport, TournamentReportTeam } from '../../../domains/rankings/tournament-reports'
import { formatDate } from '../../../shared/display'
import { reportGameTimes } from './reportStage'

export function TeamRun({ team, report }: { team: TournamentReportTeam; report: TournamentReport }) {
  // Published games have no series ID. Aggregate only by date and opponent.
  const times = reportGameTimes(report)
  const days = new Map<string, { date: string; opponent: string; wins: number; losses: number; unknown: number }>()
  for (const game of report.games ?? []) {
    if (!game.sides.some(side => side.teamId === team.id)) continue
    const opponent = game.sides.find(side => side.teamId !== team.id)?.teamId
    if (!opponent) continue
    const key = game.date + opponent
    const played = times.get(game.matchId) ?? game.date
    const day = days.get(key) ?? { date: played, opponent, wins: 0, losses: 0, unknown: 0 }
    // Dated by the last game, as in Matches.
    if (played > day.date) day.date = played
    if (game.winnerId === team.id) day.wins++
    else if (game.winnerId === opponent) day.losses++
    else day.unknown++
    days.set(key, day)
  }
  if (!days.size) return null
  const rows = [...days.values()].sort((a, b) => a.date.localeCompare(b.date))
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
    <section aria-label="Results by day and opponent" className="grid min-w-0 gap-2" data-first-answer="tournament-reports">
      <h3 className="text-sm font-semibold">Results by day</h3>
      {list(rows.slice(-4))}
      {rows.length > 4 && <details>
        <TextSummary className="mb-2">Earlier results ({rows.length - 4})</TextSummary>
        {list(rows.slice(0, -4))}
      </details>}
    </section>
  )
}
