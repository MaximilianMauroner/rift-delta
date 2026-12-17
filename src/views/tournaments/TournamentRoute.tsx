import { lazy, Suspense, useCallback, useState } from 'react'
import { readScope } from '../../browser/navigation'
import { LoadingState } from '../../components/ui/loading'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ModeHeader, RouteFrame } from '../AppShell'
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
  const scope = readScope() ?? currentSeasonScope()
  const mode = current === 'schedule' ? 'matches' : 'tournaments'
  // The boundary is keyed by the requested tab, so a fallback while the feed loads does not remount the view.
  return <RouteFrame mode={mode} scope={scope} className="tournament-route" boundaryKey={postmortem ? 'postmortem' : view ?? 'bracket'}
    mainClassName="min-w-0 flex-1 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px+env(safe-area-inset-bottom))]"
    header={<>
      <ModeHeader mode={mode}>{current === 'schedule' ? <MatchTabs scope={scope} upcoming /> : null}</ModeHeader>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-[var(--page-x)] pt-[var(--page-top)] pb-1">
        {/* On Matches, these tabs lead to the Tournaments page, so they say so. */}
        {current === 'schedule' ? <span className="text-xs text-muted">This event in Tournaments</span> : null}
        <TournamentTabs current={current} tabs={tabs} context={{ schedule: availability.schedule, reportEdition }} />
      </div>
    </>}>
    <Suspense fallback={<LoadingState presentation="page" layout="schedule" label="Loading Tournaments" />}>
      {current === 'checkpoints' ? <TournamentCheckpoints scope={scope} compareScope={query.get('compareScope')} />
        : postmortem ? <PostmortemView onEditionChange={setReportEdition} /> : <TournamentsView view={activeView} onAvailabilityChange={onAvailabilityChange} />}
    </Suspense>
  </RouteFrame>
}
