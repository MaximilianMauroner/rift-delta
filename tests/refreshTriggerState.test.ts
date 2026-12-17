import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acknowledgeMatches,
  applyScheduleProbe,
  assertRefreshCadence,
  completionEvidence,
  duePendingMatchIds,
  emptyTriggerState,
  expireStalePending,
  PENDING_EXPIRY_MS,
  recordPendingAttempt,
  refreshTriggerCause,
  retryDelayMs,
  shouldFetchScoredProviders,
} from '../scripts/refresh-trigger-state.mjs'

const completed = {
  matchId: 'match-1',
  state: 'completed',
  startTime: '2026-07-11T12:00:00Z',
  teams: [
    { id: 'a', outcome: 'win', gameWins: 2 },
    { id: 'b', outcome: 'loss', gameWins: 1 },
  ],
}

test('completion requires stable identity, two teams, terminal state, and final result', () => {
  assert.equal(completionEvidence(completed).complete, true)
  assert.deepEqual(completionEvidence({ ...completed, state: 'inProgress' }).reasons, ['non-terminal-state'])
  assert.deepEqual(completionEvidence({ ...completed, teams: completed.teams.map(({ id }) => ({ id })) }).reasons, ['missing-final-result'])
})

test('completion accepts a completed best-of-two tie with a final score', () => {
  assert.equal(completionEvidence({
    matchId: 'bo2-tie',
    state: 'completed',
    teams: [
      { id: 'blue', gameWins: 1 },
      { id: 'red', gameWins: 1 },
    ],
  }).complete, true)
})

test('schedule probes queue completions once and preserve watermark on incomplete coverage', () => {
  const first = applyScheduleProbe(emptyTriggerState('shadow'), {
    mode: 'shadow',
    checkedAt: '2026-07-11T13:00:00Z',
    coverageStart: '2026-07-11T00:00:00Z',
    coverageEnd: '2026-07-11T13:00:00Z',
    coverageComplete: true,
    events: [completed],
  })
  const second = applyScheduleProbe(first, {
    checkedAt: '2026-07-11T14:00:00Z',
    coverageStart: '2026-07-11T12:30:00Z',
    coverageEnd: '2026-07-11T14:00:00Z',
    coverageComplete: false,
    events: [completed],
  })

  assert.deepEqual(Object.keys(second.pending), ['match-1'])
  assert.equal(second.metrics.completedDetectedCount, 1)
  assert.equal(second.observationWatermark, '2026-07-11T13:00:00.000Z')
})

test('shadow and gated fetches occur only for due pending work, audits, or manual recovery', () => {
  const shadow = applyScheduleProbe(emptyTriggerState('shadow'), {
    checkedAt: '2026-07-11T13:00:00Z',
    coverageComplete: true,
    events: [completed],
  })
  assert.equal(shouldFetchScoredProviders(shadow, { now: '2026-07-11T13:00:00Z' }), true)
  assert.equal(shouldFetchScoredProviders(emptyTriggerState('shadow')), false)
  assert.equal(shouldFetchScoredProviders({ ...shadow, mode: 'gated' }, { now: '2026-07-11T13:00:00Z' }), true)
  assert.equal(shouldFetchScoredProviders(emptyTriggerState('gated'), { correctionAuditDue: true }), true)
  assert.equal(shouldFetchScoredProviders(emptyTriggerState('gated'), { manual: true }), true)
})

test('provider lag backs off and exact reconciliation alone acknowledges work', () => {
  const queued = applyScheduleProbe(emptyTriggerState('gated'), {
    checkedAt: '2026-07-11T13:00:00Z',
    coverageComplete: true,
    events: [completed],
  })
  const attempted = recordPendingAttempt(queued, ['match-1'], { attemptedAt: '2026-07-11T13:00:00Z' })
  assert.equal(retryDelayMs(1), 15 * 60_000)
  assert.deepEqual(duePendingMatchIds(attempted, '2026-07-11T13:14:59Z'), [])
  assert.deepEqual(duePendingMatchIds(attempted, '2026-07-11T13:15:00Z'), ['match-1'])
  assert.ok(acknowledgeMatches(attempted, [{ matchId: 'match-1', status: 'ambiguous' }]).pending['match-1'])
  const acknowledged = acknowledgeMatches(attempted, [{
    matchId: 'match-1',
    status: 'exact',
    canonicalSeriesId: 'series-1',
    scoredGameIds: ['game-1', 'game-2', 'game-3'],
  }])
  assert.equal(acknowledged.pending['match-1'], undefined)
  assert.equal(acknowledged.acknowledged['match-1'].canonicalSeriesId, 'series-1')
})

