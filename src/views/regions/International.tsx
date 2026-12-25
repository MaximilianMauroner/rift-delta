import { useEffect, useMemo, useState } from 'react'
import type { MatchHistoryState } from '../../browser/rankings/usePublicArtifacts'
import { LoadFailure } from '../../components/ui/load-failure'
import { LoadingState } from '../../components/ui/loading'
import { Select } from '../../components/ui/select'
import { isRegionPowerTeam, type RegionStrength } from '../../domains/rankings/read'
import type { PublicMatchHistoryEntry, PublicTeamStanding } from '../../domains/rankings/types'
import { formatDate, formatEventName } from '../../shared/display'
import { isUnresolvedSeries } from '../matches/seriesOutcome'

type Props = {
  regions: RegionStrength[]
  standings: Pick<PublicTeamStanding, 'team' | 'region' | 'league' | 'code'>[]
  state: MatchHistoryState
  request: (pages: number[]) => void
}

type Result = { date: string; event: string; a: string; b: string; home: string; away: string; wins: number; losses: number }

export function International({ regions, standings, state, request }: Props) {
  const catalog = state.status === 'ready' ? state.data.catalog : undefined
  const refs = useMemo(() => {
    const leagues = new Map(standings.map(team => [team.team, regions.find(region => isRegionPowerTeam(region, team))?.region]))
    return catalog?.series.flatMap(series => {
      const a = leagues.get(series.teamA.name)
      const b = leagues.get(series.teamB.name)
      return a && b && a !== b ? [{ series, a, b }] : []
    }) ?? []
  }, [catalog, regions, standings])
  const pages = useMemo(() => [...new Set(refs.map(ref => ref.series.page))], [refs])
  useEffect(() => { if (pages.length) request(pages) }, [pages, request])
  if (state.status === 'missing' || state.status === 'error') return <LoadFailure failure={state} />
  const loaded = state.status === 'ready' ? pages.map(page => state.data.pages[page]) : []
  const failure = loaded.find(page => page?.status === 'error' || page?.status === 'missing')
  if (failure?.status === 'error' || failure?.status === 'missing') return <LoadFailure failure={{ message: failure.message, retry: () => request(pages) }} />
  if (!catalog || loaded.some(page => page?.status !== 'ready')) return <LoadingState presentation="rows" label="Loading international series" />
  const games = new Map<string, PublicMatchHistoryEntry[]>()
  for (const page of loaded) {
    if (page?.status !== 'ready') continue
    for (const game of page.data.matches) games.set(game.seriesId, [...(games.get(game.seriesId) ?? []), game])
  }
  const rows = refs.flatMap(({ series, a, b }) => {
    const seriesGames = games.get(series.id)
    if (seriesGames?.length !== series.gameCount) return []
    const last = seriesGames.toSorted((x, y) => y.gameNumber - x.gameNumber)[0]
    if (!last || last.seriesState !== 'completed' || isUnresolvedSeries(last)) return []
    const reversed = last.teamA.id !== series.teamA.id
    return [{ a, b, home: series.teamA.name, away: series.teamB.name, date: series.datetimeUtc ?? series.date, event: series.event,
      wins: reversed ? last.seriesWinsB : last.seriesWinsA, losses: reversed ? last.seriesWinsA : last.seriesWinsB }]
  })
  if (!rows.length) return <p role="status">No completed cross-league series in this scope.</p>
  return <Results key={catalog.generatedAt + catalog.filter.season} rows={rows} regions={regions} />
}

function Results({ rows, regions }: { rows: Result[]; regions: RegionStrength[] }) {
  const leagues = regions.map(region => region.region)
  const [event, setEvent] = useState('')
  const [pair, setPair] = useState(() => leagues.slice(0, 2))
  const events = [...new Set(rows.map(row => row.event))]
  const matches = events.includes(event) ? rows.filter(row => row.event === event) : rows
  const sides = matches.flatMap(row => [row, { ...row, a: row.b, b: row.a, home: row.away, away: row.home, wins: row.losses, losses: row.wins }])
  const table = leagues.map(name => {
    const games = sides.filter(row => row.a === name)
    const wins = games.reduce((sum, row) => sum + (row.wins === row.losses ? .5 : Number(row.wins > row.losses)), 0)
    return { name, games, rate: games.length ? wins / games.length : -1 }
  }).sort((a, b) => b.rate - a.rate || b.games.length - a.games.length)
  const lead = table[0]
  // Standings can count series that the match list does not have. Name them only for the full list.
  const uncounted = matches === rows ? table.flatMap(({ name, games }) => {
    const region = regions.find(entry => entry.region === name)!
    const more = region.internationalWins + region.internationalLosses - games.length
    return more > 0 ? [{ name, more }] : []
  }) : []
  const selected = sides.find(row => row.a === pair[0] && row.b === pair[1]) ?? lead.games[0]
  const series = sides.filter(row => row.a === selected.a && row.b === selected.b)
  const pct = (rate: number) => rate < 0 ? '—' : Math.round(rate * 100) + '%'
  return <section className="intl-grid" aria-label="International series">
    <header data-first-answer="regions">
      <h2 className="section-title">{table.filter(row => row.rate === lead.rate).map(row => row.name).join(' · ')} won {pct(lead.rate)} of its series in the match list</h2>
      <Select aria-label="International event" value={events.includes(event) ? event : ''} onChange={e => setEvent(e.target.value)}>
        <option value="">All events</option>
        {events.map(name => <option key={name} value={name}>{formatEventName(name)}</option>)}
      </Select>
    </header>
    <table aria-label="Cross-league series records">
      <thead><tr><th scope="col">League</th>{leagues.map(name => <th key={name} scope="col">{name}</th>)}<th scope="col">Win %</th></tr></thead>
      <tbody>{table.map(({ name, games, rate }) => <tr key={name}>
        <th scope="row">{name}</th>
        {leagues.map(opponent => {
          const played = games.filter(row => row.b === opponent)
          if (!played.length) return <td key={opponent}>{name === opponent ? '' : '·'}</td>
          const wins = played.filter(row => row.wins > row.losses).length
          const losses = played.filter(row => row.wins < row.losses).length
          const draws = played.length - wins - losses
          return <td key={opponent}><button type="button" aria-pressed={name === selected.a && opponent === selected.b}
            aria-label={`${name} vs ${opponent}, ${wins} wins, ${losses} losses, ${draws} draws`}
            data-outcome={wins === losses ? 'even' : wins > losses ? 'win' : 'loss'} onClick={() => setPair([name, opponent])}>
            {wins}–{losses}{draws > 0 && <small>{draws} D</small>}
          </button></td>
        })}
        <th>{pct(rate)}</th>
      </tr>)}</tbody>
    </table>
    <small>{matches.length} completed series in the match list · Row vs column{matches.some(row => row.wins === row.losses) && ' · Draws count half'}</small>
    {uncounted.length > 0 && <small>Standings also count series that this list does not have: {uncounted.map(({ name, more }) => `${more} more for ${name}`).join(', ')}.</small>}
    <h3 className="subsection-title" aria-live="polite">{selected.a} vs {selected.b} · {series.length} series</h3>
    <ol className="intl-series">{series.map((row, i) => <li key={i} data-outcome={row.wins === row.losses ? 'even' : row.wins > row.losses ? 'win' : 'loss'}>
      <small>{formatDate(row.date)}<span>{formatEventName(row.event)}</span></small>
      <span>{row.home}</span><b>{row.wins}–{row.losses}</b><span>{row.away}</span>
    </li>)}</ol>
  </section>
}
