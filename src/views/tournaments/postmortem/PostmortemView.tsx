import { TextSummary } from '../../../components/ui/text-toggle'
import { TriangleAlert } from 'lucide-react'
import { useEffect, type MouseEvent } from 'react'
import {
  useTournamentReport,
  useTournamentReports,
} from '../../../browser/tournament-reports/useTournamentReports'
import {
  selectTournamentReport,
  useTournamentReportAddress,
} from '../../../browser/tournament-reports/navigation'
import { Alert } from '../../../components/ui/alert'
import { Button } from '../../../components/ui/button'
import { LoadingState } from '../../../components/ui/loading'
import { Select } from '../../../components/ui/select'
import {
  resolveReportSelection,
  type TournamentReport,
  type TournamentReportIndex,
} from '../../../domains/rankings/tournament-reports'
import { useFocusHandoff } from '../../matches/useFocusHandoff'
import { TeamRun } from './TeamRun'
import { TeamReportCard } from './TeamReportCard'
import { PlayerEvidence } from './PlayerEvidence'
import { EventOverview } from './EventOverview'
import { TeamFieldPosition, TeamGameSwings } from './TeamFieldPosition'
import { formatDate } from '../../../shared/display'
import { plainError } from '../../../shared/errors'

export function PostmortemView({ onEditionChange }: { onEditionChange: (edition: string | undefined) => void }) {
  const { state, retry } = useTournamentReports()
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-catalog-retry], #report-event'))
  const retryCatalog = (event: MouseEvent<HTMLElement>) => { handOffFocus(event); retry() }
  return (
    <section
      className="grid min-w-0 gap-3 px-[var(--page-x)] pt-3 pb-5"
      aria-label="Tournament and split reports"
    >
      {state.status !== 'ready' ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="section-title">Tournament and split reports</h2>
          <Button variant="outline" onClick={retryCatalog}>
            Refresh reports
          </Button>
        </div>
      ) : null}
      {state.status === 'loading' ? (
        <LoadingState presentation="inline" label="Loading report catalog…" />
      ) : state.status === 'unavailable' ? (
        <Alert data-first-answer="tournament-reports" role="status">
          Tournament reports are unavailable in this published generation.{' '}
          <Button variant="outline" data-catalog-retry onClick={retryCatalog}>
            Retry catalog
          </Button>
        </Alert>
      ) : state.status === 'error' ? (
        <Alert data-first-answer="tournament-reports" variant="warning" role="alert"><TriangleAlert aria-hidden="true" /><div className="min-w-0">
          Report catalog could not be loaded. {plainError(state.message)}{' '}
          <Button variant="outline" data-catalog-retry onClick={retryCatalog}>
            Retry catalog
          </Button>
        </div></Alert>
      ) : (
        <ReportCatalog index={state.data} retryCatalog={retryCatalog} onEditionChange={onEditionChange} />
      )}
    </section>
  )
}

function ReportCatalog({
  index,
  retryCatalog,
  onEditionChange,
}: {
  index: TournamentReportIndex
  retryCatalog: (event: MouseEvent<HTMLElement>) => void
  onEditionChange: (edition: string | undefined) => void
}) {
  const query = useTournamentReportAddress()
  const requested = query.get('event')
  const scheduleEdition = query.get('edition')
  const matchingEdition = index.tournaments.find((event) => event.id === scheduleEdition)
  const entry =
    requested === null
      ? matchingEdition ?? (scheduleEdition || query.has('scheduleEvent') ? undefined : index.tournaments[0])
      : index.tournaments.find((event) => event.id === requested)
  const { state, retry } = useTournamentReport(index, entry)
  const handOffFocus = useFocusHandoff(() => state.status === 'loading' ? null : document.querySelector<HTMLElement>('[data-report-retry], #report-team'))
  const edition = entry?.id
  useEffect(() => {
    onEditionChange(edition)
  }, [edition, onEditionChange])
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor="report-event" className="text-sm font-semibold">
          Competition report
        </label>
        <Select
          id="report-event"
          className="h-auto max-w-full border-transparent bg-transparent py-1 pl-0 text-xl font-semibold text-text sm:text-2xl"
          value={entry?.id ?? ''}
          onChange={(event) =>
            selectTournamentReport({ event: event.target.value, changeEdition: true })
          }
        >
          {!entry ? <option value="">Choose a report</option> : null}
          {index.tournaments.map((event) => (
            <option key={event.id} value={event.id}>
              {event.label}
            </option>
          ))}
        </Select>
        {state.status === 'ready' && syntheticReport(state.data) ? (
          <p role="status" className="min-w-[7.5rem] flex-1 text-xs leading-snug text-[var(--warn)]"><TriangleAlert aria-hidden="true" className="mr-1 inline size-4 align-text-bottom" />
            Synthetic test fixture. These player stats and results are
            synthetic.
          </p>
        ) : null}
      </div>
      {!entry ? (
        <Alert data-first-answer="tournament-reports" role="status">
          {requested !== null
            ? 'No report matches this event link.'
            : 'No report is available for this competition. Choose another competition above.'}
        </Alert>
      ) : state.status === 'loading' ? (
        <LoadingState presentation="inline" label={`Loading ${entry.label} report…`} />
      ) : state.status === 'unavailable' ? (
        <Alert data-first-answer="tournament-reports" role="status">
          This report artifact is unavailable.{' '}
          <Button variant="outline" data-report-retry onClick={(event) => { handOffFocus(event); retry() }}>
            Retry report
          </Button>
        </Alert>
      ) : state.status === 'error' ? (
        <Alert data-first-answer="tournament-reports" variant="warning" role="alert"><TriangleAlert aria-hidden="true" /><div className="min-w-0">
          This report could not be loaded. {plainError(state.message)}{' '}
          <Button variant="outline" data-report-retry onClick={(event) => { handOffFocus(event); retry() }}>
            Retry report
          </Button>
        </div></Alert>
      ) : (
        <ReportBody report={state.data} />
      )}
      <div>
        <Button variant="outline" size="sm" onClick={retryCatalog}>
          Refresh reports
        </Button>
      </div>
    </>
  )
}

