import { SectionSummary } from '../../components/ui/text-toggle'
import { type FormEvent, type MouseEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, Search, TriangleAlert, UserCheck, X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '../../components/ui/alert'
import { DEFAULT_ICON_PATCH } from '../../browser/branding/coachIcons'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Explain, ExplainTerm, ExplainTerms } from '../../components/ui/explain'
import { Input } from '../../components/ui/input'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import {
  formatRiotId,
  PLATFORMS,
  parseRiotId,
  regionName,
  type PersonalHistory,
  type Platform,
} from '../../domains/champions/personal'
import { championById, championName, flexFor, roleNames } from '../../domains/coach/catalog'
import { eligiblePool } from '../../domains/coach/client'
import { chooseRole } from '../../domains/coach/draftMoves'
import { emptyBoard, pickTurn } from '../../domains/coach/draftPreview'
import type { DraftBoardState, DraftRecommendationResponse } from '../../domains/coach/types'
import { plainError } from '../../shared/errors'
import { counted } from '../pool/count'
import { activeHistory, addChampion, carryFlexPool, GAME_COUNTS, readDraft, readHistory, removeChampion, type PoolDraft } from '../pool/storage'
import { usePoolEdits } from '../pool/usePoolEdits'
import { usePoolLookup, type LookupState } from '../pool/usePoolLookup'
import { CoachPage } from './CoachPage'
import { DraftBoard } from './DraftBoard'
import { ChampionIcon, RunePageTree, SetupChoiceStrip } from './DraftIcons'
import { profilePool } from './pool'
import { accountMark, isEmptyBoard, openBoard, saveBoard } from './savedBoard'
import { SkillOrder } from '../champions/SkillOrder'
import { headingIn } from '../champions/useChampionFocus'
import { client, share, signed, useCoach } from './useCoach'

