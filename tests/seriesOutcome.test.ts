import assert from 'node:assert/strict'
import test from 'node:test'
import { isUnresolvedSeries, seriesWinner } from '../src/views/matches/seriesOutcome'

const score = (bestOf: number, seriesWinsA: number, seriesWinsB: number) => ({ bestOf, seriesWinsA, seriesWinsB })

test('a lead below the needed majority has no winner and reads as incomplete', () => {
  for (const match of [score(5, 1, 0), score(5, 2, 2), score(3, 0, 1), score(2, 1, 0), score(1, 1, 1)]) {
    assert.equal(seriesWinner(match), undefined)
    assert.equal(isUnresolvedSeries(match), true)
  }
})

test('finished series keep their winner, and an even best-of can end level', () => {
  assert.equal(seriesWinner(score(1, 1, 0)), 'A')
  assert.equal(seriesWinner(score(3, 0, 2)), 'B')
  assert.equal(seriesWinner(score(5, 3, 2)), 'A')
  assert.equal(seriesWinner(score(2, 1, 1)), undefined)
  for (const match of [score(1, 1, 0), score(3, 0, 2), score(5, 3, 2), score(2, 1, 1)]) assert.equal(isUnresolvedSeries(match), false)
})
