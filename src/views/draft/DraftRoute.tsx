import { AlertTriangle, RefreshCw, Search, UserCheck, X } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { DEFAULT_ICON_PATCH } from '../../browser/branding/coachIcons'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import {
  formatRiotId,
  PLATFORMS,
  parseRiotId,
  regionName,
  type PersonalHistory,
  type Platform,
} from '../../domains/champions/personal'
import { championById, championName, flexFor, roleNames } from '../../domains/coach/catalog'
import { emptyBoard, pickTurn } from '../../domains/coach/draftPreview'
import type { DraftBoardState, DraftRecommendationResponse } from '../../domains/coach/types'
import { activeHistory, readDraft, remember, type PoolDraft } from '../pool/storage'
import { usePoolLookup, type LookupState } from '../pool/usePoolLookup'
import { CoachPage } from './CoachPage'
import { DraftBoard } from './DraftBoard'
import { ChampionIcon, RunePageTree, SetupChoiceStrip } from './DraftIcons'
import { profilePool } from './pool'
import { client, percent, signed, useCoach } from './useCoach'

export function DraftRoute() {
  const { state: lookupState, lookup, forget } = usePoolLookup()
  const linkedHistory = lookupState.status === 'ready' ? lookupState.history : activeHistory()
  const profile = useMemo(() => profilePool(linkedHistory), [linkedHistory])
  const [saved, setSaved] = useState(true)
  const [defaultPatch, setDefaultPatch] = useState(DEFAULT_ICON_PATCH)
  function freshBoard(pool: DraftBoardState['pool'], role = profile.primaryRole ?? 'MIDDLE') {
    return {
      ...emptyBoard(pool),
      role,
      personalMatches: pool.length || profile.personalMatches?.length ? profile.personalMatches : undefined,
    }
  }
  const [board, setBoard] = useState<DraftBoardState>(() => {
    const initialRole = profile.primaryRole ?? 'MIDDLE'
    const initialPool = linkedHistory ? profile.rolePool(initialRole) : profile.pool
    return freshBoard(initialPool, initialRole)
  })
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
    if (patch.role && patch.role !== board.role && !patch.pool && linkedHistory) {
      const rolePool = profile.rolePool(patch.role)
      setBoard({ ...board, ...patch, pool: rolePool, personalMatches: profile.personalMatches })
      return
    }
    setBoard({ ...board, ...patch })
  }
  function togglePool(championId: number) {
    const pool = board.pool.some(p => p.championId === championId)
      ? board.pool.filter(p => p.championId !== championId)
      : [...board.pool, profile.roleEntry(board.role, championId)]
    setSaved(linkedHistory ? profile.saveForRole(board.role, pool) : profile.save(pool))
    update({ pool, personalMatches: pool.length || profile.personalMatches?.length ? profile.personalMatches : undefined })
  }
  function lock(championId: number) {
    const champ = championById.get(championId)
    if (!champ) return
    update({ [board.side]: board[board.side].with(board.pickSlot - 1, { championId, hover: false, flex: flexFor(champ) }) })
  }
  async function handleLookup(input: PoolDraft) {
    const loaded = await lookup(input)
    if (!loaded) return undefined
    const nextProfile = profilePool(loaded)
    const nextRole = nextProfile.primaryRole ?? board.role
    const nextPool = nextProfile.rolePool(nextRole)
    setBoard(current => ({
      ...current,
      role: nextRole,
      pool: nextPool,
      personalMatches: nextProfile.personalMatches,
    }))
    return loaded
  }
  function handleForget() {
    forget()
    setBoard(current => ({
      ...current,
      pool: [],
      personalMatches: undefined,
    }))
  }
  return <CoachPage title="Draft adviser">
    <AccountBar
      state={lookupState}
      history={linkedHistory}
      profile={profile}
      board={board}
      onLookup={handleLookup}
      onForget={handleForget}
    />
    <div className="draft-layout">
      <Panel className="coach-block">
        <PanelHeader title="Draft board" actions={undo
          ? <span className="flex items-center gap-2 text-xs text-muted" role="status">Board reset<Button variant="outline" onClick={() => { setBoard(undo); setUndo(undefined) }}>Undo</Button></span>
          : <Button variant="ghost" disabled={isEmptyBoard(board)} onClick={() => { setUndo(board); setBoard(freshBoard(board.pool, board.role)) }}>Reset board</Button>} />
        <DraftBoard board={board} update={update} account={profile.account} togglePool={togglePool} patch={iconPatch} />
        {!saved && <p role="alert">Storage unavailable. Edits last until you leave this page.</p>}
      </Panel>
      <Panel className="coach-block" id="draft-recommendations">
        <PanelHeader title="Recommendations" actions={result && <Badge variant={result.source === 'Local preview' ? 'preview' : 'secondary'}>{result.source}</Badge>} />
        {!response && <p role="status">Updating advice…</p>}
        {response?.error && <p role="alert">{response.error} <Button onClick={() => update({})}>Retry</Button></p>}
        {result?.source === 'Local preview' && <p className="mb-3 rounded-md border border-line p-3 text-sm" role="status">
          <strong className="block">The live model is not reachable</strong>
          <span className="text-muted">These picks come from a built-in preview with illustrative matchups, not from the model. Reload the page to try the model again.</span>
        </p>}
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

