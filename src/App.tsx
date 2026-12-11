import { startTransition, Suspense, useEffect, useState } from 'react'
import { readModeFromHash, readScopeFromHash } from './browser/navigation'
import { useTournamentReportAddress } from './browser/tournament-reports/navigation'
import { TooltipProvider } from './components/ui/tooltip'
import { currentSeasonScope } from './domains/rankings/read'
import { ManifestRouteShell } from './views/AppShell'
import { RankingRoute } from './views/rankings/RankingRoute'
import { ChampionsRoute, PoolRoute, ScalingRoute, ScoutingRoute, StyleProfileRoute } from './views/rankings/routeLoading'
import { type Mode, soloqPathRedirect } from './views/shellConfig'
import { TournamentRoute } from './views/tournaments/TournamentRoute'

function App() {
  const [route, setRoute] = useState<Mode>(readModeFromHash)
  useEffect(() => {
    const onHashChange = () => startTransition(() => setRoute(readModeFromHash()))
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  const query = useTournamentReportAddress()
  const schedule = route === 'matches' && query.get('view') === 'schedule'
  const redirect = soloqPathRedirect(route, window.location)
  useEffect(() => { if (redirect) window.location.replace(redirect) }, [redirect])
  if (redirect) return null
  return <TooltipProvider>
    <Suspense fallback={<ManifestRouteShell mode={route} scope={readScopeFromHash() ?? currentSeasonScope()} />}>
      {route === 'tournaments' || schedule ? <TournamentRoute /> : route === 'profiles' ? <StyleProfileRoute /> : route === 'scouting' ? <ScoutingRoute /> : route === 'methodology' || route === 'scaling' ? <ScalingRoute key={route} methodology={route === 'methodology'} /> : route === 'champions' ? <ChampionsRoute /> : route === 'profile' ? <PoolRoute /> : <RankingRoute />}
    </Suspense>
  </TooltipProvider>
}

export default App
