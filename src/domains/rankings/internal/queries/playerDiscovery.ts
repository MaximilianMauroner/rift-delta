import { PLAYER_FIELD_MIN_GAMES, TEAM_FIELD_MIN_MATCHES } from '../../field-statistics.ts'
import type { CompactPlayer, PlayerPerformanceMetric, PublicTeamStanding, Role } from '../../types.ts'

const roleMeasures = {
  Top: ['goldDiffAt15', 'xpDiffAt15', 'csDiffAt15', 'damagePerMinute', 'csPerMinute'],
  Jungle: ['killParticipation', 'wardsClearedPerMinute', 'goldDiffAt15', 'xpDiffAt15'],
  Mid: ['damagePerMinute', 'goldDiffAt15', 'csDiffAt15', 'killParticipation'],
  Bot: ['damagePerMinute', 'csPerMinute', 'goldDiffAt15', 'csDiffAt15'],
  Support: ['killParticipation', 'wardsClearedPerMinute', 'wardsPlacedPerMinute'],
} as const satisfies Record<Role, readonly PlayerPerformanceMetric[]>

type RecordRow = Pick<PublicTeamStanding, 'teamId' | 'team' | 'region' | 'wins' | 'losses'>
type Measure = { key: PlayerPerformanceMetric; value: number; games: number; points: number }
export type PlayerSignal = {
  score: number
  peers: number
  measures: Measure[]
  team?: RecordRow
  expected?: number
}

function percentile(values: readonly number[], score: number) {
  const below = values.filter(value => value < score).length
  const tied = values.filter(value => value === score).length
  return 100 * (below + tied / 2) / values.length
}

function roleComposites(players: readonly CompactPlayer[], role: Role) {
  const field = players.filter(player => player.role === role)
  const measures = new Map<string, Measure[]>()
  for (const key of roleMeasures[role]) {
    const entries = field.flatMap(player => {
      const row = player.diagnostics?.performance?.metrics[key]
      return row && row.value !== null && Number.isFinite(row.value) && row.games >= PLAYER_FIELD_MIN_GAMES
        ? [{ id: player.id, value: row.value, games: row.games }] : []
    })
    if (entries.length < 3) continue
    const values = entries.map(row => row.value)
    for (const { id, value, games } of entries) {
      const points = 50 + (percentile(values, value) - 50) * games / (games + 20)
      const list = measures.get(id) ?? []
      list.push({ key, value, games, points })
      measures.set(id, list)
    }
  }

  return field.flatMap(player => {
    const stats = measures.get(player.id)
    if (!stats || stats.length < 2) return []
    // Missing measures stay neutral instead of giving the remaining ones extra weight.
    const composite = 50 + stats.reduce((sum, stat) => sum + stat.points - 50, 0) / roleMeasures[role].length
    return [{ player, composite, measures: stats.sort((a, b) => b.points - a.points) }]
  })
}

function teamFor(player: CompactPlayer, teams: readonly RecordRow[]) {
  const share = player.teamShare ?? (player.teamGames ?? 0) / player.games
  if (!(share >= 0.5)) return
  return teams.find(team => player.teamId ? team.teamId === player.teamId
    : player.team === team.team && player.region === team.region)
}

const winRate = (team: RecordRow) => team.wins / (team.wins + team.losses)

/** Fit on other clubs in this role. One observation per team prevents substitutions from weighting a club twice. */
function expectedScore(subject: RecordRow, field: readonly PlayerSignal[]) {
  const clubs = new Map<string, { rate: number; total: number; players: number }>()
  for (const { team, score } of field) {
    if (!team || team.teamId === subject.teamId) continue
    const club = clubs.get(team.teamId) ?? { rate: winRate(team), total: 0, players: 0 }
    club.total += score
    club.players++
    clubs.set(team.teamId, club)
  }
  if (clubs.size < 8) return
  const rows = [...clubs.values()]
  const x = rows.reduce((sum, row) => sum + row.rate, 0) / rows.length
  const y = rows.reduce((sum, row) => sum + row.total / row.players, 0) / rows.length
  const variance = rows.reduce((sum, row) => sum + (row.rate - x) ** 2, 0)
  if (!variance) return
  const covariance = rows.reduce((sum, row) => sum + (row.rate - x) * (row.total / row.players - y), 0)
  const rates = rows.map(row => row.rate)
  const rate = Math.max(Math.min(...rates), Math.min(Math.max(...rates), winRate(subject)))
  return Math.max(0, Math.min(100, y + covariance / variance * (rate - x)))
}

/** Score the full scope before applying directory filters. Omit standings for all-career data. */
export function playerDiscovery(players: readonly CompactPlayer[], standings: readonly RecordRow[]) {
  const teams = standings.filter(team => team.wins + team.losses >= TEAM_FIELD_MIN_MATCHES)
  const signals = new Map<string, PlayerSignal>()
  for (const role of new Set(players.map(player => player.role))) {
    const rows = roleComposites(players, role)
    if (rows.length < 3) continue
    const values = rows.map(row => row.composite)
    const field = rows.map(({ player, composite, measures }) => ({
      score: percentile(values, composite), peers: rows.length, measures, team: teamFor(player, teams),
    }))
    rows.forEach(({ player }, i) => {
      const signal = field[i]
      signals.set(player.id, { ...signal, expected: signal.team && expectedScore(signal.team, field) })
    })
  }
  return signals
}

export function losingStandout(signal?: PlayerSignal) {
  return Boolean(signal?.team && signal.team.wins < signal.team.losses && signal.score > 50 &&
    (signal.expected === undefined || signal.score > signal.expected))
}
