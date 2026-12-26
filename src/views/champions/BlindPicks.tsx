import { championFocusKey, focusIfLost, headingIn } from './useChampionFocus'
import { useCallback, useState } from 'react'
import { Segmented } from '../../components/ui/segmented'
import { queryParam, useQuerySync } from '../../browser/navigation'
import { useResource } from '../../browser/useResource'
import { blindPickKey, loadBlindPicks, loadChampionDetail } from '../../browser/champions/championData'
import { Button } from '../../components/ui/button'
import { blindPickEstimate, replyEstimate, championCatalogEntry, ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar } from './ChampionAvatar'
import { formatCount, formatPct, formatPp } from './format'
import { blindOutlook, scoreTiers } from './ranking'
import { TierMark } from './ChampionVisuals'
import './blindPicks.css'

type BlindPick = ReturnType<typeof blindOutlook> & { id: number; games: number }

// Only used when the summary is missing. HTTP/2 carries these on one connection.
const DETAIL_REQUESTS = 16

async function loadBoard(index: PublishedChampionsIndex, role: Role, byRank: boolean, includeCross: boolean, signal: AbortSignal) {
  // The summary and the champion files cover all ranks, so they never complete a row of one rank.
  const candidates = index.tierRows.filter(row => row.role === role && row.supported && row.blindPick.status === 'estimated' && (!byRank || row.blindPick.matchups))
  const incomplete = (row: typeof candidates[number]) => !byRank && ( !row.blindPick.matchups || (includeCross && !row.blindPick.crossRole))
  const summary = candidates.some(incomplete) ? await loadBlindPicks(index) : undefined
  const board: BlindPick[] = []
  let next = 0
  const load = async () => {
    while (next < candidates.length) {
      signal.throwIfAborted()
      const row = candidates[next++]
      let estimate = row.blindPick.matchups
      let cross = row.blindPick.crossRole
      const published = incomplete(row) ? summary?.get(blindPickKey(role, row.championId)) : undefined
      if (published && published.includedGames === row.blindPick.includedGames && published.opponents === row.blindPick.opponents) {
        estimate ??= published.matchups
        cross ??= published.crossRole
      } else if (incomplete(row)) {
        const detail = await loadChampionDetail(index, row.championId, signal)
        const lane = detail.roles.find(entry => entry.role === role)
        estimate ??= lane && blindPickEstimate(row, lane.enemySupported)
        cross ??= lane && replyEstimate(lane.enemySupported.filter(cell => cell.otherRole !== role))
        if (detail.scope.patch !== index.meta.scope.patch || detail.scope.platform !== index.meta.scope.platform) estimate = undefined
      }
      if (!estimate) throw new Error('Matchup data changed. Reload the page for a consistent ranking.')
      board.push({ id: row.championId, games: row.blindPick.includedGames, ...blindOutlook(estimate, cross) })
    }
  }
  await Promise.all(Array.from({ length: Math.min(DETAIL_REQUESTS, candidates.length) }, load))
  return board.sort((a, b) => b.tough - a.tough || b.games - a.games || a.id - b.id)
}

type Props = { query: string; /** One rank is chosen above. */ byRank: boolean; index: PublishedChampionsIndex; role: Role; onSelectChampion: (role: Role, id: number) => void }

