import { filterTrigger, focusIfLost, headingIn, heldFocus, openedControl, useChampionFocus, type FocusedState } from './useChampionFocus'
import { regionLabel, regionName } from '../../domains/champions/personal'
import { TooltipProvider } from '../../components/ui/tooltip'
import { RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { navigateChampions, readChampionsRouteState, type ChampionsRouteState } from '../../browser/champions/navigation'
import { useChampionPeriod } from './ChampionPeriod'
import { CurrentChampionsIndex, useChampionDetail } from '../../browser/champions/useChampionsData'
import { addressWithParam, currentAddress, writeAddress, backToOpener, readMode, readScope, subscribeToAddress, subscribeToVisits } from '../../browser/navigation'
import { HeadToHeadSkeleton, SectionHead, StatePlate } from '../../components/matchday'
import { Button } from '../../components/ui/button'
import { championCatalogEntry, ROLE_LABELS } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { currentSeasonScope } from '../../domains/rankings/read'
import { plainError } from '../../shared/errors'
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
import { landOnSection } from './sectionLanding'
import './champions.css'

function ChampionsContent({
  index,
  allRanks,
  rolling,
  controls,
  routeState,
  listHeading,
  focusedRef,
  linkedSectionRef,
  batch,
  setBatch,
  onSelectChampion,
  onBack,
}: {
  /** The lists' rows, for the chosen rank. */
  index: WindowIndex
  /** The same index without the rank. Champion pages use it: their file covers all ranks together. */
  allRanks: WindowIndex
  listHeading: RefObject<HTMLHeadingElement | null>
  focusedRef: RefObject<FocusedState>
  /** The section a shared link names, until the reader goes elsewhere. It is there only once the champion has loaded. */
  linkedSectionRef: RefObject<string>
  batch: TierBatch
  setBatch: (batch: TierBatch) => void
  rolling?: boolean
  controls: ReactNode
  routeState: ChampionsRouteState
  onSelectChampion: (role: Role, championId: number) => void
  onBack: (role: Role) => void
}) {
  const { state: detailState, retry } = useChampionDetail(allRanks, routeState.championId, routeState.role)
  const championId = routeState.championId
  useChampionFocus(routeState, focusedRef, championId === null || detailState.status !== 'loading', listHeading)
  const detail = championId !== null && detailState.status === 'ready' ? detailState.data : null
  const activeDetailRole = detail ? detail.roles.find(entry => entry.role === routeState.role)?.role : undefined

  const source = allRanks.regionalIndexes?.find(entry => entry.meta.scope.platform === detail?.scope.platform)
  const detailIndex = source ?? allRanks
  const loaded = detail !== null
  useEffect(() => loaded && linkedSectionRef.current ? landOnSection(linkedSectionRef.current) : undefined, [loaded, linkedSectionRef])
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
        <EarlyOrLate key={routeState.role} search={search} index={index} role={routeState.role} onSelectChampion={onSelectChampion}
          picked={routeState.pick} onPick={pick => navigateChampions({ ...routeState, pick }, 'replace')} />
      ) : championId === null && view === 'blind' && index.regionalIndexes ? (
        <p className="ch-body" role="status">Choose one region to see these estimates. Regional models are fitted separately.</p>
      ) : championId === null && view !== 'games' && view !== 'blind' && view !== 'timing' ? (
        <ResearchTiers byRank={index !== allRanks} search={search} view={view} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
      ) : championId === null && view === 'blind' ? (
        <BlindPicks byRank={index !== allRanks} query={search} key={routeState.role} index={index} role={routeState.role} onSelectChampion={onSelectChampion} />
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
          controls={<>
            {controls}
            {source && <strong>Showing {regionName(source.meta.scope.platform)} detail</strong>}
          </>}
          detail={detailState.data}
          tier={gameTiers(detailIndex.tierRows, routeState.role).get(detailState.data.championId)}
          roleTabs={roleTabs}
          role={routeState.role}
          onSelectChampion={onSelectChampion}
          onBack={() => onBack(routeState.role)}
          onViewPatch={period => {
            linkedSectionRef.current = ''
            focusedRef.current = { ...focusedRef.current, filter: 'Time period', held: heldFocus() }
            writeAddress(addressWithParam('period', period), 'replace')
          }}
        />
      ) : (
        <div className="ch-body">
          {controls}
          <StatePlate
            role="alert"
            tabIndex={-1}
            data-champion-failed=""
            title={detailState.status === 'missing' ? 'Champion not observed in this cohort' : 'Champion detail could not be loaded'}
            actions={
              <>
                {detailState.status === 'error' ? (
                  <Button type="button" variant="outline" onClick={() => {
                    // The page keeps focus while it loads. Then the champion's name takes it.
                    const held = heldFocus()
                    if (held) document.getElementById('main-content')?.focus({ preventScroll: true })
                    focusedRef.current = { role: routeState.role, championId: null, held }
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
              ? plainError(detailState.message)
              : `No matches were recorded for ${championCatalogEntry(index.champions, championId).name} in ${regionLabel(index.meta.scope.platform)} patch ${index.meta.scope.patch}.`}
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
  // Read now: restoring a saved period rewrites the address without its hash.
  const linkedSectionRef = useRef(window.location.hash.slice(1))
  const [batch, setBatch] = useState<TierBatch>({ key: '', count: 0 })
  const { state: indexState, retry, controls, coverage, hasInventory, unavailable, rolling } = useChampionPeriod(filter => {
    linkedSectionRef.current = ''
    focusedState.current = { ...focusedState.current, filter, held: heldFocus() }
  })

  useEffect(() => {
    let shown = currentAddress()
    let { championId, role } = readChampionsRouteState()
    // React may render between two listeners, so the first only notes the visit and the second updates everything at once.
    let visited = false
    const unsubscribeVisits = subscribeToVisits(() => { visited = true })
    const unsubscribe = subscribeToAddress(() => {
      // A new hash also arrives as a visit. It leads to a part of this page, so the page keeps its state.
      if (visited && currentAddress() !== shown) {
        linkedSectionRef.current = ''
        setVisit(n => n + 1)
      }
      visited = false
      shown = currentAddress()
      if (readMode() !== 'champions') return
      const next = readChampionsRouteState()
      // The pressed control is still on the page here. The render that follows removes it.
      if (next.championId !== championId) {
        linkedSectionRef.current = ''
        // Opening from a list notes the row. Going back keeps the note.
        const nth = championId === null ? openedControl() : focusedState.current.nth
        // While a champion's page loads nothing holds focus, so going back early uses the focus from before.
        const held = heldFocus() ?? (focusedState.current.loading ? focusedState.current.held : undefined)
        focusedState.current = { ...focusedState.current, held, nth }
      } else if (championId !== null && next.role !== role) {
        // With all regions, each role may load another region's file, and the role buttons leave meanwhile.
        focusedState.current = { ...focusedState.current, held: heldFocus(), roleTab: true }
      }
      championId = next.championId
      role = next.role
      setRouteState(next)
    })
    return () => {
      unsubscribe()
      unsubscribeVisits()
    }
  }, [])

  // A period with no data shows only the filters, so the changed one takes its focus back here.
  const empty = Boolean(unavailable)
  useEffect(() => {
    const { filter, held, ...opened } = focusedState.current
    if (!empty || !filter || !held) return
    focusedState.current = opened
    focusIfLost(() => filterTrigger(filter), held)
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
      : { ...routeState, role, allRoles: false, championId: null, pick: undefined })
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
            {coverage(rank && 'All ranks together')}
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
                  {plainError(indexState.message)}
                </StatePlate>
              </section>
            </>
          ) : (
            <ChampionsContent
              key={visit}
              listHeading={listHeading}
              focusedRef={focusedState}
              linkedSectionRef={linkedSectionRef}
              batch={batch}
              setBatch={setBatch}
              rolling={rolling}
              controls={<div className="champion-period"><div className="period-controls">{controls}</div>
                {coverage(rank ? `All ranks. ${rank} applies to the lists only.` : 'All ranks')}</div>}
              index={scoped!}
              allRanks={index!}
              routeState={routeState}
              onSelectChampion={selectChampion}
              onBack={goBack}
            />
          ))}
    </RouteFrame>
  )
}
