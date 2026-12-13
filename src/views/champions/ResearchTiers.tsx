import { useResource } from '../../browser/useResource'
import { loadTierEvidence } from '../../browser/champions/tierEvidence'
import { championCatalogEntry, ROLE_LABELS, type PublishedChampionsIndex } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { ChampionAvatar } from './ChampionAvatar'
import { TierMark } from './ChampionVisuals'
import { formatInt, formatPct, formatSignedPp } from './format'
import { researchRanking, tierLists, type ResearchKey, type TierList } from './ranking'

export function ResearchTiers({ search, index, role, view, onSelectChampion }: {
  search: string
  index: PublishedChampionsIndex
  role: Role
  view: Exclude<TierList, 'games' | 'blind'>
  onSelectChampion: (role: Role, id: number) => void
}) {
  const { state } = useResource(index.rankTiers ? undefined : loadTierEvidence, 'No additional patch data')
  const rows = index.tierRows.filter(row => row.role === role)
  const matches = (id: number) => championCatalogEntry(index.champions, id).name.toLowerCase().includes(search.trim().toLowerCase())
  const opponent = role === 'JUNGLE' ? 'each jungler against the opposing jungler, including camp income'
    : role === 'UTILITY' ? 'each bot and support pair against the opposing pair' : 'each champion against their lane opponent'
  const method = {
    lane: 'At 14 minutes we compare ' + opponent + '. The score adds one point per gold and XP ahead.',
    experience: 'Groups use history before the match. First observed means earlier games may be missing. The ranked mains group requires 20 previous games on the champion.',
    practice: 'Change in win rate per 10 games for the same players, weighted for players who stop early. A high win rate among mains alone earns no tier.',
  }
  function observed(key: ResearchKey) {
    if (state.status !== 'ready' || key === 'firstAttempt') return null
    const list = state.data
    const candidates = key === 'lane' ? list.winsLane : key === 'practice' ? list.practiceReward
      : list.firstTimersVsMains.map(row => ({ ...row, score: row.score[key] }))
    const scope = index.meta.scope
    const results = candidates.filter(row => row.role === role && row.region === scope.platform && row.patch === scope.patch
      && row.score != null && rows.some(entry => entry.championId === row.championId && entry.supported))
      .sort((a, b) => b.score! - a.score!)
    if (!results.length) return null
    const note = key === 'lane' ? 'Share ahead at 10′ on gold plus half XP. The 14′ comparison is unavailable.'
      : key === 'practice' ? 'Returning players only, first three games vs games after ten. No practice tiers without dropout adjustment.'
      : key === 'mains' ? 'At least ten earlier observed games.' : 'Earlier history may be incomplete.'
    return <>
      <p>Descriptive · {note}</p>
      {results.filter(row => matches(row.championId)).map(row => {
        const champ = championCatalogEntry(index.champions, row.championId)
        return <button key={row.championId} type="button" onClick={() => onSelectChampion(role, row.championId)}>
          <ChampionAvatar champion={champ} patch={scope.patch} /><b>{champ.name}</b>
          <span>{key === 'practice' ? formatSignedPp(row.score) : formatPct(row.score)}<small>{formatInt(row.games)} total games</small></span>
        </button>
      })}
    </>
  }
  function board(key: ResearchKey, label: string) {
    const ranked = researchRanking(rows, key)
    return <section>
      <h3>{label}</h3>
      {!ranked.length && (observed(key) ?? <p>No supported estimates for this group in the selected sample.</p>)}
      {ranked.filter(row => matches(row.id)).map(({ id, row, score, tier }) => {
        const champ = championCatalogEntry(index.champions, id)
        return <button key={id} type="button" onClick={() => onSelectChampion(role, id)}>
          <TierMark tier={tier} /><ChampionAvatar champion={champ} patch={index.meta.scope.patch} />
          <b>{champ.name}</b>
          <span>{key === 'lane' ? <>{row.lane14!.gold} gold · {row.lane14!.xp} XP<small>{formatInt(row.distinctGames)} games</small></>
            : key === 'practice' ? <>{score > 0 && '+'}{score.toFixed(2)} pp<small>{formatInt(row.practice!.players)} players</small></>
            : <>{formatPct(score)}<small>{formatInt(row[key]!.games)} games</small></>}</span>
        </button>
      })}
    </section>
  }
  return <div className="ch-body ch-research">
    <h2>{tierLists[view]}</h2>
    <p>{method[view]} Tiers follow the score percentile within {ROLE_LABELS[role]}. Ties share a tier.</p>
    <div>{view === 'experience' ? <>
      {board('firstAttempt', 'Confirmed first attempts')}
      {board('mains', 'Mains')}
      {board('firstObserved', 'First observed')}
    </> : board(view, view === 'lane' ? 'Gold and XP lead at 14′' : 'Practice gain')}</div>
  </div>
}