export function BlindPicks({ query, byRank, index, role, onSelectChampion }: Props) {
  const [includeCross, setIncludeCross] = useState(false)
  const { state, retry } = useResource(
    useCallback((signal: AbortSignal) => loadBoard(index, role, byRank, false, signal), [index, role, byRank]), 'Could not load matchup estimates.')
  const loadCross = useCallback((signal: AbortSignal) => loadBoard(index, role, byRank, true, signal), [index, role, byRank])
  const { state: crossState, retry: retryCross } = useResource(includeCross ? loadCross : undefined, 'Could not load cross-role matchups.')
  const [reverse, setReverse] = useState(() => queryParam('order') === 'worst')
  useQuerySync('champions', { order: reverse ? 'worst' : '' })
  const title = () => headingIn(document.querySelector('.blind-tools'))
  const champ = (id: number) => championCatalogEntry(index.champions, id)
  const patch = index.meta.scope.patch
  if (state.status === 'loading') return <p className="ch-body" role="status" data-list-loading="">Comparing {ROLE_LABELS[role]} matchups…</p>
  if (state.status !== 'ready') return <div className="ch-body" role="alert">Could not load the full ranking. <Button variant="outline" onClick={() => {
    retry()
    focusIfLost(() => document.querySelector<HTMLElement>('.ch-questions [aria-pressed=true]'))
  }}>Try again</Button></div>
  // The lane ranking stays on screen until the cross-role one replaces it.
  const board = crossState.status === 'ready' ? crossState.data : state.data
  const crossLoading = includeCross && crossState.status === 'loading'
  const crossFailed = includeCross && !crossLoading && crossState.status !== 'ready'
  if (board.length < 2) return <p className="ch-body">{byRank ? 'Too few champions have enough matchup data at this rank. Choose All ranks to compare them.'
    : 'Too few champions have enough matchup data to compare in this role.'}</p>
  const tiers = scoreTiers(board.map(row => ({ id: row.id, score: row.tough })))
  const expected = board.reduce((best, row) => row.typical > best.typical ? row : best)
  const largestDrop = Math.max(.05, ...board.map(row => row.drop))
  const rows = board.filter(row => champ(row.id).name.toLowerCase().includes(query.trim().toLowerCase()))
  if (reverse) rows.reverse()

  return <section className="ch-body blind-board" aria-label="Blind picks">
    <div className="blind-highlights">
      {[board[0], expected].map((row, i) => (
        <button key={i} data-champion={championFocusKey(role, row.id)} data-opener={i ? 'expected' : 'safest'} type="button" onClick={() => onSelectChampion(role, row.id)}>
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
      {crossFailed ? <span role="alert">Could not load cross-role matchups. <Button variant="outline" onClick={() => { retryCross(); focusIfLost(title) }}>Try again</Button></span>
        : (crossLoading || !includeCross && !byRank && board.some(row => !row.cross)) && <Button variant="outline" disabled={crossLoading} onClick={() => { setIncludeCross(true); focusIfLost(title) }}>
          {crossLoading ? 'Comparing cross-role counters…' : 'Compare cross-role counters'}</Button>}
      <Segmented ariaLabel="Blind pick order" value={reverse ? 'worst' : 'best'} onChange={value => setReverse(value === 'worst')}
        options={[{ value: 'best', label: 'Best first' }, { value: 'worst', label: 'Worst first' }]} />
    </div>
    <div className="blind-line blind-labels" aria-hidden="true">
      <span>Tier</span><span>Champion</span><span>Tough matchups</span><span>Drop (pp)</span><span>Usual</span><span>Hardest opponent</span>
    </div>
    {rows.map(row => (
      <button key={row.id} data-champion={championFocusKey(role, row.id)} className="blind-line" type="button" onClick={() => onSelectChampion(role, row.id)}>
        <span><TierMark tier={tiers.get(row.id)} /></span>
        <span><ChampionAvatar champion={champ(row.id)} patch={patch} /><span><b>{champ(row.id).name}</b><small>{formatCount(row.games, 'game')} · {row.cross ? 'All roles' : 'Lane only'}</small></span></span>
        <strong><span className="sr-only">Tough matchups </span>{formatPct(row.tough)}</strong>
        <span className="blind-drop"><i><i style={{width: (row.drop / largestDrop) * 100 + '%'}} /></i>{formatPp(row.drop)}<span className="sr-only"> drop</span></span>
        <span><span className="sr-only">Usual </span>{formatPct(row.typical)}</span>
        <span><ChampionAvatar champion={champ(row.hardestId)} patch={patch} size="sm" /><span><small>Hardest opponent</small>{champ(row.hardestId).name} · {ROLE_LABELS[row.hardestRole ?? role]}</span></span>
      </button>
    ))}
    {!rows.length && <p role="status">No ranked {ROLE_LABELS[role]} champions match that name.</p>}
  </section>
}
