import { SectionSummary } from '../../components/ui/text-toggle'
import { useRef, useState } from 'react'
import { usePlayerGames } from '../../browser/scouting/useScouting'
import { Button } from '../../components/ui/button'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { SCOUTING_RULES, type GameRow, type ScoutingIndex, type ScoutingPlayer } from '../../domains/scouting/report'
import { useFocusHandoff } from '../matches/useFocusHandoff'
import { laneVariation, targetedBanDepletion } from './performance'
import { percent, signed, winLoss } from './presentation'
import { formatDate } from '../../shared/display'

export function TargetedBans({ games, through }: { games: GameRow[]; through: string }) {
  const steps = targetedBanDepletion(games, through)
  return <Panel aria-label="Targeted ban depletion">
    <PanelHeader title="Targeted ban depletion" />
    <PanelBody className="grid gap-2 sc-num">
      <p className="sc-source">At least two games in {SCOUTING_RULES.windowDays} days through {formatDate(through)}. Bans remove the most games first, then the most wins. Records show wins and losses.</p>
      {steps.length ? <ol className="divide-y divide-line">{steps.map(({ banned, remaining }) =>
        <li key={banned.length} className="grid gap-1 py-2">
          <div className="flex flex-wrap justify-between gap-1"><b>{banned.length}. {banned.map(row => row.champion).join(' + ')}</b><span>{remaining.length} left</span></div>
          <p className="sc-source">Remaining pool · {remaining.map(row => row.champion + ' ' + winLoss(row.wins, row.games)).join(', ') || 'No repeat picks'}</p>
        </li>)}</ol> : <p>No recent repeat picks to target.</p>}
      <p className="sc-source">Unplayed champions may still be viable.</p>
    </PanelBody>
  </Panel>
}

function Variation({ name, games }: { name: string; games: GameRow[] }) {
  const row = laneVariation(games)
  if (!row) return <p>No recorded gold differences for {name}.</p>
  return <div className="grid gap-1 border-t border-line pt-2 sc-num">
    <b>{name} · {row.games} of {games.length} games</b>
    <dl className="flex flex-wrap justify-between gap-2">
      <div><dt className="sc-source">Median</dt><dd>{signed(row.median)}</dd></div>
      <div><dt className="sc-source">Peak</dt><dd>{signed(row.peak)}</dd></div>
      <div><dt className="sc-source">Std. deviation</dt><dd>{row.deviation === null ? '—' : Math.round(row.deviation)}</dd></div>
      <div><dt className="sc-source">Near peak</dt><dd>{row.nearPeak}/{row.games}</dd></div>
    </dl>
  </div>
}

export function Consistency({ games, index, player }: { games: GameRow[]; index: ScoutingIndex; player: ScoutingPlayer }) {
  const [id, setId] = useState('')
  const peers = index.players.filter(row => row.role === player.role && row.id !== player.id && row.games >= SCOUTING_RULES.minGames)
    .sort((a, b) => a.name.localeCompare(b.name))
  const peer = peers.find(row => row.id === id)
  const { state, retry } = usePlayerGames(index, peer)
  const peerSelect = useRef<HTMLSelectElement>(null)
  const handOffFocus = useFocusHandoff(() => peerSelect.current)
  const wins = games.filter(game => game.won).length
  const brightSpots = games.filter(game => !game.won && (game.values.gd15 ?? 0) >= SCOUTING_RULES.laneBin)
  return <Panel aria-label="Consistency, peaks and variation">
    <PanelHeader title="Consistency, peaks & variation" />
    <PanelBody className="grid gap-3">
      <p className="sc-source">Gold difference at 15 minutes across all recorded games. Near peak means within {SCOUTING_RULES.laneBin} gold of that player’s best. Larger samples give more chances to set a peak.</p>
      <Variation name={player.name} games={games} />
      <label className="sc-field">Compare with another {player.role} player
        <Select ref={peerSelect} value={peer?.id ?? ''} onChange={event => setId(event.target.value)} disabled={!peers.length}>
          <option value="">{peers.length ? 'Choose a peer' : 'No eligible peers'}</option>
          {peers.map(row => <option key={row.id} value={row.id}>{row.name} · {row.team}</option>)}
        </Select>
      </label>
      {peer && <div role="status">{state.status === 'ready' ? <Variation name={peer.name} games={state.data.games} />
        : state.status === 'loading' ? 'Loading comparison…' : <>Comparison unavailable. <Button variant="outline" onClick={event => { handOffFocus(event); retry() }}>Retry</Button></>}</div>}
      {wins * 2 < games.length && brightSpots.length > 0 && <details>
        <SectionSummary>Lane leads in losses · {brightSpots.length} games</SectionSummary>
        <p className="sc-source">Teams won {percent(wins / games.length)} with {player.name}. These leads of at least {SCOUTING_RULES.laneBin} gold are observed across rosters, without teammate or opponent adjustments.</p>
        <ul>{brightSpots.toReversed().map((game, i) => <li key={i}>{formatDate(game.date)} · {game.champion} vs {game.opponent} · {signed(game.values.gd15!)}</li>)}</ul>
      </details>}
    </PanelBody>
  </Panel>
}
