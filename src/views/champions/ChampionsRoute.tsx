import { filterTrigger, focusIfLost, headingIn, useChampionFocus, type FocusedState } from './useChampionFocus'
import { regionLabel, regionName } from '../../domains/champions/personal'
import { TooltipProvider } from '../../components/ui/tooltip'
import { RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { navigateChampions, readChampionsRouteState, type ChampionsRouteState } from '../../browser/champions/navigation'
import { useChampionPeriod } from './ChampionPeriod'
import { CurrentChampionsIndex, useChampionDetail } from '../../browser/champions/useChampionsData'
import { addressWithParam, writeAddress, backToOpener, readMode, readScope, subscribeToAddress, subscribeToVisits } from '../../browser/navigation'
import { HeadToHeadSkeleton, SectionHead, StatePlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { ROLE_LABELS } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, ModeHeader, RouteFrame } from '../AppShell'
import { Segmented } from '../../components/ui/segmented'
import { TierListSkeleton } from '../../components/ui/loading'
import { ChampionDetailView } from './ChampionDetailView'
import { formatInt } from './format'
import { BlindPicks } from './BlindPicks'
import { RoleTierTable, type TierBatch } from './RoleTierTable'
import { ResearchTiers } from './ResearchTiers'
import { EarlyOrLate } from './EarlyOrLate'
import { loadBlindPicks, type WindowIndex } from '../../browser/champions/championData'
import { scheduleIdleWork } from '../../browser/rankings/prefetch'
import { ChampionFilterSearch, RankFilter, RoleFilter } from './ChampionFilters'
import { gameTiers, tierLists, type TierList } from './ranking'
import './champions.css'

function ChampionsContent({
  index,
  rolling,
  controls,
  routeState,
  listHeading,
  focusedRef,
  batch,
  setBatch,
  onSelectChampion,
  onBack,
}: {
  index: WindowIndex
  listHeading: RefObject<HTMLHeadingElement | null>
  focusedRef: RefObject<FocusedState>
  batch: TierBatch
  setBatch: (batch: TierBatch) => void
  rolling?: boolean
  controls: ReactNode
  routeState: ChampionsRouteState
  onSelectChampion: (role: Role, championId: number) => void
  onBack: (role: Role) => void
}) {
  const { state: detailState, retry } = useChampionDetail(index, routeState.championId, routeState.role)
  const championId = routeState.championId
  useChampionFocus(routeState, focusedRef, championId === null || detailState.status === 'ready', listHeading)
  const detail = championId !== null && detailState.status === 'ready' ? detailState.data : null
  const activeDetailRole = detail ? detail.roles.find(entry => entry.role === routeState.role)?.role : undefined

  const source = index.regionalIndexes?.find(entry => entry.meta.scope.platform === detail?.scope.platform)
  const detailIndex = source ?? index
  const view = currentList(routeState)
  const search = routeState.find ?? ''
  // Older indexes leave out blind-pick rates. Fetch them while the page is idle, before the list is opened.
  const warmBlindPicks = championId === null && !index.regionalIndexes
    && index.tierRows.some(row => row.supported && row.blindPick.status === 'estimated' && !row.blindPick.matchups)
  useEffect(() => warmBlindPicks ? scheduleIdleWork(() => { void loadBlindPicks(index) }) : undefined, [index, warmBlindPicks])
  const roleTabs = detail && championId !== null ? (
    <Segmented ariaLabel="Observed roles for champion" className="setup-roles" fill="phone" value={activeDetailRole}
      onChange={role => onSelectChampion(role, championId)}
      options={detail.roles.map(entry => ({
        value: entry.role,
        title: entry.summary.supported ? undefined : 'Low sample',
        label: <>{ROLE_LABELS[entry.role]}<small>{formatInt(entry.summary.distinctGames)}{!entry.summary.supported && <sup aria-label="Low sample">*</sup>}</small></>,
      }))} />
  ) : null

  return (
    <>
      {championId === null && view === 'timing' ? (
        <EarlyOrLate key={routeState.role} search={search} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null && view === 'blind' && index.regionalIndexes ? (
        <p className="ch-body" role="status">Choose one region to see these estimates. Regional models are fitted separately.</p>
      ) : championId === null && view !== 'games' && view !== 'blind' && view !== 'timing' ? (
        <ResearchTiers byRank={Boolean(routeState.rank && index.rankTiers?.[routeState.rank])} search={search} view={view} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null && view === 'blind' ? (
        <BlindPicks query={search} key={routeState.role} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null ? (
        <TooltipProvider>
          <RoleTierTable key={(routeState.allRoles ? '*' : routeState.role) + routeState.rank} index={index}
            role={routeState.allRoles ? '*' : routeState.role} search={search} batch={batch} setBatch={setBatch}
            clearSearch={() => {
              writeAddress(addressWithParam('find', null), 'replace')
              focusIfLost(() => document.querySelector<HTMLElement>('.ch-filters input[type=search]'))
            }} onSelectChampion={onSelectChampion} />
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
          onViewPatch={period => {
            focusedRef.current = { ...focusedRef.current, filter: 'Time period' }
            writeAddress(addressWithParam('period', period), 'replace')
          }}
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
                  <Button type="button" variant="outline" onClick={() => {
                    // The champion's name takes focus once it has loaded.
                    focusedRef.current = { role: routeState.role, championId: null }
                    retry()
                  }}>
                    <RefreshCw size={15} aria-hidden="true" />
                    Retry
                  </Button>
                ) : null}
                <Button type="button" variant="outline" onClick={() => onBack(routeState.role)}>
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

/** The champions page before the index arrives: the filter bar (unless it is already shown) and the tier rows. */
function ChampionsSkeleton({ filters }: { filters: boolean }) {
  return (
    <div role="status" aria-busy="true">
      <span className="sr-only">Loading champion evidence</span>
      <div className="loading-reveal"><TierListSkeleton filters={filters} /></div>
    </div>
  )
}

function currentList({ view }: ChampionsRouteState): TierList {
  return view && Object.hasOwn(tierLists, view) ? view as TierList : 'games'
}

export function ChampionsRoute() {
  const scope = readScope() ?? currentSeasonScope()
  const [visit, setVisit] = useState(0)
  const listHeading = useRef<HTMLHeadingElement>(null)
  const [routeState, setRouteState] = useState<ChampionsRouteState>(readChampionsRouteState)
  const focusedState = useRef<FocusedState>(routeState)
  const [batch, setBatch] = useState<TierBatch>({ key: '', count: 0 })
  const { state: indexState, retry, controls, coverage, hasInventory, unavailable, rolling } = useChampionPeriod(filter => { focusedState.current = { ...focusedState.current, filter } })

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

  // A period with no data shows only the filters, so the changed one takes its focus back here.
  const empty = Boolean(unavailable)
  useEffect(() => {
    const { filter, ...opened } = focusedState.current
    if (!empty || !filter) return
    focusedState.current = opened
    focusIfLost(() => filterTrigger(filter))
  }, [empty])

  const index = indexState.status === 'ready' ? indexState.data : undefined
  const available = Object.keys(index?.rankTiers ?? {})
  // Until the index says which ranks it has, the chosen one stands.
  const rank = routeState.rank && (!index || available.includes(routeState.rank)) ? routeState.rank : ''
  const scoped = useMemo(() => {
    const tierRows = rank && index?.rankTiers?.[rank]
    return index && Array.isArray(tierRows) ? { ...index, tierRows } : index
  }, [index, rank])

  // The filters hold their place from the first frame, so the list does not jump down when the index arrives.
  const loading = indexState.status === 'loading'
  const showFilters = (index || hasInventory || loading) && routeState.championId === null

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
    <RouteFrame mode="champions" scope={scope} navigation={
      <CurrentChampionsIndex value={indexState.status === 'ready' && !unavailable ? indexState.data : undefined}>
        <AppNavigation mode="champions" scope={scope} />
      </CurrentChampionsIndex>
    }>
          {showFilters ? <ModeHeader mode="champions" headingRef={listHeading} className="champion-heading">
            {coverage}
            <div className="ch-filters">
              <RoleFilter value={routeState.allRoles ? '*' : routeState.role} onChange={selectRole} />
              <RankFilter loading={loading} value={rank} available={available} onChange={next => navigateChampions({ ...routeState, rank: next })} />
              {controls}
              <ChampionFilterSearch value={routeState.find ?? ''} />
            </div>
            <Segmented kind="view" ariaLabel="Patch tier lists" className="ch-questions" value={currentList(routeState)}
              options={(Object.entries(tierLists) as [TierList, string][]).map(([value, label]) => ({ value, label }))}
              onChange={view => navigateChampions({
                role: routeState.role, allRoles: view === 'games' && routeState.allRoles, view, rank, find: routeState.find,
              })} />
          </ModeHeader> : unavailable && <div className="period-controls">{controls}</div>}
          {unavailable || (indexState.status === 'loading' ? (
            <>
              {!hasInventory && !showFilters && <ModeHeader mode="champions" />}
              <ChampionsSkeleton filters={!hasInventory && !showFilters} />
            </>
          ) : indexState.status === 'missing' ? (
            <>
              {!hasInventory && <ModeHeader mode="champions" />}
              <section className="ch-body">
                <StatePlate title="No champion stats published yet">
                  Champion stats come from sampled ranked games, and none are published for this site yet. Draft and Scaling work without them.
                  {import.meta.env.DEV ? <> Run <code>pnpm champions:build</code> to build them locally.</> : null}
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
                    <Button type="button" variant="outline" onClick={() => { retry(); focusIfLost(() => headingIn(document.querySelector('main'))) }}>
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
              listHeading={listHeading}
              focusedRef={focusedState}
              batch={batch}
              setBatch={setBatch}
              rolling={rolling}
              controls={<div className="champion-period"><div className="period-controls">{controls}</div>{coverage}</div>}
              index={scoped!}
              routeState={routeState}
              onSelectChampion={selectChampion}
              onBack={goBack}
            />
          ))}
    </RouteFrame>
  )
}
