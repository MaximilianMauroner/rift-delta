import { AlertTriangle, RefreshCw, Search, Swords, UserPlus, X } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { currentHashQuery, readScopeFromHash } from '../../browser/navigation'
import { useChampionsIndex } from '../../browser/champions/useChampionsData'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { PLATFORMS, formatRiotId, isPlatform, parseRiotId, type Platform } from '../../domains/champions/personal'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, LegalFooter, ModeHeader, SkipLink } from '../AppShell'
import { PoolReportView } from './PoolReportView'
import { usePoolLookup, type LookupState } from './usePoolLookup'
import '../champions/champions.css'
import './pool.css'

const GAME_COUNTS = [20, 50, 100]

export function PoolRoute() {
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const { state: indexState, retry } = useChampionsIndex()
  const { state, lookup } = usePoolLookup()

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
                {state.status === 'ready' && <>{formatRiotId(state.history.account)} · {state.history.account.platform}</>}
                <span>Switch</span>
              </summary>
              <LookupForm running={state.status === 'running'} onSubmit={lookup} />
            </details>
            {import.meta.env.DEV && <LookupStatus state={state} />}
            {state.status !== 'ready' ? null
              : indexState.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading population evidence" />
              : indexState.status === 'ready' ? <PoolReportView key={`${state.history.account.gameName}#${state.history.account.tagLine}:${state.history.fetchedAt}`} history={state.history} index={indexState.data} />
              : (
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
              )}
          </div>
        </RouteErrorBoundary>
        <LegalFooter />
      </main>
    </div>
  )
}

const POOL_KEY = 'pool.summoners'
type Summoner = { riotId: string; platform: Platform }

function savedSummoners(): Summoner[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(POOL_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter(row => isPlatform(row?.platform)
      && typeof row.riotId === 'string' && parseRiotId(row.riotId).ok) : []
  } catch {
    return []
  }
}

function linkedSummoners() {
  const rows: Summoner[] = []
  for (const [platform, input] of currentHashQuery()) {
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

function LookupForm({ running, onSubmit }: { running: boolean; onSubmit: (input: { riotId: string; platform: Platform; games: number }) => void }) {
  const [summoners, setSummoners] = useState(savedSummoners)
  const [linked, setLinked] = useState(() => import.meta.env.DEV ? linkedSummoners() : [])
  const additions = linked.filter(item => !summoners.some(row =>
    row.platform === item.platform && row.riotId.toLowerCase() === item.riotId.toLowerCase()))
  const [riotId, setRiotId] = useState('')
  const [platform, setPlatform] = useState<Platform>('EUW1')
  const [games, setGames] = useState(100)
  const [error, setError] = useState<string | null>(null)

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
    if (import.meta.env.DEV && (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'lookup') {
      onSubmit({ riotId: name, platform, games })
      return
    }
    const others = summoners.filter(row => row.platform !== platform || row.riotId.toLowerCase() !== name.toLowerCase())
    save([{ riotId: name, platform }, ...others])
    setRiotId(name)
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
              onChange={(event) => setRiotId(event.target.value)}
              placeholder="gameName#tagLine"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'pool-riot-id-error' : undefined}
            />
          </label>
          <label className="pool-field">
            <span>Platform</span>
            <Select value={platform} onChange={(event) => setPlatform(event.target.value as Platform)}>
              {PLATFORMS.map((value) => <option key={value} value={value}>{value}</option>)}
            </Select>
          </label>
          <Button type="submit"><UserPlus aria-hidden="true" />Add summoner</Button>
          {import.meta.env.DEV && <><label className="pool-field">
            <span>Games</span>
            <Select value={games} onChange={(event) => setGames(Number(event.target.value))}>
              {GAME_COUNTS.map((value) => <option key={value} value={value}>Last {value}</option>)}
            </Select>
          </label>
          <Button type="submit" value="lookup" disabled={running}><Search aria-hidden="true" />{running ? 'Loading…' : 'Load games'}</Button></>}
        </form>
        {error ? <p id="pool-riot-id-error" className="pool-form-error" role="alert">{error}</p> : null}
        {import.meta.env.DEV && additions.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
            <span>{additions.map(row => row.riotId + ' · ' + row.platform).join('  /  ')}</span>
            <Button type="button" onClick={() => {
              if (!save([...additions, ...summoners])) return
              setLinked([])
              window.history.replaceState(window.history.state, '', window.location.pathname)
            }}>Save to my pool</Button>
          </div>
        )}
        <ul className="pool-saved" aria-label="Saved summoners" aria-live="polite">
          {summoners.map(row => <li key={row.platform + ':' + row.riotId}>
            <button type="button" onClick={() => { setRiotId(row.riotId); setPlatform(row.platform); setError(null) }}>
              {row.riotId} <small>{row.platform}</small>
            </button>
            <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${row.riotId} on ${row.platform}`}
              onClick={() => save(summoners.filter(item => item !== row))}><X aria-hidden="true" /></Button>
          </li>)}
        </ul>
      </PanelBody>
    </Panel>
  )
}

function LookupStatus({ state }: { state: LookupState }) {
  if (state.status === 'idle') return null
  if (state.status === 'error') {
    return <p className="pool-callout" data-tone="warning" role="alert"><AlertTriangle size={15} aria-hidden="true" />{state.message}</p>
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
