import { useCallback } from 'react'
import { z } from 'zod'
import { useResource } from '../../browser/useResource'
import type { PersonalHistory } from '../../domains/champions/personal'
import { analyzeProfile } from '../../domains/champions/pool'
import { ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { championName } from '../../domains/coach/catalog'
import { formatPct, formatSignedPp } from '../champions/format'
import { counted } from './count'
import type { ChampionPool } from './storage'

const record = z.object({ games: z.int().positive(), wins: z.int().nonnegative() })
const strength = record.extend({ adjustedStrength: z.number().min(0).max(1) })
const analysis = z.object({
  championStrength: z.array(strength.extend({ champion: z.int() })),
  hardestMatchups: z.array(strength.extend({ laneOpponent: z.string() })),
  recommendedPoolBans: z.array(z.string()),
  recurringMistakes: z.array(z.object({ pattern: z.string(), games: z.int() })),
  patchImpact: z.array(strength.extend({ patch: z.string(), deltaPp: z.number().nullable() })),
}).partial()

async function loadAnalysis(body: string, signal: AbortSignal) {
  const response = await fetch('/api/coach/profile/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
  })
  if (response.ok) return analysis.parse(await response.json())
}

function useProfileAnalysis(body: string) {
  const load = useCallback((signal: AbortSignal) => loadAnalysis(body, signal), [body])
  return useResource(load, 'No profile analysis').state
}