test('five-minute cadence requires immutable stored rollout gate authority', async () => {
  await assert.rejects(assertRefreshCadence({ intervalMinutes: 5, mode: 'gated' }), /immutable storage resolution|outer authority/)
  assert.equal(await assertRefreshCadence({ intervalMinutes: 360, mode: 'shadow' }), true)
})

test('refresh cause precedence is manual, overdue audit, retry, pending, unchanged', () => {
  const queued = applyScheduleProbe(emptyTriggerState('gated'), {
    checkedAt: '2026-07-11T13:00:00Z', coverageComplete: true, events: [completed],
  })
  const retried = recordPendingAttempt(queued, ['match-1'], { attemptedAt: '2026-07-11T12:45:00Z' })
  assert.equal(refreshTriggerCause(retried, { manual: true, correctionAuditDue: true, now: '2026-07-11T13:00:00Z' }), 'manual-force')
  assert.equal(refreshTriggerCause(retried, { correctionAuditDue: true, now: '2026-07-11T13:00:00Z' }), 'daily-audit')
  assert.equal(refreshTriggerCause(retried, { now: '2026-07-11T13:00:00Z' }), 'retry')
  assert.equal(refreshTriggerCause(queued, { now: '2026-07-11T13:00:00Z' }), 'pending-match')
  assert.equal(refreshTriggerCause(emptyTriggerState('gated')), 'unchanged-scheduled-probe')
})

test('pending matches unreconciled past the expiry window stop forcing refreshes and are not re-queued', () => {
  const queued = applyScheduleProbe(emptyTriggerState('gated'), {
    checkedAt: '2026-07-11T13:00:00Z',
    coverageComplete: true,
    events: [completed, { ...completed, matchId: 'match-2' }],
  })
  const fresh = applyScheduleProbe(queued, {
    checkedAt: '2026-07-17T13:00:00Z',
    coverageComplete: true,
    events: [{ ...completed, matchId: 'match-3' }],
  })
  const now = '2026-07-18T13:00:00Z'
  const before = expireStalePending(fresh, { now: '2026-07-18T12:59:59Z' })
  assert.deepEqual(before.expiredIds, [])
  assert.deepEqual(Object.keys(before.state.pending).sort(), ['match-1', 'match-2', 'match-3'])

  const { state, expiredIds } = expireStalePending(fresh, { now })
  assert.equal(PENDING_EXPIRY_MS, 7 * 24 * 60 * 60_000)
  assert.deepEqual(expiredIds, ['match-1', 'match-2'])
  assert.deepEqual(Object.keys(state.pending), ['match-3'])
  assert.equal(state.expired['match-1'].reason, 'unreconciled-after-max-age')
  assert.equal(state.expired['match-1'].detectedAt, '2026-07-11T13:00:00.000Z')
  assert.deepEqual(duePendingMatchIds(state, now), ['match-3'])

  // A later probe that still sees the old completions must not queue them again.
  const reprobed = applyScheduleProbe(state, { checkedAt: now, coverageComplete: true, events: [completed] })
  assert.equal(reprobed.pending['match-1'], undefined)
  assert.equal(reprobed.lastProbe?.detected, 0)

  const drained = expireStalePending(reprobed, { now: '2026-07-25T13:00:00Z' }).state
  assert.equal(shouldFetchScoredProviders(drained, { now: '2026-07-25T13:00:00Z' }), false)
  assert.equal(refreshTriggerCause(drained, { now: '2026-07-25T13:00:00Z' }), 'unchanged-scheduled-probe')
})

test('pending entries without a valid detection time are never expired', () => {
  const state = { ...emptyTriggerState('gated'), pending: { odd: { attempts: 3, nextAttemptAt: '2026-07-11T00:00:00Z' } } }
  assert.deepEqual(expireStalePending(state, { now: '2030-01-01T00:00:00Z' }).expiredIds, [])
})
