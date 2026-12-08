import { AlertTriangle, Database, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { hashParam, readScopeFromHash, writeNavigationHash } from '../../browser/navigation'
import { useGameStateProducts } from '../../browser/game-state/useGameStateProducts'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import type { GameStateDatasetSummary, GameStateScope } from '../../domains/game-state/artifacts'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, ModeHeader } from '../AppShell'
import { ChampionScalingPanel } from './ChampionScalingPanel'
import { count, dateSpan } from './format'
import { GoldValuePanel } from './GoldValuePanel'
import { ModelCardPanel } from './ModelCardPanel'
import { ObjectiveValuePanel } from './ObjectiveValuePanel'
import './scaling.css'

export function ScalingRoute() {
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const [datasetId, setDatasetId] = useState(() => hashParam('dataset'))
  const { state, retry } = useGameStateProducts(datasetId)
  const chooseDataset = (next: string) => {
    setDatasetId(next)
    writeNavigationHash(`#scaling?dataset=${encodeURIComponent(next)}`, 'replace')
  }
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
      <AppNavigation mode="scaling" scope={scope} />
      <main id="main-content" tabIndex={-1} className="min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ModeHeader mode="scaling" />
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
                <ScopeLine datasets={state.datasets} datasetId={state.datasetId} meta={state.products.modelCard} scope={state.products.modelCard.card.scope} onChoose={chooseDataset} />
                <ModelCardPanel modelCard={state.products.modelCard} />
                <ChampionScalingPanel key={state.datasetId} scaling={state.products.champions} />
                <GoldValuePanel gold={state.products.gold} />
                <ObjectiveValuePanel objectives={state.products.objectives} />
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
    <div className="scaling-scope">
      {datasets.length > 1 ? (
        <Select value={datasetId} onChange={(event) => onChoose(event.target.value)} aria-label="Dataset">
          {datasets.map((dataset) => <option key={dataset.datasetId} value={dataset.datasetId}>{dataset.platform} · patch {dataset.patch}</option>)}
        </Select>
      ) : null}
      <p>
        <strong>{meta.platform}</strong> · {meta.population} · patch {meta.patch} · {dateSpan(scope.firstGameCreation, scope.lastGameCreation)} · <span className="tabular-nums">{count(meta.matches)}</span> matches, <span className="tabular-nums">{count(meta.frames)}</span> minute frames
      </p>
      <Badge variant="secondary">Observed association</Badge>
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
    </div>
  )
}
