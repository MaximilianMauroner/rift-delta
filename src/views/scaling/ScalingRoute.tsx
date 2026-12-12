import { regionLabel } from '../../domains/champions/personal'
import { AlertTriangle, Database, RefreshCw } from 'lucide-react'
import { Activity, useState } from 'react'
import { hashEnum, hashInt, hashParam, readScopeFromHash, useHashSync, writeNavigationHash } from '../../browser/navigation'
import { loadStrength } from '../../browser/game-state/strength'
import { useResource } from '../../browser/useResource'
import { useGameStateProducts } from '../../browser/game-state/useGameStateProducts'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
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
import './scaling.css'
import './workspace.css'
import './strength.css'

const hasStrength = import.meta.env.DEV && import.meta.env.VITE_STRENGTH_PREVIEW === true
const views = ['Champions', 'Gold', 'Objectives'] as const

export function ScalingRoute({ methodology = false }: { methodology?: boolean }) {
  const mode = methodology ? 'methodology' : 'scaling'
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const [datasetId, setDatasetId] = useState(() => hashParam('dataset'))
  const [role, setRole] = useState<RoleFilter>(() => hashEnum('role', ['ALL', ...GAME_ROLES] as const, 'ALL'))
  const [view, setView] = useState(() => hashEnum('view', views, 'Champions'))
  const [minute, setMinute] = useState(() => hashParam('minute') ? Math.min(hashInt('minute', 30), 60) : undefined)
  useHashSync('scaling', {
    preview: undefined,
    role: role === 'ALL' ? '' : role,
    view: view === 'Champions' ? '' : view,
    minute: minute?.toString(),
  })
  const { state, retry } = useGameStateProducts(datasetId)
  const strength = hasStrength && !methodology && state.status === 'ready' && state.datasetId === 'euw1-16.23'
  const preview = useResource(strength ? loadStrength : undefined, 'Unable to load Strength.')
  const source = preview.state.status === 'ready'
    ? `${preview.state.data.version.replace('strength-', 'Strength ')} · ${preview.state.data.status}`
    : 'Research preview'
  const chooseDataset = (next: string) => {
    setDatasetId(next)
    setRole('ALL')
    setMinute(undefined)
    setView('Champions')
    writeNavigationHash(`#${mode}?dataset=${encodeURIComponent(next)}`, 'replace')
  }
  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode={mode} scope={scope} championRole={role === 'ALL' ? strength ? 'BOTTOM' : undefined : role} />
      <main id="main-content" tabIndex={-1} className={methodology ? 'app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]' : 'app-main scaling-canvas'}>
        {methodology && state.status === 'ready' ? <ScopeLine datasets={state.datasets} datasetId={state.datasetId} meta={state.products.modelCard} scope={state.products.modelCard.card.scope} onChoose={chooseDataset} /> : null}
        {methodology ? <ModeHeader mode={mode} /> : null}
        <RouteErrorBoundary>
          {state.status === 'loading' ? <LoadingState presentation="page" layout={methodology ? 'board' : 'scaling'} label="Loading game-state model" />
            : state.status === 'missing' ? (
              <section className="scaling-page"><Panel>
                <DataState icon={<Database size={26} aria-hidden="true" />} title="No game-state data is published" />
              </Panel></section>
            ) : state.status === 'error' ? (
              <section className="scaling-page"><Panel>
                <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} title="Game-state data could not be loaded" action={<Button variant="outline" onClick={retry}><RefreshCw aria-hidden="true" />Try again</Button>}>
                  {state.message}
                </DataState>
              </Panel></section>
            ) : (
              methodology ? <div className="scaling-page"><ModelCardPanel modelCard={state.products.modelCard} /></div> : (
                <div className="scaling-sheet" key={state.datasetId}>
                  <header className="scale-header">
                    <div><h1>Scaling</h1>
                      <p>{regionLabel(state.products.champions.platform)} · Patch {state.products.champions.patch} · {strength && view === 'Champions' ? source : count(state.products[view === 'Gold' ? 'gold' : view === 'Objectives' ? 'objectives' : 'champions'].matches) + ' games'}</p>
                    </div>
                    {state.datasets.length > 1 ? <Select value={state.datasetId} onChange={event => chooseDataset(event.target.value)} aria-label="Dataset">
                      {state.datasets.map(dataset => <option key={dataset.datasetId} value={dataset.datasetId}>{regionLabel(dataset.platform)}, patch {dataset.patch}</option>)}
                    </Select> : null}
                    <div role="group" aria-label="Scaling view" className="scale-options">
                      {views.map(name => <button key={name} type="button" aria-pressed={name === view} onClick={() => setView(name)}>{name}</button>)}
                    </div>
                  </header>
                  {(!strength || view !== 'Champions') && <p className="scale-unit flex flex-wrap items-center justify-between gap-2">
                    <span><b>pp</b> = percentage points</span>
                    {view !== 'Champions' && <a className="hover:text-text underline underline-offset-4" href={`/methodology#methodology?dataset=${encodeURIComponent(state.datasetId)}`}>Model accuracy</a>}
                  </p>}
                  <Activity mode={view === 'Champions' ? 'visible' : 'hidden'}>
                    {import.meta.env.DEV && strength
                      ? <StrengthPreview {...preview} role={role === 'ALL' ? 'BOTTOM' : role} onRoleChange={setRole} minute={minute ?? 1} onMinute={setMinute} />
                      : <ChampionScalingPanel scaling={state.products.champions} role={role} onRoleChange={setRole} minute={minute ?? 30} onMinute={setMinute} />}
                  </Activity>
                  <Activity mode={view === 'Gold' ? 'visible' : 'hidden'}>
                    <GoldValuePanel gold={state.products.gold} minute={minute ?? 30} onMinute={setMinute} />
                  </Activity>
                  <Activity mode={view === 'Objectives' ? 'visible' : 'hidden'}>
                    <ObjectiveValuePanel objectives={state.products.objectives} />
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
