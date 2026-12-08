import { AlertTriangle, RefreshCw, Search, Swords, UserRound } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { readScopeFromHash } from '../../browser/navigation'
import { useChampionsIndex } from '../../browser/champions/useChampionsData'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { LoadingState } from '../../components/ui/loading'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import { PLATFORMS, parseRiotId, type Platform } from '../../domains/champions/personal'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, ModeHeader } from '../AppShell'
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
      <a
        className="fixed top-[-56px] left-3 z-80 rounded-md border border-focus bg-raised px-3 py-2 text-sm font-semibold text-text no-underline focus-visible:top-3"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault()
          document.getElementById('main-content')?.focus()
          document.getElementById('main-content')?.scrollIntoView({ block: 'start' })
        }}
      >
        Skip to content
      </a>
      <AppNavigation mode="pool" scope={scope} />
      <main id="main-content" tabIndex={-1} className="min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ModeHeader mode="pool" />
        <RouteErrorBoundary>
          <div className="pool-page">
            <LookupForm running={state.status === 'running'} onSubmit={lookup} />
            <LookupStatus state={state} />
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
                      ? <>Run <code>pnpm champions:build</code> to publish <code>public/data/champions/</code>. Your own games are loaded, but the report compares them with that aggregate.</>
                      : indexState.message}
                  </DataState>
                </Panel>
              )}
          </div>
        </RouteErrorBoundary>
        <footer className="px-[var(--page-x)] pt-6 text-xs text-muted">{RIOT_PROJECT_NOTICE}</footer>
      </main>
    </div>
  )
}

function LookupForm({ running, onSubmit }: { running: boolean; onSubmit: (input: { riotId: string; platform: Platform; games: number }) => void }) {
  const [riotId, setRiotId] = useState('')
  const [platform, setPlatform] = useState<Platform>('EUW1')
  const [games, setGames] = useState(100)
  const [error, setError] = useState<string | null>(null)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const parsed = parseRiotId(riotId)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
    onSubmit({ riotId: `${parsed.riotId.gameName}#${parsed.riotId.tagLine}`, platform, games })
  }

  return (
    <Panel>
      <PanelHeader
        title="Your account"
        description="Enter a Riot ID to load its recent ranked solo-queue games. The lookup does not verify ownership, and the result stays in this browser tab."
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
          <label className="pool-field">
            <span>Games</span>
            <Select value={games} onChange={(event) => setGames(Number(event.target.value))}>
              {GAME_COUNTS.map((value) => <option key={value} value={value}>Last {value}</option>)}
            </Select>
          </label>
          <Button type="submit" disabled={running}><Search aria-hidden="true" />{running ? 'Loading…' : 'Load games'}</Button>
        </form>
        {error ? <p id="pool-riot-id-error" className="pool-form-error" role="alert">{error}</p> : null}
      </PanelBody>
    </Panel>
  )
}

function LookupStatus({ state }: { state: LookupState }) {
  if (state.status === 'idle') {
    return (
      <Panel>
        <DataState icon={<UserRound size={26} aria-hidden="true" />} title="No account loaded">
          The report lists your champions per role, how much population evidence each has, which common lane opponents it lacks evidence against, and champions with evidence against those opponents.
        </DataState>
      </Panel>
    )
  }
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
        <span className="pool-progress-note">The development key allows 100 requests per two minutes, so a first lookup of 100 games can take about two minutes. Repeat lookups read the local cache.</span>
      </div>
    )
  }
  return null
}
