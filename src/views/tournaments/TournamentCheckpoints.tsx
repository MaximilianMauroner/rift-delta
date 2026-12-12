import { hashForModeAndScope, writeNavigationHash } from '../../browser/navigation'
import {
  checkpointOptionsForSeason, checkpointScope, hasRankingSnapshot, orderedSeasonYears, publishedPlayerScope, scopeToFilter, useRankingManifest,
  usePlayerDirectory, useRankingSnapshot, type PublicSnapshotState,
} from '../../browser/rankings/usePublicArtifacts'
import { TeamMark } from '../../components/TeamMark'
import { Select } from '../../components/ui/select'
import { ROLES } from '../../domains/rankings/observed-rosters'
import { playerDiscovery, playersForScope } from '../../domains/rankings/read'
import type { CompactPlayer, PublicRankingManifest, PublicTeamStanding, Role } from '../../domains/rankings/types'
import { formatDate, formatRating, teamKey } from '../../shared/display'
import { formatRatingMovement } from '../rankings/boardFormat'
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

export default function TournamentCheckpoints({ scope, compareScope }: { scope: string; compareScope: string | null }) {
  const manifest = useRankingManifest()
  if (manifest.status === 'error' || manifest.status === 'missing') return <p role="alert">{manifest.message}</p>
  if (manifest.status !== 'ready') return <p role="status">Loading checkpoints…</p>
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
    writeNavigationHash(`#tournaments?${query}`, 'navigate')
  }

  return <section className="mx-auto max-w-5xl space-y-4 px-[var(--page-x)] py-5">
    <h2 className="text-2xl font-bold tracking-tight">Compare checkpoints</h2>
    {from ? (
      <div className="grid gap-3 sm:grid-cols-2">
        <PeriodPicker label="From" periods={periods} value={from} onChange={next => compare(next, next === to ? from : to)} />
        <PeriodPicker label="To" periods={periods} value={to} onChange={next => compare(next === from ? to : from, next)} />
      </div>
    ) : <p>A second published ranking is needed to compare checkpoints.</p>}
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2 text-sm">
      <a className="font-semibold underline underline-offset-4" href={hashForModeAndScope('rankings', to.scope)}>Team rankings · {to.label}</a>
      <a className="font-semibold underline underline-offset-4" href={hashForModeAndScope('players', players)}>Players · {players === to.scope ? to.label : to.year}</a>
      {players !== to.scope && <span className="text-muted">No player snapshot for this checkpoint. The link opens the season.</span>}
    </div>
    {from ? <CheckpointChanges data={manifest.data} from={from} to={to} /> : null}
  </section>
}

function PeriodPicker({ label, periods, value, onChange }: {
  label: string; periods: Period[]; value: Period; onChange: (next: Period) => void
}) {
  return <label className="grid min-w-0 gap-1 text-sm font-medium text-muted">
    {label}
    <Select className="h-11 w-full min-w-0 max-w-none border-line font-semibold"
      value={value.scope} onChange={event => onChange(periods[event.target.selectedIndex])}>
      {periods.map(period => <option value={period.scope} key={period.scope}>{period.label}</option>)}
    </Select>
  </label>
}

