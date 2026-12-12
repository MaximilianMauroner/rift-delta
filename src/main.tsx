import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initialModeFromLocation } from './browser/bootstrap'
import { recoverRouteLoad, trackPreloadFailures } from './browser/routeRecovery'
import { RouteErrorBoundary, RouteLoadFailure } from './components/RouteErrorBoundary'
import { LoadingState } from './components/ui/loading'
import { legalPageFromPath } from './data/legal'
import './index.css'

trackPreloadFailures()
const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element #root was not found')
}

async function loadPage() {
  const { pathname } = window.location
  const legalPage = legalPageFromPath(pathname)
  if (legalPage) {
    const { LegalPage } = await import('./views/LegalPage')
    return <LegalPage page={legalPage} />
  }
  if (pathname === '/login' || pathname === '/login/') {
    const { default: LoginPage } = await import('./views/dps/LoginPage')
    return <LoginPage />
  }
  const { default: App } = await import('./App')
  return <App />
}

const root = createRoot(rootElement)
const initialMode = initialModeFromLocation(window.location.hash, window.location.pathname)
root.render(<LoadingState presentation="page" layout={initialMode === 'scaling' ? 'scaling' : 'board'} label="Loading page" />)
void loadPage().then(
  page => root.render(<StrictMode><RouteErrorBoundary>{page}</RouteErrorBoundary></StrictMode>),
  error => {
    recoverRouteLoad(error)
    root.render(<RouteLoadFailure />)
  },
)
