import type { ReactNode } from 'react'
import { readMode, readScope } from '../../browser/navigation'
import { PageShell } from '../../components/ui/page-shell'
import { currentSeasonScope } from '../../domains/rankings/read'
import { ModeHeader, RouteFrame } from '../AppShell'
import './coach.css'

export function CoachPage({ title, children }: { title: string, children: ReactNode }) {
  return <RouteFrame mode={readMode()} scope={readScope() ?? currentSeasonScope()} className="min-h-full" mainClassName="pb-6" header={<ModeHeader title={title} />}>
    <PageShell className="coach">{children}</PageShell>
  </RouteFrame>
}
