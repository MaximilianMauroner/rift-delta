import { currentAddress, scopedHref } from '../../browser/navigation'
import { Segmented } from '../../components/ui/segmented'

/** Results / Upcoming, on the Matches title line. */
export function MatchTabs({ scope, upcoming = false }: { scope: string; upcoming?: boolean }) {
  const results = scopedHref('matches', scope)
  return <Segmented ariaLabel="Match views" value={upcoming ? 'upcoming' : 'results'} options={[
    { value: 'results', label: 'Results', href: results },
    { value: 'upcoming', label: 'Upcoming', href: upcoming ? currentAddress() : `${results}&view=schedule` },
  ]} />
}
