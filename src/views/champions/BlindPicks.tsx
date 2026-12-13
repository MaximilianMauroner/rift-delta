import { useCallback, useState } from 'react'
import { queryParam, useQuerySync } from '../../browser/navigation'
import { useResource } from '../../browser/useResource'
import { loadChampionDetail } from '../../browser/champions/championData'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { blindPickEstimate, championCatalogEntry, ROLE_LABELS, type PublishedBlindPickMatchups, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar } from './ChampionAvatar'
import { formatInt, formatPct, formatPp } from './format'
import './blindPicks.css'

type BlindPick = PublishedBlindPickMatchups & { id: number; games: number; drop: number }

async function loadBoard(index: PublishedChampionsIndex, role: Role, signal: AbortSignal) {
  const candidates = index.tierRows.filter(row => row.role === role && row.supported && row.blindPick.status === 'estimated')
  const board: BlindPick[] = []
  let next = 0
  const load = async () => {
    while (next < candidates.length) {
      signal.throwIfAborted()
      const row = candidates[next++]
      let estimate = row.blindPick.matchups
      if (!estimate) {
        const detail = await loadChampionDetail(index, row.championId, signal)
        const lane = detail.roles.find(entry => entry.role === role)
        estimate = lane && blindPickEstimate(row, lane.enemySupported)
        if (!estimate || detail.scope.patch !== index.meta.scope.patch || detail.scope.platform !== index.meta.scope.platform) {
          throw new Error('Matchup data changed. Reload the page for a consistent ranking.')
        }
      }
      board.push({ id: row.championId, games: row.blindPick.includedGames, ...estimate, drop: estimate.typical - estimate.tough })
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, load))
  return board.sort((a, b) => b.tough - a.tough || b.games - a.games || a.id - b.id)
}

type Props = { index: PublishedChampionsIndex; role: Role; onSelectChampion: (role: Role, id: number) => void }

export function BlindPicks({ index, role, onSelectChampion }: Props) {
  const load = useCallback((signal: AbortSignal) => loadBoard(index, role, signal), [index, role])
  const { state, retry } = useResource(load, 'Could not load matchup estimates.')
  const [query, setQuery] = useState(() => queryParam('find') ?? '')
  const [reverse, setReverse] = useState(() => queryParam('order') === 'worst')
  useQuerySync('champions', { find: query, order: reverse ? 'worst' : '' })
  const champ = (id: number) => championCatalogEntry(index.champions, id)
  const patch = index.meta.scope.patch
  if (state.status === 'loading') return <p className="ch-body" role="status">Comparing {ROLE_LABELS[role]} matchups…</p>
  if (state.status !== 'ready') return <div className="ch-body" role="alert">Could not load the full ranking. <Button onClick={retry}>Try again</Button></div>
  const board = state.data
  if (board.length < 2) return <p className="ch-body">Too few champions have enough matchup data to compare in this role.</p>
  const largestDrop = Math.max(.05, ...board.map(row => row.drop))
  const rows = board.map((row, i) => ({ ...row, rank: i + 1 }))
    .filter(row => champ(row.id).name.toLowerCase().includes(query.trim().toLowerCase()))
  if (reverse) rows.reverse()

  return <section className="ch-body blind-board" aria-label="Blind picks">
    <div className="blind-highlights">
      {[board[0], board[board.length - 1]].map((row, i) => (
        <button key={row.id} type="button" onClick={() => onSelectChampion(role, row.id)}>
          <ChampionAvatar champion={champ(row.id)} patch={patch} size="lg" eager />
          <span><small>{i ? 'Worst blind pick' : 'Best blind pick'} · {ROLE_LABELS[role]}</small>
            <b>{champ(row.id).name}</b>
            <span>Hardest opponent · {champ(row.hardestId).name}</span>
          </span>
          <strong>{formatPct(row.tough)}<small>in tough matchups</small></strong>
        </button>
      ))}
    </div>
    <p className="blind-note">Estimated win rate in the toughest 25% of matchups. Pick order unknown.</p>
    <div className="blind-tools">
      <h2>{ROLE_LABELS[role]} blind picks <small>{board.length}</small></h2>
      <Input type="search" aria-label="Find a blind pick" placeholder="Find a champion" value={query} onChange={e => setQuery(e.target.value)} />
      <div role="group" aria-label="Blind pick order">
        {['Best first', 'Worst first'].map((label, i) => <Button key={label} variant="tab" aria-pressed={reverse === Boolean(i)} onClick={() => setReverse(Boolean(i))}>{label}</Button>)}
      </div>
    </div>
    <div className="blind-line blind-labels" aria-hidden="true">
      <span>#</span><span>Champion</span><span>Tough matchups</span><span>Drop (pp)</span><span>Usual</span><span>Hardest opponent</span>
    </div>
    {rows.map(row => (
      <button key={row.id} className="blind-line" type="button" onClick={() => onSelectChampion(role, row.id)}>
        <span>{row.rank}</span>
        <span><ChampionAvatar champion={champ(row.id)} patch={patch} /><span><b>{champ(row.id).name}</b><small>{formatInt(row.games)} games</small></span></span>
        <strong><span className="sr-only">Tough matchups </span>{formatPct(row.tough)}</strong>
        <span className="blind-drop"><i><i style={{width: (row.drop / largestDrop) * 100 + '%'}} /></i>{formatPp(row.drop)}<span className="sr-only"> drop</span></span>
        <span><span className="sr-only">Usual </span>{formatPct(row.typical)}</span>
        <span><ChampionAvatar champion={champ(row.hardestId)} patch={patch} size="sm" /><span><small>Hardest opponent</small>{champ(row.hardestId).name}</span></span>
      </button>
    ))}
    {!rows.length && <p role="status">No ranked {ROLE_LABELS[role]} champions match that name.</p>}
  </section>
}
