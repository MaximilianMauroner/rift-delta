import type { ReactNode } from 'react'
import { readMode, readScope } from '../../browser/navigation'
import { PageShell } from '../../components/ui/page-shell'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, LegalFooter, SkipLink } from '../AppShell'
import './coach.css'

export function CoachPage({ title, children }: { title: string, children: ReactNode }) {
  return <div className="min-h-full">
    <SkipLink />
    <AppNavigation mode={readMode()} scope={readScope() ?? currentSeasonScope()} />
    <main id="main-content" className="app-main pb-6" tabIndex={-1}>
      <PageShell className="coach">
        <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
        {children}
        <p className="text-xs text-muted">Riot Games does not endorse or sponsor Rift Delta.</p>
      </PageShell>
      <LegalFooter />
    </main>
  </div>
}
