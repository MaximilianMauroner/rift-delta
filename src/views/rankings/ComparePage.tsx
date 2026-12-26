import { ChevronLeft, Plus } from 'lucide-react'
import { Suspense, useEffect, useRef } from 'react'
import type { TeamHistoryArtifactState } from '../../browser/rankings/usePublicArtifacts'
import { LoadFailure } from '../../components/ui/load-failure'
import { DataState } from '../../components/ui/data-state'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { PageShell } from '../../components/ui/page-shell'
import type { PublicMatchupModel } from '../../domains/rankings/read'
import type { PublicTournamentMovementShard, RankingSummaryStanding } from '../../domains/rankings/types'
import { Select } from '../../components/ui/select'
import { formatDate, teamKey } from '../../shared/display'
import { compareSeriesColors, EVENT_COMPARE_ROWS, matchupPair, TEAM_COMPARE_ROWS, teamCompareColumns } from './compareAnalysisData'
import { CompareTable } from './CompareTable'
import { HeadToHead, PowerScale } from './HeadToHead'
import { TeamCompareAnalysis } from './routeLoading'

/** The team comparison on its own page: who would win, the Power bands, the table, then the history. */
export function ComparePage({
  teams,
  model,
  historyState,
  scopeLabel,
  ratedOn,
  tournament,
  failure,
  pair,
  onChoosePair,
  onClose,
  onRemove,
}: {
  teams: RankingSummaryStanding[]
  model?: PublicMatchupModel
  historyState: TeamHistoryArtifactState
  scopeLabel: string
  /** The day the scope's ratings are from. */
  ratedOn?: string
  /** Set when the comparison comes from an event board: every number is then from the event's last rated day. */
  tournament?: PublicTournamentMovementShard
  /** The event's ratings did not load. The season's must not stand in for them, so nothing is compared. */
  failure?: { message: string; retry: () => void }
  pair?: readonly [string, string]
  onChoosePair: (home: string, away: string) => void
  onClose: () => void
  onRemove: (id: string) => void
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
    headingRef.current?.focus({ preventScroll: true })
  }, [])
  const columns = teamCompareColumns(teams)
  const day = tournament?.boundaryDate ?? ratedOn
  const date = day ? formatDate(day) : undefined
  const uncertaintyDate = tournament && ratedOn ? formatDate(ratedOn) : undefined
  const matchup = matchupPair(teams, pair)
  // Each team keeps its colour from the table and the trend chart, whichever pair is shown.
  const colors = compareSeriesColors(teams.map((team) => team.league))
  const colorOf = (team: RankingSummaryStanding) => colors[teams.indexOf(team)]

  return (
    <PageShell className="compare-page gap-3" role="region" aria-label="Team comparison">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pt-3 text-sm">
        <Button type="button" variant="ghost" size="sm" className="-ml-2 h-control gap-1 px-2 font-semibold text-focus" onClick={onClose} aria-label="Back to rankings">
          <ChevronLeft size={16} aria-hidden="true" />
          Rankings
        </Button>
        <h1 ref={headingRef} tabIndex={-1} className="page-title outline-none">Comparison</h1>
        {failure ? null : <span className="ml-auto text-xs text-muted">{tournament?.label ?? scopeLabel}{date ? ` · ratings on ${date}` : ''}</span>}
      </div>
      {failure ? <LoadFailure failure={failure} note="The comparison needs the event's own ratings." /> : teams.length === 0 ? (
        <DataState icon={<Plus size={26} aria-hidden="true" />} title="Nothing selected yet" action={<Button type="button" variant="outline" onClick={onClose}>Pick teams on the board</Button>}>
          Tick Compare on two teams to see who would win.
        </DataState>
      ) : (
        <>
          {matchup ? (
            <>
              {teams.length > 2 ? <MatchupPicker teams={teams} home={matchup[0]} away={matchup[1]} onChoose={onChoosePair} /> : null}
              <HeadToHead home={matchup[0]} away={matchup[1]} colors={[colorOf(matchup[0]), colorOf(matchup[1])]} model={model} date={date} event={Boolean(tournament)} uncertaintyDate={uncertaintyDate} />
            </>
          ) : (
            <p className="text-sm text-muted">Pick one more team on the board to see who would win.</p>
          )}
          {teams.length >= 2 ? <PowerScale teams={teams} model={model} date={date} event={Boolean(tournament)} /> : null}
          <CompareTable entities={teams} columns={columns} rows={tournament ? EVENT_COMPARE_ROWS : TEAM_COMPARE_ROWS} onRemove={onRemove} />
          <Suspense fallback={<LoadingState label="Loading team comparison" />}>
            <TeamCompareAnalysis teams={teams} historyState={historyState} tournament={tournament} />
          </Suspense>
        </>
      )}
    </PageShell>
  )
}

/** With three or four teams the reader picks which two "Who would win" matches. The pair is part of the address. */
function MatchupPicker({ teams, home, away, onChoose }: {
  teams: readonly RankingSummaryStanding[]
  home: RankingSummaryStanding
  away: RankingSummaryStanding
  onChoose: (home: string, away: string) => void
}) {
  const homeKey = teamKey(home)
  const awayKey = teamKey(away)
  // Picking the other side's team swaps the two sides instead of matching a team against itself.
  const chooseHome = (key: string) => onChoose(key, key === awayKey ? homeKey : awayKey)
  const chooseAway = (key: string) => onChoose(key === homeKey ? awayKey : homeKey, key)
  const options = teams.map((team) => <option key={teamKey(team)} value={teamKey(team)}>{team.team}</option>)
  return (
    <fieldset className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-x-2 sm:max-w-[520px]">
      <legend className="mb-1.5 text-sm font-semibold text-text">Who would win</legend>
      <label className="grid min-w-0 gap-1 text-xs text-muted">
        First team
        <Select className="w-full min-w-0 max-w-none" value={homeKey} onChange={(event) => chooseHome(event.target.value)}>{options}</Select>
      </label>
      <span className="pb-2 text-sm text-muted">vs</span>
      <label className="grid min-w-0 gap-1 text-xs text-muted">
        Second team
        <Select className="w-full min-w-0 max-w-none" value={awayKey} onChange={(event) => chooseAway(event.target.value)}>{options}</Select>
      </label>
    </fieldset>
  )
}
