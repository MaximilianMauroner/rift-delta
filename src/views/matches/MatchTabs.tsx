import './matches.css'
import { currentAddress, scopedHref } from '../../browser/navigation'
import { buttonVariants } from '../../components/ui/button'

export function MatchTabs({ scope, upcoming = false }: { scope: string; upcoming?: boolean }) {
  const results = scopedHref('matches', scope)
  const tab = buttonVariants({ variant: 'tab', size: 'tab' })
  // Sits on the page title line as a two-way switch.
  return <nav aria-label="Match views" className="match-tabs">
    <a className={tab} href={results} aria-current={upcoming ? undefined : 'page'}>Results</a>
    <a className={tab} href={upcoming ? currentAddress() : `${results}&view=schedule`} aria-current={upcoming ? 'page' : undefined}>Upcoming</a>
  </nav>
}