function syntheticReport(report: TournamentReport) {
  return report.provenance.dataMode === 'seeded-sample' || report.provenance.providers.includes('seed')
}

function ReportBody({ report }: { report: TournamentReport }) {
  const query = useTournamentReportAddress()
  const selection = resolveReportSelection(report, {
    team: query.get('team') ?? undefined,
    player: query.get('player') ?? undefined,
  })
  const { coverage } = report
  const players = new Set(report.teams.flatMap((team) => team.participants.map((player) => player.playerId))).size
  const coverageCaption = <>
    {coverage.observedGames} games · {coverage.observedTeams} teams · {players} players ·{' '}
    <time dateTime={coverage.since} className="whitespace-nowrap">{formatDate(coverage.since)}</time> to <time dateTime={coverage.through} className="whitespace-nowrap">{formatDate(coverage.through)}</time>
  </>
  return (
    <>
      <h2 className="sr-only">{report.label}</h2>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor="report-team" className="text-sm font-semibold">
          Report team
        </label>
        <Select
          id="report-team"
          value={selection.kind === 'ready' ? (selection.team?.id ?? '') : ''}
          onChange={(event) =>
            selectTournamentReport({
              event: report.id,
              team: event.target.value,
            })
          }
        >
          {selection.kind !== 'ready' ? (
            <option value="">Choose a team</option>
          ) : null}
          {report.teams.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </Select>
      </div>
      {selection.kind === 'ready' && selection.team && report.games && <TeamRun team={selection.team} report={report} />}
      {selection.kind !== 'ready' ? (
        <Alert data-first-answer="tournament-reports" role="status">
          {selection.kind === 'missing-player'
            ? 'No participant matches this player link.'
            : selection.kind === 'missing-team'
              ? 'No team matches this team link.'
              : 'The player and team in this link do not match.'}{' '}
          Choose a team to continue.
        </Alert>
      ) : selection.team ? (
        <div className="grid min-w-0 items-start gap-3 [&_[data-slot=card]]:rounded-lg xl:grid-cols-2 xl:grid-rows-[auto_auto_1fr]">
          <TeamReportCard
            team={selection.team}
            selected={selection.player?.key}
            onSelect={(player) =>
              selectTournamentReport({
                event: report.id,
                team: player.teamId,
                player: player.key,
              })
            }
          />
          <div className="min-w-0 xl:col-start-2 xl:row-span-3 xl:row-start-1">
            {selection.player ? (
              <PlayerEvidence
                key={selection.player.key}
                player={selection.player}
                teams={report.teams}
              />
            ) : (
              <Alert data-first-answer="tournament-reports" role="status">
                No player roster observations are available for this team.
              </Alert>
            )}
          </div>
          {report.games ? (
            <>
              <TeamFieldPosition report={report} team={selection.team} />
              <TeamGameSwings report={report} team={selection.team} />
            </>
          ) : null}
        </div>
      ) : null}
      {report.games ? (
        <EventOverview
          report={report}
          caption={coverageCaption}
          onSelectTeam={(team) => {
            selectTournamentReport({ event: report.id, team })
            document.getElementById('report-team')?.focus()
          }}
        />
      ) : (
        <Alert data-first-answer="tournament-reports" role="status">
          {coverageCaption}.
          No game records in this report.
        </Alert>
      )}
      <details className="min-w-0 wrap-anywhere border-t border-line pt-3 text-xs text-muted">
        <TextSummary>Method and source provenance</TextSummary>
        <div className="mt-3 grid gap-2">
          <p>Official event completion is unknown. Team, opponent and game context affect results.</p>
          <p>Role averages include games across teams. Lineups, gold trends and results use the selected team.</p>
          <p>Missing values are excluded from each average. Ties use unrounded values.</p>
          <p>Gold at 15 sums all five lane differences. Change after 15 is the final lead minus that sum.</p>
          <p>Likely ranges use 95% Wilson intervals. They describe observed games.</p>
          <p>Field comparisons require three games. Above or below average starts at 0.5 population SD from the mean.</p>
          <p>
            Data mode {report.provenance.dataMode} · Input digest{' '}
            {report.provenance.inputDigest}
          </p>
          <p>
            Providers {report.provenance.providers.join(', ')} · Files{' '}
            {report.provenance.files.join(', ') || 'No file names supplied'}
          </p>
        </div>
      </details>
    </>
  )
}