function CheckpointChanges({ data, from, to }: { data: PublicRankingManifest; from: Period; to: Period }) {
  const first = scopeToFilter(from.scope)
  const last = scopeToFilter(to.scope)
  const before = useRankingSnapshot(data, first)
  const after = useRankingSnapshot(data, last)
  const directory = usePlayerDirectory(data, !first.checkpoint || !last.checkpoint)
  if (after.status === 'error' || after.status === 'missing') return <p role="alert">{after.message}</p>
  if (before.status === 'error' || before.status === 'missing') return <p role="alert">{before.message}</p>
  if (after.status !== 'ready' || before.status !== 'ready') return <p role="status">Loading rankings…</p>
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
    <RoleLeaders from={from} to={to}
      before={before.snapshot.checkpointPlayers ?? playersForScope(seasons, first)}
      after={after.snapshot.checkpointPlayers ?? playersForScope(seasons, last)} />
    <h3 className="text-lg font-semibold">Team Power</h3>
    <p className="text-sm text-muted" role="status">
      {start && end ? <>{formatDate(start)} to {formatDate(end)}. </> : null}
      {current.length ? <>World #1 by Power · <strong className="text-text">{current[0].team}</strong>
        {previous.length > 0 && teamKey(previous[0]) !== teamKey(current[0]) ? <> (was {previous[0].team})</> : null}</> : 'No eligible teams in this period.'}
    </p>
    {current.length ? <table className="w-full border-separate border-spacing-y-1 text-right text-sm tabular-nums" aria-label="Checkpoint ranking changes">
      <thead className="text-xs text-muted"><tr>
        <th className="pl-2 text-left">Team</th><th>Rank</th><th className="pl-2">Power</th><th className="pr-2" aria-label="Power change">Change</th>
      </tr></thead>
      <tbody>{rows.map(row => <ChangeRow key={teamKey(row.team)} {...row} maxChange={maxChange} />)}</tbody>
    </table> : null}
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
    <h3 className="text-lg font-semibold">Role leaders</h3>
    <table className="mt-2 w-full table-fixed text-left text-sm" aria-label="Role leaders">
      <thead className="text-xs text-muted"><tr>
        <th className="w-20">Role</th><th>{from.label}</th><th>{to.label}</th>
      </tr></thead>
      <tbody>{ROLES.map(role => <tr key={role} className="border-b border-line">
        <th scope="row" className="font-medium">{role}</th>
        <Leader player={previous.get(role)} period={from} />
        <Leader player={current.get(role)} period={to} />
      </tr>)}</tbody>
    </table>
  </section>
}

function Leader({ player, period }: { player?: CompactPlayer; period: Period }) {
  return <td>{player ? <a className="flex min-h-11 flex-wrap items-center gap-x-2 py-1 pr-1 wrap-anywhere hover:underline"
    href={`${hashForModeAndScope('players', period.scope)}&profile=${encodeURIComponent(player.id)}`}>
    <strong>{player.name}</strong><span className="text-xs text-muted">{player.teamCode ?? player.team}</span>
  </a> : '—'}</td>
}

function eligibleTeams(state: Extract<PublicSnapshotState, { status: 'ready' }>) {
  return state.snapshot.standings.filter(team => team.eligibility.eligible).sort((a, b) => a.rank - b.rank)
}

function ChangeRow({ team, previousRank, change, maxChange }: {
  team: PublicTeamStanding; previousRank?: number; change?: number; maxChange: number
}) {
  return <tr className="bg-raised">
    <th scope="row" className="rounded-l-xl py-2 pl-2 text-left">
      <span className="flex items-center gap-2">
        <TeamMark team={team.team} code={team.code} className="size-8 max-sm:hidden" />
        <span className="wrap-anywhere">{team.team}</span>
      </span>
    </th>
    <td className="pl-2 whitespace-nowrap">
      {previousRank ? <span className="text-muted">#{previousRank} → </span> : null}<b>#{team.rank}</b>
    </td>
    <td className="pl-2">{formatRating(team.rating)}</td>
    <td className="rounded-r-xl px-2 font-semibold">
      {change === undefined ? <span className="text-muted" title="No earlier eligible ranking">New<span className="sr-only"> to the eligible ranking since the starting checkpoint</span></span> : (
        <span className={change > 0 ? 'text-up' : change < 0 ? 'text-down' : 'text-muted'}>
          <span aria-hidden="true" className="relative mr-3 hidden h-2 w-32 rounded-full bg-surface align-middle lg:inline-block">
            <span className="absolute inset-y-0 rounded-full bg-current"
              style={{ left: `${50 + 50 * Math.min(0, change) / maxChange}%`, width: `${50 * Math.abs(change) / maxChange}%` }} />
          </span>
          <span className="inline-block lg:w-12">{formatRatingMovement(change)}</span>
        </span>
      )}
    </td>
  </tr>
}
