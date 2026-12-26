import assert from 'node:assert/strict'
import test from 'node:test'
import type { TournamentReport } from '../src/domains/rankings/tournament-reports'
import { reportTeamSeries } from '../src/views/tournaments/postmortem/reportStage'

type Game = [time: string, opponent: string, winner: string | null]

/** Only the fields the grouping reads. A date without a time stands for a game whose source gave none. */
function report(games: Game[]) {
  const rows = games.map(([time, opponent, winnerId], index) => ({ matchId: `g${index}`, date: time.slice(0, 10), winnerId, sides: [{ teamId: 'us' }, { teamId: opponent }] }))
  const played = games.flatMap(([time], index) => time.includes('T') ? [{ matchId: `g${index}`, datetimeUtc: time }] : [])
  return { games: rows, teams: [{ participants: [{ games: played }] }] } as unknown as TournamentReport
}

test('a series across midnight UTC is one result, dated by its last game like the match list', () => {
  assert.deepEqual(reportTeamSeries(report([
    ['2025-07-06T00:40:00Z', 'them', 'us'], ['2025-07-05T22:50:00Z', 'them', 'us'], ['2025-07-05T23:45:00Z', 'them', 'them'],
  ]), 'us'), [{ date: '2025-07-06T00:40:00Z', opponent: 'them', wins: 2, losses: 1, unknown: 0 }])
})

test('a long wait or another opponent starts a new series', () => {
  const rows = reportTeamSeries(report([
    ['2025-04-01T08:00:00Z', 'them', 'us'], ['2025-04-01T11:02:00Z', 'them', 'them'],
    ['2025-04-01T12:00:00Z', 'other', null], ['2025-04-01T12:50:00Z', 'them', 'us'],
  ]), 'us')
  assert.deepEqual(rows.map(({ opponent, wins, losses, unknown }) => [opponent, wins, losses, unknown]), [['them', 1, 0, 0], ['them', 0, 1, 0], ['other', 0, 0, 1], ['them', 1, 0, 0]])
})

test('games without a time group by their day', () => {
  assert.deepEqual(reportTeamSeries(report([['2025-04-01', 'them', 'us'], ['2025-04-01', 'them', 'us'], ['2025-04-02', 'them', 'them']]), 'us')
    .map(({ date, wins, losses }) => [date, wins, losses]), [['2025-04-01', 2, 0], ['2025-04-02', 0, 1]])
})
