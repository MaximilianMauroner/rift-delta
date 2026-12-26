import { AlertTriangle, Info, RefreshCw, Search, Swords, UserPlus, X } from 'lucide-react'
import { Segmented } from '../../components/ui/segmented'
import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { focusAfterRemoval } from '../../browser/focus'
import { currentQuery, readScope, routes, writeAddress } from '../../browser/navigation'
import { useChampionsIndex } from '../../browser/champions/useChampionsData'
import { DataState } from '../../components/ui/data-state'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { PLATFORMS, POOL_QUEUES, regionName, formatRiotId, isPlatform, parseRiotId, type Platform } from '../../domains/champions/personal'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ModeHeader, RouteFrame } from '../AppShell'
import { PoolHistory } from './PoolHistory'
import { usePoolEdits } from './usePoolEdits'
import { usePoolLookup, type LookupState } from './usePoolLookup'
import { PoolEditor } from './ChampionPool'
import { ProfileInsights } from './ProfileInsights'
import { profilePool } from '../draft/pool'
import { GAME_COUNTS, readDraft, readHistory, remember, type PoolDraft } from './storage'
import '../champions/champions.css'
import './pool.css'
import { plainError } from '../../shared/errors'

function age(timestamp: string) {
  const minutes = Math.floor((Date.now() - Date.parse(timestamp)) / 60000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return minutes + 'm ago'
  return minutes < 1440 ? Math.floor(minutes / 60) + 'h ago' : Math.floor(minutes / 1440) + 'd ago'
}

export function PoolRoute() {
  const scope = readScope() ?? currentSeasonScope()
  const { state: indexState, retry } = useChampionsIndex()
  const { state, lookup, cancel, forget } = usePoolLookup()
  const history = state.status === 'ready' ? state.history : undefined
  const [account, setAccount] = useState(readDraft)
  const profile = useMemo(() => profilePool(history, account), [history, account])
  const { pool, edit, saved, chosen } = usePoolEdits(profile)
  const loaded = state.status === 'ready'
  const lookupBox = useRef<HTMLDetailsElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const wasLoaded = useRef(loaded)
  // Loading folds the form away and clearing opens it again, so focus moves to what replaces the pressed button.
  useLayoutEffect(() => {
    if (wasLoaded.current === loaded) return
    wasLoaded.current = loaded
    const active = document.activeElement
    // Folding hides a focused control in the form, and only then is focus lost. A lookup that starts keeps it.
    if (active !== document.body && !(loaded && lookupBox.current?.contains(active))) return
    lookupBox.current?.querySelector<HTMLElement>(loaded ? 'summary' : 'input')?.focus({ preventScroll: true })
  }, [loaded])
  // The lookup finds the region, which is part of the account the pool is saved for.
  // A failed lookup leaves the saved games untouched, so the reader can go back to them.
  const [formKey, setFormKey] = useState(0)
  function showAccount(next?: PoolDraft) {
    setAccount(next)
    setFormKey(key => key + 1)
  }
  function backToSaved() {
    cancel()
    showAccount(readDraft())
  }

  return (
    <RouteFrame mode="profile" scope={scope} header={<ModeHeader mode="profile" />}>
          <div className="pool-page" data-loaded={state.status === 'ready'}>
            <details ref={lookupBox} className="pool-switch" open={state.status !== 'ready'}>
              <summary hidden={state.status !== 'ready'}>
                {state.status === 'ready' && <div>
                  <strong>{formatRiotId(state.history.account)}</strong>
                  <small>{regionName(state.history.account.platform)} · {state.saved ? 'Updated ' + age(state.history.fetchedAt).toLowerCase() : 'Not saved'}</small>
                </div>}
                <span>Switch</span>
              </summary>
              <LookupForm key={formKey} account={account} onAccount={setAccount} state={state} onSubmit={input => void lookup(input, ({ account: found, queue }) => showAccount({
                ...input, queue: queue ?? input.queue, riotId: formatRiotId(found), platform: found.platform,
              }))} />
              {state.status === 'ready' && <Button variant="ghost" onClick={forget}>Clear saved games</Button>}
            </details>
            <LookupStatus state={state} />
            {state.status === 'error' && readHistory() && <Button variant="outline" className="justify-self-start" onClick={backToSaved}>Back to saved games</Button>}
            <PoolEditor index={indexState.status === 'ready' ? indexState.data : undefined}
              history={history} pool={pool} saved={saved} fromGames={!chosen && pool.length > 0} onEdit={edit} />
            {state.status === 'idle' && !pool.length && <section aria-label="About your pool">
              <DataState titleAs="h2" icon={<Info size={26} aria-hidden="true" />} title="What your pool is for">
                Your pool is the short list of champions you play. Draft names the best pool pick for your turn and marks pool champions in its ranking. Add champions with Add champion above.
                {' '}Load games to fill this page for your Riot ID: results per champion and role, recent matches, a comparison with solo queue players, and insights such as hardest matchups and suggested bans. The champions you played in Solo then fill the pool until you change it.
              </DataState>
            </section>}
            {state.status === 'ready' && <div ref={results} className="pool-results" role="region" tabIndex={-1} aria-label="Your games">
              {indexState.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading population evidence" />
              : indexState.status === 'ready' ? <PoolHistory pool={pool} key={`${state.history.account.gameName}#${state.history.account.tagLine}:${state.history.fetchedAt}`} history={state.history} index={indexState.data} />
              : (
                <>
                <Panel>
                  <DataState
                    titleAs="h2"
                    role={indexState.status === 'error' ? 'alert' : undefined}
                    icon={indexState.status === 'missing' ? <Swords size={26} aria-hidden="true" /> : <AlertTriangle size={26} aria-hidden="true" />}
                    title={indexState.status === 'missing' ? 'No population evidence is published' : 'Population evidence could not be loaded'}
                    action={indexState.status === 'error' ? <Button variant="outline" onClick={() => { results.current?.focus({ preventScroll: true }); retry() }}><RefreshCw aria-hidden="true" />Try again</Button> : undefined}
                  >
                    {indexState.status === 'missing'
                      ? 'Your games loaded. Comparison data is unavailable.'
                      : `Your games loaded, but not the solo queue data to compare them with. ${plainError(indexState.message)}`}
                  </DataState>
                </Panel>
                <ProfileInsights history={state.history} pool={pool} noIndex={indexState.status} />
                </>
              )}
            </div>}
          </div>
    </RouteFrame>
  )
}

const POOL_KEY = 'pool.summoners'
type Summoner = Pick<PoolDraft, 'riotId' | 'platform'>

const sameSummoner = (a: Summoner, b: Summoner) => a.platform === b.platform && a.riotId.toLowerCase() === b.riotId.toLowerCase()

function savedSummoners(): Summoner[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(POOL_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter(row => row && (row.platform === undefined || isPlatform(row.platform))
      && typeof row.riotId === 'string' && parseRiotId(row.riotId).ok) : []
  } catch {
    return []
  }
}

function linkedSummoners() {
  const rows: Summoner[] = []
  for (const [platform, input] of currentQuery()) {
    if (!isPlatform(platform)) continue
    const parsed = parseRiotId(input)
    if (!parsed.ok) continue
    const riotId = formatRiotId(parsed.riotId)
    if (!rows.some(row => sameSummoner(row, { platform, riotId }))) {
      rows.push({ platform, riotId })
    }
    if (rows.length === 10) break
  }
  return rows
}

function LookupForm({ state, onSubmit, account, onAccount }: { account?: PoolDraft; onAccount: (input: PoolDraft) => void; state: LookupState; onSubmit: (input: PoolDraft) => void }) {
  const running = state.status === 'running'
  const needsRegion = state.status === 'error' && state.needsRegion
  const [summoners, setSummoners] = useState(savedSummoners)
  const [linked, setLinked] = useState(() => linkedSummoners())
  const additions = linked.filter(item => !summoners.some(row => sameSummoner(row, item)))
  const [draft, setDraft] = useState<PoolDraft>(() => account ?? {
    riotId: summoners[0]?.riotId ?? '', platform: summoners[0]?.platform, games: 100, queue: 'Solo',
  })
  const { riotId, platform, games, queue } = draft
  const [error, setError] = useState<{ text: string; field?: boolean } | null>(null)

  function update(patch: Partial<PoolDraft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    onAccount(next)
    setError(remember('pool.draft', next) ? null : { text: 'Could not save this entry on this browser.' })
  }

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === POOL_KEY) setSummoners(savedSummoners())
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])

  /** Changes the list as it is saved now, so an entry another tab added stays. */
  function save(change: (rows: Summoner[]) => Summoner[]) {
    const next = change(savedSummoners())
    try {
      localStorage.setItem(POOL_KEY, JSON.stringify(next))
      setSummoners(next)
      setError(null)
      return true
    } catch {
      setError({ text: 'Could not update your pool. Allow site storage and try again.' })
      return false
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const load = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'lookup'
    if (load && running) return
    const parsed = parseRiotId(riotId)
    if (!parsed.ok) {
      setError({ text: parsed.error, field: true })
      return
    }
    setError(null)
    const name = formatRiotId(parsed.riotId)
    if (load) {
      const input = { riotId: name, queue, platform: needsRegion ? platform ?? 'EUW1' : undefined, games }
      update({ riotId: name, platform: input.platform ?? platform })
      onSubmit(input)
      return
    }
    if (save(rows => [{ riotId: name, platform }, ...rows.filter(row => row.riotId.toLowerCase() !== name.toLowerCase())])) update({ riotId: name })
  }

  return (
    <Panel className="pool-lookup">
      <PanelHeader
        title="Load your games"
        description="Your recent ranked games, read from Riot. Saved on this browser."
      />
      <PanelBody>
        <form className="pool-form" onSubmit={submit} noValidate>
          <label className="pool-field pool-field-id">
            <span>Riot ID</span>
            <Input
              value={riotId}
              onChange={(event) => update({ riotId: event.target.value, platform: undefined })}
              placeholder="gameName#tagLine"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error?.field ? true : undefined}
              aria-describedby={error ? 'pool-riot-id-error' : undefined}
            />
          </label>
          {error ? <p id="pool-riot-id-error" className="field-error" role="alert">{error.text}</p> : null}
          {needsRegion && <label className="pool-field">
            <span>Region</span>
            <Select value={platform ?? 'EUW1'} onChange={(event) => update({ platform: event.target.value as Platform })}>
              {PLATFORMS.map((value) => <option key={value} value={value}>{regionName(value)}</option>)}
            </Select>
          </label>}
          <fieldset className="pool-field">
            <legend>Queue</legend>
            <Segmented ariaLabel="Queue" fill value={queue} onChange={value => update({ queue: value })}
              options={POOL_QUEUES.map(value => ({ value, label: value }))} />
          </fieldset>
          <label className="pool-field">
            <span>Load up to</span>
            <Select value={games} onChange={(event) => update({ games: Number(event.target.value) })}>
              {GAME_COUNTS.map((value) => <option key={value} value={value}>{value} games</option>)}
            </Select>
          </label>
          {/* One primary action. Saving an ID without loading is the quiet alternative. */}
          {/* Not `disabled` while it runs: that would drop focus from the button just pressed. */}
          <Button type="submit" value="lookup" aria-disabled={running || undefined} className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"><Search aria-hidden="true" />{running ? 'Loading…' : 'Load games'}</Button>
          <Button type="submit" variant="ghost"><UserPlus aria-hidden="true" />Save for later</Button>
        </form>
        {additions.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
            <span>{additions.map(row => row.riotId + (row.platform ? ' · ' + regionName(row.platform) : '')).join('  /  ')}</span>
            <Button type="button" onClick={() => {
              if (!save(rows => [...additions, ...rows.filter(row => !additions.some(item => sameSummoner(item, row)))])) return
              // This button leaves with the links, so focus moves to the next step.
              document.querySelector<HTMLElement>('.pool-form [value=lookup]')?.focus()
              update(additions[0])
              setLinked([])
              writeAddress(routes.profile, 'replace')
            }}>Save to my pool</Button>
          </div>
        )}
        <ul className="pool-saved" aria-label="Saved summoners" aria-live="polite">
          {summoners.map((row, position) => <li key={row.platform + ':' + row.riotId}>
            <button type="button" onClick={() => update(row)}>
              {row.riotId} {row.platform && <small>{regionName(row.platform)}</small>}
            </button>
            <Button type="button" size="icon" variant="ghost" data-remove aria-label={`Remove ${row.riotId}`}
              onClick={event => {
                focusAfterRemoval(event.currentTarget.closest('ul'), position, document.querySelector<HTMLElement>('.pool-form input'))
                if (save(rows => rows.filter(item => !sameSummoner(item, row))) && riotId === row.riotId) update({ riotId: '', platform: undefined })
              }}><X aria-hidden="true" /></Button>
          </li>)}
        </ul>
      </PanelBody>
    </Panel>
  )
}

function LookupStatus({ state }: { state: LookupState }) {
  if (state.status === 'idle') return null
  if (state.status === 'error') {
    return <p className="pool-callout" data-tone="warning" role="alert"><AlertTriangle size={15} aria-hidden="true" />{plainError(state.message)}</p>
  }
  if (state.status === 'running') {
    const progress = state.progress
    const text = !progress ? 'Starting lookup…'
      : progress.stage === 'account' ? 'Resolving the Riot ID…'
      : progress.stage === 'match-ids' ? 'Listing recent ranked games…'
      : `Loading games ${progress.done} of ${progress.total}`
    const wait = progress && progress.waitingMs > 1500 ? ` · waiting ${Math.ceil(progress.waitingMs / 1000)} s for the Riot rate limit` : ''
    return (
      <div className="pool-progress" role="status" aria-live="polite">
        <span>{text}{wait}</span>
        {progress?.stage === 'matches' && progress.total > 0
          ? <progress max={progress.total} value={progress.done} aria-label="Games loaded" />
          : null}
      </div>
    )
  }
  return null
}
