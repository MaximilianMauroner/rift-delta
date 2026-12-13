import { startTransition, Suspense, useEffect, useState } from 'react'
import { readMode, readScope, subscribeToVisits } from './browser/navigation'
import { useTournamentReportAddress } from './browser/tournament-reports/navigation'
import { currentSeasonScope } from './domains/rankings/read'
import { ManifestRouteShell } from './views/AppShell'
import { RankingRoute } from './views/rankings/RankingRoute'
import { ChampionsRoute, DraftRoute, PoolRoute, ReviewRoute, ScalingRoute, ScoutingRoute, StyleProfileRoute } from './views/rankings/routeLoading'
import { TournamentRoute } from './views/tournaments/TournamentRoute'

function App() {
  const [{ route, visit }, setPage] = useState(() => ({ route: readMode(), visit: 0 }))
  useEffect(() => {
    const onVisit = () => {
      const route = readMode()
      startTransition(() => setPage(previous => ({ route, visit: previous.visit + 1 })))
    }
    return subscribeToVisits(onVisit)
  }, [])
  const query = useTournamentReportAddress()
  const schedule = route === 'matches' && query.get('view') === 'schedule'
  return (
    <Suspense fallback={<ManifestRouteShell mode={route} scope={readScope() ?? currentSeasonScope()} />}>
      {route === 'tournaments' || schedule ? <TournamentRoute />
        : route === 'profiles' ? <StyleProfileRoute />
        : route === 'scouting' ? <ScoutingRoute />
        : route === 'methodology' || route === 'scaling' ? <ScalingRoute key={visit} methodology={route === 'methodology'} />
        : route === 'champions' ? <ChampionsRoute />
        : route === 'draft' ? <DraftRoute />
        : route === 'review' ? <ReviewRoute key={visit} />
        : route === 'profile' ? <PoolRoute />
        : <RankingRoute />}
    </Suspense>
  )
}

export default App
