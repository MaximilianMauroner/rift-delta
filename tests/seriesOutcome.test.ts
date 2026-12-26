import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PublicMatchHistoryEntry } from '../src/domains/rankings/types'
import { SeriesList } from '../src/views/matches/SeriesLedger'
import { isUnresolvedSeries, seriesChances, seriesFormat, seriesWinner, type SeriesRatingChange } from '../src/views/matches/seriesOutcome'

const score = (bestOf: number, seriesWinsA: number, seriesWinsB: number) => ({ bestOf, seriesWinsA, seriesWinsB })

test('a score that does not settle its format has no winner and reads as incomplete', () => {
  for (const match of [score(5, 2, 2), score(3, 1, 1), score(1, 1, 1), score(5, 1, 0), score(5, 0, 2), score(3, 0, 1), score(2, 1, 0), score(4, 1, 1)]) {
    assert.equal(seriesWinner(match), undefined)
    assert.equal(isUnresolvedSeries(match), true)
  }
  assert.equal(seriesWinner(score(2, 1, 1)), undefined)
  assert.equal(isUnresolvedSeries(score(2, 1, 1)), false)
})

test('the majority of the format wins', () => {
  assert.equal(seriesWinner(score(1, 1, 0)), 'A')
  assert.equal(seriesWinner(score(3, 0, 2)), 'B')
  assert.equal(seriesWinner(score(5, 3, 2)), 'A')
  for (const match of [score(1, 1, 0), score(3, 0, 2), score(5, 3, 2), score(2, 0, 2)]) assert.equal(isUnresolvedSeries(match), false)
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

test('Matches shows a running series without a winner and says why no Power change is there', () => {
  const row = (seriesWinsA: number, impact: object) => {
    const summary = { id: 'g', date: '2026-01-02', event: 'LEC 2026', league: 'LEC', patch: '16.1', gameNumber: 1, bestOf: 5, seriesWinsA, seriesWinsB: 0, winnerId: 'a',
      teamA: { id: 'a', name: 'Euro 01', code: 'E1' }, teamB: { id: 'b', name: 'Euro 02', code: 'E2' }, impact } as unknown as PublicMatchHistoryEntry
    return renderToStaticMarkup(createElement(SeriesList, { series: [{ id: 's', games: [summary], summary }], expanded: new Set<string>(), onToggle() {}, publication: '' }))
  }
  const running = row(1, { unit: 'held' })
  assert.doesNotMatch(running, /\(won\)|data-result="won"|Upset/)
  assert.match(running, /Result incomplete/)
  assert.equal(running.match(/>Power held until the series ends<\/span>/g)?.length, 3, 'on the row and for each team')
  const decided = row(3, { unit: 'series' })
  assert.match(decided, /\(won\)/)
  assert.doesNotMatch(decided, /Result incomplete|Power held|No Power change/)
  assert.equal(decided.match(/Power change not available/g)?.length, 2)
})
