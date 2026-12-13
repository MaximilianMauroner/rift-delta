import { regionLabel, regionName } from '../../domains/champions/personal'
import { TooltipProvider } from '../../components/ui/tooltip'
import { RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { navigateChampions, readChampionsRouteState, type ChampionsRouteState } from '../../browser/champions/navigation'
import { useChampionPeriod } from './ChampionPeriod'
import { CurrentChampionsIndex, useChampionDetail } from '../../browser/champions/useChampionsData'
import { addressWithParam, writeAddress, backToOpener, readMode, readScope, subscribeToAddress, subscribeToVisits } from '../../browser/navigation'
import { HeadToHeadSkeleton, SectionHead, StatePlate } from '../../components/matchday'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { Button } from '../../components/ui/button'
import { ROLE_LABELS } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, LegalFooter, ModeHeader, SkipLink } from '../AppShell'
import { ChampionDetailView } from './ChampionDetailView'
import { formatInt } from './format'
import { BlindPicks } from './BlindPicks'
import { RoleTierTable } from './RoleTierTable'
import { ResearchTiers } from './ResearchTiers'
import type { WindowIndex } from '../../browser/champions/championData'
import { ChampionFilterSearch, RankFilter, RoleFilter } from './ChampionFilters'
import { gameTiers, tierLists, type TierList } from './ranking'
import './champions.css'

