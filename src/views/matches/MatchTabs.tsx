import { currentAddress, scopedHref } from '../../browser/navigation'
import { Segmented } from '../../components/ui/segmented'

/** Results / Upcoming: on the Matches title line, and below the title on phones. */
export function MatchTabs({ scope, upcoming = false }: { scope: string; upcoming?: boolean }) {
  const results = scopedHref('matches', scope)
  return <Segmented kind="view" ariaLabel="Match views" fill="phone" value={upcoming ? 'upcoming' : 'results'} options={[
    { value: 'results', label: 'Results', href: results },
    { value: 'upcoming', label: 'Upcoming', href: upcoming ? currentAddress() : `${results}&view=schedule` },
  ]} />
}
