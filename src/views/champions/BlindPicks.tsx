import { useCallback, useState } from 'react'
import { queryParam, useQuerySync } from '../../browser/navigation'
import { useResource } from '../../browser/useResource'
import { loadChampionDetail } from '../../browser/champions/championData'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { blindPickEstimate, replyEstimate, championCatalogEntry, ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar } from './ChampionAvatar'
import { formatInt, formatPct, formatPp } from './format'
import { blindOutlook, scoreTiers } from './ranking'
import { TierMark } from './ChampionVisuals'
import './blindPicks.css'

type BlindPick = ReturnType<typeof blindOutlook> & { id: number; games: number }

async function loadBoard(index: PublishedChampionsIndex, role: Role, includeCross: boolean, signal: AbortSignal) {
  const candidates = index.tierRows.filter(row => row.role === role && row.supported && row.blindPick.status === 'estimated')
  const board: BlindPick[] = []
  let next = 0
  const load = async () => {
    while (next < candidates.length) {
      signal.throwIfAborted()
      const row = candidates[next++]
      let estimate = row.blindPick.matchups
      let cross = row.blindPick.crossRole
      if (!estimate || (includeCross && !cross)) {
        const detail = await loadChampionDetail(index, row.championId, signal)
        const lane = detail.roles.find(entry => entry.role === role)
        estimate ??= lane && blindPickEstimate(row, lane.enemySupported)
        cross ??= lane && replyEstimate(lane.enemySupported.filter(cell => cell.otherRole !== role))
        if (!estimate || detail.scope.patch !== index.meta.scope.patch || detail.scope.platform !== index.meta.scope.platform) {
          throw new Error('Matchup data changed. Reload the page for a consistent ranking.')
        }
      }
      board.push({ id: row.championId, games: row.blindPick.includedGames, ...blindOutlook(estimate, cross) })
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, load))
  return board.sort((a, b) => b.tough - a.tough || b.games - a.games || a.id - b.id)
}

type Props = { index: PublishedChampionsIndex; role: Role; onSelectChampion: (role: Role, id: number) => void }

export function BlindPicks({ index, role, onSelectChampion }: Props) {
  const [includeCross, setIncludeCross] = useState(false)
  const load = useCallback((signal: AbortSignal) => loadBoard(index, role, includeCross, signal), [index, role, includeCross])
  const { state, retry } = useResource(load, 'Could not load matchup estimates.')
  const [query, setQuery] = useState(() => queryParam('find') ?? '')
  const [reverse, setReverse] = useState(() => queryParam('order') === 'worst')
  useQuerySync('champions', { find: query, order: reverse ? 'worst' : '' })
  const champ = (id: number) => championCatalogEntry(index.champions, id)
  const patch = index.meta.scope.patch
  if (state.status === 'loading') return <p className="ch-body" role="status">Comparing {ROLE_LABELS[role]} matchups…</p>
  if (state.status !== 'ready') return <div className="ch-body" role="alert">Could not load the full ranking. <Button onClick={retry}>Try again</Button>{includeCross && <Button onClick={() => setIncludeCross(false)}>Use published rows</Button>}</div>
  const board = state.data
  if (board.length < 2) return <p className="ch-body">Too few champions have enough matchup data to compare in this role.</p>
  const tiers = scoreTiers(board.map(row => ({ id: row.id, score: row.tough })))
  const expected = board.reduce((best, row) => row.typical > best.typical ? row : best)
  const largestDrop = Math.max(.05, ...board.map(row => row.drop))
  const rows = board.filter(row => champ(row.id).name.toLowerCase().includes(query.trim().toLowerCase()))
  if (reverse) rows.reverse()

  return <section className="ch-body blind-board" aria-label="Blind picks">
    <div className="blind-highlights">
      {[board[0], expected].map((row, i) => (
        <button key={i} type="button" onClick={() => onSelectChampion(role, row.id)}>
          <ChampionAvatar champion={champ(row.id)} patch={patch} size="lg" eager />
          <span><small>{i ? 'Best expected result' : 'Safest blind pick'} · {ROLE_LABELS[role]}</small>
            <b>{champ(row.id).name}</b>
            <span>Hardest opponent · {champ(row.hardestId).name}</span>
          </span>
          <strong>{formatPct(i ? row.typical : row.tough)}<small>{i ? 'expected' : 'in tough matchups'}</small></strong>
        </button>
      ))}
    </div>
    <p className="blind-note">Simulated replies · Pick order unknown. Tiers use the tougher bottom quarter of lane or cross-role matchups, weighted by frequency.
      Expected results average both groups when available. Ask to pick later if your drop is large and the hardest opponent can still counter you.</p>
    <div className="blind-tools">
      <h2>{ROLE_LABELS[role]} blind picks <small>{board.length}</small></h2>
      {!includeCross && board.some(row => !row.cross) && <Button variant="outline" onClick={() => setIncludeCross(true)}>Compare cross-role counters</Button>}
      <Input type="search" aria-label="Find a blind pick" placeholder="Find a champion" value={query} onChange={e => setQuery(e.target.value)} />
      <div role="group" aria-label="Blind pick order">
        {['Best first', 'Worst first'].map((label, i) => <Button key={label} variant="tab" aria-pressed={reverse === Boolean(i)} onClick={() => setReverse(Boolean(i))}>{label}</Button>)}
      </div>
    </div>
    <div className="blind-line blind-labels" aria-hidden="true">
      <span>Tier</span><span>Champion</span><span>Tough matchups</span><span>Drop (pp)</span><span>Usual</span><span>Hardest opponent</span>
    </div>
    {rows.map(row => (
      <button key={row.id} className="blind-line" type="button" onClick={() => onSelectChampion(role, row.id)}>
        <span><TierMark tier={tiers.get(row.id)} /></span>
        <span><ChampionAvatar champion={champ(row.id)} patch={patch} /><span><b>{champ(row.id).name}</b><small>{formatInt(row.games)} games · {row.cross ? 'All roles' : 'Lane only'}</small></span></span>
        <strong><span className="sr-only">Tough matchups </span>{formatPct(row.tough)}</strong>
        <span className="blind-drop"><i><i style={{width: (row.drop / largestDrop) * 100 + '%'}} /></i>{formatPp(row.drop)}<span className="sr-only"> drop</span></span>
        <span><span className="sr-only">Usual </span>{formatPct(row.typical)}</span>
        <span><ChampionAvatar champion={champ(row.hardestId)} patch={patch} size="sm" /><span><small>Hardest opponent</small>{champ(row.hardestId).name} · {ROLE_LABELS[row.hardestRole ?? role]}</span></span>
      </button>
    ))}
    {!rows.length && <p role="status">No ranked {ROLE_LABELS[role]} champions match that name.</p>}
  </section>
}
