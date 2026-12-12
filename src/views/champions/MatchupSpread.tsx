import { championsHashFor } from '../../browser/champions/navigation'
import { SectionHead } from '../../components/matchday'
import { ROLE_LABELS, type PublishedChampionRoleDetail, type PublishedChampionsIndex } from '../../domains/champions/published'
import { ROLES } from '../../domains/champions/types'
import { formatInt, formatPp, formatPpRange } from './format'

export function MatchupSpread({ detail, index }: { detail: PublishedChampionRoleDetail; index: PublishedChampionsIndex }) {
  const { role, matchupSpread } = detail
  const separable = index.roles.find(entry => entry.role === role)?.laneSpread?.separatesChampions
  const max = Math.max(.01, ...matchupSpread.map(row => row.faced?.spread95[1] ?? 0))
  const missing = ROLES.filter(other => !matchupSpread.some(row => row.otherRole === other))
  return <section aria-label="Matchup spread by enemy role">
    <SectionHead level={2} title="Matchup spread" note="Lower means less variation" />
    <div className="ch-spreads">
      {matchupSpread.map(row => {
        const faced = row.status === 'estimated' ? row.faced : null
        return <div key={row.otherRole} className="ch-spread">
          <b>{ROLE_LABELS[row.otherRole]}</b>
          {faced ? <>
            <span className="ch-range" role="img" aria-label={`95% range ${formatPpRange(faced.spread95)}`}>
              <i style={{ left: 100 * faced.spread95[0] / max + '%', right: 100 * (max - faced.spread95[1]) / max + '%' }} />
              <b style={{ left: 100 * faced.spread / max + '%' }} />
            </span>
            <strong>{formatPp(faced.spread)}</strong>
            <small>{formatInt(row.includedGames)} games · {row.includedCells} opponents · 95% CI {formatPpRange(faced.spread95)}
              {row.otherRole === role && !separable && ' · Uncertain'}
            </small>
          </> : <span>Too few matchups</span>}
        </div>
      })}
      {missing.length > 0 && <p className="text-xs text-muted">No estimate · {missing.map(other => ROLE_LABELS[other]).join(', ')}</p>}
      <a className="text-sm underline underline-offset-4" href={championsHashFor({ role, blind: true })}>Compare {ROLE_LABELS[role]} blind picks</a>
    </div>
  </section>
}
