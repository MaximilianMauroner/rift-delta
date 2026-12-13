import type { PersonalMatch } from '../personal.ts'
import type { PublishedChampionsIndex } from '../published.ts'

type RecordLine = { games: number; wins: number }
type Adjusted = RecordLine & { expected: number; comparable: number; comparableWins: number }
const empty = () => ({ games: 0, wins: 0, expected: 0, comparable: 0, comparableWins: 0 })

function record<K>(map: Map<K, Adjusted>, key: K, won: boolean, expectation?: number) {
  const row = map.get(key) ?? empty()
  row.games++
  row.wins += Number(won)
  if (expectation !== undefined) {
    row.expected += expectation
    row.comparable++
    row.comparableWins += Number(won)
  }
  map.set(key, row)
}

export function suggestPool(matches: PersonalMatch[]) {
  const scores = new Map<number, number>()
  const latest = Math.max(...matches.map(match => Date.parse(match.startedAt)))
  for (const match of matches) {
    const self = match.participants[match.selfIndex]
    const ageDays = (latest - Date.parse(match.startedAt)) / 86400000
    const weight = (self.won ? 1.5 : 1) * 2 ** (-ageDays / 30)
    scores.set(self.championId, (scores.get(self.championId) ?? 0) + weight)
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}

export function sessionResults(matches: PersonalMatch[]) {
  const sessions = new Map<number, Adjusted>()
  let lastEnd = -Infinity
  let position = 0
  for (const match of matches.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const start = Date.parse(match.startedAt)
    position = start - lastEnd >= 3600000 ? 1 : position + 1
    lastEnd = start + match.durationSeconds * 1000
    record(sessions, position, match.participants[match.selfIndex].won)
  }
  return [...sessions].map(([game, { games, wins }]) => ({ game, games, wins }))
}

export function analyzeProfile(matches: PersonalMatch[], pool: number[], platform: string, index?: PublishedChampionsIndex) {
  const strength = new Map<number, Adjusted>()
  const opponents = new Map<number, Adjusted>()
  const enemies = new Map<number, Adjusted>()
  const partners = new Map<string, Adjusted>()
  const combos = new Map<string, Adjusted>()
  const patches = new Map<string, Adjusted>()
  const deaths = new Map<string, number[]>()
  const observations = []
  const scope = index?.meta.scope
  for (const match of matches.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const self = match.participants[match.selfIndex]
    const inPool = pool.includes(self.championId)
    const lane = match.participants.find(other => self.role && other.teamId !== self.teamId && other.role === self.role)
    const rival = lane && scope?.platform === platform && scope.patch === match.patch && (match.queueId ?? 420) === scope.queueId
      ? index?.tierRows.find(row => row.supported && row.role === lane.role && row.championId === lane.championId) : undefined
    const expected = rival?.winRate != null ? 1 - rival.winRate : undefined
    observations.push({
      champion: self.championId, win: self.won, patch: match.patch, gameCreation: Date.parse(match.startedAt),
      deaths: self.deaths, laneOpponent: lane?.championId.toString(), opponentWinRate: rival?.winRate ?? undefined,
      duo: match.participants.find(other => other !== self && other.teamId === self.teamId && other.duo)?.playerKey,
    })
    record(strength, self.championId, self.won, expected)
    if (lane) record(opponents, lane.championId, self.won, expected)
    if (inPool) record(patches, match.patch + '/' + self.championId, self.won)
    if (self.role && self.deaths != null) {
      const key = self.championId + '/' + self.role
      const rates = deaths.get(key) ?? []
      rates.push(self.deaths * 600 / match.durationSeconds)
      deaths.set(key, rates)
    }
    for (const other of match.participants) {
      if (other === self) continue
      if (other.teamId !== self.teamId) {
        if (inPool) record(enemies, other.championId, self.won)
        continue
      }
      record(combos, self.championId + '/' + other.championId, self.won)
      if (other.duo && other.playerKey) record(partners, other.playerKey, self.won)
    }
  }
  function adjusted(map: Map<number, Adjusted>) {
    return [...map].map(([championId, row]) => ({
      championId, games: row.games, wins: row.wins, comparable: row.comparable,
      aboveExpected: row.comparable ? (row.comparableWins - row.expected) / row.comparable : null,
    }))
  }
  const bans = [...enemies].filter(([id, row]) => !pool.includes(id) && row.games >= 2 && row.wins * 2 < row.games)
    .map(([championId, { games, wins }]) => ({ championId, games, wins }))
    .sort((a, b) => (b.games - 2 * b.wins) - (a.games - 2 * a.wins))
  const mistakes = [...deaths].flatMap(([key, rates]) => {
    const [id, role] = key.split('/')
    const repeated = rates.findIndex((rate, i) => i > 0 && rate >= 3 && rates[i - 1] >= 3)
    if (repeated < 0) return []
    const followUp = rates.slice(repeated + 1)
    return [{ championId: Number(id), role, opportunities: followUp.length, improved: followUp.filter(rate => rate < 3).length }]
  })
  const results = (map: Map<string, Adjusted>) => [...map].map(([key, { games, wins }]) => ({ key, games, wins }))
  const repeated = (row: RecordLine) => row.games >= 2
  return {
    observations, strength: adjusted(strength).sort((a, b) => (b.aboveExpected ?? -Infinity) - (a.aboveExpected ?? -Infinity)),
    matchups: adjusted(opponents).sort((a, b) => (a.aboveExpected ?? Infinity) - (b.aboveExpected ?? Infinity)),
    bans, mistakes, sessions: sessionResults(matches), partners: results(partners).filter(repeated),
    combos: results(combos).filter(repeated).sort((a, b) => b.games - a.games), patches: results(patches).reverse(),
  }
}
