import test from 'node:test'
import assert from 'node:assert/strict'
import { championOrder, strengthStatus, winChange, winChanceGap } from '../src/browser/game-state/strength.ts'

const fixture = [
  { championName: 'X', matches: 50, curve: [{ minute: 1, p: 100 }, { minute: 2, p: 100 }], reliability: { validated: false, status: 'uncertain-shape' } },
  { championName: 'A', matches: 20, curve: [{ minute: 1, p: 30 }, { minute: 2, p: 40 }], reliability: { validated: false, status: 'uncertain-shape' } },
  { championName: 'B', matches: 40, curve: [{ minute: 1, p: 1 }, { minute: 2, p: 2 }], reliability: { validated: true, status: 'repeatable-shape' } },
  { championName: 'C', matches: 30, curve: [{ minute: 1, p: 2 }, { minute: 2, p: 1 }], reliability: { validated: true, status: 'repeatable-shape' } },
]

test('minute order ranks only validated Strength curves and preserves Win chance sorting', () => {
  const names = (win: boolean, minute: number, order = 'minute') =>
    fixture.toSorted(championOrder(win, order, minute)).map(row => row.championName).join('')
  assert.equal(names(false, 1), 'CBAX')
  assert.equal(names(false, 2), 'BCAX')
  assert.equal(names(true, 1), 'XACB')
  assert.equal(names(false, 1, 'games'), 'XBCA')
  assert.equal(names(false, 1, 'name'), 'ABCX')
  assert.deepEqual(fixture.map(strengthStatus), ['Shape uncertain', 'Shape uncertain', null, null])
  assert.equal(strengthStatus({}), 'Unvalidated')
})

test('Win chance gap uses percentage points and requires both observations', () => {
  assert.equal(winChanceGap(.625, .5), 12.5)
  assert.equal(winChanceGap(.5, .625), -12.5)
  assert.equal(winChanceGap(.5, .5), 0)
  assert.equal(winChanceGap(undefined, .5), null)
  assert.equal(winChanceGap(.5), null)
})

test('Win chance change uses each curve’s own 15-minute observation and requires that observation', () => {
  const point = (minute: number, p: number) => ({ minute, p, low: p, high: p, running: 10 })
  const values = [point(1, .25), point(15, .5), point(30, .625)]
  assert.deepEqual(winChange(values).map(row => row.p), [-.25, 0, .125])
  assert.deepEqual(winChange([values[0], values[2]]), [])
  assert.equal(values[0].p, .25)
})

test('sparse win curves rank the selected minute first and missing observations last', () => {
  const rows = [
    { championName: 'Annie', matches: 50, curve: [{ minute: 15, p: .4 }] },
    { championName: 'Zed', matches: 50, curve: [{ minute: 15, p: .7 }] },
    { championName: 'Ahri', matches: 50, curve: [{ minute: 16, p: .9 }] },
  ]
  assert.deepEqual(rows.toSorted(championOrder(true, 'minute', 15)).map(row => row.championName), ['Zed', 'Annie', 'Ahri'])
})
