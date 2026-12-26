import { routeHref, scopedHref, writeAddress } from '../../browser/navigation'
import {
  checkpointOptionsForSeason, checkpointScope, hasRankingSnapshot, orderedSeasonYears, publishedPlayerScope, scopeToFilter, useRankingManifest,
  usePlayerDirectory, useRankingSnapshot, type PublicSnapshotState,
} from '../../browser/rankings/usePublicArtifacts'
import type { ReactNode, RefObject, SyntheticEvent } from 'react'
import { TriangleAlert } from 'lucide-react'
import { TeamMark } from '../../components/TeamMark'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { ROLES } from '../../domains/rankings/observed-rosters'
import { playerDiscovery, playersForScope } from '../../domains/rankings/read'
import type { CompactPlayer, PublicRankingManifest, PublicTeamStanding, Role } from '../../domains/rankings/types'
import { formatDate, formatRating, teamKey } from '../../shared/display'
import { plainError } from '../../shared/errors'
import { formatRatingMovement } from '../rankings/boardFormat'
import { useHeldFocus, useRemountRetry } from '../matches/useFocusHandoff'
import { checkpointName } from '../../browser/rankings/checkpointLabels'

type Period = { scope: string; year: string; label: string; end?: string }

function periodsFor(data: PublicRankingManifest): Period[] {
  return orderedSeasonYears(data).flatMap(year => {
    const season = `season:${year}`
    const periods: Period[] = []
    if (hasRankingSnapshot(data, season)) {
      periods.push({ scope: season, year, label: `${year} season`, end: data.coverage?.latestMatchDate?.startsWith(year) ? data.coverage.latestMatchDate : undefined })
    }
    for (const checkpoint of checkpointOptionsForSeason(data, year).reverse()) {
      periods.push({
        scope: checkpointScope(year, checkpoint.id), year, end: checkpoint.endDate,
        label: `${year} · ${checkpointName(checkpoint)}${checkpoint.ongoing ? ' (in progress)' : ''}`,
      })
    }
    return periods
  })
}

type Retry = { heldRef: RefObject<boolean>; retry: (event: SyntheticEvent<HTMLElement>) => void }

export default function TournamentCheckpoints(props: { scope: string; compareScope: string | null }) {
  const { attempt, heldRef, retry } = useRemountRetry()
  return <Checkpoints key={attempt} {...props} heldRef={heldRef} retry={retry} />
}

/** A failed file, with the page's Retry. */
function Failed({ children, className, retry }: { children: ReactNode; className?: string; retry: Retry['retry'] }) {
  return <Alert variant="warning" role="alert" className={className}><TriangleAlert aria-hidden="true" /><div className="min-w-0">
    {children} <Button variant="outline" size="sm" className="ml-2" data-checkpoint-retry onClick={retry}>Retry</Button>
  </div></Alert>
}

function Checkpoints({ scope, compareScope, heldRef, retry }: { scope: string; compareScope: string | null } & Retry) {
  const manifest = useRankingManifest()
  // While the checkpoints load, only a failed catalog takes focus back here. The comparison does the rest.
  useHeldFocus(heldRef, () => manifest.status === 'error' || manifest.status === 'missing' ? document.querySelector<HTMLElement>('[data-checkpoint-retry]') : null)
  if (manifest.status === 'error' || manifest.status === 'missing') return <Failed className="mx-[var(--page-x)] mt-3 w-auto" retry={retry}>{plainError(manifest.message)}</Failed>
  if (manifest.status !== 'ready') return <LoadingState presentation="inline" className="px-[var(--page-x)] py-5" label="Loading checkpoints…" />
  const periods = periodsFor(manifest.data)
  const to = periods.find(period => period.scope === scope) ?? periods[0]
  if (!to) return <p className="p-4">No published rankings yet.</p>
  const players = publishedPlayerScope(manifest.data, to.scope)
  const earlier = periods.slice(periods.indexOf(to) + 1)
  const from = periods.find(period => period.scope === compareScope && period !== to)
    ?? earlier.find(period => !to.end || period.end !== to.end)
    ?? periods.find(period => period !== to)

  function compare(start: Period, finish: Period) {
    const query = new URLSearchParams({ view: 'checkpoints', scope: finish.scope, compareScope: start.scope })
    writeAddress(routeHref('tournaments', query), 'navigate')
  }

  return <section className="@container mx-auto w-full max-w-5xl space-y-4 px-[var(--page-x)] py-5">
    <h2 className="section-title">Compare checkpoints</h2>
    {from ? (
      <div className="grid gap-3 sm:grid-cols-2">
        <PeriodPicker label="From" periods={periods} value={from} onChange={next => compare(next, next === to ? from : to)} />
        <PeriodPicker label="To" periods={periods} value={to} onChange={next => compare(next === from ? to : from, next)} />
      </div>
    ) : <p>A second published ranking is needed to compare checkpoints.</p>}
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2 text-sm">
      <a className="text-link" href={scopedHref('rankings', to.scope)}>Team rankings · {to.label}</a>
      <a className="text-link" href={scopedHref('players', players)}>Players · {players === to.scope ? to.label : to.year}</a>
      {players !== to.scope && <span className="text-muted">No player snapshot for this checkpoint. The link opens the season.</span>}
    </div>
    {from ? <CheckpointChanges data={manifest.data} from={from} to={to} heldRef={heldRef} retry={retry} /> : null}
  </section>
}

