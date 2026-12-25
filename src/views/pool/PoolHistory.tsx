import { useRef, useState } from 'react'
import { Segmented } from '../../components/ui/segmented'
import { useTimeFilter } from '../../browser/useTimeFilter'
import { TimeScope } from '../../components/TimeScope'
import { gameDates, periodLabel } from '../../components/periodFormat'
import { Button } from '../../components/ui/button'
import { POOL_QUEUES, type PersonalHistory } from '../../domains/champions/personal'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { ProfileInsights } from './ProfileInsights'
import { counted } from './count'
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
  const summary = useRef<HTMLDivElement>(null)
  /** The empty message leaves with its button, so focus moves to the line that states the new result. */
  const show = (...next: Parameters<typeof setPeriod>) => { summary.current?.focus({ preventScroll: true }); setPeriod(...next) }
  return <>
    <div className="pool-filters">
      <Segmented ariaLabel="Loaded queues" fill="phone" value={queue} onChange={option => setPeriod(value, option)}
        options={POOL_QUEUES.map(option => ({ value: option, label: option, disabled: loaded !== 'Both' && option !== loaded }))} />
      <TimeScope options={options} value={value} onChange={next => setPeriod(next, queue)} />
    </div>
    <div ref={summary} tabIndex={-1} className="pool-window" role="status">
      <strong>{counted(matches.length, 'game')} of {history.matches.length} loaded</strong>
      {first && last && <span>{gameDates(first.startedAt, last.startedAt)}</span>}
      {loaded !== 'Both' && <span>Only {loaded} loaded · Switch to load both queues</span>}
      {partial && <span>Limited to the last {history.requestedGames} games{history.requestedGames < 100 ? '. Load more under Switch.' : '.'}</span>}
    </div>
    {!matches.length ? <div className="pool-empty">
      <p>No loaded {queue === 'Both' ? 'ranked' : queue} games · {periodLabel(value)}.</p>
      {nearest ? <Button variant="outline" onClick={() => show(nearest, queue)}>View {periodLabel(nearest)}</Button>
        : loaded === 'Both' && history.matches.length > 0
          ? <Button variant="outline" onClick={() => show(value, 'Both')}>Show both queues</Button>
          : <p>Use Switch to load games.</p>}
    </div> : <>
      <ProfileInsights pool={pool} history={{ ...history, queue, matches }} index={index} />
      <PoolReportView key={queue + value} pool={pool} loaded={history.matches.length} now={now} history={{ ...history, queue, matches }} index={index} />
    </>}
  </>
}
