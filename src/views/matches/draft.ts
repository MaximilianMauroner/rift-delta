import { z } from 'zod'
import type { PublicMatchHistoryEntry } from '../../domains/rankings/types'
import type { TournamentSeries } from '../../domains/tournaments/read'

const probability = z.number().min(0).max(1)
const label = z.string().trim().min(1)
const turn = z.object({
  side: z.enum(['blue', 'red']), action: z.enum(['pick', 'ban']), champion: label,
})
const draft = z.object({
  blueTeamId: label, turns: z.array(turn.extend({ role: label.optional() })).min(1).max(20),
  fearlessRestricted: z.array(label),
  blueRating: z.number().optional(), redRating: z.number().optional(),
})
const grade = z.object({
  preDraftWinProbability: probability, postDraftWinProbability: probability,
  modelVersion: label.optional(), confidenceTier: label.optional(),
  draftGrades: z.array(turn.extend({ grade: label, alternative: label.nullable(), deltaPp: z.number().min(-100).max(100) })),
})
export type DraftGame = PublicMatchHistoryEntry & { draft?: z.input<typeof draft>; draftGrade?: z.input<typeof grade> }
type Board = z.output<typeof draft>
const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

export function recordedDraft(game: DraftGame) {
  const board = draft.safeParse(game.draft).data
  return board && [game.teamA.id, game.teamB.id].includes(board.blueTeamId) ? board : null
}

export function previewDraft(game: DraftGame, blueTeamId: string, previous: DraftGame[], fearless: boolean): Board | null {
  if (!game.picks || ![game.teamA.id, game.teamB.id].includes(blueTeamId)) return null
  const restricted = fearless ? previous.flatMap(row => row.picks ? [...row.picks.teamA, ...row.picks.teamB] : []) : []
  if (fearless && (restricted.length !== (game.gameNumber - 1) * 10 || restricted.includes(null))) return null
  const turns: Board['turns'] = []
  const roles = ['Top', 'Jungle', 'Mid', 'Bot', 'Support']
  const next = { blue: 0, red: 0 }
  for (const side of ['blue', 'red', 'red', 'blue', 'blue', 'red', 'red', 'blue', 'blue', 'red'] as const) {
    const index = next[side]++
    const picks = (blueTeamId === game.teamA.id) === (side === 'blue') ? game.picks.teamA : game.picks.teamB
    const champion = picks[index]
    if (!champion || restricted.includes(champion)) return null
    turns.push({ side, champion, action: 'pick', role: roles[index] })
  }
  return { blueTeamId, turns, fearlessRestricted: restricted.filter(value => value !== null) }
}

export function draftRequest(game: DraftGame, board: Board) {
  const [blue, red] = game.teamA.id === board.blueTeamId ? [game.teamA, game.teamB] : [game.teamB, game.teamA]
  const actions = (action: 'pick' | 'ban') => board.turns.flatMap((row, i) => row.action === action ? [{ ...row, turn: i + 1 }] : [])
  return {
    gameId: game.id, seriesId: game.seriesId, patch: game.patch,
    blueTeam: { ...blue, rating: board.blueRating }, redTeam: { ...red, rating: board.redRating },
    fearlessRestricted: board.fearlessRestricted, picks: actions('pick'), bans: actions('ban'),
  }
}

export function readDraftGrade(board: Board, value: unknown) {
  const result = grade.safeParse(value).data
  if (!result || result.draftGrades.length !== board.turns.length) return null
  const blocked = new Set(board.fearlessRestricted.map(key))
  for (const [i, row] of result.draftGrades.entries()) {
    const expected = board.turns[i]
    if (row.side !== expected.side || row.action !== expected.action || key(row.champion) !== key(expected.champion)
      || blocked.has(key(row.champion))) return null
    blocked.add(key(row.champion))
    if (row.alternative && blocked.has(key(row.alternative))) row.alternative = null
  }
  return result
}

const adjustment = z.object({
  snapshotId: label, homeSeriesWinProbability: probability,
  reason: label, games: z.number().int().positive(), asOf: label,
})

export function upsetAlert(series: TournamentSeries & { matchupAdjustment?: z.input<typeof adjustment> },
  homeStrength: number, snapshotId: string, now: number) {
  const evidence = adjustment.safeParse(series.matchupAdjustment).data
  if (!evidence || series.status !== 'upcoming' || !series.startTime || !(Date.parse(series.startTime) > now)
    || !(Date.parse(evidence.asOf) <= now) || evidence.snapshotId !== snapshotId
    || !probability.safeParse(homeStrength).success || homeStrength === 0.5) return null
  const side = homeStrength < 0.5 ? 0 : 1
  const raw = side === 0 ? homeStrength : 1 - homeStrength
  const adjusted = side === 0 ? evidence.homeSeriesWinProbability : 1 - evidence.homeSeriesWinProbability
  const name = series.teams[side]?.name
  if (!name || adjusted - raw < 0.05 - Number.EPSILON) return null
  return { name, raw, adjusted, reason: evidence.reason, games: evidence.games, asOf: evidence.asOf }
}
