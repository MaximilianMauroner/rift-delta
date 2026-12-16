import { regionLabel } from '../../domains/champions/personal'
import { AlertTriangle, Database, RefreshCw } from 'lucide-react'
import { Activity, useCallback, useState } from 'react'
import { queryEnum, queryInt, queryParam, readScope, routeHref, useQuerySync, writeAddress } from '../../browser/navigation'
import { bands, inBand, type Band } from '../../browser/game-state/strata'
import { loadStrength } from '../../browser/game-state/strength'
import { useResource } from '../../browser/useResource'
import { useGameStateProducts } from '../../browser/game-state/useGameStateProducts'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button, buttonVariants } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { GAME_ROLES, type GameStateDatasetSummary, type GameStateScope } from '../../domains/game-state/artifacts'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, LegalFooter, ModeHeader, SkipLink } from '../AppShell'
import { StrengthPreview } from './StrengthPreview'
import { ChampionScalingPanel, type RoleFilter } from './ChampionScalingPanel'
import { count, dateSpan } from './format'
import { GoldValuePanel } from './GoldValuePanel'
import { ModelCardPanel } from './ModelCardPanel'
import { ObjectiveValuePanel } from './ObjectiveValuePanel'
import { ObservedScaling } from './ObservedScaling'
import './scaling.css'
import './workspace.css'
import './strength.css'
import { plainError } from '../../shared/errors'

const defaultDataset = { datasetId: 'euw1-16.23', platform: 'EUW1', patch: '16.23' }
const views = ['Champions', 'Gold', 'Objectives'] as const

