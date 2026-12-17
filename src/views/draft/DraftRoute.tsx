import { useEffect, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '../../components/ui/alert'
import { DEFAULT_ICON_PATCH } from '../../browser/branding/coachIcons'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Explain, ExplainTerm, ExplainTerms } from '../../components/ui/explain'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { championById, championName, flexFor } from '../../domains/coach/catalog'
import { emptyBoard, pickTurn } from '../../domains/coach/draftPreview'
import type { DraftBoardState, DraftRecommendationResponse } from '../../domains/coach/types'
import { CoachPage } from './CoachPage'
import { DraftBoard } from './DraftBoard'
import { ChampionIcon, RunePageTree, SetupChoiceStrip } from './DraftIcons'
import { profilePool } from './pool'
import { client, percent, signed, useCoach } from './useCoach'

export function DraftRoute() {
  const [profile] = useState(() => profilePool())
  const [saved, setSaved] = useState(true)
  const [defaultPatch, setDefaultPatch] = useState(DEFAULT_ICON_PATCH)
  function freshBoard(pool: DraftBoardState['pool']) {
    return { ...emptyBoard(pool), personalMatches: pool.length ? profile.personalMatches : undefined }
  }
  const [board, setBoard] = useState<DraftBoardState>(() => freshBoard(profile.pool))
  // A reset can be undone until the board changes again.
  const [undo, setUndo] = useState<DraftBoardState>()
  const response = useCoach(board, client.recommend)
  const result = response?.result
  const iconPatch = board.patch ?? defaultPatch

  useEffect(() => {
    let active = true
    void client.capabilities().then((caps) => {
      if (active && caps.defaultPatch) setDefaultPatch(caps.defaultPatch)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  function update(patch: Partial<DraftBoardState>) {
    setUndo(undefined)
    setBoard({ ...board, ...patch })
  }
  function togglePool(championId: number) {
    const pool = board.pool.some(p => p.championId === championId)
      ? board.pool.filter(p => p.championId !== championId) : [...board.pool, profile.entry(championId)]
    setSaved(profile.save(pool))
    update({ pool, personalMatches: pool.length ? profile.personalMatches : undefined })
  }
  function lock(championId: number) {
    const champ = championById.get(championId)
    if (!champ) return
    update({ [board.side]: board[board.side].with(board.pickSlot - 1, { championId, hover: false, flex: flexFor(champ) }) })
  }
  return <CoachPage title="Draft adviser">
    <div className="draft-layout">
      <Panel className="coach-block">
        <PanelHeader title="Draft board" actions={undo
          ? <span className="flex items-center gap-2 text-xs text-muted" role="status">Board reset<Button variant="outline" onClick={() => { setBoard(undo); setUndo(undefined) }}>Undo</Button></span>
          : <Button variant="ghost" disabled={isEmptyBoard(board)} onClick={() => { setUndo(board); setBoard(freshBoard(board.pool)) }}>Reset board</Button>} />
        <DraftBoard board={board} update={update} account={profile.account} togglePool={togglePool} patch={iconPatch} />
        {!saved && <p role="alert">Storage unavailable. Edits last until you leave this page.</p>}
      </Panel>
      <Panel className="coach-block" id="draft-recommendations">
        <PanelHeader title="Recommendations" actions={result && <Badge variant={result.source === 'Local preview' ? 'preview' : 'neutral'}>{result.source}</Badge>} />
        {!response && <p role="status">Updating advice…</p>}
        {response?.error && <p role="alert">{response.error} <Button variant="outline" onClick={() => update({})}>Retry</Button></p>}
        {result?.source === 'Local preview' && <Alert variant="warning" className="mb-3" role="status">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>The live model is not reachable</AlertTitle>
          <AlertDescription>These picks come from a built-in preview with illustrative matchups, not from the model. Reload the page to try the model again.</AlertDescription>
        </Alert>}
        {result && <Advice data={result.data} board={board} lock={lock} patch={iconPatch} live={result.source === 'Live model'} />}
      </Panel>
    </div>
    {result && <Ranking data={result.data} board={board} patch={iconPatch} />}
    {result && <NextPick data={result.data} lock={lock} patch={iconPatch} />}
  </CoachPage>
}

function isEmptyBoard(board: DraftBoardState) {
  return board.bans.every(id => !id) && [...board.Blue, ...board.Red].every(row => !row.championId)
}

/**
 * On phones the board fills the screen and the recommendation sits below it,
 * so the best pick stays on a bar above the tab bar while the board changes.
 */
function NextPick({ data, lock, patch }: { data: DraftRecommendationResponse; lock: (id: number) => void; patch: string }) {
  const best = data.postLock ? undefined : data.ranking[0]
  if (!best) return null
  const name = championName(best.championId)
  return <aside className="draft-next" aria-label="Best pick">
    <a href="#draft-recommendations" className="draft-next-pick">
      <ChampionIcon championId={best.championId} patch={patch} size="md" />
      <span className="min-w-0"><small>Best pick</small><strong>{name}</strong></span>
    </a>
    <Button onClick={() => lock(best.championId)}>Lock<span className="sr-only"> {name}</span></Button>
  </aside>
}

type RankingRow = DraftRecommendationResponse['ranking'][number]
type AdviceProps = { data: DraftRecommendationResponse, board: DraftBoardState, patch: string }

function Advice({ data, board, lock, patch, live }: AdviceProps & { lock: (id: number) => void, live: boolean }) {
  const { postLock, swap, ranking } = data
  const best = ranking[0]
  const pool = ranking.find(row => row.championId === data.bestPoolPick)
  // A level every card shares says nothing per card, so it is stated once.
  const shown = [...(postLock ? [] : [pool, best]), data.bestOverallBan, data.bestLaneBan]
    .flatMap(row => row ? [row.confidence] : [])
  const sharedConfidence = shown.length > 1 && shown.every(level => level === shown[0]) ? shown[0] : undefined
  const confidence = (level: string, games: number) => sharedConfidence ? `${games.toLocaleString('en')} games` : `${level} confidence · ${games.toLocaleString('en')} games`
  return <>
    <p className="mb-3 text-xs text-muted">{data.scope}{sharedConfidence && ` · ${sharedConfidence} confidence for every pick and ban below`}</p>
    {postLock ? <section className="grid gap-3">
      <div className="draft-entity-row">
        <ChampionIcon championId={postLock.championId} patch={patch} size="lg" />
        <div className="grid gap-1">
          <h3 className="coach-value">{championName(postLock.championId)} · Locked</h3>
          <Badge variant={live ? 'neutral' : 'preview'} className="w-fit">{live ? 'C3 setup' : 'Setup preview'}</Badge>
        </div>
      </div>
      <RunePageTree primary={postLock.primary} secondary={postLock.secondary} shards={postLock.shards} />
      <div className="draft-setup-group">
        <p className="text-xs text-muted">Summoner spells</p>
        <SetupChoiceStrip kind="spell" choices={postLock.spells} patch={patch} />
      </div>
      <div className="draft-setup-group">
        <p className="text-xs text-muted">Build plan</p>
        <SetupChoiceStrip kind="item" choices={postLock.build} patch={patch} sequential />
      </div>
      <p className="text-xs text-muted">{postLock.reason}</p>
    </section> : <>
      {([['Best pool pick', pool], ['Best overall pick', best]] as const).map(([label, row]) => <section key={label} className="mb-2 rounded-md bg-raised p-3">
          <h3 className="text-sm text-muted">{label}</h3>
          {row ? <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="draft-entity-row">
                <ChampionIcon championId={row.championId} patch={patch} size="md" />
                <strong className="coach-value">{championName(row.championId)}</strong>
              </span>
              {/* One primary: the first recommendation shown (the pool pick when there is one). */}
              <Button size="sm" variant={row === (pool ?? best) ? 'default' : 'outline'} onClick={() => lock(row.championId)}>Lock {championName(row.championId)}</Button>
            </div>
            <p>{row.reason}</p>
            <Badge>{confidence(row.confidence, row.games)}</Badge>
            {row === best && pool !== best && <Badge>Outside pool</Badge>}
          </> : <p>{best ? 'Add available champions for this role to your pool.' : 'No eligible pick remains.'}</p>}
        </section>)}
      {data.sparseHistory && <p className="text-xs text-muted">Sparse history. Pool experience has limited weight.</p>}
      <div className="my-3 grid grid-cols-2 gap-3">
        <p>Pick-order swap value<strong className="block text-base">{swap
          ? `${signed(swap.deltaPp)} pp · Turn ${pickTurn(board.side, board.pickOrder, swap.slot)}` : 'No later swap'}</strong>
          {swap?.isSimulatedOrder && <span className="text-xs text-muted">Simulated order</span>}</p>
        <p>Blind-pick risk<strong className="block text-base">{best ? signed(best.blindCvarPp) + ' pp' : 'Unavailable'}</strong></p>
      </div>
    </>}
    <div className="mt-4 grid grid-cols-2 gap-3 border-t pt-3">
      {[data.bestOverallBan, data.bestLaneBan].map((ban, index) => <section key={index}>
        <h3 className="text-muted">{index ? 'Best lane ban' : 'Best overall ban'}</h3>
        {ban ? <>
          <span className="draft-entity-row mt-1">
            <ChampionIcon championId={ban.championId} patch={patch} size="sm" />
            <strong className="text-lg">{championName(ban.championId)}</strong>
          </span>
          <p>{percent(ban.pickRate)} pick rate</p>
          <p className="text-xs text-muted">{ban.threat}</p>
          <p className="text-xs">{confidence(ban.confidence, ban.games)}</p>
        </> : 'Unavailable'}
      </section>)}
    </div>
    <Explain className="mt-4" summary="What these numbers mean">
      <ExplainTerms>
        <ExplainTerm term="pp">Percentage points of win chance: +2 pp turns a 50% game into 52%.</ExplainTerm>
        {postLock ? null : <>
          <ExplainTerm term="Pick-order swap value">Win chance gained by trading this pick for the later turn shown, so you see more of the enemy draft first.</ExplainTerm>
          <ExplainTerm term="Blind-pick risk">How the overall pick holds up against the enemy's best answers: the average change over the worst 20% of their replies. Higher is safer to pick early.</ExplainTerm>
        </>}
        <ExplainTerm term="Confidence">How much match evidence backs the advice. Low means few comparable games, so read the order as a shortlist and compare the top few.</ExplainTerm>
        <ExplainTerm term="Bans">Pick rate is how often the champion is picked. Replacement gain is the win chance the ban takes away compared with the pick the enemy would make instead.</ExplainTerm>
      </ExplainTerms>
    </Explain>
  </>
}

// Driver columns that are zero for every champion say nothing yet (an empty
// board has no synergy or counter), so they are left out until they differ.
const DRIVERS = [
  { name: 'Synergy', value: (row: RankingRow) => row.synergy, unit: '' },
  { name: 'Counter', value: (row: RankingRow) => row.counter, unit: '' },
  { name: 'Damage mix', value: (row: RankingRow) => row.damageMix, unit: '' },
  { name: 'Blind risk', value: (row: RankingRow) => row.blindCvarPp, unit: ' pp' },
] as const

function Ranking({ data, board, patch }: AdviceProps) {
  const drivers = DRIVERS.filter(driver => data.ranking.some(row => Math.abs(driver.value(row)) >= 0.05))
  const hidden = DRIVERS.filter(driver => !drivers.includes(driver)).map(driver => driver.name.toLowerCase())
  // Confidence gets a column only when it differs between champions.
  const levels = new Set(data.ranking.map(row => row.confidence))
  const sharedConfidence = levels.size === 1 ? [...levels][0] : undefined
  // Fit bars span the shown range, so a spread of a point or two is still visible.
  const scores = data.ranking.map(row => row.score)
  const low = Math.min(...scores), high = Math.max(...scores)
  const fit = (score: number) => high > low ? 8 + 92 * (score - low) / (high - low) : 100
  const numeric = new Set(['Rank', 'Fit', ...drivers.map(driver => driver.name), 'Games'])
  const columns = ['Rank', 'Champion', 'Fit', ...drivers.map(driver => driver.name), ...(sharedConfidence ? [] : ['Confidence']), 'Games']
  return <Panel className="coach-block"><details>
    <summary>Full pick ranking ({data.ranking.length})</summary>
    <p className="text-xs text-muted">
      Fit score out of 100{data.ranking.length > 1 && high > low ? `; bars span the shown range, ${low.toFixed(1)} to ${high.toFixed(1)}` : ''}. Drivers show score contributions. Blind risk uses percentage points.
      {hidden.length ? ` ${hidden.join(' and ').replace(/^./, c => c.toUpperCase())} ${hidden.length === 1 ? 'is' : 'are'} zero for every champion until picks are on the board.` : ''}
      {sharedConfidence ? ` ${sharedConfidence} confidence for every champion.` : ''}
    </p>
    <div className="overflow-auto">
      <table className="draft-ranking" aria-label="Available champions ranked by fit">
        <thead><tr>{columns.map(name =>
          <th key={name} className={numeric.has(name) ? 'coach-num' : undefined}>{name}</th>)}</tr></thead>
        <tbody>{data.ranking.map((row, i) => <tr key={row.championId}>
          <td className="coach-num">{i + 1}</td>
          <th scope="row">
            <span className="draft-entity-row">
              <ChampionIcon championId={row.championId} patch={patch} size="sm" />
              <span>{championName(row.championId)}</span>
              {board.pool.some(p => p.championId === row.championId) && <Badge>Pool</Badge>}
            </span>
          </th>
          <td className="coach-num">
            <span className="draft-fit">{row.score.toFixed(1)}<span className="draft-fit-bar" aria-hidden="true"><i style={{ width: `${fit(row.score)}%` }} /></span></span>
          </td>
          {drivers.map(driver => <td className="coach-num" key={driver.name}>{signed(driver.value(row))}{driver.unit}</td>)}
          {!sharedConfidence && <td>{row.confidence}</td>}
          <td className="coach-num">{row.games.toLocaleString('en')}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details></Panel>
}

export default DraftRoute
