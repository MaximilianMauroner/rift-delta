import { AlertTriangle, RefreshCw, Swords } from 'lucide-react'
import { useEffect, useState } from 'react'
import { navigateChampions, readChampionsRouteState, type ChampionsRouteState } from '../../browser/champions/navigation'
import { useChampionDetail, useChampionsIndex } from '../../browser/champions/useChampionsData'
import { readModeFromHash, readScopeFromHash } from '../../browser/navigation'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { DataState } from '../../components/ui'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { Panel } from '../../components/ui/panel'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, ModeHeader } from '../AppShell'
import { ChampionDetailView } from './ChampionDetailView'
import { CohortBanner } from './CohortBanner'
import { RoleTierTable } from './RoleTierTable'
import './champions.css'

function ChampionsContent({
  index,
  routeState,
  onSelectRole,
  onSelectChampion,
  onBackToTable,
}: {
  index: PublishedChampionsIndex
  routeState: ChampionsRouteState
  onSelectRole: (role: Role) => void
  onSelectChampion: (role: Role, championId: number) => void
  onBackToTable: (role: Role) => void
}) {
  const { state: detailState, retry } = useChampionDetail(index, routeState.championId)

  return (
    <div className="ch-page">
      <CohortBanner meta={index.meta} />
      {routeState.championId === null ? (
        <RoleTierTable
          index={index}
          role={routeState.role}
          onSelectRole={onSelectRole}
          onSelectChampion={onSelectChampion}
        />
      ) : detailState.status === 'loading' ? (
        <LoadingState presentation="page" layout="board" label="Loading champion evidence" />
      ) : detailState.status === 'ready' ? (
        <ChampionDetailView
          index={index}
          detail={detailState.data}
          role={routeState.role}
          onSelectRole={nextRole => onSelectChampion(nextRole, routeState.championId!)}
          onSelectChampion={onSelectChampion}
          onBack={() => onBackToTable(routeState.role)}
        />
      ) : (
        <Panel>
          <DataState
            icon={<AlertTriangle size={26} aria-hidden="true" />}
            title={detailState.status === 'missing' ? 'Champion not observed in this cohort' : 'Champion detail could not be loaded'}
            action={
              <div className="flex flex-wrap gap-2">
                {detailState.status === 'error' ? (
                  <Button type="button" onClick={retry}>
                    <RefreshCw size={15} aria-hidden="true" />
                    Retry
                  </Button>
                ) : null}
                <Button type="button" variant="outline" onClick={() => onBackToTable(routeState.role)}>
                  Back to tier table
                </Button>
              </div>
            }
          >
            {detailState.status === 'error'
              ? detailState.message
              : `No matches were recorded for champion #${routeState.championId} in ${index.meta.scope.platform} patch ${index.meta.scope.patch}.`}
          </DataState>
        </Panel>
      )}
    </div>
  )
}

export function ChampionsRoute() {
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const { state: indexState, retry } = useChampionsIndex()
  const [routeState, setRouteState] = useState<ChampionsRouteState>(readChampionsRouteState)

  useEffect(() => {
    const sync = () => {
      if (readModeFromHash() === 'champions') {
        setRouteState(readChampionsRouteState())
      }
    }
    window.addEventListener('hashchange', sync)
    window.addEventListener('navigationchange', sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('navigationchange', sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])

  function selectRole(role: Role) {
    setRouteState({ role, championId: null })
    navigateChampions({ role, championId: null }, 'push')
  }

  function selectChampion(role: Role, championId: number) {
    setRouteState({ role, championId })
    navigateChampions({ role, championId }, 'push')
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  function backToTable(role: Role) {
    setRouteState({ role, championId: null })
    navigateChampions({ role, championId: null }, 'push')
  }

  return (
    <div className="flex min-h-full flex-col">
      <a
        className="fixed top-[-56px] left-3 z-80 rounded-md border border-focus bg-raised px-3 py-2 text-sm font-semibold text-text no-underline focus-visible:top-3"
        href="#main-content"
        onClick={event => {
          event.preventDefault()
          document.getElementById('main-content')?.focus()
          document.getElementById('main-content')?.scrollIntoView({ block: 'start' })
        }}
      >
        Skip to content
      </a>
      <AppNavigation mode="champions" scope={scope} />
      <main id="main-content" tabIndex={-1} className="min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ModeHeader mode="champions" />
        <RouteErrorBoundary>
          {indexState.status === 'loading' ? (
            <LoadingState presentation="page" layout="board" label="Loading champion evidence" />
          ) : indexState.status === 'missing' ? (
            <section className="px-[var(--page-x)] pt-4">
              <Panel>
                <DataState
                  icon={<Swords size={26} aria-hidden="true" />}
                  title="Champion evidence has not been generated yet"
                >
                  Run <code>pnpm champions:build</code> locally to generate the SoloQ champion aggregate into <code>public/data/champions/</code>.
                </DataState>
              </Panel>
            </section>
          ) : indexState.status === 'error' ? (
            <section className="px-[var(--page-x)] pt-4">
              <Panel>
                <DataState
                  icon={<AlertTriangle size={26} aria-hidden="true" />}
                  title="Champion evidence could not be loaded"
                  action={
                    <Button type="button" onClick={retry}>
                      <RefreshCw size={15} aria-hidden="true" />
                      Retry
                    </Button>
                  }
                >
                  {indexState.message}
                </DataState>
              </Panel>
            </section>
          ) : (
            <ChampionsContent
              index={indexState.data}
              routeState={routeState}
              onSelectRole={selectRole}
              onSelectChampion={selectChampion}
              onBackToTable={backToTable}
            />
          )}
        </RouteErrorBoundary>
        <footer className="px-[var(--page-x)] pt-6 text-xs text-muted">{RIOT_PROJECT_NOTICE}</footer>
      </main>
    </div>
  )
}
