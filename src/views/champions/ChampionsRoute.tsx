import { TooltipProvider } from '../../components/ui/tooltip'
import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { navigateChampions, readChampionsRouteState, type ChampionsRouteState } from '../../browser/champions/navigation'
import { useChampionDetail, useChampionsIndex } from '../../browser/champions/useChampionsData'
import { readModeFromHash, readScopeFromHash } from '../../browser/navigation'
import { HeadToHeadSkeleton, SectionHead, StatePlate } from '../../components/matchday'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { Button } from '../../components/ui/button'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import { ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ChampionTabs } from '../champions/ChampionTabs'
import { AppNavigation, ModeHeader, SkipLink } from '../AppShell'
import { ChampionDetailView } from './ChampionDetailView'
import { CohortBanner, CohortScope } from './CohortBanner'
import { formatInt } from './format'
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
  const championId = routeState.championId
  const detail = championId !== null && detailState.status === 'ready' ? detailState.data : null
  const activeDetailRole = detail ? (detail.roles.find(entry => entry.role === routeState.role) ?? detail.roles[0])?.role : undefined

  // Role tabs sit at the end of the scope strip. On the tier table they list
  // every role; on a champion they list the roles it was observed in.
  const roleTabs = detail && championId !== null ? (
    <div className="ch-role-tabs" role="group" aria-label="Observed roles for champion">
      {detail.roles.map(entry => (
        <button
          key={entry.role}
          type="button"
          className="plate ch-num"
          aria-pressed={entry.role === activeDetailRole}
          onClick={() => onSelectChampion(entry.role, championId)}
        >
          <span>{ROLE_LABELS[entry.role]}</span>
          <small>{formatInt(entry.summary.distinctGames)}</small>
        </button>
      ))}
    </div>
  ) : championId === null ? (
    <div className="ch-role-tabs" role="group" aria-label="Role filter">
      {ROLES.map(role => (
        <button key={role} type="button" className="plate ch-num" aria-pressed={routeState.role === role} onClick={() => onSelectRole(role)}>
          <span>{ROLE_LABELS[role]}</span>
          <small>{index.roles.find(entry => entry.role === role)?.supportedChampions ?? 0}</small>
        </button>
      ))}
    </div>
  ) : null

  return (
    <>
      <CohortScope meta={index.meta} end={roleTabs} />
      <ModeHeader mode="champions" />
      {championId === null ? (
        <TooltipProvider>
          <RoleTierTable index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
        </TooltipProvider>
      ) : detailState.status === 'loading' ? (
        <ChampionDetailSkeleton />
      ) : detailState.status === 'ready' ? (
        <ChampionDetailView
          index={index}
          detail={detailState.data}
          role={routeState.role}
          onSelectChampion={onSelectChampion}
          onBack={() => onBackToTable(routeState.role)}
        />
      ) : (
        <div className="ch-body">
          <StatePlate
            role="alert"
            title={detailState.status === 'missing' ? 'Champion not observed in this cohort' : 'Champion detail could not be loaded'}
            actions={
              <>
                {detailState.status === 'error' ? (
                  <Button type="button" onClick={retry}>
                    <RefreshCw size={15} aria-hidden="true" />
                    Retry
                  </Button>
                ) : null}
                <Button type="button" variant={detailState.status === 'error' ? 'outline' : 'default'} onClick={() => onBackToTable(routeState.role)}>
                  Back to tier table
                </Button>
              </>
            }
          >
            {detailState.status === 'error'
              ? detailState.message
              : `No matches were recorded for champion #${championId} in ${index.meta.scope.platform} patch ${index.meta.scope.patch}.`}
          </StatePlate>
        </div>
      )}
      <div className="ch-body">
        <CohortBanner meta={index.meta} />
      </div>
    </>
  )
}

/** The champion page while its file loads: the header and the first rows hold their place. */
function ChampionDetailSkeleton() {
  return (
    <div className="ch-detail">
      <div className="md-head loading-reveal" aria-hidden="true">
        <div className="md-head-media" />
        <div className="md-head-main"><i className="md-sk ch-sk-title" /><i className="md-sk ch-sk-say" /></div>
      </div>
      <div className="ch-body">
        <SectionHead level={2} title="Enemy matchups" note="loading" />
        <div className="ch-pair-cols">
          <HeadToHeadSkeleton rows={3} label="Loading champion evidence" />
          <HeadToHeadSkeleton rows={3} label="Loading matchups" />
        </div>
      </div>
    </div>
  )
}

/** The champions page before the index arrives. */
function ChampionsSkeleton() {
  return (
    <div role="status" aria-busy="true">
      <span className="sr-only">Loading champion evidence</span>
      <div className="md-head loading-reveal" aria-hidden="true">
        <div className="md-head-media" />
        <div className="md-head-main"><i className="md-sk ch-sk-title" /><i className="md-sk ch-sk-say" /></div>
      </div>
      <div className="ch-body loading-reveal" aria-hidden="true">
        <div className="ch-sk-rows">
          {Array.from({ length: 10 }, (_, row) => (
            <div className="ch-sk-row" key={row}>
              <i className="md-sk" style={{ width: 34, height: 34 }} />
              <i className="md-sk" style={{ width: `${[18, 12, 15, 10, 14][row % 5]}%` }} />
              <i className="md-sk md-sk-bar" />
              <i className="md-sk" style={{ width: 70, marginLeft: 'auto' }} />
            </div>
          ))}
        </div>
      </div>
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
      <SkipLink />
      <AppNavigation mode="champions" scope={scope} />
      <main id="main-content" tabIndex={-1} className="app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ChampionTabs />
        <RouteErrorBoundary>
          {indexState.status === 'loading' ? (
            <>
              <ModeHeader mode="champions" />
              <ChampionsSkeleton />
            </>
          ) : indexState.status === 'missing' ? (
            <>
              <ModeHeader mode="champions" />
              <section className="ch-body">
                <StatePlate title="Champion evidence has not been generated yet">
                  Run <code>pnpm champions:build</code> locally to generate the ranked champion aggregate into <code>public/data/champions/</code>.
                </StatePlate>
              </section>
            </>
          ) : indexState.status === 'error' ? (
            <>
              <ModeHeader mode="champions" />
              <section className="ch-body">
                <StatePlate
                  role="alert"
                  title="Champion evidence could not be loaded"
                  actions={
                    <Button type="button" onClick={retry}>
                      <RefreshCw size={15} aria-hidden="true" />
                      Retry
                    </Button>
                  }
                >
                  {indexState.message}
                </StatePlate>
              </section>
            </>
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
