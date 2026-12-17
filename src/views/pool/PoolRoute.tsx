import { AlertTriangle, RefreshCw, Search, Swords, UserPlus, X } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { currentQuery, readScope, routes, writeAddress } from '../../browser/navigation'
import { useChampionsIndex } from '../../browser/champions/useChampionsData'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { PLATFORMS, POOL_QUEUES, regionName, formatRiotId, isPlatform, parseRiotId, type Platform } from '../../domains/champions/personal'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, LegalFooter, ModeHeader, SkipLink } from '../AppShell'
import { PoolHistory } from './PoolHistory'
import { usePoolLookup, type LookupState } from './usePoolLookup'
import { PoolEditor } from './ChampionPool'
import { ProfileInsights } from './ProfileInsights'
import { GAME_COUNTS, poolKey, readChampionPool, readDraft, remember, type PoolDraft } from './storage'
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
  const { state, lookup, forget } = usePoolLookup()
  const history = state.status === 'ready' ? state.history : undefined
  const [account, setAccount] = useState(readDraft)
  const key = poolKey(history, account)
  const [edited, setEdited] = useState<{ key: string; pool: ReturnType<typeof readChampionPool> }>()
  const pool = edited?.key === key ? edited.pool : readChampionPool(key)

  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode="profile" scope={scope} />
      <main id="main-content" tabIndex={-1} className="app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ModeHeader mode="profile" />
        <RouteErrorBoundary>
          <div className="pool-page" data-loaded={state.status === 'ready'}>
            <details className="pool-switch" open={state.status !== 'ready'}>
              <summary hidden={state.status !== 'ready'}>
                {state.status === 'ready' && <div>
                  <strong>{formatRiotId(state.history.account)}</strong>
                  <small>{regionName(state.history.account.platform)} · {state.saved ? 'Updated ' + age(state.history.fetchedAt).toLowerCase() : 'Not saved'}</small>
                </div>}
                <span>Switch</span>
              </summary>
              <LookupForm onAccount={setAccount} state={state} onSubmit={lookup} />
              {state.status === 'ready' && <Button variant="ghost" onClick={forget}>Clear saved games</Button>}
            </details>
            <LookupStatus state={state} />
            <PoolEditor storageKey={key} index={indexState.status === 'ready' ? indexState.data : undefined}
              history={history} pool={pool} onChange={pool => setEdited({ key, pool })} />
            {state.status !== 'ready' ? null
              : indexState.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading population evidence" />
              : indexState.status === 'ready' ? <PoolHistory pool={pool} key={`${state.history.account.gameName}#${state.history.account.tagLine}:${state.history.fetchedAt}`} history={state.history} index={indexState.data} />
              : (
                <>
                <ProfileInsights history={state.history} pool={pool} />
                <Panel>
                  <DataState
                    icon={indexState.status === 'missing' ? <Swords size={26} aria-hidden="true" /> : <AlertTriangle size={26} aria-hidden="true" />}
                    title={indexState.status === 'missing' ? 'No population evidence is published' : 'Population evidence could not be loaded'}
                    action={indexState.status === 'error' ? <Button variant="outline" onClick={retry}><RefreshCw aria-hidden="true" />Try again</Button> : undefined}
                  >
                    {indexState.status === 'missing'
                      ? 'Your games loaded. Comparison data is unavailable.'
                      : indexState.message}
                  </DataState>
                </Panel>
                </>
              )}
          </div>
        </RouteErrorBoundary>
        <LegalFooter />
      </main>
    </div>
  )
}

const POOL_KEY = 'pool.summoners'
type Summoner = Pick<PoolDraft, 'riotId' | 'platform'>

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
    if (!rows.some(row => row.platform === platform && row.riotId.toLowerCase() === riotId.toLowerCase())) {
      rows.push({ platform, riotId })
    }
    if (rows.length === 10) break
  }
  return rows
}

