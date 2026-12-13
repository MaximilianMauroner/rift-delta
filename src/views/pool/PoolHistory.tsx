import { useState } from 'react'
import { useTimeFilter } from '../../browser/useTimeFilter'
import { TimeScope } from '../../components/TimeScope'
import { gameDates, periodLabel } from '../../components/periodFormat'
import { Button } from '../../components/ui/button'
import { POOL_QUEUES, type PersonalHistory } from '../../domains/champions/personal'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { ProfileInsights } from './ProfileInsights'
import type { ChampionPool } from './storage'
import { PoolReportView } from './PoolReportView'
import { historyWindow } from './historyWindow'

export function PoolHistory({ history, index, pool }: { pool: ChampionPool; history: PersonalHistory; index: PublishedChampionsIndex }) {
  const { period, filter, setPeriod } = useTimeFilter('profile')
  const [now] = useState(Date.now)
  const value = period ?? '30d'
  const { matches, loaded, queue, patches, partial, nearest } = historyWindow(history, value, filter, now)
  const options = ['7d', '30d', ...patches].map(value => ({ value }))
  const first = matches.at(-1)
  const last = matches[0]
  return <>
    <div className="pool-filters">
      <div className="pool-queues" role="group" aria-label="Loaded queues">
        {POOL_QUEUES.map(option => <button key={option} type="button" aria-pressed={option === queue}
          disabled={loaded !== 'Both' && option !== loaded}
          onClick={() => setPeriod(value, option)}>{option}</button>)}
      </div>
      <TimeScope options={options} value={value} onChange={next => setPeriod(next, queue)} />
    </div>
    <div className="pool-window" role="status">
      <strong>{matches.length} {matches.length === 1 ? 'game' : 'games'} of {history.matches.length} loaded</strong>
      {first && last && <span>{gameDates(first.startedAt, last.startedAt)}</span>}
      {loaded !== 'Both' && <span>Only {loaded} loaded · Switch to load both queues</span>}
      {partial && <span>Limited to the last {history.requestedGames} games{history.requestedGames < 100 ? '. Load more under Switch.' : '.'}</span>}
    </div>
    {!matches.length ? <div className="pool-empty">
      <p>No loaded {queue === 'Both' ? 'ranked' : queue} games · {periodLabel(value)}.</p>
      {nearest ? <Button variant="outline" onClick={() => setPeriod(nearest, queue)}>View {periodLabel(nearest)}</Button>
        : loaded === 'Both' && history.matches.length > 0
          ? <Button variant="outline" onClick={() => setPeriod(value, 'Both')}>Show both queues</Button>
          : <p>Use Switch to load games.</p>}
    </div> : <>
      <ProfileInsights pool={pool} history={{ ...history, queue, matches }} index={index} />
      <PoolReportView key={queue + value} history={{ ...history, queue, matches }} index={index} />
    </>}
  </>
}
