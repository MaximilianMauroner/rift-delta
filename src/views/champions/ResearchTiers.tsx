import { championFocusKey } from './useChampionFocus'
import { championCatalogEntry, ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar } from './ChampionAvatar'
import { TierMark } from './ChampionVisuals'
import { formatCount, formatInt, formatPct } from './format'
import { researchRanking, researchRows, tierLists, type ResearchKey, type TierList } from './ranking'

const sign = (value: number) => value > 0 ? '+' : value < 0 ? '−' : ''
const signed = (value: number) => sign(value) + formatInt(Math.abs(value))

export function ResearchTiers({ search, index, role, byRank, view, onSelectChampion }: {
  search: string
  index: PublishedChampionsIndex
  role: Role
  /** One rank is chosen above. */
  byRank: boolean
  view: Exclude<TierList, 'games' | 'blind' | 'timing'>
  onSelectChampion: (role: Role, id: number) => void
}) {
  const everyRole = researchRows(index, view, byRank)
  const rows = everyRole.filter(row => row.role === role)
  const matches = (id: number) => championCatalogEntry(index.champions, id).name.toLowerCase().includes(search.trim().toLowerCase())
  const opponent = role === 'JUNGLE' ? 'each jungler against the opposing jungler, including camp income'
    : role === 'UTILITY' ? 'each bot and support pair against the opposing pair' : 'each champion against their lane opponent'
  const method = {
    lane: `Average gold and XP lead at 14 minutes, comparing ${opponent}. The score adds one point per gold and XP ahead. Champions with fewer games are pulled toward zero.`,
    experience: 'First-timers have no game on the champion in at least 20 earlier games we have seen from them. Mains have at least 20 games on it. Both lists use the last 60 days from every region, whatever you select above, and lean toward high-ranked players because we know more of their games. Win rates from fewer games are pulled toward the average.',
    practice: 'Change in win rate per 10 games for the same players.',
  }
  function board(key: ResearchKey, label: string) {
    const ranked = researchRanking(rows, key)
    const shown = ranked.filter(row => matches(row.id))
    return <section>
      <h3>{label}</h3>
      {!ranked.length && <p>These champions are too close to rank with the games we have.</p>}
      {ranked.length > 0 && !shown.length && <p role="status">No ranked {ROLE_LABELS[role]} champion matches “{search}”.</p>}
      {shown.map(({ id, row, score, tier }) => {
        const champ = championCatalogEntry(index.champions, id)
        return <button key={id} data-champion={championFocusKey(role, id)} type="button" onClick={() => onSelectChampion(role, id)}>
          <TierMark tier={tier} /><ChampionAvatar champion={champ} patch={index.meta.scope.patch} />
          <b>{champ.name}</b>
          <span>{key === 'lane' ? <>{signed(row.lane14!.gold)} gold · {signed(row.lane14!.xp)} XP<small>{formatCount(row.lane14!.games, 'game')}</small></>
            : key === 'practice' ? <>{sign(score)}{Math.abs(score).toFixed(2)} pp<small>{formatCount(row.practice!.players, 'player')}</small></>
            : <>{formatPct(score)}<small>{formatCount(row[key]!.games, 'game')}</small></>}</span>
        </button>
      })}
    </section>
  }
  const boards: ResearchKey[] = view === 'experience' ? ['newcomers', 'mains'] : [view]
  if (!boards.some(key => researchRanking(everyRole, key).length)) return <div className="ch-body ch-research">
    <h2>{tierLists[view]}</h2>
    <p role="status">{view === 'practice'
      ? 'We can\'t rank this fairly yet. Players tend to drop a champion after a few losses, which skews before-and-after win rates. The list stays empty until we can correct for that.'
      : byRank ? 'This list covers all ranks together. Choose All ranks to see it.'
      : 'There aren\'t enough games in this selection to tell champions apart yet. Try a longer period or another region.'}</p>
  </div>
  return <div className="ch-body ch-research">
    <h2>{tierLists[view]}</h2>
    <p>{method[view]} Tiers follow the score percentile within {ROLE_LABELS[role]}. Ties share a tier.</p>
    <div>{view === 'experience' ? <>
      {board('newcomers', 'First-timers')}
      {board('mains', 'Mains')}
    </> : board(view, view === 'lane' ? 'Gold and XP lead at 14′' : 'Practice gain')}</div>
  </div>
}