export function DraftRoute() {
  const { state: lookupState, lookup, cancel, forget } = usePoolLookup()
  // The account shown keeps its pool, even when a lookup fails or another tab switches. Only a loaded account, Cancel or Unlink replaces it.
  const [{ history: linkedHistory, draft: savedDraft }, setLinked] = useState(() => ({ history: activeHistory(), draft: readDraft() }))
  const profile = useMemo(() => profilePool(linkedHistory, savedDraft), [linkedHistory, savedDraft])
  const { pool: champions, edit, saved, chosen } = usePoolEdits(profile)
  const [defaultPatch, setDefaultPatch] = useState(DEFAULT_ICON_PATCH)
  /** The account the role was chosen for. */
  const [owner, setOwner] = useState(() => accountMark(linkedHistory && formatRiotId(linkedHistory.account)))
  const [placed, setPlaced] = useState(() => openBoard(profile.primaryRole, owner))
  useEffect(() => saveBoard(placed, owner), [placed, owner])
  // The pool belongs to the account, not to the board, so it is added here and no board change can bring back an old one.
  // As text in a fixed order, so a pin or a refresh without new games does not ask for the same advice again.
  const personal = useMemo(() => {
    const { pool, personalMatches } = profile.forRole(placed.role, chosen ? champions : undefined)
    return JSON.stringify({ pool: pool.toSorted((a, b) => a.championId - b.championId), personalMatches })
  }, [placed.role, profile, chosen, champions])
  const board = useMemo<DraftBoardState>(
    () => ({ ...placed, ...JSON.parse(personal) as Pick<DraftBoardState, 'pool' | 'personalMatches'> }),
    [placed, personal],
  )
  // A reset can be undone until the board changes again.
  const [undo, setUndo] = useState<DraftBoardState>()
  // A previous answer can stay visible only for the same account. A refresh of its games keeps it.
  const response = useCoach(board, client.recommend, (linkedHistory ? 'linked ' : 'unlinked ') + profile.key)
  const result = response?.result
  // Advice belongs to the board it was asked for. While a newer board loads it stays visible but cannot be used.
  const advised = response?.query ?? board
  const stale = !!response?.stale
  const refocus = useRef(false)
  /** Reset and Undo replace each other, so focus moves to the one that appears. */
  const takeFocus = (node: HTMLButtonElement | null) => {
    if (!node || !refocus.current) return
    refocus.current = false
    node.focus()
  }
  const iconPatch = board.patch ?? defaultPatch

  useEffect(() => {
    let active = true
    void client.capabilities().then((caps) => {
      if (active && caps.defaultPatch) setDefaultPatch(caps.defaultPatch)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  // Old advice turns inert while it updates, which would drop focus from inside it.
  useLayoutEffect(() => {
    if (stale && document.activeElement?.closest('[inert]')) focusAdvice()
  }, [stale])
  // The board above and the advice below change height after a Lock, so the heading is put in place again until the advice is there.
  useLayoutEffect(() => {
    alignAdvice()
    if (response && !stale) stopAligning()
  }, [response, stale, placed])
  function update(patch: Partial<DraftBoardState>) {
    setUndo(undefined)
    setPlaced({ ...placed, ...patch })
  }
  function togglePool(championId: number) {
    edit((champions.some(row => row.championId === championId) ? removeChampion : addChampion)(championId))
  }
  function lock(championId: number) {
    const champ = championById.get(championId)
    if (!champ) return
    update({ [board.side]: board[board.side].with(board.pickSlot - 1, { championId, hover: false, flex: flexFor(champ) }) })
    // The Lock button leaves with the advice it belonged to.
    focusAdvice()
  }
  /** The button leaves with its message, so focus it held moves to the panel. */
  function retry(event: MouseEvent) {
    if (document.activeElement === event.currentTarget) focusAdvice()
    setPlaced({ ...placed })
  }
  function handleLookup(input: PoolDraft) {
    // Flex games say nothing here, so an account known by them loads both queues.
    const flex = input.queue === 'Flex'
    // The role changes together with the games, so both ask for advice once.
    return lookup(flex ? { ...input, queue: 'Both' } : input, loaded => {
      if (flex) carryFlexPool(loaded)
      const main = profilePool(loaded).primaryRole
      const mark = accountMark(formatRiotId(loaded.account))
      // Newer games of the same account are no reason to drop the old board or the role chosen for this one.
      const same = mark === owner
      if (!same) setUndo(undefined)
      setOwner(mark)
      setLinked({ history: loaded, draft: readDraft() })
      setPlaced(current => main && main !== current.role && !(same && !isEmptyBoard(current))
        ? { ...current, ...chooseRole(current, current.side, current.pickSlot - 1, main) } : current)
    })
  }
  function handleCancel() {
    cancel()
    const history = readHistory()
    setOwner(accountMark(history && formatRiotId(history.account)))
    setLinked({ history, draft: readDraft() })
  }
  function handleForget() {
    forget()
    setLinked({ history: undefined, draft: readDraft() })
  }
  const own = board[board.side][board.pickSlot - 1]
  return <CoachPage title="Draft adviser">
    <AccountBar
      state={lookupState}
      history={linkedHistory}
      profile={profile}
      poolSize={champions.length}
      onLookup={handleLookup}
      onCancel={handleCancel}
      onForget={handleForget}
    />
    <div className="draft-layout">
      <Panel className="coach-block">
        <PanelHeader title="Draft board" actions={undo
          ? <span className="flex items-center gap-2 text-xs text-muted" role="status">Board reset<Button ref={takeFocus} size="sm" variant="outline" onClick={() => { refocus.current = true; setPlaced(undo); setUndo(undefined) }}>Undo</Button></span>
          : <Button ref={takeFocus} size="sm" variant="ghost" disabled={isEmptyBoard(board)} onClick={() => { refocus.current = true; setUndo(placed); setPlaced({ ...emptyBoard(), role: placed.role }) }}>Reset board</Button>} />
        <DraftBoard board={board} update={update} account={profile.account} pool={champions} togglePool={togglePool} patch={iconPatch} />
        {!saved && <p role="alert">Storage unavailable. Edits last until you leave this page.</p>}
      </Panel>
      <Panel className="coach-block" id="draft-recommendations" role="region" tabIndex={-1} aria-label="Recommendations">
        <PanelHeader title="Recommendations" actions={result && <>
          {/* Out of the row while empty, so it adds no gap before the badge. It stays mounted to be announced. */}
          <span role="status" className="text-xs text-muted empty:absolute">{stale ? 'Updating…' : ''}</span>
          <Badge variant={result.source === 'Local preview' ? 'preview' : 'neutral'}>{result.source}</Badge>
        </>} />
        {/* It needs the locked champion only, so it stays while the advice below updates. */}
        {own.championId && !own.hover ? <SkillOrder className="draft-skills" championId={own.championId} role={board.role} /> : null}
        {!response && <p role="status">Updating advice…</p>}
        {response?.error && <p role="alert">{response.error} <Button variant="outline" onClick={retry}>Retry</Button></p>}
        {result?.source === 'Local preview' && <Alert variant="warning" className="mb-4" role="status">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>The live model is not reachable</AlertTitle>
          <AlertDescription>These picks come from a built-in preview with illustrative matchups, not from the model.
            <Button size="sm" variant="outline" className="mt-2 flex" onClick={retry}>Retry</Button></AlertDescription>
        </Alert>}
        {result && <div className="contents" inert={stale} aria-busy={stale}>
          <Advice data={result.data} board={advised} linked={!!linkedHistory} lock={lock} patch={iconPatch} live={result.source === 'Live model'} local={result.source === 'Local preview'} />
        </div>}
      </Panel>
    </div>
    {!!result?.data.ranking.length && <Ranking data={result.data} board={advised} patch={iconPatch} local={result.source === 'Local preview'} stale={stale} />}
    {result && <div className="contents" inert={stale}><NextPick data={result.data} stale={stale} lock={lock} patch={iconPatch} local={result.source === 'Local preview'} /></div>}
  </CoachPage>
}

const adviceHeading = () => headingIn(document.getElementById('draft-recommendations'))
const READER_MOVES = ['keydown', 'wheel', 'touchmove', 'pointerdown'] as const
let aligning = false

function stopAligning() {
  aligning = false
  for (const type of READER_MOVES) document.removeEventListener(type, stopAligning)
}

function alignAdvice() {
  const heading = adviceHeading()
  if (aligning && heading && heading === document.activeElement) heading.scrollIntoView({ block: 'start' })
}

/**
 * Moves focus to the heading of the advice. Only a reader who sees the focus ring is scrolled to it, because
 * the bar on phones locks a pick from far away. The heading then stays in place until the advice has
 * arrived or the reader does something else.
 */
function focusAdvice() {
  const seen = document.activeElement?.matches(':focus-visible')
  adviceHeading()?.focus({ preventScroll: true })
  stopAligning()
  if (!seen) return
  aligning = true
  for (const type of READER_MOVES) document.addEventListener(type, stopAligning, { passive: true })
  alignAdvice()
}

/**
 * On phones the board fills the screen and the recommendation sits below it,
 * so the best pick stays on a bar above the tab bar while the board changes.
 */
function NextPick({ data, stale, lock, patch, local }: { data: DraftRecommendationResponse; stale: boolean; lock: (id: number) => void; patch: string; local: boolean }) {
  const best = data.postLock ? undefined : data.ranking[0]
  if (!best) return null
  const name = championName(best.championId)
  return <aside className="draft-next" aria-label="Best pick">
    <a href="#draft-recommendations" className="draft-next-pick">
      <ChampionIcon championId={best.championId} patch={patch} size="md" />
      {/* The offline disclaimer sits far above on phones, so the bar carries its own marker. */}
      <span className="min-w-0"><small>{stale ? 'Updating…' : 'Best pick'}{local ? <> · <b className="draft-next-preview">Illustrative preview</b></> : null}</small><strong>{name}</strong></span>
    </a>
    <Button disabled={stale} onClick={() => lock(best.championId)}>Lock<span className="sr-only"> {name}</span></Button>
  </aside>
}

type RankingRow = DraftRecommendationResponse['ranking'][number]

function AccountBar({
  state,
  history,
  profile,
  poolSize,
  onLookup,
  onCancel,
  onForget,
}: {
  state: LookupState
  history?: PersonalHistory
  profile: ReturnType<typeof profilePool>
  poolSize: number
  onLookup: (input: PoolDraft) => Promise<PersonalHistory | undefined>
  onCancel: () => void
  onForget: () => void
}) {
  const [editing, setEditing] = useState(false)
  const savedDraft = readDraft()
  // Another account typed in My pool unlinks this one but keeps its saved games, so Cancel can go back to them.
  const saved = history ?? readHistory()
  const [riotId, setRiotId] = useState(() => (history ? formatRiotId(history.account) : savedDraft?.riotId ?? ''))
  const [platform, setPlatform] = useState<Platform | ''>(() => history?.account.platform ?? savedDraft?.platform ?? '')
  const [error, setError] = useState<string | null>(null)
  const running = state.status === 'running'
  const needsRegion = state.status === 'error' && state.needsRegion
  const showForm = !history || editing || state.status === 'error'
  const message = error ?? (state.status === 'error' ? plainError(state.message) : null)
  const errorId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const formShown = useRef(showForm)
  // The form and the summary replace each other. Focus that left with one lands on the panel.
  useLayoutEffect(() => {
    if (formShown.current === showForm) return
    formShown.current = showForm
    if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true })
  }, [showForm])

  async function runLookup(input: PoolDraft) {
    const loaded = await onLookup(input)
    if (loaded) {
      setRiotId(formatRiotId(loaded.account))
      setPlatform(loaded.account.platform)
      setEditing(false)
      setError(null)
    }
  }

  /** The form then names the account whose saved pool is shown. */
  function unlink() {
    onForget()
    const next = readDraft()
    setRiotId(next?.riotId ?? '')
    setPlatform(next?.platform ?? '')
  }

  function cancelEdit() {
    setEditing(false)
    setError(null)
    if (saved) {
      setRiotId(formatRiotId(saved.account))
      setPlatform(saved.account.platform)
    }
    if (state.status === 'error' || !history) onCancel()
  }

  /**
   * The pool belongs to an account and its queue, so loading the same account again keeps its queue and
   * game count. Unlinking drops the games, and then the last entry still names both.
   */
  function sameLoad(riotId: string) {
    const known = [saved && { riotId: formatRiotId(saved.account), queue: saved.queue, games: saved.requestedGames }, readDraft()]
      .find(entry => entry?.riotId.toLowerCase() === riotId.toLowerCase())
    return { queue: known?.queue ?? 'Solo' as const, games: known && GAME_COUNTS.includes(known.games) ? known.games : 100 }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (running) return
    const parsed = parseRiotId(riotId)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
    const formatted = formatRiotId(parsed.riotId)
    const chosenPlatform = platform || (needsRegion ? 'EUW1' : undefined)
    void runLookup({ riotId: formatted, platform: chosenPlatform, ...sameLoad(formatted) })
  }

  function refresh() {
    if (!history || running) return
    const riotId = formatRiotId(history.account)
    void runLookup({ riotId, platform: history.account.platform, ...sameLoad(riotId) })
  }

  const progress = state.status === 'running' ? state.progress : null
  const progressText = !progress
    ? 'Starting account lookup…'
    : progress.stage === 'account'
      ? 'Resolving Riot ID…'
      : progress.stage === 'match-ids'
        ? 'Listing recent ranked games…'
        : `Loading games ${progress.done} of ${progress.total}`
  const rateWait = progress && progress.waitingMs > 1500
    ? ` · waiting ${Math.ceil(progress.waitingMs / 1000)} s for Riot rate limit`
    : ''

  return <Panel ref={panel} role="region" tabIndex={-1} aria-label="Riot account" className="coach-block draft-account">
    {history && !showForm ? (
      <div className="draft-account-summary">
        <div className="draft-account-identity">
          <UserCheck size={16} aria-hidden="true" />
          <strong>{formatRiotId(history.account)}</strong>
          <Badge>{regionName(history.account.platform)}</Badge>
          <span className="text-xs text-muted">
            {history.queue === 'Flex' ? 'Only Flex games loaded, Refresh adds Solo' : counted(profile.soloGames, 'solo game')}
            {profile.primaryRole ? ` · Main ${roleNames[profile.primaryRole]}` : ''}
            {` · ${poolSize} in pool`}
          </span>
        </div>
        <div className="draft-account-actions">
          {/* Not `disabled` while it runs: that would drop focus from the button just pressed. */}
          <Button type="button" size="sm" variant="outline" aria-disabled={running || undefined} className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50" onClick={refresh}>
            <RefreshCw size={14} aria-hidden="true" />{running ? 'Refreshing…' : 'Refresh'}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={running} onClick={() => setEditing(true)}>Switch</Button>
          <Button type="button" size="sm" variant="ghost" disabled={running} onClick={unlink} aria-label="Unlink account">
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
            aria-describedby={message ? errorId : undefined}
          />
        </label>
        {message && <p id={errorId} className="field-error" role="alert">{message}</p>}
        <label className="draft-account-region">
          <span>Region</span>
          <Select value={platform || (needsRegion ? 'EUW1' : '')} onChange={(event) => setPlatform(event.target.value as Platform | '')}>
            {!needsRegion && <option value="">Auto</option>}
            {PLATFORMS.map(value => <option key={value} value={value}>{regionName(value)}</option>)}
          </Select>
        </label>
        <div className="draft-account-actions">
          {/* Not `disabled` while it runs: that would drop focus from the button just pressed. */}
          <Button type="submit" aria-disabled={running || undefined} className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50">
            <Search size={14} aria-hidden="true" />{running ? 'Loading…' : 'Link account'}
          </Button>
          {saved && <Button type="button" variant="ghost" disabled={running} onClick={cancelEdit}>Cancel</Button>}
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
  </Panel>
}

/** Why no pool champion is advised. */
function noPoolPick(board: DraftBoardState, linked: boolean) {
  const role = roleNames[board.role]
  if (!board.pool.length && !linked) return 'Link your Riot account above or add champions for this role to your pool.'
  const others = [...board.Blue, ...board.Red].filter(row => row !== board[board.side][board.pickSlot - 1])
  const taken = new Set([...board.bans, ...others.map(row => row.championId)])
  const gone = board.pool.filter(row => taken.has(row.championId))
  return gone.length && (gone.length === board.pool.length || gone.some(row => championById.get(row.championId)?.roles.includes(board.role)))
    ? `Your pool champions for ${role} are banned or already picked.`
    : `Your pool has no champion for ${role} yet. Add one with Edit pool.`
}

type AdviceProps = { data: DraftRecommendationResponse, board: DraftBoardState, patch: string }

/**
 * `local` is the in-browser preview (draftPreview.ts), whose numbers are class
 * rules rather than the server's simulated drafts (worker/ml-serve draft.rs),
 * so the explainer describes whichever produced them.
 */
function Advice({ data, board, linked, lock, patch, live, local }: AdviceProps & { linked: boolean, lock: (id: number) => void, live: boolean, local: boolean }) {
  const { postLock, swap, ranking } = data
  const best = ranking[0]
  const pool = ranking.find(row => row.championId === data.bestPoolPick)
  // The server can lock a pick without a setup for it. Then there is nothing to pick and nothing to show.
  const own = board[board.side][board.pickSlot - 1]
  const lockedId = postLock?.championId ?? (own.championId && !own.hover && !best ? own.championId : undefined)
  // With every ban used there is nothing left to advise.
  const bansLeft = board.bans.some(id => !id)
  // A level every card shares says nothing per card, so it is stated once.
  const shown = [...(lockedId ? [] : [pool, best]), ...(bansLeft ? [data.bestOverallBan, data.bestLaneBan] : [])]
    .flatMap(row => row ? [row.confidence] : [])
  const sharedConfidence = shown.length > 1 && shown.every(level => level === shown[0]) ? shown[0] : undefined
  const confidence = (level: string, games: number) => sharedConfidence ? counted(games, 'game') : `${level} confidence · ${counted(games, 'game')}`
  const poolStats = pool ? board.pool.find(p => p.championId === pool.championId) : undefined
  return <div className="draft-advice">
    <p className="text-xs text-muted">{data.scope}{sharedConfidence && ` · Every ${[!lockedId && 'pick', bansLeft && 'ban'].filter(Boolean).join(' and ')} below is marked ${sharedConfidence.toLowerCase()} confidence`}</p>
    {lockedId ? <section className="grid gap-3">
      <div className="draft-entity-row">
        <ChampionIcon championId={lockedId} patch={patch} size="lg" />
        <div className="grid gap-1">
          <h3 className="coach-value">{championName(lockedId)} · Locked</h3>
          {postLock && <Badge variant={live ? 'neutral' : 'preview'} className="w-fit">{live ? 'C3 setup' : 'Setup preview'}</Badge>}
        </div>
      </div>
      {postLock ? <><RunePageTree primary={postLock.primary} secondary={postLock.secondary} shards={postLock.shards} />
      <div className="draft-setup-group">
        <p className="text-xs text-muted">Summoner spells</p>
        <SetupChoiceStrip kind="spell" choices={postLock.spells} patch={patch} />
      </div>
      <div className="draft-setup-group">
        <p className="text-xs text-muted">Build plan</p>
        <SetupChoiceStrip kind="item" choices={postLock.build} patch={patch} sequential />
      </div>
      <p className="text-xs text-muted">{postLock.reason}</p></>
        : <p className="text-muted">No setup is available for this champion.</p>}
    </section> : <>
      {/* One champion that is both gets one card. */}
      {(pool && pool === best ? [['Best pool pick, also best overall', pool]] as const
        : [['Best pool pick', pool], ['Best overall pick', best]] as const).map(([label, row]) => <section key={label} className="draft-card" data-lead={!!row && row === (pool ?? best)}>
          <h3 className="text-xs text-muted">{label}</h3>
          {row ? <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="draft-entity-row">
                <ChampionIcon championId={row.championId} patch={patch} size="lg" />
                <strong className="coach-value">{championName(row.championId)}</strong>
              </span>
              {/* One primary: the first recommendation shown (the pool pick when there is one). */}
              <Button size="sm" variant={row === (pool ?? best) ? 'default' : 'outline'} onClick={() => lock(row.championId)}>Lock {championName(row.championId)}</Button>
            </div>
            <p>{row.reason}</p>
            <div className="flex flex-wrap gap-2">
              <Badge>{confidence(row.confidence, row.games)}</Badge>
              {row === pool && poolStats && poolStats.games > 0 && (
                <Badge>
                  Your record · {poolStats.wins}W–{poolStats.games - poolStats.wins}L ({Math.round(100 * poolStats.wins / poolStats.games)}%)
                </Badge>
              )}
              {label === 'Best overall pick' && !eligiblePool(board).has(row.championId) && <Badge>Outside pool</Badge>}
            </div>
          </> : <p className="text-muted">{best ? noPoolPick(board, linked) : 'No eligible pick remains.'}</p>}
        </section>)}
      {data.sparseHistory && <p className="text-xs text-muted">Sparse history. Pool experience has limited weight.</p>}
      <div className="draft-card-pair">
        <p className="draft-card"><span className="text-xs text-muted">Pick-order swap value</span><strong className="text-base">{swap
          ? `${signed(swap.deltaPp)} pp · Turn ${pickTurn(board.side, board.pickOrder, swap.slot)}` : 'No later swap'}</strong>
          {swap?.isSimulatedOrder && <span className="text-xs text-muted">Simulated order</span>}</p>
        <p className="draft-card"><span className="text-xs text-muted">Blind-pick risk</span><strong className="text-base">{best ? signed(best.blindCvarPp) + ' pp' : 'Unavailable'}</strong></p>
      </div>
    </>}
    {!bansLeft ? <p className="text-xs text-muted">All ten bans are used.</p> : <div className="draft-card-pair">
      {[data.bestOverallBan, data.bestLaneBan].map((ban, index) => <section key={index} className="draft-card">
        <h3 className="text-xs text-muted">{index ? 'Best lane ban' : 'Best overall ban'}</h3>
        {ban ? <>
          <span className="draft-entity-row">
            <ChampionIcon championId={ban.championId} patch={patch} size="md" />
            <strong className="text-lg">{championName(ban.championId)}</strong>
          </span>
          <p>{share(ban.pickRate)} {local ? 'even pick odds' : 'simulated pick rate'}</p>
          <p className="text-xs text-muted">{ban.threat}</p>
          <p className="text-xs">{confidence(ban.confidence, ban.games)}</p>
        </> : 'Unavailable'}
      </section>)}
    </div>}
    <Explain summary="What these numbers mean">
      <ExplainTerms>
        {local
          ? <ExplainTerm term="pp">In this preview, rule-of-thumb points from class matchups. They are not an estimated change in win chance.</ExplainTerm>
          : <ExplainTerm term="pp">Percentage points of win chance: +2 pp turns a 50% game into 52%.</ExplainTerm>}
        {lockedId ? null : local ? <>
          <ExplainTerm term="Pick-order swap value">In this preview, a rule of thumb: blind-pick risk scaled by how many turns later the swap is. It is not a simulated result.</ExplainTerm>
          <ExplainTerm term="Blind-pick risk">In this preview, the average class-matchup penalty over the worst 20% of champions the enemy could answer with, shrunk as the enemy lane is revealed. Further below zero is riskier to pick early.</ExplainTerm>
        </> : <>
          <ExplainTerm term="Pick-order swap value">The change in win chance, in simulated drafts, from trading turns with the teammate who picks at the turn shown, so you see more of the enemy draft first.</ExplainTerm>
          <ExplainTerm term="Blind-pick risk">How far the overall pick's win chance falls against the enemy's worst replies: its average over all simulated drafts minus its average over the worst 20%. Those drafts vary every pick still to come, your teammates' as well as the enemy's, so it measures how wide the bad outcomes are, not only enemy replies. Higher is riskier to pick early.</ExplainTerm>
        </>}
        {sharedConfidence
          ? <ExplainTerm term="Confidence">The adviser currently marks every recommendation {sharedConfidence.toLowerCase()} confidence, whatever its number of games, so the label does not tell picks apart.</ExplainTerm>
          : <ExplainTerm term="Confidence">The level the adviser gives each recommendation.</ExplainTerm>}
        {!bansLeft ? null : local
          ? <ExplainTerm term="Bans">Pick odds in this preview are an even split across the champions still available, not match data. The ban is the champion whose class counters the most of your candidate picks (for the overall ban, also your teammates' picks).</ExplainTerm>
          : <ExplainTerm term="Bans">Simulated pick rate is how often the enemy picks the champion in the adviser's simulated drafts, not a published pick rate. Replacement gain is the win chance the ban adds, weighted by those pick chances: when the enemy would have picked it, they pick something else instead.</ExplainTerm>}
      </ExplainTerms>
    </Explain>
  </div>
}

// Driver columns that round to zero for every champion say nothing (an empty
// board has no synergy or counter), so they are left out and named instead.
const DRIVERS = [
  { name: 'Synergy', value: (row: RankingRow) => row.synergy, unit: '' },
  { name: 'Counter', value: (row: RankingRow) => row.counter, unit: '' },
  { name: 'Damage mix', value: (row: RankingRow) => row.damageMix, unit: '' },
  { name: 'Blind risk', value: (row: RankingRow) => row.blindCvarPp, unit: ' pp' },
] as const

function Ranking({ data, board, patch, local, stale }: AdviceProps & { local: boolean; stale: boolean }) {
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
  const [scroller, offscreen] = useOffscreenColumns(columns.join())
  const poolById = new Map(board.pool.map(entry => [entry.championId, entry]))
  const poolBadge = (id: number) => {
    const entry = poolById.get(id)
    return entry ? <Badge>{entry.games > 0 ? `Pool · ${entry.games}g` : 'Pool'}</Badge> : null
  }
  return <Panel className="coach-block"><details>
    <SectionSummary>Full pick ranking ({data.ranking.length}){stale && ' · Updating…'}</SectionSummary>
    {/* It keeps its place, so the page does not jump, but an earlier board's ranking cannot be used. */}
    <div className="draft-ranking-body" inert={stale} aria-busy={stale}>
    <p className="text-xs text-muted">
      {local ? 'Fit is a rule-of-thumb score out of 100' : 'Fit is the average win chance over simulated drafts, out of 100'}{data.ranking.length > 1 && high > low ? `; bars span the shown range, ${low.toFixed(1)} to ${high.toFixed(1)}` : ''}. The other columns are separate readings, not parts of Fit{local ? '' : ': synergy and counter in pp from the picks on the board, damage mix as a balance index, blind risk in pp'}.
      {hidden.length ? ` ${new Intl.ListFormat('en-GB').format(hidden).replace(/^./, c => c.toUpperCase())} ${hidden.length === 1 ? 'is' : 'are'} zero for every champion on this board, so ${hidden.length === 1 ? 'it has no column' : 'they have no columns'}.` : ''}
      {sharedConfidence ? ` ${sharedConfidence} confidence for every champion.` : ''}
    </p>
    {offscreen.length ? <p className="draft-ranking-more text-xs text-muted" aria-hidden="true">Scroll sideways for {offscreen.join(', ')} →</p> : null}
    <div className="overflow-auto draft-ranking-scroll" ref={scroller} data-more={offscreen.length > 0 || undefined}>
      <Table className="draft-ranking" containerClassName="overflow-visible" aria-label="Available champions ranked by fit">
        <TableHeader><TableRow>{columns.map(name =>
          <TableHead key={name} className={numeric.has(name) ? 'coach-num' : undefined}>{name}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{data.ranking.map((row, i) => <TableRow key={row.championId}>
          <TableCell className="coach-num">{i + 1}</TableCell>
          <TableRowHead>
            <span className="draft-entity-row">
              <ChampionIcon championId={row.championId} patch={patch} size="sm" />
              <span>{championName(row.championId)}</span>
              {poolBadge(row.championId)}
            </span>
          </TableRowHead>
          <TableCell className="coach-num">
            <span className="draft-fit">{row.score.toFixed(1)}<span className="draft-fit-bar" aria-hidden="true"><i style={{ width: `${fit(row.score)}%` }} /></span></span>
          </TableCell>
          {drivers.map(driver => <TableCell className="coach-num" key={driver.name}>{signed(driver.value(row))}{driver.unit}</TableCell>)}
          {!sharedConfidence && <TableCell>{row.confidence}</TableCell>}
          <TableCell className="coach-num">{row.games.toLocaleString('en')}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>
    </div>
  </details></Panel>
}

/**
 * Names of the table's header cells cut off at the right edge of its scroll
 * box. Phones show Rank, Champion and Fit, so the rest needs a visible hint.
 */
function useOffscreenColumns(key: string) {
  const ref = useRef<HTMLDivElement>(null)
  const [names, setNames] = useState<string[]>([])
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const measure = () => {
      const edge = box.scrollLeft + box.clientWidth + 1
      const cut = [...box.querySelectorAll<HTMLElement>('thead th')].filter(th => th.offsetLeft + th.offsetWidth > edge).map(th => th.textContent ?? '')
      setNames(current => current.join() === cut.join() ? current : cut)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    box.addEventListener('scroll', measure, { passive: true })
    // The table sits in a closed <details>, so it measures when it opens.
    const details = box.closest('details')
    details?.addEventListener('toggle', measure)
    return () => { observer.disconnect(); box.removeEventListener('scroll', measure); details?.removeEventListener('toggle', measure) }
  }, [key])
  return [ref, names] as const
}

export default DraftRoute