export function ScalingRoute({ methodology = false }: { methodology?: boolean }) {
  const mode = methodology ? 'methodology' : 'scaling'
  const scope = readScope() ?? currentSeasonScope()
  const [datasetId, setDatasetId] = useState(() => queryParam('dataset'))
  const [role, setRole] = useState<RoleFilter>(() => queryEnum('role', ['ALL', ...GAME_ROLES] as const, 'ALL'))
  const [view, setView] = useState(() => queryEnum('view', views, 'Champions'))
  const [band, setBand] = useState<Band>(() => queryEnum('state', bands, 'even'))
  const [minute, setMinute] = useState(() => queryParam('minute') ? Math.min(queryInt('minute', 30), 60) : undefined)
  useQuerySync('scaling', {
    state: band === 'even' ? '' : band,
    role: role === 'ALL' ? '' : role,
    view: view === 'Champions' ? '' : view,
    minute: minute?.toString(),
  })
  const { state, retry } = useGameStateProducts(datasetId)
  const ready = state.status === 'ready' ? state : undefined
  const standalone = state.status === 'missing' && (!datasetId || datasetId === defaultDataset.datasetId)
  const dataset = standalone ? defaultDataset : ready?.datasets.find(row => row.datasetId === ready.datasetId)
  const load = useCallback((signal: AbortSignal) => loadStrength(signal, dataset!), [dataset])
  const preview = useResource(!methodology && dataset ? load : undefined, 'Unable to load Strength.')
  const strength = preview.state.status === 'ready' ? preview.state.data : undefined
  const entries = strength && inBand(strength.entries, strength.strata, band)
  const scaling = ready && inBand(ready.products.champions, ready.strata.champions, band)
  const source = strength && 'Strength 2 · ' + strength.status
  const available = (value: Band) => !!(ready?.strata.champions?.[value] || strength?.strata?.[value] || value === 'even')
  const championPanel = <>
    <div className="scale-heading">
      <div role="group" aria-label="Game state" className="scale-options">
        {bands.map(value => <button key={value} type="button" aria-pressed={band === value}
          disabled={!available(value)} onClick={() => setBand(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}
      </div>
      <small>Compare the same game states across champions. Disabled states have no published curve.</small>
    </div>
    {strength && entries
      ? <StrengthPreview data={{ ...strength, entries }} band={band} role={role === 'ALL' ? 'BOTTOM' : role} onRoleChange={setRole} minute={minute ?? 1} onMinute={setMinute} />
      : scaling ? <ChampionScalingPanel band={band} scaling={scaling} role={role} onRoleChange={setRole} minute={minute ?? 30} onMinute={setMinute} />
      : <p role="status">No curve for this state. Choose another game state.</p>}
  </>
  const chooseDataset = (next: string) => {
    setDatasetId(next)
    setBand('even')
    setRole('ALL')
    setMinute(undefined)
    setView('Champions')
    writeAddress(routeHref(mode, { dataset: next }), 'replace')
  }
  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode={mode} scope={scope} championRole={role === 'ALL' ? strength ? 'BOTTOM' : undefined : role} />
      <main id="main-content" tabIndex={-1} className={methodology ? 'app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]' : 'app-main scaling-canvas'}>
        {methodology || state.status === 'missing' || state.status === 'error' ? <ModeHeader mode={mode} /> : null}
        {methodology && state.status === 'ready' ? <ScopeLine datasets={state.datasets} datasetId={state.datasetId} meta={state.products.modelCard} scope={state.products.modelCard.card.scope} onChoose={chooseDataset} /> : null}
        <RouteErrorBoundary>
          {state.status === 'loading' || (standalone && !methodology && preview.state.status === 'loading') ? <LoadingState presentation="page" layout={methodology ? 'board' : 'scaling'} label="Loading game-state model" />
            : standalone && strength ? (
              <div className="scaling-sheet">
                <header className="scale-header"><h1>Scaling</h1><p>{regionLabel(strength.platform)} · Patch {strength.patch} · {source}</p></header>
                {championPanel}
              </div>
            ) : state.status === 'missing' ? (
              <section className="scaling-page"><Panel>
                <DataState
                  icon={<Database size={26} aria-hidden="true" />}
                  title={methodology ? 'No model accuracy report yet' : 'No scaling data yet'}
                  action={<a className={buttonVariants({ variant: 'outline' })} href={routeHref('champions')}>Open Champion stats</a>}
                >
                  {methodology
                    ? 'The accuracy report comes from the game-state model, and no game-state dataset is published for this site yet. Champion stats and Draft work without it.'
                    : 'Scaling shows how champions, gold and objectives change win chances over a game. It needs a published game-state dataset, and none is published yet. Champion stats and Draft work without it.'}
                </DataState>
              </Panel></section>
            ) : state.status === 'error' ? (
              <section className="scaling-page"><Panel>
                <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} title="Game-state data could not be loaded" action={<Button variant="outline" onClick={retry}><RefreshCw aria-hidden="true" />Try again</Button>}>
                  {plainError(state.message)}
                </DataState>
              </Panel></section>
            ) : (
              methodology ? <div className="scaling-page"><ModelCardPanel modelCard={state.products.modelCard} /></div> : (
                <div className="scaling-sheet" key={state.datasetId}>
                  <header className="scale-header">
                    <div><h1>Scaling</h1>
                      <p>{regionLabel(state.products.champions.platform)} · Patch {state.products.champions.patch} · {entries && view === 'Champions' ? source : count(state.products[view === 'Gold' ? 'gold' : view === 'Objectives' ? 'objectives' : 'champions'].matches) + ' games'}</p>
                    </div>
                    {state.datasets.length > 1 ? <Select value={state.datasetId} onChange={event => chooseDataset(event.target.value)} aria-label="Dataset">
                      {state.datasets.map(dataset => <option key={dataset.datasetId} value={dataset.datasetId}>{regionLabel(dataset.platform)}, patch {dataset.patch}</option>)}
                    </Select> : null}
                    <div role="group" aria-label="Scaling view" className="scale-options">
                      {views.map(name => <button key={name} type="button" aria-pressed={name === view} onClick={() => setView(name)}>{name}</button>)}
                    </div>
                  </header>
                  {(!entries || view !== 'Champions') && <p className="scale-unit flex flex-wrap items-center justify-between gap-2">
                    <span><b>pp</b> = percentage points</span>
                    {view !== 'Champions' && <a className="hover:text-text underline underline-offset-4" href={routeHref('methodology', { dataset: state.datasetId })}>Model accuracy</a>}
                  </p>}
                  <Activity mode={view === 'Champions' ? 'visible' : 'hidden'}>
                    {championPanel}
                    <ObservedScaling key={role} role={role} scaling={state.products.champions} />
                  </Activity>
                  <Activity mode={view === 'Gold' ? 'visible' : 'hidden'}>
                    <GoldValuePanel strata={state.strata.gold} gold={state.products.gold} minute={minute ?? 30} onMinute={setMinute} />
                  </Activity>
                  <Activity mode={view === 'Objectives' ? 'visible' : 'hidden'}>
                    <ObjectiveValuePanel strata={state.strata.objectives} objectives={state.products.objectives} />
                  </Activity>

                </div>
              )
            )}
        </RouteErrorBoundary>
        <LegalFooter />
      </main>
    </div>
  )
}

function ScopeLine({ datasets, datasetId, meta, scope, onChoose }: {
  datasets: GameStateDatasetSummary[]
  datasetId: string
  meta: { platform: string; population: string; patch: string; matches: number; frames: number }
  scope: GameStateScope
  onChoose: (datasetId: string) => void
}) {
  return (
    <div className="scope scaling-scope">
      <details>
        <summary className="cursor-pointer text-xs">{regionLabel(meta.platform)} · Patch {meta.patch} · {count(meta.matches)} matches</summary>
        <p className="mt-1 text-xs text-muted">{meta.population} · Observed association</p>
        <p className="text-xs text-muted tabular-nums">{count(meta.frames)} minute frames · {dateSpan(scope.firstGameCreation, scope.lastGameCreation)}</p>
      </details>
      {datasets.length > 1 ? (
        <Select value={datasetId} onChange={(event) => onChoose(event.target.value)} aria-label="Dataset">
          {datasets.map((dataset) => <option key={dataset.datasetId} value={dataset.datasetId}>{regionLabel(dataset.platform)}, patch {dataset.patch}</option>)}
        </Select>
      ) : null}
    </div>
  )
}
