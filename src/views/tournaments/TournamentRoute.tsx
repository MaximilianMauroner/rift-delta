import { lazy, Suspense, useCallback, useRef, useState, type MouseEvent } from 'react'
import { hashForModeAndScope, readScopeFromHash, writeNavigationHash } from '../../browser/navigation'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { LoadingState } from '../../components/ui/loading'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, SkipLink } from '../AppShell'
import { useTournamentReportAddress, type TournamentTab, type TournamentTabContext } from '../../browser/tournament-reports/navigation'
import { TournamentsView } from './routeLoading'
import { MatchTabs } from '../matches/MatchTabs'
import { TournamentTabs } from './TournamentTabs'
import './tournaments.css'

const TournamentCheckpoints = lazy(() => import('./TournamentCheckpoints'))
const PostmortemView = lazy(() => import('./postmortem/PostmortemView').then(module => ({ default: module.PostmortemView })))

export function TournamentRoute() {
  const query = useTournamentReportAddress()
  const view = query.get('view')
  const postmortem = view === 'postmortem'
  const [availability, setAvailability] = useState<{ hasEvent: boolean; swiss: boolean | null; schedule?: TournamentTabContext['schedule'] }>({ hasEvent: true, swiss: null })
  const [reportEdition, setReportEdition] = useState<string>()
  const onAvailabilityChange = useCallback((hasEvent: boolean, swiss: boolean | null, schedule?: TournamentTabContext['schedule']) => {
    setAvailability({ hasEvent, swiss, schedule })
  }, [])
  const activeView = view === 'schedule' ? 'schedule' : view === 'swiss' && availability.swiss !== false ? 'swiss' : 'bracket'
  const current: TournamentTab = view === 'checkpoints' ? 'checkpoints' : postmortem ? 'postmortem' : activeView
  const tabs: TournamentTab[] = postmortem || availability.hasEvent
    ? ['bracket', ...(current === 'schedule' ? [] : ['schedule' as const]), ...(!postmortem && availability.swiss ? ['swiss' as const] : []), 'postmortem']
    : ['postmortem']
  tabs.push('checkpoints')
  const scope = readScopeFromHash() ?? currentSeasonScope()
  const mainRef = useRef<HTMLElement | null>(null)
  const goHome = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    writeNavigationHash(hashForModeAndScope('rankings', scope), 'navigate')
  }, [scope])
  return <div className="tournament-route flex min-h-full flex-col">
    <SkipLink />
    <AppNavigation mode={current === 'schedule' ? 'matches' : 'tournaments'} scope={scope} onGoHome={goHome} />
    <main id="main-content" tabIndex={-1} ref={mainRef} className="app-main min-w-0 flex-1 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px+env(safe-area-inset-bottom))]">
      <h1 className="sr-only">{current === 'schedule' ? 'Upcoming matches' : 'Tournaments'}</h1>
      {current === 'schedule' ? <MatchTabs scope={scope} upcoming /> : null}
      <TournamentTabs current={current} tabs={tabs} context={{ schedule: availability.schedule, reportEdition }} className="px-[var(--page-x)] pt-2" />
      {/* Keyed by the requested tab, so a fallback while the feed loads does not remount the view. */}
      <RouteErrorBoundary key={postmortem ? 'postmortem' : view ?? 'bracket'}>
        <Suspense fallback={<LoadingState presentation="page" layout="schedule" label="Loading Tournaments" />}>
          {current === 'checkpoints' ? <TournamentCheckpoints scope={scope} compareScope={query.get('compareScope')} />
            : postmortem ? <PostmortemView onEditionChange={setReportEdition} /> : <TournamentsView view={activeView} onAvailabilityChange={onAvailabilityChange} />}
        </Suspense>
      </RouteErrorBoundary>
    </main>
  </div>
}
