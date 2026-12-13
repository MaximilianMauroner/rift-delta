import assert from 'node:assert/strict'
import test from 'node:test'
import { tournamentTabAddress } from '../src/browser/tournament-reports/navigation.ts'

function query(address: string) {
  return new URLSearchParams(address.split('?')[1] ?? '')
}

test('a Worlds report round trip retains the exact schedule phase and scope', () => {
  const playIn = '2024 Season World Championship/Play-In'
  const report = query(tournamentTabAddress('postmortem', 'schedule', new URLSearchParams('scope=season:2024'), {
    schedule: { address: playIn, edition: 'worlds:2024' },
  }))
  assert.equal(report.get('edition'), 'worlds:2024')
  assert.equal(report.get('scheduleEvent'), playIn)
  report.set('event', 'worlds:2024')
  report.set('team', 'team:example')
  const schedule = query(tournamentTabAddress('schedule', 'postmortem', report, {}))
  assert.equal(schedule.get('event'), playIn)
  assert.equal(schedule.get('scope'), 'season:2024')
  assert.equal(schedule.has('team'), false)
})

test('an implicit non-Worlds competition survives a report fallback and return', () => {
  const report = query(tournamentTabAddress('postmortem', 'bracket', new URLSearchParams('scope=all'), {
    schedule: { address: 'regional-final' },
  }))
  assert.equal(report.get('scheduleEvent'), 'regional-final')
  assert.equal(report.has('edition'), false)
  const bracket = query(tournamentTabAddress('bracket', 'postmortem', report, { reportEdition: 'worlds:2025' }))
  assert.equal(bracket.get('event'), 'regional-final')
  assert.equal(bracket.has('view'), false)
  assert.equal(bracket.get('scope'), 'all')
})

test('direct report links carry an edition to schedule resolution without inventing a provider event', () => {
  const schedule = query(tournamentTabAddress('schedule', 'postmortem', new URLSearchParams('event=worlds:2024&view=postmortem'), {}))
  assert.equal(schedule.get('edition'), 'worlds:2024')
  assert.equal(schedule.has('event'), false)
})

test('Matches owns upcoming fixtures and keeps the selected split', () => {
  const address = tournamentTabAddress('schedule', 'postmortem', new URLSearchParams('event=lck:2025:spring'), {})
  assert.match(address, /^\/pro\/matches\?/)
  assert.equal(query(address).get('edition'), 'lck:2025:spring')
  assert.equal(query(address).get('view'), 'schedule')
})

test('checkpoint navigation keeps the board period separate from bracket and comparison filters', () => {
  const scope = 'season:2026:checkpoint:split-2'
  const bracket = new URLSearchParams({ scope, event: 'worlds:2026', scenario: 'game-1' })
  const checkpoints = query(tournamentTabAddress('checkpoints', 'bracket', bracket, {}))
  assert.deepEqual(Object.fromEntries(checkpoints), { view: 'checkpoints', scope })
  checkpoints.set('compareScope', 'season:2025')
  assert.deepEqual(query(tournamentTabAddress('checkpoints', 'checkpoints', checkpoints, {})), checkpoints)
  assert.deepEqual(Object.fromEntries(query(tournamentTabAddress('bracket', 'checkpoints', checkpoints, {}))), { scope })
})