function AccountBar({
  state,
  history,
  profile,
  board,
  onLookup,
  onForget,
}: {
  state: LookupState
  history?: PersonalHistory
  profile: ReturnType<typeof profilePool>
  board: DraftBoardState
  onLookup: (input: PoolDraft) => Promise<PersonalHistory | undefined>
  onForget: () => void
}) {
  const [editing, setEditing] = useState(false)
  const savedDraft = readDraft()
  const [riotId, setRiotId] = useState(() => (history ? formatRiotId(history.account) : savedDraft?.riotId ?? ''))
  const [platform, setPlatform] = useState<Platform | ''>(() => history?.account.platform ?? savedDraft?.platform ?? '')
  const [error, setError] = useState<string | null>(null)
  const running = state.status === 'running'
  const needsRegion = state.status === 'error' && state.needsRegion
  const showForm = !history || editing || state.status === 'error'

  async function runLookup(input: PoolDraft) {
    remember('pool.draft', input)
    const loaded = await onLookup(input)
    if (loaded) {
      setRiotId(formatRiotId(loaded.account))
      setPlatform(loaded.account.platform)
      setEditing(false)
      setError(null)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseRiotId(riotId)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
    const formatted = formatRiotId(parsed.riotId)
    const chosenPlatform = platform || (needsRegion ? 'EUW1' : undefined)
    void runLookup({ riotId: formatted, platform: chosenPlatform, queue: 'Solo', games: 100 })
  }

  function refresh() {
    if (!history) return
    void runLookup({
      riotId: formatRiotId(history.account),
      platform: history.account.platform,
      queue: 'Solo',
      games: 100,
    })
  }

  const progress = state.status === 'running' ? state.progress : null
  const progressText = !progress
    ? 'Starting account lookup…'
    : progress.stage === 'account'
      ? 'Resolving Riot ID…'
      : progress.stage === 'match-ids'
        ? 'Listing recent ranked Solo games…'
        : `Loading games ${progress.done} of ${progress.total}`
  const rateWait = progress && progress.waitingMs > 1500
    ? ` · waiting ${Math.ceil(progress.waitingMs / 1000)} s for Riot rate limit`
    : ''

  return <Panel className="coach-block draft-account">
    {history && !showForm ? (
      <div className="draft-account-summary">
        <div className="draft-account-identity">
          <UserCheck size={16} aria-hidden="true" />
          <strong>{formatRiotId(history.account)}</strong>
          <Badge variant="secondary">{regionName(history.account.platform)}</Badge>
          <span className="text-xs text-muted">
            {profile.soloGames} solo {profile.soloGames === 1 ? 'game' : 'games'}
            {profile.primaryRole ? ` · Main ${roleNames[profile.primaryRole]}` : ''}
            {` · ${board.pool.length} in ${roleNames[board.role]} pool`}
          </span>
        </div>
        <div className="draft-account-actions">
          <Button type="button" size="sm" variant="outline" disabled={running} onClick={refresh}>
            <RefreshCw size={14} aria-hidden="true" />{running ? 'Refreshing…' : 'Refresh'}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={running} onClick={() => setEditing(true)}>Switch</Button>
          <Button type="button" size="sm" variant="ghost" disabled={running} onClick={onForget} aria-label="Unlink account">
            <X size={14} aria-hidden="true" />Unlink
          </Button>
        </div>
      </div>
    ) : (
      <form className="draft-account-form" onSubmit={submit} noValidate>
        <label className="draft-account-id">
          <span>Link Riot account for personalized pool suggestions</span>
          <Input
            value={riotId}
            onChange={(event) => { setRiotId(event.target.value); setError(null) }}
            placeholder="gameName#tagLine"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error ? true : undefined}
          />
        </label>
        <label className="draft-account-region">
          <span>Region</span>
          <Select value={platform || (needsRegion ? 'EUW1' : '')} onChange={(event) => setPlatform(event.target.value as Platform | '')}>
            {!needsRegion && <option value="">Auto</option>}
            {PLATFORMS.map(value => <option key={value} value={value}>{regionName(value)}</option>)}
          </Select>
        </label>
        <div className="draft-account-actions">
          <Button type="submit" disabled={running}>
            <Search size={14} aria-hidden="true" />{running ? 'Loading…' : 'Link account'}
          </Button>
          {history && <Button type="button" variant="ghost" disabled={running} onClick={() => setEditing(false)}>Cancel</Button>}
        </div>
      </form>
    )}
    {running && (
      <div className="draft-account-status" role="status" aria-live="polite">
        <span className="text-xs text-muted">{progressText}{rateWait}</span>
        {progress?.stage === 'matches' && progress.total > 0 && (
          <progress max={progress.total} value={progress.done} aria-label="Ranked games loaded" />
        )}
      </div>
    )}
    {(error || state.status === 'error') && (
      <p className="draft-account-error text-xs" role="alert">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{error ?? (state.status === 'error' ? state.message : '')}</span>
      </p>
    )}
  </Panel>
}

