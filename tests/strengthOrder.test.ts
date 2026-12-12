import test from 'node:test'
import assert from 'node:assert/strict'
import { championOrder, strengthStatus } from '../src/browser/game-state/strength.ts'

const fixture = [
  { championName: 'X', matches: 50, curve: [{ p: 100 }, { p: 100 }], reliability: { validated: false, status: 'uncertain-shape' } },
  { championName: 'A', matches: 20, curve: [{ p: 30 }, { p: 40 }], reliability: { validated: false, status: 'uncertain-shape' } },
  { championName: 'B', matches: 40, curve: [{ p: 1 }, { p: 2 }], reliability: { validated: true, status: 'repeatable-shape' } },
  { championName: 'C', matches: 30, curve: [{ p: 2 }, { p: 1 }], reliability: { validated: true, status: 'repeatable-shape' } },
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
