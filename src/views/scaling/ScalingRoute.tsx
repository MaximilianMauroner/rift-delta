import { AlertTriangle, Database, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { hashParam, readScopeFromHash, writeNavigationHash } from '../../browser/navigation'
import { useGameStateProducts } from '../../browser/game-state/useGameStateProducts'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import type { GameStateDatasetSummary, GameStateScope } from '../../domains/game-state/artifacts'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ChampionTabs } from '../champions/ChampionTabs'
import { AppNavigation, ModeHeader, SkipLink } from '../AppShell'
import { ChampionScalingPanel, type RoleFilter } from './ChampionScalingPanel'
import { count, dateSpan } from './format'
import { GoldValuePanel } from './GoldValuePanel'
import { ModelCardPanel } from './ModelCardPanel'
import { ObjectiveValuePanel } from './ObjectiveValuePanel'
import './scaling.css'

export function ScalingRoute({ methodology = false }: { methodology?: boolean }) {
  const mode = methodology ? 'methodology' : 'scaling'
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const [datasetId, setDatasetId] = useState(() => hashParam('dataset'))
  const [role, setRole] = useState<RoleFilter>('ALL')
  const { state, retry } = useGameStateProducts(datasetId)
  const chooseDataset = (next: string) => {
    setDatasetId(next)
    setRole('ALL')
    writeNavigationHash(`#${mode}?dataset=${encodeURIComponent(next)}`, 'replace')
  }
  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode={mode} scope={scope} championRole={role === 'ALL' ? undefined : role} />
      <main id="main-content" tabIndex={-1} className="app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        {methodology ? null : <ChampionTabs scaling />}
        {state.status === 'ready' ? <ScopeLine datasets={state.datasets} datasetId={state.datasetId} meta={state.products.modelCard} scope={state.products.modelCard.card.scope} onChoose={chooseDataset} /> : null}
        <ModeHeader mode={mode} />
        <RouteErrorBoundary>
          {state.status === 'loading' ? <LoadingState presentation="page" layout="board" label="Loading game-state model" />
            : state.status === 'missing' ? (
              <section className="scaling-page"><Panel>
                <DataState icon={<Database size={26} aria-hidden="true" />} title="No game-state data is published">
                  Run <code>pnpm analytics:game-state</code> with a local match archive to train the model and publish this page's data.
                </DataState>
              </Panel></section>
            ) : state.status === 'error' ? (
              <section className="scaling-page"><Panel>
                <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} title="Game-state data could not be loaded" action={<Button variant="outline" onClick={retry}><RefreshCw aria-hidden="true" />Try again</Button>}>
                  {state.message}
                </DataState>
              </Panel></section>
            ) : (
              <div className="scaling-page">
                {methodology ? <ModelCardPanel modelCard={state.products.modelCard} /> : <>
                  <ChampionScalingPanel key={state.datasetId} scaling={state.products.champions} role={role} onRoleChange={setRole} />
                  <GoldValuePanel gold={state.products.gold} />
                  <ObjectiveValuePanel objectives={state.products.objectives} />
                </>}
              </div>
            )}
        </RouteErrorBoundary>
        <footer className="px-[var(--page-x)] pt-6 text-xs text-muted">{RIOT_PROJECT_NOTICE}</footer>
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
  const seeds = scope.seedTiers.map((tier) => tier.charAt(0) + tier.slice(1).toLowerCase())
  const masterFloor = scope.masterMinLp === null ? '' : ` (Master from ${count(scope.masterMinLp)} LP up)`
  return (
    <>
      <div className="scope scaling-scope">
        <span className="plate">{meta.platform}</span>
        <span className="plate">{meta.population}</span>
        <span className="plate">Patch {meta.patch}</span>
        <p className="scope-note tabular-nums"><b>{count(meta.matches)} matches</b>, {count(meta.frames)} minute frames, {dateSpan(scope.firstGameCreation, scope.lastGameCreation)}</p>
        <span className="plate">Observed association</span>
        {datasets.length > 1 ? (
          <Select value={datasetId} onChange={(event) => onChoose(event.target.value)} aria-label="Dataset">
            {datasets.map((dataset) => <option key={dataset.datasetId} value={dataset.datasetId}>{dataset.platform}, patch {dataset.patch}</option>)}
          </Select>
        ) : null}
      </div>
      {/* Outside the strip, which scrolls sideways on phones. */}
      <details className="scaling-scope-details">
        <summary>Who these numbers describe</summary>
        <ul>
          <li>{scope.queue}, {meta.platform} only, patch {meta.patch}, games from {dateSpan(scope.firstGameCreation, scope.lastGameCreation)}.</li>
          {seeds.length > 0 ? <li>Matches were collected from the match histories of {count(scope.seedPlayers)} players polled on the {seeds.join(', ')} ladders{masterFloor}. Lobbies also contain players outside those ladders.</li> : null}
          <li>{scope.samplingNote}</li>
          <li>{scope.exclusionRule} {count(scope.excludedRemakes)} remakes were left out.</li>
          <li>{scope.generalization}</li>
        </ul>
      </details>
    </>
  )
}