type AdviceProps = { data: DraftRecommendationResponse, board: DraftBoardState, patch: string }

function Advice({ data, board, lock, patch, live }: AdviceProps & { lock: (id: number) => void, live: boolean }) {
  const { postLock, swap, ranking } = data
  const best = ranking[0]
  const pool = ranking.find(row => row.championId === data.bestPoolPick)
  const poolStats = pool ? board.pool.find(p => p.championId === pool.championId) : undefined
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
              <Button size="sm" onClick={() => lock(row.championId)}>Lock {championName(row.championId)}</Button>
            </div>
            <p>{row.reason}</p>
            <div className="mt-1 flex flex-wrap gap-2">
              <Badge>{row.confidence} confidence · {row.games} games</Badge>
              {label === 'Best pool pick' && poolStats && poolStats.games > 0 && (
                <Badge variant="secondary">
                  Your record · {poolStats.wins}W–{poolStats.games - poolStats.wins}L ({Math.round(100 * poolStats.wins / poolStats.games)}%)
                </Badge>
              )}
              {row === best && pool !== best && <Badge variant="warning">Outside pool</Badge>}
            </div>
          </> : <p>{best ? 'Link your Riot account above or add champions for this role to your pool.' : 'No eligible pick remains.'}</p>}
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
  const poolById = new Map(board.pool.map(entry => [entry.championId, entry]))
  return <Panel className="coach-block"><details>
    <summary>Full pick ranking ({data.ranking.length})</summary>
    <p className="text-xs text-muted">
      Fit score out of 100. Drivers show score contributions. Blind risk uses percentage points.
      {hidden.length ? ` ${hidden.join(' and ').replace(/^./, c => c.toUpperCase())} ${hidden.length === 1 ? 'is' : 'are'} zero for every champion until picks are on the board.` : ''}
    </p>
    <div className="overflow-auto">
      <table aria-label="Available champions ranked by fit">
        <thead><tr>{['Rank', 'Champion', 'Fit', ...drivers.map(driver => driver.name), 'Confidence', 'Games'].map(name =>
          <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{data.ranking.map((row, i) => {
          const entry = poolById.get(row.championId)
          return <tr key={row.championId}>
            <td>{i + 1}</td>
            <th scope="row">
              <span className="draft-entity-row">
                <ChampionIcon championId={row.championId} patch={patch} size="sm" />
                <span>{championName(row.championId)}</span>
                {entry && <Badge>{entry.games > 0 ? `Pool · ${entry.games}g` : 'Pool'}</Badge>}
              </span>
            </th>
            <td className="tabular-nums">{row.score.toFixed(1)}</td>
            {drivers.map(driver => <td className="tabular-nums" key={driver.name}>{signed(driver.value(row))}{driver.unit}</td>)}
            <td>{row.confidence}</td><td className="tabular-nums">{row.games}</td>
          </tr>
        })}</tbody>
      </table>
    </div>
  </details></Panel>
}

export default DraftRoute
