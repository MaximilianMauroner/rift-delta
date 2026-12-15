import { useEffect, useState } from 'react'
import { DEFAULT_ICON_PATCH } from '../../browser/branding/coachIcons'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { championById, championName, flexFor } from '../../domains/coach/catalog'
import { emptyBoard, pickTurn } from '../../domains/coach/draftPreview'
import type { DraftBoardState, DraftRecommendationResponse } from '../../domains/coach/types'
import { CoachPage } from './CoachPage'
import { DraftBoard } from './DraftBoard'
import { ChampionIcon, SetupChoiceStrip, type SetupAssetKind } from './DraftIcons'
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
        <PanelHeader title="Draft board" actions={<Button variant="ghost" onClick={() => setBoard(freshBoard(board.pool))}>Reset board</Button>} />
        <DraftBoard board={board} update={update} account={profile.account} togglePool={togglePool} patch={iconPatch} />
        {!saved && <p role="alert">Storage unavailable. Edits last until you leave this page.</p>}
      </Panel>
      <Panel className="coach-block">
        <PanelHeader title="Recommendations" actions={result && <Badge variant={result.source === 'Local preview' ? 'preview' : 'secondary'}>{result.source}</Badge>} />
        {!response && <p role="status">Updating advice…</p>}
        {response?.error && <p role="alert">{response.error} <Button onClick={() => update({})}>Retry</Button></p>}
        {result && <Advice data={result.data} board={board} lock={lock} patch={iconPatch} live={result.source === 'Live model'} />}
      </Panel>
    </div>
    {result && <Ranking data={result.data} board={board} patch={iconPatch} />}
  </CoachPage>
}

type AdviceProps = { data: DraftRecommendationResponse, board: DraftBoardState, patch: string }

const POST_LOCK_ROWS: readonly {
  label: string
  key: 'primary' | 'secondary' | 'shards' | 'spells' | 'build'
  kind: SetupAssetKind
  keystoneFirst?: boolean
  sequential?: boolean
}[] = [
  { label: 'Primary runes', key: 'primary', kind: 'rune', keystoneFirst: true },
  { label: 'Secondary runes', key: 'secondary', kind: 'rune' },
  { label: 'Stat shards', key: 'shards', kind: 'shard' },
  { label: 'Summoner spells', key: 'spells', kind: 'spell' },
  { label: 'Build plan', key: 'build', kind: 'item', sequential: true },
]

function Advice({ data, board, lock, patch, live }: AdviceProps & { lock: (id: number) => void, live: boolean }) {
  const { postLock, swap, ranking } = data
  const best = ranking[0]
  const pool = ranking.find(row => row.championId === data.bestPoolPick)
  return <>
    <p className="mb-3 text-xs text-muted">{data.scope}</p>
    {postLock ? <section className="grid gap-3">
      <div className="draft-entity-row">
        <ChampionIcon championId={postLock.championId} patch={patch} size="lg" />
        <div className="grid gap-1">
          <h3 className="coach-value">{championName(postLock.championId)} · Locked</h3>
          <Badge variant={live ? 'secondary' : 'preview'} className="w-fit">{live ? 'C3 setup' : 'Setup preview'}</Badge>
        </div>
      </div>
      {POST_LOCK_ROWS.map((row) => (
        <div key={row.label} className="draft-setup-group">
          <p className="text-xs text-muted">{row.label}</p>
          <SetupChoiceStrip
            kind={row.kind}
            choices={postLock[row.key]}
            patch={patch}
            keystoneFirst={row.keystoneFirst}
            sequential={row.sequential}
          />
        </div>
      ))}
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
              <Button size="sm" onClick={() => lock(row.championId)}>Lock {championName(row.championId)}</Button>
            </div>
            <p>{row.reason}</p>
            <Badge>{row.confidence} confidence · {row.games} games</Badge>
            {row === best && pool !== best && <Badge variant="warning">Outside pool</Badge>}
          </> : <p>{best ? 'Add available champions for this role to your pool.' : 'No eligible pick remains.'}</p>}
        </section>)}
      {data.sparseHistory && <p className="text-xs text-muted">Sparse history. Pool experience has limited weight.</p>}
      <div className="my-3 grid grid-cols-2 gap-3">
        <p>Pick-order swap value<strong className="block text-base">{swap
          ? `${signed(swap.deltaPp)} pp · Turn ${pickTurn(board.side, board.pickOrder, swap.slot)}` : 'No later swap'}</strong>
          {swap?.isSimulatedOrder && <span className="text-xs text-muted">Simulated order</span>}</p>
        <p>Blind-pick risk<strong className="block text-base">{best ? signed(best.blindCvarPp) + ' pp' : 'Unavailable'}</strong></p>
      </div>
      <p className="text-xs text-muted">For the overall pick, risk is the average change in the worst 20% of replies (CVaR). Swap value estimates the gain from picking later.</p>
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
          <p className="text-xs">{ban.confidence} confidence · {ban.games} games</p>
        </> : 'Unavailable'}
      </section>)}
    </div>
  </>
}

function Ranking({ data, board, patch }: AdviceProps) {
  return <Panel className="coach-block"><details>
    <summary>Full pick ranking ({data.ranking.length})</summary>
    <p className="text-xs text-muted">Fit score out of 100. Drivers show score contributions. Blind risk uses percentage points.</p>
    <div className="overflow-auto">
      <table aria-label="Available champions ranked by fit">
        <thead><tr>{['Rank', 'Champion', 'Fit', 'Synergy', 'Counter', 'Damage mix', 'Blind risk', 'Confidence', 'Games'].map(name =>
          <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{data.ranking.map((row, i) => <tr key={row.championId}>
          <td>{i + 1}</td>
          <th scope="row">
            <span className="draft-entity-row">
              <ChampionIcon championId={row.championId} patch={patch} size="sm" />
              <span>{championName(row.championId)}</span>
              {board.pool.some(p => p.championId === row.championId) && <Badge>Pool</Badge>}
            </span>
          </th>
          <td>{row.score}</td><td>{signed(row.synergy)}</td><td>{signed(row.counter)}</td>
          <td>{signed(row.damageMix)}</td><td>{signed(row.blindCvarPp)} pp</td><td>{row.confidence}</td><td>{row.games}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details></Panel>
}

export default DraftRoute