function LookupForm({ state, onSubmit, onAccount }: { onAccount: (input: PoolDraft) => void; state: LookupState; onSubmit: (input: PoolDraft) => void }) {
  const running = state.status === 'running'
  const needsRegion = state.status === 'error' && state.needsRegion
  const [summoners, setSummoners] = useState(savedSummoners)
  const [linked, setLinked] = useState(() => linkedSummoners())
  const additions = linked.filter(item => !summoners.some(row =>
    row.platform === item.platform && row.riotId.toLowerCase() === item.riotId.toLowerCase()))
  const [draft, setDraft] = useState<PoolDraft>(() => readDraft() ?? {
    riotId: summoners[0]?.riotId ?? '', platform: summoners[0]?.platform, games: 100, queue: 'Solo',
  })
  const { riotId, platform, games, queue } = draft
  const [error, setError] = useState<string | null>(null)

  function update(patch: Partial<PoolDraft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    onAccount(next)
    setError(remember('pool.draft', next) ? null : 'Could not save this entry on this browser.')
  }

  function save(next: Summoner[]) {
    try {
      localStorage.setItem(POOL_KEY, JSON.stringify(next))
      setSummoners(next)
      setError(null)
      return true
    } catch {
      setError('Could not update your pool. Allow site storage and try again.')
      return false
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const parsed = parseRiotId(riotId)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
    const name = formatRiotId(parsed.riotId)
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'lookup') {
      const input = { riotId: name, queue, platform: needsRegion ? platform ?? 'EUW1' : undefined, games }
      update({ riotId: name, platform: input.platform ?? platform })
      onSubmit(input)
      return
    }
    const others = summoners.filter(row => row.riotId.toLowerCase() !== name.toLowerCase())
    if (save([{ riotId: name, platform }, ...others])) update({ riotId: name })
  }

  return (
    <Panel className="pool-lookup">
      <PanelHeader
        title="Add a summoner"
        description="Saved on this browser"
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
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'pool-riot-id-error' : undefined}
            />
          </label>
          {needsRegion && <label className="pool-field">
            <span>Region</span>
            <Select value={platform ?? 'EUW1'} onChange={(event) => update({ platform: event.target.value as Platform })}>
              {PLATFORMS.map((value) => <option key={value} value={value}>{regionName(value)}</option>)}
            </Select>
          </label>}
          <fieldset className="pool-field">
            <legend>Queue</legend>
            <div className="pool-queues">
              {POOL_QUEUES.map(value => <button key={value} type="button" aria-pressed={queue === value}
                onClick={() => update({ queue: value })}>{value}</button>)}
            </div>
          </fieldset>
          <label className="pool-field">
            <span>Load up to</span>
            <Select value={games} onChange={(event) => update({ games: Number(event.target.value) })}>
              {GAME_COUNTS.map((value) => <option key={value} value={value}>{value} games</option>)}
            </Select>
          </label>
          <Button type="submit" value="lookup" disabled={running}><Search aria-hidden="true" />{running ? 'Loading…' : 'Load games'}</Button>
          <Button type="submit" variant="outline"><UserPlus aria-hidden="true" />Add summoner</Button>
        </form>
        {error ? <p id="pool-riot-id-error" className="pool-form-error" role="alert">{error}</p> : null}
        {additions.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
            <span>{additions.map(row => row.riotId + (row.platform ? ' · ' + regionName(row.platform) : '')).join('  /  ')}</span>
            <Button type="button" onClick={() => {
              if (!save([...additions, ...summoners])) return
              update(additions[0])
              setLinked([])
              writeAddress(routes.profile, 'replace')
            }}>Save to my pool</Button>
          </div>
        )}
        <ul className="pool-saved" aria-label="Saved summoners" aria-live="polite">
          {summoners.map(row => <li key={row.platform + ':' + row.riotId}>
            <button type="button" onClick={() => update(row)}>
              {row.riotId} {row.platform && <small>{regionName(row.platform)}</small>}
            </button>
            <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${row.riotId}`}
              onClick={() => {
                if (save(summoners.filter(item => item !== row)) && riotId === row.riotId) update({ riotId: '', platform: undefined })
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
