import assert from 'node:assert/strict'
import test from 'node:test'
import { publishedRatingScale } from '../src/domains/rankings/internal/policy/modelConfig.ts'
import { isNearTie, nearTieGroups, nearTiePositions } from '../src/domains/rankings/internal/queries/nearTies.ts'
import type { RankingSummaryStanding } from '../src/domains/rankings/internal/projections/snapshot.ts'

const model = { version: 'model-v1', configHash: 'hash-v1', ratingScale: publishedRatingScale }

test('a gap inside the uncertainty is a near tie and a large gap is not', () => {
  assert.equal(isNearTie(standing('HLE', 2304), standing('BLG', 2275), model), true)
  assert.equal(isNearTie(standing('BLG', 2275), standing('GEN', 2138), model), false)
})

test('near-tie groups hold teams within reach of the group leader, not a chain of small gaps', () => {
  const rows = [standing('A', 2300), standing('B', 2290), standing('C', 2150), standing('D', 2140), standing('E', 2130), standing('F', 1900)]
  const groups = nearTieGroups(rows, model)
  assert.deepEqual(groups.map((group) => group.map((row) => row.code)), [['A', 'B'], ['C', 'D', 'E'], ['F']])

  // Every neighbour gap is 30 points, but the ends are 120 apart.
  const ladder = [standing('P', 2120), standing('Q', 2090), standing('R', 2060), standing('S', 2030), standing('T', 2000)]
  assert.deepEqual(nearTieGroups(ladder, model).map((group) => group.map((row) => row.code)), [['P', 'Q'], ['R', 'S'], ['T']])

  const positions = nearTiePositions(groups, (row) => row.code)
  assert.deepEqual(Object.fromEntries(positions), { A: 'start', B: 'end', C: 'start', D: 'middle', E: 'end' })
})

function standing(team: string, rating: number): RankingSummaryStanding {
  return { team, code: team, rating, uncertainty: 65 } as RankingSummaryStanding
}