function PeriodPicker({ label, periods, value, onChange }: {
  label: string; periods: Period[]; value: Period; onChange: (next: Period) => void
}) {
  return <label className="grid min-w-0 gap-1 text-sm font-semibold text-muted">
    {label}
    <Select className="w-full min-w-0 max-w-none font-normal"
      value={value.scope} onChange={event => onChange(periods[event.target.selectedIndex])}>
      {periods.map(period => <option value={period.scope} key={period.scope}>{period.label}</option>)}
    </Select>
  </label>
}

function CheckpointChanges({ data, from, to, heldRef, retry }: { data: PublicRankingManifest; from: Period; to: Period } & Retry) {
  const first = scopeToFilter(from.scope)
  const last = scopeToFilter(to.scope)
  const before = useRankingSnapshot(data, first)
  const after = useRankingSnapshot(data, last)
  const directory = usePlayerDirectory(data, !first.checkpoint || !last.checkpoint)
  const loading = [before, after, directory].some(state => state.status === 'loading')
  useHeldFocus(heldRef, () => loading ? null : document.querySelector<HTMLElement>('[data-checkpoint-retry], #checkpoint-changes'))
  if (after.status === 'error' || after.status === 'missing') return <Failed retry={retry}>{plainError(after.message)}</Failed>
  if (before.status === 'error' || before.status === 'missing') return <Failed retry={retry}>{plainError(before.message)}</Failed>
  if (after.status !== 'ready' || before.status !== 'ready') return <LoadingState presentation="inline" label="Loading rankings…" />
  const previous = eligibleTeams(before)
  const current = eligibleTeams(after)
  const byTeam = new Map(previous.map(team => [teamKey(team), team]))
  const rows = current.map(team => {
    const prior = byTeam.get(teamKey(team))
    return { team, previousRank: prior?.rank, change: prior && Math.round(team.rating - prior.rating) }
  })
  const maxChange = Math.max(1, ...rows.map(row => Math.abs(row.change ?? 0)))
  const start = before.snapshot.rollingWindow?.endDate ?? from.end
  const end = after.snapshot.rollingWindow?.endDate ?? to.end
  const seasons = directory.status === 'ready' ? directory.data : undefined
  return <>
    {directory.status === 'error' || directory.status === 'missing' ? <Failed retry={retry}>Role leaders could not be loaded. {plainError(directory.message)}</Failed> : null}
    <RoleLeaders from={from} to={to}
      before={before.snapshot.checkpointPlayers ?? playersForScope(seasons, first)}
      after={after.snapshot.checkpointPlayers ?? playersForScope(seasons, last)} />
    <h3 id="checkpoint-changes" className="subsection-title">Team Power</h3>
    <p className="text-sm text-muted" role="status">
      {start && end ? <>{formatDate(start)} to {formatDate(end)}. </> : null}
      {current.length ? <>World #1 by Power · <strong className="text-text">{current[0].team}</strong>
        {previous.length > 0 && teamKey(previous[0]) !== teamKey(current[0]) ? <> (was {previous[0].team})</> : null}</> : 'No eligible teams in this period.'}
    </p>
    {current.length ? <p className="text-xs text-muted">Change compares each team's Power at the end of those two days. A team's own chart uses its Power right after each match, so its change can differ.</p> : null}
    {current.length ? <Table className="text-right text-sm tabular-nums" aria-label="Checkpoint ranking changes">
      <TableHeader className="text-xs text-muted"><TableRow>
        <TableHead className="pl-2 text-left">Team</TableHead><TableHead className="text-right">Rank</TableHead><TableHead className="pl-2 text-right">Power</TableHead><TableHead className="pr-2 text-right" aria-label="Power change">Change</TableHead>
      </TableRow></TableHeader>
      <TableBody>{rows.map(row => <ChangeRow key={teamKey(row.team)} {...row} maxChange={maxChange} />)}</TableBody>
    </Table> : null}
  </>
}

