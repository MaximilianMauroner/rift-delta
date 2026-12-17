import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { currentPath, installNavigation, readMode, readScope } from './browser/navigation'
import { recoverRouteLoad, trackPreloadFailures } from './browser/routeRecovery'
import { RouteErrorBoundary, RouteLoadFailure } from './components/RouteErrorBoundary'
import { LoadingState } from './components/ui/loading'
import { legalPageFromPath } from './data/legal'
import { StartupShell } from './views/StartupShell'
import './index.css'

trackPreloadFailures()
const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element #root was not found')
}

async function loadPage() {
  const pathname = currentPath()
  const legalPage = legalPageFromPath(pathname)
  if (legalPage) {
    const { LegalPage } = await import('./views/LegalPage')
    return <LegalPage page={legalPage} />
  }
  if (pathname === '/login' || pathname === '/login/') {
    const { default: LoginPage } = await import('./views/dps/LoginPage')
    return <LoginPage />
  }
  installNavigation()
  const { default: App } = await import('./App')
  return <App />
}

const root = createRoot(rootElement)
const startPath = currentPath()
// App routes paint their navigation and title at once; legal and sign-in pages keep the plain skeleton.
root.render(legalPageFromPath(startPath) || startPath === '/login' || startPath === '/login/'
  ? <LoadingState presentation="page" layout="board" label="Loading page" />
  : <StartupShell mode={readMode()} scope={readScope()} />)
void loadPage().then(
  page => root.render(<StrictMode><RouteErrorBoundary>{page}</RouteErrorBoundary></StrictMode>),
  error => {
    recoverRouteLoad(error)
    root.render(<RouteLoadFailure />)
  },
)
