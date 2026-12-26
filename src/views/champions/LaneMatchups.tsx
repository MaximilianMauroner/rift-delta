import { championCatalogEntry, ROLE_LABELS, type PublishedChampionRoleDetail, type PublishedChampionsIndex, type PublishedSupportedCell } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { SectionHead } from '../../components/matchday'
import { ChampionAvatar } from './ChampionAvatar'
import { formatCount, formatSignedPp, formatSignedPpInterval } from './format'
import { clearExtremes } from './ranking'
import { pairVerdict } from './verdict'

/** The summary of lane opponents beside a champion's builds. */
export function LaneMatchups({ index, roleDetail, onSelectChampion }: {
  index: PublishedChampionsIndex
  roleDetail: PublishedChampionRoleDetail
  onSelectChampion: (role: Role, championId: number) => void
}) {
  const { role } = roleDetail
  const { patch } = index.meta.scope
  const { minCellGames } = index.meta.thresholds
  const lane = roleDetail.enemySupported.filter(cell => cell.otherRole === role)
  const { best, worst } = clearExtremes(lane, 3)
  const anyClear = best.length + worst.length > 0
  const thin = roleDetail.enemyInsufficient.filter(c => c.otherRole === role).sort((a, b) => b.distinctGames - a.distinctGames)
  const opponentRow = (cell: PublishedSupportedCell) => {
    const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
    return <button type="button" className="setup-opponent" key={opponent.id}
      data-verdict={pairVerdict(cell)} onClick={() => onSelectChampion(role, opponent.id)}>
      <ChampionAvatar champion={opponent} patch={patch} />
      <span>{opponent.name}<small>{formatCount(cell.distinctGames, 'game')}</small></span>
      <span>{formatSignedPp(cell.shrunkAssociation)}<small>{formatSignedPpInterval(cell.shrunk95)}</small></span>
    </button>
  }
  return <section className="ch-panel setup-matchups" aria-label="Lane matchups">
    <SectionHead level={2} title="Lane matchups" />
    {lane.length > 0 ? <>
      <p>Win chance vs expected · 95% range{!anyClear && ' · No matchup shows a clear advantage'}</p>
      {anyClear && [best, worst].map((rows, i) => <div key={i}>
        <h3>{i ? 'Countered by' : 'Counters'}</h3>
        {rows.map(opponentRow)}
        {!rows.length && <p>No clear matchup in this direction.</p>}
      </div>)}
    </> : <p>No {ROLE_LABELS[role]} opponent has {minCellGames} games yet, so there is no estimate.</p>}
    {lane.length < 3 && thin.length > 0 && <div className="setup-thin">
      <h3>Most faced · low sample</h3>
      {thin.slice(0, 4).map(cell => {
        const opponent = championCatalogEntry(index.champions, cell.otherChampionId)
        return <button type="button" className="setup-opponent" key={opponent.id} onClick={() => onSelectChampion(role, opponent.id)}>
          <ChampionAvatar champion={opponent} patch={patch} />
          <span>{opponent.name}</span>
          <span>{formatCount(cell.distinctGames, 'game')}</span>
        </button>
      })}
    </div>}
  </section>
}