export function ProfileInsights({ history, index, pool, noIndex }: {
  history: PersonalHistory; index?: PublishedChampionsIndex; pool: ChampionPool
  /** Why there is no `index`: it failed to load, or none is published. */
  noIndex?: 'error' | 'missing'
}) {
  const { matches, account: { platform } } = history
  const championIds = pool.map(row => row.championId)
  const report = analyzeProfile(matches, championIds, platform, index)
  const games = new Map(matches.map(match => [Date.parse(match.startedAt), {
    matchId: match.matchId, teamId: match.participants[match.selfIndex].teamId,
    gameEndTimestamp: Date.parse(match.startedAt) + match.durationSeconds * 1000,
  }]))
  const state = useProfileAnalysis(JSON.stringify({ matches: report.observations.map(row => ({
    ...row, ...games.get(row.gameCreation),
  })) }))
  const remote = state.status === 'ready' ? state.data : {}
  const allInPool = report.observations.every(row => championIds.includes(row.champion))
  const remoteBans = allInPool ? remote.recommendedPoolBans?.map(Number).filter(id => id > 0 && !championIds.includes(id)) : undefined
  const name = (id: number) => index?.champions[id]?.name ?? championName(id)
  const result = (row: z.infer<typeof record>) => formatPct(row.wins / row.games) + ' · ' + counted(row.games, 'game')
  // Only opponents who held the player below the expected rate are hard; one that rounds to 0.0 pp is not.
  const hardest = report.matchups.filter(row => row.aboveExpected != null && row.aboveExpected < -.0005)
  const baselineGap = !noIndex ? 'No matching baseline' : noIndex === 'missing' ? 'No baseline published' : 'Baseline not loaded'
  const poolHint = (none: string) => pool.length ? none : 'Add champions to your pool to compare results.'
  function results(rows: typeof report.strength, opponent = false) {
    const estimate = (id: number) => opponent
      ? remote.hardestMatchups?.find(row => Number(row.laneOpponent) === id)?.adjustedStrength
      : remote.championStrength?.find(row => row.champion === id)?.adjustedStrength
    return rows.slice(0, 5).map(row => <li key={row.championId}>
      <b>{name(row.championId)}</b><span>{result(row)}<small>{row.aboveExpected == null ? baselineGap :
        formatSignedPp(row.aboveExpected) + ' vs expected · ' + counted(row.comparable, 'game')}</small>
        {row.comparable === row.games && estimate(row.championId) != null && <small>Model strength {formatPct(estimate(row.championId)!)}</small>}
      </span>
    </li>)
  }
  return <div className="pool-insights">
    <section>
      <h2>Opponent-adjusted strength</h2>
      <p>Your win rate compared with the expected win rate against the opposing role’s champion in the same patch, region and queue.</p>
      <ul>{results(report.strength)}</ul>
      <h3>Hardest matchups</h3>
      <ul>{results(hardest, true)}</ul>
      {!hardest.length && <p>{!report.matchups.length ? 'No matched lane opponents.'
        : noIndex ? baselineGap + ', so no matchup can be compared.'
        : report.matchups.every(row => row.aboveExpected == null) ? 'No lane opponent has a matching baseline.'
        : 'No lane opponent held you below the expected win rate.'}</p>}
    </section>
    <section>
      <h2>Suggested bans for your pool</h2>
      <p>Enemies faced at least twice with more losses than wins, ordered by excess losses across your pool.</p>
      <ul>{report.bans.slice(0, 5).map(row => <li key={row.championId}><b>{name(row.championId)}</b>{result(row)}</li>)}</ul>
      {!!remoteBans?.length && <p>Model lane bans · {remoteBans.map(name).join(', ')}</p>}
      {!report.bans.length && !remoteBans?.length && <p>{poolHint('No enemy fits this in the games with your pool.')}</p>}
    </section>
    <section>
      <h2>Recurring mistakes and follow-up</h2>
      <p>Review games with at least three deaths per ten minutes twice in a row on the same pick and role. Check how often you stayed below that rate afterward.</p>
      <ul>{report.mistakes.map(row => <li key={row.championId + row.role}><b>{name(row.championId)} · {ROLE_LABELS[row.role as Role] ?? row.role}</b>
        {row.opportunities ? row.improved + ' of ' + row.opportunities + ' below' : 'Awaiting follow-up'}</li>)}</ul>
      {remote.recurringMistakes?.map(row => <p key={row.pattern}>{row.pattern} · {counted(row.games, 'game')}</p>)}
      {!report.mistakes.length && !remote.recurringMistakes?.length && <p>{matches.some(m => m.participants[m.selfIndex].deaths != null) ? 'No repeated death pattern.' : 'Death counts unavailable in this history.'}</p>}
    </section>
    <section>
      <h2>Session consistency and tilt</h2>
      <p>Win rate by game number after a break of at least one hour. Results alone cannot establish tilt.</p>
      <ul>{report.sessions.map(row => <li key={row.game}><b>Game {row.game}</b>
        <span className="pool-session"><i style={{ width: formatPct(row.wins / row.games) }} /></span>{result(row)}</li>)}</ul>
    </section>
    <section>
      <h2>Duo partners and combinations</h2>
      <p>Confirmed duos and champion pairs with at least two games together.</p>
      {!report.partners.length && <p>No repeated confirmed duo in this history.</p>}
      <ul>{report.partners.map(row => <li key={row.key}><b>{row.key}</b>{result(row)}</li>)}</ul>
      <h3>Allied champion pairs</h3>
      <ul>{report.combos.slice(0, 6).map(row => <li key={row.key}><b>{row.key.split('/').map(id => name(Number(id))).join(' + ')}</b>{result(row)}</li>)}</ul>
      {!report.combos.length && <p>No repeated pairs.</p>}
    </section>
    <section>
      <h2>Patch impact on your pool</h2>
      <p>Your observed results by patch. Changes can also reflect opponents and experience.</p>
      <ul>{report.patches.map(row => {
        const [patch, id] = row.key.split('/')
        return <li key={row.key}><b>{name(Number(id))} · {patch}</b>{result(row)}</li>
      })}</ul>
      {allInPool && remote.patchImpact?.map(row => row.deltaPp != null && <p key={row.patch}>{row.patch} · Model strength {formatSignedPp(row.deltaPp / 100)} vs previous patch</p>)}
      {!report.patches.length && <p>{poolHint('No games with a champion in your pool.')}</p>}
    </section>
  </div>
}