function leadersByRole(players: CompactPlayer[]) {
  const scores = playerDiscovery(players, [])
  const leaders = new Map<Role, CompactPlayer>()
  for (const player of players.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const score = scores.get(player.id)?.score
    const leader = leaders.get(player.role)
    if (score !== undefined && (!leader || score > scores.get(leader.id)!.score)) leaders.set(player.role, player)
  }
  return leaders
}

function RoleLeaders({ from, to, before, after }: { from: Period; to: Period; before: CompactPlayer[]; after: CompactPlayer[] }) {
  if (!before.length || !after.length) return null
  const previous = leadersByRole(before)
  const current = leadersByRole(after)
  if (!previous.size || !current.size) return null
  return <section>
    <h3 className="subsection-title">Role leaders</h3>
    <Table className="mt-2 table-fixed text-left text-sm @max-3xs:table-auto @max-3xs:[&_:is(th,td)]:px-1" aria-label="Role leaders">
      <TableHeader className="text-xs text-muted"><TableRow>
        <TableHead className="w-20">Role</TableHead><TableHead className="py-1 whitespace-normal">{from.label}</TableHead><TableHead className="py-1 whitespace-normal">{to.label}</TableHead>
      </TableRow></TableHeader>
      <TableBody>{ROLES.map(role => <TableRow key={role}>
        <TableRowHead className="font-semibold">{role}</TableRowHead>
        <Leader player={previous.get(role)} period={from} />
        <Leader player={current.get(role)} period={to} />
      </TableRow>)}</TableBody>
    </Table>
  </section>
}

function Leader({ player, period }: { player?: CompactPlayer; period: Period }) {
  return <TableCell>{player ? <a className="flex min-h-touch flex-wrap items-center gap-x-2 py-1 pr-1 wrap-anywhere hover:underline"
    href={`${scopedHref('players', period.scope)}&profile=${encodeURIComponent(player.id)}`}>
    <strong>{player.name}</strong><span className="text-xs text-muted">{player.teamCode ?? player.team}</span>
  </a> : '—'}</TableCell>
}

function eligibleTeams(state: Extract<PublicSnapshotState, { status: 'ready' }>) {
  return state.snapshot.standings.filter(team => team.eligibility.eligible).sort((a, b) => a.rank - b.rank)
}

function ChangeRow({ team, previousRank, change, maxChange }: {
  team: PublicTeamStanding; previousRank?: number; change?: number; maxChange: number
}) {
  return <TableRow>
    <TableRowHead className="py-2 whitespace-normal">
      <span className="flex items-center gap-2">
        <TeamMark team={team.team} code={team.code} className="size-8 max-sm:hidden" />
        <span className="wrap-anywhere @max-3xs:min-w-[5.5rem]">{team.team}</span>
      </span>
    </TableRowHead>
    <TableCell className="pl-2 whitespace-nowrap">
      {previousRank ? <span className="text-muted">#{previousRank} → </span> : null}<b>#{team.rank}</b>
    </TableCell>
    <TableCell className="pl-2">{formatRating(team.rating)}</TableCell>
    <TableCell className="px-2 font-semibold">
      {change === undefined ? <span className="text-muted" title="No earlier eligible ranking">New<span className="sr-only"> to the eligible ranking since the starting checkpoint</span></span> : (
        <span className={change > 0 ? 'text-up' : change < 0 ? 'text-down' : 'text-muted'}>
          <span aria-hidden="true" className="relative mr-3 hidden h-2 w-32 rounded-full bg-surface align-middle lg:inline-block">
            <span className="absolute inset-y-0 rounded-full bg-current"
              style={{ left: `${50 + 50 * Math.min(0, change) / maxChange}%`, width: `${50 * Math.abs(change) / maxChange}%` }} />
          </span>
          <span className="inline-block lg:w-12">{formatRatingMovement(change)}</span>
        </span>
      )}
    </TableCell>
  </TableRow>
}
