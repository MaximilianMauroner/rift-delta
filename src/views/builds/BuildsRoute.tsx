import { ArrowUpRight, FlaskConical } from 'lucide-react'
import { readScopeFromHash } from '../../browser/navigation'
import { EpistemicEvidencePanel } from '../../components/dps/epistemic-evidence'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { RIOT_PROJECT_NOTICE } from '../../data/legal'
import { createAwaitingEvidenceState } from '../../domains/dps/evidence-contract'
import { currentSeasonScope } from '../../domains/rankings/read'
import { AppNavigation, ModeHeader } from '../AppShell'
import './builds.css'

const DEFAULT_AWAITING_EVIDENCE = createAwaitingEvidenceState({
  patch: '16.23',
  candidateName: "Lord Dominik's Regards",
  baselineName: 'Infinity Edge',
  reason: 'awaiting-data',
})

export function BuildsRoute() {
  const scope = readScopeFromHash() ?? currentSeasonScope()
  return (
    <div className="flex min-h-full flex-col">
      <a
        className="fixed top-[-56px] left-3 z-80 rounded-md border border-focus bg-raised px-3 py-2 text-sm font-semibold text-text no-underline focus-visible:top-3"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault()
          document.getElementById('main-content')?.focus()
          document.getElementById('main-content')?.scrollIntoView({ block: 'start' })
        }}
      >
        Skip to content
      </a>
      <AppNavigation mode="builds" scope={scope} />
      <main id="main-content" tabIndex={-1} className="min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        <ModeHeader mode="builds" />
        <RouteErrorBoundary>
          <div className="builds-page">
            <EpistemicEvidencePanel artifact={null} awaiting={DEFAULT_AWAITING_EVIDENCE} />
            <Panel className="builds-separation-card">
              <PanelHeader
                title="Separate from DPS simulation"
                description="Mechanistic damage simulation lives in DPS lab; Build evidence publishes held-out, falsification-gated SoloQ match outcome artifacts."
                actions={
                  <a href="/lab" className="builds-lab-cta">
                    <FlaskConical size={15} aria-hidden="true" />
                    <span>Open DPS lab</span>
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </a>
                }
              />
              <PanelBody>
                <p className="builds-separation-copy">
                  Simulated damage curves answer how much damage two builds deal against a target profile.
                  Build evidence evaluates whether choosing one item over another shifts held-out SoloQ
                  match outcomes after adjusting for game state and passing falsification gates.
                </p>
              </PanelBody>
            </Panel>
          </div>
        </RouteErrorBoundary>
        <footer className="px-[var(--page-x)] pt-6 text-xs text-muted">{RIOT_PROJECT_NOTICE}</footer>
      </main>
    </div>
  )
}
