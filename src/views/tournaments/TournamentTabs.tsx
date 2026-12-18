import { currentQuery, writeAddress } from '../../browser/navigation'
import { tournamentTabAddress, useTournamentReportAddress, type TournamentTab, type TournamentTabContext } from '../../browser/tournament-reports/navigation'
import { Segmented } from '../../components/ui/segmented'

const LABELS: Record<TournamentTab, string> = { bracket: 'Bracket', schedule: 'Schedule', swiss: 'Swiss preview', postmortem: 'Team reports', checkpoints: 'Checkpoints' }

/** One row for every tournament view. The address is read again at click time, so a scenario written since render is kept. */
export function TournamentTabs({ current, tabs, context, className }: {
  current: TournamentTab; tabs: readonly TournamentTab[]; context: TournamentTabContext; className?: string
}) {
  const query = useTournamentReportAddress()
  return <Segmented kind="view" ariaLabel="Tournament views" className={className} value={current}
    options={tabs.map((tab) => ({ value: tab, label: LABELS[tab], href: tournamentTabAddress(tab, current, query, context) }))}
    onChange={(tab, event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      writeAddress(tournamentTabAddress(tab, current, currentQuery(), context), 'navigate')
    }} />
}
