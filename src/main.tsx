import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { App, LegalPage, LoginPage } from './browser/routeLoading'
import { trackPreloadFailures } from './browser/routeRecovery'
import { RouteErrorBoundary } from './components/RouteErrorBoundary'
import { LoadingState } from './components/ui/loading'
import { legalPageFromPath } from './data/legal'
import './index.css'

trackPreloadFailures()
const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element #root was not found')
}

const legalPage = legalPageFromPath(window.location.pathname)
const login = window.location.pathname === '/login' || window.location.pathname === '/login/'
const root = createRoot(rootElement)
root.render(
  <StrictMode>
    <RouteErrorBoundary>
      <Suspense fallback={<LoadingState presentation="page" layout="board" label="Loading page" />}>
        {legalPage ? <LegalPage page={legalPage} /> : login ? <LoginPage /> : <App />}
      </Suspense>
    </RouteErrorBoundary>
  </StrictMode>,
)
