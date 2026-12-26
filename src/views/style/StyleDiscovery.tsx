import { useFocusHandoff } from '../matches/useFocusHandoff'
import { TextToggle } from '../../components/ui/text-toggle'
import { useMemo, useRef, type RefObject } from 'react'
import { ChevronRight } from 'lucide-react'
import { profileScope, routeHref, writeAddress } from '../../browser/navigation'
import { Segmented } from '../../components/ui/segmented'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { formatDate } from '../../shared/display'
import { gameCount, PAIRS_PER_PAGE, stylePairKey } from './presentation'
import { ROLES, STYLE_SCOPES, similarStyles, playerKey, type StyleEntity, type StyleProfileArtifact } from '../../domains/style/profile'

function identity(row: StyleEntity) {
  return <span><strong>{row.name}</strong><small>{'role' in row ? row.team : row.league} · {gameCount(row.games)}</small></span>
}

function pairHref(scope: string, a: StyleEntity, b: StyleEntity) {
  const params: Record<string, string> = 'role' in a && 'role' in b
    ? { scope, view: 'player', role: a.role, pa: playerKey(a), pb: playerKey(b) }
    : { scope, view: 'team', ta: a.id, tb: b.id }
  return routeHref('profiles', new URLSearchParams(params))
}

export function StyleDiscovery({ artifact, query, searchRef, limit, setLimit }: { limit: number; setLimit: (limit: number) => void; searchRef: RefObject<HTMLInputElement | null>; artifact: StyleProfileArtifact; query: URLSearchParams }) {
  const scope = profileScope(query.get('scope'))
  const teams = query.get('view') === 'team'
  const table = artifact.scopes[scope]
  const role = ROLES.find(value => value === query.get('role')) ?? ''
  const search = query.get('q') ?? ''
  const list = useRef<HTMLDivElement>(null)
  // After the last page the toggle goes away, so focus moves to the first pair it added.
  const handOffFocus = useFocusHandoff(() => list.current?.children[limit - PAIRS_PER_PAGE] as HTMLElement | undefined)
  const population = teams ? table.teams : table.players
  const pairs = useMemo(() => similarStyles(population), [population])
  function filter(key: string, value: string) {
    const next = new URLSearchParams(query)
    if (value) next.set(key, value)
    else next.delete(key)
    if (key === 'view') { next.delete('role'); next.delete('q') }
    writeAddress(routeHref('profiles', next), 'replace')
  }
  const needle = search.trim().toLowerCase()
  const matches = pairs.filter(({ a, b }) => (teams || !role || ('role' in a && a.role === role))
    && [a, b].some(row => [row.name, 'role' in row ? row.team : row.league].some(label => label?.toLowerCase().includes(needle))))
  return <section className="style-profiles">
    <div className="style-discovery-filters">
      <Segmented fill="phone" ariaLabel="Profile view" value={teams ? 'team' : 'player'} options={[{ value: 'player', label: 'Players' }, { value: 'team', label: 'Teams' }]} onChange={value => filter('view', value)} />
      <Select aria-label="Scope" value={scope} onChange={e => filter('scope', e.target.value)}>
        {STYLE_SCOPES.map(s => <option key={s} value={s}>{s === 'all' ? 'All years' : s.slice(7)}</option>)}
      </Select>
      {!teams && <Select aria-label="Role" value={role} onChange={e => filter('role', e.target.value)}>
        <option value="">All roles</option>{ROLES.map(r => <option key={r}>{r}</option>)}
      </Select>}
      <Input ref={searchRef} type="search" value={search} aria-label="Search styles" placeholder={teams ? 'Team or league' : 'Player or team'} onChange={e => filter('q', e.target.value)} />
    </div>
    <div><h2 className="section-title style-discovery-title">Who plays alike?</h2>
      <p className="style-muted">Smaller gap = more similar</p>
    </div>
    <div ref={list} className="style-pairs">
      {matches.slice(0, limit).map(({ a, b, trait, gap, axes }) => {
        const href = pairHref(scope, a, b)
        return <a className="style-pair" key={href} href={href} data-pair={stylePairKey(new URL(href, location.origin).searchParams)}>
          <span className="style-muted">{'role' in a ? a.role : 'Team'}</span>
          {identity(a)}{identity(b)}
          <span>{trait.label}<small>Percentiles {trait.first} · {trait.second}</small></span>
          <span><strong>{gap.toFixed(1)} gap</strong><small>{axes} traits</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </a>
      })}
      {!matches.length && <p>No comparable pairs. Try a different season or clear the filters.</p>}
    </div>
    {matches.length > limit && <TextToggle onClick={event => { handOffFocus(event); setLimit(limit + PAIRS_PER_PAGE) }}>Show more pairs</TextToggle>}
    {table.through && <p className="style-scope">Through {formatDate(table.through)}</p>}
  </section>
}
