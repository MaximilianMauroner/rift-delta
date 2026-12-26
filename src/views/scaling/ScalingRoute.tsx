import { regionLabel } from '../../domains/champions/personal'
import { TextSummary } from '../../components/ui/text-toggle'
import { Segmented } from '../../components/ui/segmented'
import { AlertTriangle, ChevronLeft, Database, RefreshCw } from 'lucide-react'
import { Activity, useCallback, useEffect, useRef, useState } from 'react'
import { queryEnum, queryInt, queryParam, readScope, routeHref, useQuerySync, writeAddress } from '../../browser/navigation'
import { bands, inBand, type Band } from '../../browser/game-state/strata'
import { loadStrength } from '../../browser/game-state/strength'
import { useResource } from '../../browser/useResource'
import { rememberScalingEmpty } from '../../browser/game-state/availability'
import { useGameStateProducts } from '../../browser/game-state/useGameStateProducts'
import { DataState } from '../../components/ui/data-state'
import { buttonVariants } from '../../components/ui/button'
import { LoadFailure, RetryButton } from '../../components/ui/load-failure'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { GAME_ROLES, type GameStateDatasetSummary, type GameStateScope } from '../../domains/game-state/artifacts'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ModeHeader, RouteFrame } from '../AppShell'
import { heldFocus } from '../champions/useChampionFocus'
import { StrengthPreview } from './StrengthPreview'
import { ChampionScalingPanel, type RoleFilter } from './ChampionScalingPanel'
import { counted, dateSpan } from './format'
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
  const shownDataset = ready?.datasetId ?? datasetId
  const standalone = state.status === 'missing' && (!datasetId || datasetId === defaultDataset.datasetId)
  const dataset = standalone ? defaultDataset : ready?.datasets.find(row => row.datasetId === ready.datasetId)
  const load = useCallback((signal: AbortSignal) => loadStrength(signal, dataset!), [dataset])
  const preview = useResource(!methodology && dataset ? load : undefined, 'Unable to load Strength.')
  const strength = preview.state.status === 'ready' ? preview.state.data : undefined
  const entries = strength && inBand(strength.entries, strength.strata, band)
  const scaling = ready && inBand(ready.products.champions, ready.strata.champions, band)
  const source = strength && 'Strength 2 · ' + strength.status
  // Remember an empty result for the navigation hint; any published data clears it.
  const empty = !methodology && state.status === 'missing' && !(standalone && preview.state.status !== 'missing')
  // Without the other products the page is the strength curves alone, so their failure is the page's.
  const failed = state.status === 'error' ? { message: state.message, retry }
    : standalone && preview.state.status === 'error' ? { message: preview.state.message, retry: preview.retry } : undefined
  const found = state.status === 'ready' || !!strength
  useEffect(() => { if (empty || found) rememberScalingEmpty(empty) }, [empty, found])
  // Loading replaces the page, so the dataset choice gets its focus back.
  const refocus = useRef<FocusOptions>(undefined)
  useEffect(() => {
    if (!refocus.current || state.status === 'loading') return
    if (document.activeElement === document.body) document.querySelector<HTMLElement>('main select[aria-label="Dataset"]')?.focus(refocus.current)
    refocus.current = undefined
  }, [state.status])
  const available = (value: Band) => !!(ready?.strata.champions?.[value] || strength?.strata?.[value] || value === 'even')
  const championPanel = <>
    <div className="scale-heading">
      <Segmented ariaLabel="Game state" fill="phone" value={band} onChange={setBand}
        options={bands.map(value => ({ value, label: value[0].toUpperCase() + value.slice(1), disabled: !available(value) }))} />
      <small>Compare the same game states across champions. Disabled states have no published curve.</small>
    </div>
    {preview.state.status === 'error' && <LoadFailure className="mb-3" failure={{ message: preview.state.message, retry: preview.retry }} note="Until then, this shows win chances instead of strength." />}
    {strength && entries
      ? <StrengthPreview data={{ ...strength, entries }} band={band} role={role === 'ALL' ? 'BOTTOM' : role} onRoleChange={setRole} minute={minute ?? 1} onMinute={setMinute} />
      : scaling ? <ChampionScalingPanel band={band} scaling={scaling} role={role} onRoleChange={setRole} minute={minute ?? 30} onMinute={setMinute} />
      : <p role="status">No curve for this state. Choose another game state.</p>}
  </>
  const chooseDataset = (next: string) => {
    refocus.current = heldFocus()
    setDatasetId(next)
    setBand('even')
    setRole('ALL')
    setMinute(undefined)
    setView('Champions')
    writeAddress(routeHref(mode, { dataset: next }), 'replace')
  }
  return (
    <RouteFrame mode={mode} scope={scope} nav={{ championRole: role === 'ALL' ? strength ? 'BOTTOM' : undefined : role }}
      mainClassName={methodology ? undefined : 'scaling-canvas'}
      header={<>
        {/* The standalone preview carries its own title, so the page never shows two. */}
        {(methodology || state.status === 'missing' || state.status === 'error') && !(standalone && strength) ? <ModeHeader mode={mode}
          // Model accuracy belongs to Scaling, which stays marked in the rail; the link says so.
          back={methodology ? <a className="text-link" href={routeHref('scaling', shownDataset ? { dataset: shownDataset } : undefined)}><ChevronLeft size={14} aria-hidden="true" />Scaling</a> : undefined} /> : null}
        {methodology && state.status === 'ready' ? <ScopeLine datasets={state.datasets} datasetId={state.datasetId} meta={state.products.modelCard} scope={state.products.modelCard.card.scope} onChoose={chooseDataset} /> : null}
      </>}>
          {state.status === 'loading' || (standalone && !methodology && preview.state.status === 'loading') ? <LoadingState presentation="page" layout={methodology ? 'board' : 'scaling'} label="Loading game-state model" />
            : standalone && strength ? (
              <div className="scaling-sheet">
                <ModeHeader mode="scaling" className="scale-header" description={`${regionLabel(strength.platform)} · Patch ${strength.patch} · ${source}`} />
                {championPanel}
              </div>
            ) : state.status === 'missing' && !failed ? (
              <section className="scaling-page"><Panel>
                <DataState
                  titleAs="h2"
                  icon={<Database size={26} aria-hidden="true" />}
                  title={methodology ? 'No model accuracy report yet' : 'No scaling data yet'}
                  action={<a className={buttonVariants({ variant: 'outline' })} href={routeHref('champions')}>Open Champion stats</a>}
                >
                  {methodology
                    ? 'The accuracy report comes from the game-state model, and no game-state dataset is published for this site yet. Champion stats and Draft work without it.'
                    : 'Scaling shows how champions, gold and objectives change win chances over a game. It needs a published game-state dataset, and none is published yet. Champion stats and Draft work without it.'}
                </DataState>
              </Panel></section>
            ) : failed ? (
              <section className="scaling-page"><Panel>
                <DataState titleAs="h2" icon={<AlertTriangle size={26} aria-hidden="true" />} title="Game-state data could not be loaded" action={<RetryButton onRetry={failed.retry}><RefreshCw aria-hidden="true" />Try again</RetryButton>}>
                  {plainError(failed.message)}
                </DataState>
              </Panel></section>
            ) : state.status === 'ready' && (
              methodology ? <div className="scaling-page"><ModelCardPanel modelCard={state.products.modelCard} /></div> : (
                <div className="scaling-sheet" key={state.datasetId}>
                  <ModeHeader mode="scaling" className="scale-header"
                    description={`${regionLabel(state.products.champions.platform)} · Patch ${state.products.champions.patch} · ${entries && view === 'Champions' ? source : counted(state.products[view === 'Gold' ? 'gold' : view === 'Objectives' ? 'objectives' : 'champions'].matches, 'game')}`}>
                    {state.datasets.length > 1 ? <Select value={state.datasetId} onChange={event => chooseDataset(event.target.value)} aria-label="Dataset">
                      {state.datasets.map(dataset => <option key={dataset.datasetId} value={dataset.datasetId}>{regionLabel(dataset.platform)}, patch {dataset.patch}</option>)}
                    </Select> : null}
                    <Segmented kind="view" ariaLabel="Scaling view" value={view} onChange={setView} options={views.map(name => ({ value: name, label: name }))} />
                  </ModeHeader>
                  {(!entries || view !== 'Champions') && <p className="scale-unit flex flex-wrap items-center justify-between gap-2">
                    <span><b>pp</b> = percentage points</span>
                    {view !== 'Champions' && <a className="text-link" href={routeHref('methodology', { dataset: state.datasetId })}>Model accuracy</a>}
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
    </RouteFrame>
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
        <TextSummary>{regionLabel(meta.platform)} · Patch {meta.patch} · {counted(meta.matches, 'match', 'matches')}</TextSummary>
        <p className="mt-1 text-xs text-muted">{meta.population} · Observed association</p>
        <p className="text-xs text-muted tabular-nums">{counted(meta.frames, 'minute frame')} · {dateSpan(scope.firstGameCreation, scope.lastGameCreation)}</p>
      </details>
      {datasets.length > 1 ? (
        <Select value={datasetId} onChange={(event) => onChoose(event.target.value)} aria-label="Dataset">
          {datasets.map((dataset) => <option key={dataset.datasetId} value={dataset.datasetId}>{regionLabel(dataset.platform)}, patch {dataset.patch}</option>)}
        </Select>
      ) : null}
    </div>
  )
}
