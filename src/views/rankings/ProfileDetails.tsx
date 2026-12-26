import { lazy, Suspense, useState } from 'react'
import { currentQuery, profileScope } from '../../browser/navigation'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { Button } from '../../components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../../components/ui/sheet'
import type { Role } from '../../domains/rankings/types'
import { cn } from '../../shared/utils'

const Style = lazy(() => import('../style/StyleProfileRoute').then(module => ({ default: module.EntityStyle })))
const Scouting = lazy(() => import('../scouting/ScoutingRoute').then(module => ({ default: module.PlayerScouting })))

export function ProfileDetails({ id, role, className }: { id: string; role?: Role; className?: string }) {
  const [detail, setDetail] = useState<'Style comparison' | 'Scouting report' | null>(null)
  return <div className={cn('flex flex-wrap gap-2', className)}>
    <Button variant="outline" onClick={() => setDetail('Style comparison')}>Style comparison</Button>
    {role ? <Button variant="outline" onClick={() => setDetail('Scouting report')}>Scouting report</Button> : null}
    <Sheet open={detail !== null} onOpenChange={open => { if (!open) setDetail(null) }}>
      <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-6xl">
        <SheetHeader><SheetTitle>{detail}</SheetTitle></SheetHeader>
        <div className="min-w-0 overflow-auto pb-5">
          <RouteErrorBoundary>
            <Suspense fallback={<p role="status" className="p-4 text-sm text-muted">Loading report…</p>}>
              {detail === 'Scouting report' && role ? <Scouting id={id} role={role} />
                : detail === 'Style comparison' ? <Style id={id} role={role} scope={profileScope(currentQuery().get('scope'))} /> : null}
            </Suspense>
          </RouteErrorBoundary>
        </div>
      </SheetContent>
    </Sheet>
  </div>
}
