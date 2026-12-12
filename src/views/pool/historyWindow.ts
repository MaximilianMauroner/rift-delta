import { POOL_QUEUES, type PersonalHistory, type PoolQueue } from '../../domains/champions/personal'

export function historyWindow(history: PersonalHistory, period: string, filter: string | null, now: number) {
  const loaded = history.queue ?? 'Solo'
  const queue = loaded === 'Both' && POOL_QUEUES.includes(filter as PoolQueue) ? filter as PoolQueue : loaded
  const games = history.matches.toSorted((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const selected = games.filter(game => queue === 'Both' || (game.queueId === 440 ? 'Flex' : 'Solo') === queue)
  const patches = [...new Set(games.map(game => game.patch))]
  const days = period === '7d' ? 7 : period === '30d' ? 30 : null
  const since = days && now - days * 86_400_000
  const matches = selected.filter(game => since === null ? game.patch === period
    : Date.parse(game.startedAt) >= since && Date.parse(game.startedAt) <= now)
  const oldest = games.at(-1)
  const partial = history.listedGames >= history.requestedGames && (!oldest ||
    (since === null ? oldest.patch === period : Date.parse(oldest.startedAt) > since))
  const latest = selected[0]
  const nearest = !latest ? undefined
    : days === 7 && Date.parse(latest.startedAt) >= now - 30 * 86_400_000 ? '30d' : latest.patch
  return { matches, queue, loaded, patches, partial, nearest }
}
