import assert from 'node:assert/strict'
import test from 'node:test'
import { isUnresolvedSeries, seriesChances, seriesFormat, seriesWinner, type SeriesRatingChange } from '../src/views/matches/seriesOutcome'

const score = (bestOf: number, seriesWinsA: number, seriesWinsB: number) => ({ bestOf, seriesWinsA, seriesWinsB })

test('only a level score in an odd best-of reads as incomplete', () => {
  for (const match of [score(5, 2, 2), score(3, 1, 1), score(1, 1, 1)]) {
    assert.equal(seriesWinner(match), undefined)
    assert.equal(isUnresolvedSeries(match), true)
  }
  assert.equal(seriesWinner(score(2, 1, 1)), undefined)
  assert.equal(isUnresolvedSeries(score(2, 1, 1)), false)
})

test('a lead wins, also when the stored format is longer than the games played', () => {
  assert.equal(seriesWinner(score(1, 1, 0)), 'A')
  assert.equal(seriesWinner(score(3, 0, 2)), 'B')
  assert.equal(seriesWinner(score(5, 3, 2)), 'A')
  assert.equal(seriesWinner(score(5, 0, 1)), 'B')
  for (const match of [score(1, 1, 0), score(3, 0, 2), score(5, 3, 2), score(5, 0, 1)]) assert.equal(isUnresolvedSeries(match), false)
})

test('the format shows only when the score fits it', () => {
  assert.equal(seriesFormat(5, 3, 2), 'Bo5')
  assert.equal(seriesFormat(2, 1, 1), 'Bo2')
  assert.equal(seriesFormat(1, 0, 1), 'Bo1')
  assert.equal(seriesFormat(5, 1, 0), undefined)
  assert.equal(seriesFormat(5, 2, 2), undefined)
  assert.equal(seriesFormat(1, 1, 1), undefined)
})

test('the two chances of a series add up to 100', () => {
  const change = (chance: number, chanceSide: 'A' | 'B', upset: boolean): SeriesRatingChange => ({ kind: 'applied', teamA: 1, teamB: -1, chance, chanceSide, upset })
  assert.deepEqual(seriesChances(change(0.125, 'B', true)), { A: '87%', B: '13%' })
  assert.deepEqual(seriesChances(change(0.349, 'B', true)), { A: '65.1%', B: '34.9%' })
  assert.deepEqual(seriesChances(change(0.62, 'A', false)), { A: '62%', B: '38%' })
  for (let chance = 0; chance <= 1000; chance++) for (const side of ['A', 'B'] as const) {
    const both = seriesChances(change(chance / 1000, side, chance < 350))!
    assert.equal(Math.round((parseFloat(both.A) + parseFloat(both.B)) * 10), 1000)
  }
  assert.equal(seriesChances({ kind: 'missing' }), undefined)
})