function ChampionsContent({
  index,
  rolling,
  controls,
  routeState,
  onSelectChampion,
  onBack,
}: {
  index: WindowIndex
  rolling?: boolean
  controls: ReactNode
  routeState: ChampionsRouteState
  onSelectChampion: (role: Role, championId: number) => void
  onBack: (role: Role) => void
}) {
  const { state: detailState, retry } = useChampionDetail(index, routeState.championId, routeState.role)
  const championId = routeState.championId
  const detail = championId !== null && detailState.status === 'ready' ? detailState.data : null
  const activeDetailRole = detail ? detail.roles.find(entry => entry.role === routeState.role)?.role : undefined

  const source = index.regionalIndexes?.find(entry => entry.meta.scope.platform === detail?.scope.platform)
  const detailIndex = source ?? index
  const view = currentList(routeState)
  const search = routeState.find ?? ''
  const roleTabs = detail && championId !== null ? (
    <div className="setup-roles" role="group" aria-label="Observed roles for champion">
      {detail.roles.map(entry => (
        <button
          key={entry.role}
          type="button"
          data-low={!entry.summary.supported}
          aria-pressed={entry.role === activeDetailRole}
          onClick={() => onSelectChampion(entry.role, championId)}
        >
          <span>{ROLE_LABELS[entry.role]}</span>
          <small>{formatInt(entry.summary.distinctGames)}{!entry.summary.supported && <sup aria-label="Low sample">*</sup>}</small>
        </button>
      ))}
    </div>
  ) : null

  return (
    <>
      {championId === null && view !== 'games' && index.regionalIndexes ? (
        <p className="ch-body" role="status">Choose one region to see these estimates. Regional models are fitted separately.</p>
      ) : championId === null && view !== 'games' && view !== 'blind' ? (
        <ResearchTiers search={search} view={view} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null && view === 'blind' ? (
        <BlindPicks query={search} key={routeState.role} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null ? (
        <TooltipProvider>
          <RoleTierTable key={(routeState.allRoles ? '*' : routeState.role) + routeState.rank} index={index}
            role={routeState.allRoles ? '*' : routeState.role} search={search}
            clearSearch={() => writeAddress(addressWithParam('find', null), 'replace')} onSelectChampion={onSelectChampion} />
        </TooltipProvider>
      ) : detailState.status === 'loading' ? (
        <ChampionDetailSkeleton />
      ) : detailState.status === 'ready' ? (
        <ChampionDetailView
          index={detailIndex}
          rolling={rolling}
          controls={<>{controls}{source && <strong>Showing {regionName(source.meta.scope.platform)} detail</strong>}</>}
          detail={detailState.data}
          tier={gameTiers(detailIndex.tierRows, routeState.role).get(detailState.data.championId)}
          roleTabs={roleTabs}
          role={routeState.role}
          onSelectChampion={onSelectChampion}
          onBack={() => onBack(routeState.role)}
        />
      ) : (
        <div className="ch-body">
          {controls}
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
                <Button type="button" variant={detailState.status === 'error' ? 'outline' : 'default'} onClick={() => onBack(routeState.role)}>
                  Back
                </Button>
              </>
            }
          >
            {detailState.status === 'error'
              ? detailState.message
              : `No matches were recorded for champion #${championId} in ${regionLabel(index.meta.scope.platform)} patch ${index.meta.scope.patch}.`}
          </StatePlate>
        </div>
      )}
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

function currentList({ view }: ChampionsRouteState): TierList {
  return view && Object.hasOwn(tierLists, view) ? view as TierList : 'games'
}

export function ChampionsRoute() {
  const scope = readScope() ?? currentSeasonScope()
  const { state: indexState, retry, controls, coverage, hasInventory, unavailable, rolling } = useChampionPeriod()
  const [visit, setVisit] = useState(0)
  const [routeState, setRouteState] = useState<ChampionsRouteState>(readChampionsRouteState)

  useEffect(() => {
    const sync = () => {
      if (readMode() === 'champions') {
        setRouteState(readChampionsRouteState())
      }
    }
    const unsubscribe = subscribeToAddress(sync)
    const reset = subscribeToVisits(() => setVisit(n => n + 1))
    return () => {
      unsubscribe()
      reset()
    }
  }, [])

  const index = indexState.status === 'ready' ? indexState.data : undefined
  const available = Object.keys(index?.rankTiers ?? {})
  const rank = routeState.rank && available.includes(routeState.rank) ? routeState.rank : ''
  const scoped = useMemo(() => {
    const tierRows = rank && index?.rankTiers?.[rank]
    return index && Array.isArray(tierRows) ? { ...index, tierRows } : index
  }, [index, rank])

  function selectRole(role: Role | '*') {
    navigateChampions(role === '*' ? { role: routeState.role, allRoles: true, rank, find: routeState.find }
      : { ...routeState, role, allRoles: false, championId: null })
  }

  function selectChampion(role: Role, championId: number) {
    navigateChampions({ role, championId, rank }, championId === routeState.championId ? 'replace' : 'push')
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  function goBack(role: Role) {
    if (!backToOpener()) navigateChampions({ role, championId: null }, 'replace')
  }

  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <CurrentChampionsIndex value={indexState.status === 'ready' && !unavailable ? indexState.data : undefined}>
        <AppNavigation mode="champions" scope={scope} />
      </CurrentChampionsIndex>
      <main id="main-content" tabIndex={-1} className="app-main min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <RouteErrorBoundary>
          {(index || hasInventory) && routeState.championId === null ? <header className="champion-heading">
            <h1>Champion stats</h1>
            {coverage}
            <div className="ch-filters">
              <RoleFilter value={routeState.allRoles ? '*' : routeState.role} onChange={selectRole} />
              <RankFilter value={rank} available={available} onChange={next => navigateChampions({ ...routeState, rank: next })} />
              {controls}
              <ChampionFilterSearch value={routeState.find ?? ''} />
            </div>
            <div className="ch-questions" role="group" aria-label="Patch tier lists">
              {Object.entries(tierLists).map(([view, label]) => <Button key={view} variant="tab"
                aria-pressed={currentList(routeState) === view} onClick={() => navigateChampions({
                  role: routeState.role, allRoles: view === 'games' && routeState.allRoles, view, rank, find: routeState.find,
                })}>{label}</Button>)}
            </div>
          </header> : unavailable && <div className="period-controls">{controls}</div>}
          {unavailable || (indexState.status === 'loading' ? (
            <>
              {!hasInventory && <ModeHeader mode="champions" />}
              <ChampionsSkeleton />
            </>
          ) : indexState.status === 'missing' ? (
            <>
              {!hasInventory && <ModeHeader mode="champions" />}
              <section className="ch-body">
                <StatePlate title="Champion evidence has not been generated yet">
                  Run <code>pnpm champions:build</code> locally to generate the ranked champion aggregate into <code>public/data/champions/</code>.
                </StatePlate>
              </section>
            </>
          ) : indexState.status === 'error' ? (
            <>
              {!hasInventory && <ModeHeader mode="champions" />}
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
              key={visit}
              rolling={rolling}
              controls={<div className="champion-period"><div className="period-controls">{controls}</div>{coverage}</div>}
              index={scoped!}
              routeState={routeState}
              onSelectChampion={selectChampion}
              onBack={goBack}
            />
          ))}
        </RouteErrorBoundary>
        <LegalFooter />
      </main>
    </div>
  )
}
