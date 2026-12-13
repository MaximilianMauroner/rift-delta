import assert from 'node:assert/strict'
import test from 'node:test'
import { parseInventory, selectWindow } from '../src/browser/champions/windows.ts'
import { championTiers, sortTierRows } from '../src/views/champions/ranking.ts'
import type { PublishedTierRow } from '../src/domains/champions/published.ts'

const asOf = '2026-12-12T10:12:09Z'
const base = {
  platform: 'EUW1', kind: '7d', patch: null, asOf, patches: ['16.23'],
  firstStart: '2026-12-05T11:00:00Z', lastStart: '2026-12-09T12:00:00Z', eligibleGames: 2000, heldOutGames: 500,
  available: true, reason: null, indexUrl: '/data/champions/EUW1/7d/index.json',
}
const inventory = { asOf, minGames: 1000, sets: [base,
  { ...base, kind: 'patch', patch: '16.23', indexUrl: '/data/champions/EUW1/16.23/index.json' },
  { ...base, kind: 'patch', patch: '16.24', patches: [], eligibleGames: 0, firstStart: null, lastStart: null,
    indexUrl: null, available: false, reason: 'Too few games' },
] }

test('champions keep withheld periods visible without selecting them by default', () => {
  const sets = parseInventory(inventory)
  assert.equal(selectWindow(sets, null, null).value, '16.23')
  assert.equal(selectWindow(sets, 'EUW', '7d').selected?.lastStart, base.lastStart)
  assert.equal(selectWindow(sets, 'EUW', '16.24').selected?.available, false)
  assert.equal(selectWindow(sets, 'NA', '7d').selected, undefined)
  assert.equal(selectWindow(sets, 'EUW', '30d').selected, undefined)
})

test('inventory rejects an unrelated URL, a future game and insufficient coverage', () => {
  for (const patch of [{ indexUrl: '/other.json' }, { lastStart: '2026-12-15T12:00:00Z' }, { eligibleGames: 1 }]) {
    assert.throws(() => parseInventory({ ...inventory, sets: [{ ...base, ...patch }] }))
  }
})

test('periods include the first instant, exclude the cutoff and keep patch data separate', () => {
  const firstStart = '2026-12-05T10:12:09Z'
  const lastStart = '2026-12-12T10:12:08.999Z'
  const valid = { ...base, firstStart, lastStart, patches: ['16.22', '16.23'] }
  assert.equal(parseInventory({ ...inventory, sets: [valid] })[0].firstStart, firstStart)
  for (const invalid of [
    { ...valid, firstStart: '2026-12-05T10:12:08.999Z' },
    { ...valid, lastStart: asOf },
    { ...valid, patches: [] },
    { ...inventory.sets[1], patches: ['16.22'] },
    { ...inventory.sets[1], patches: valid.patches },
  ]) {
    assert.throws(() => parseInventory({ ...inventory, sets: [invalid] }))
  }
})

test('lower bounds put supported samples first and ban rates keep missing observations last', () => {
  const rows = [
    { championId: 1, supported: true, wilson95: [.4, .6], banRate: .05 },
    { championId: 2, supported: true, wilson95: [.5, .6], banRate: .1 },
    { championId: 3, supported: false, wilson95: [.6, 1], banRate: null },
  ] as PublishedTierRow[]
  assert.deepEqual(sortTierRows(rows, 'lowerCi', 'desc', String, true).map(r => r.championId), [2, 1, 3])
  assert.deepEqual(sortTierRows(rows, 'banRate', 'asc', String, false).map(r => r.championId), [1, 2, 3])
  assert.deepEqual(sortTierRows(rows, 'banRate', 'desc', String, false).map(r => r.championId), [2, 1, 3])
})

test('tiers compare the full role by lower bound and leave thin or missing samples unrated', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    championId: i, role: 'TOP' as const, supported: true, wilson95: [.55 - i / 100, .65] as [number, number],
  }))
  const tiers = championTiers([
    ...rows.toReversed(),
    { ...rows[0], championId: 20, supported: false },
    { ...rows[0], championId: 21, wilson95: null },
    { ...rows[0], championId: 22, role: 'MIDDLE' },
  ], 'TOP')
  assert.equal(tiers.size, rows.length)
  assert.deepEqual(rows.map(row => tiers.get(row.championId)), [
    'S+', 'S', 'S', 'A', 'A', 'A', 'A', 'B', 'B', 'B', 'B', 'B', 'B', 'C', 'C', 'C', 'C', 'D', 'D', 'D',
  ])
})

test('tied lower bounds share the midpoint tier even across a cutoff', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    championId: i, role: 'TOP' as const, supported: true, wilson95: [i < 3 ? .55 : .45, .6] as [number, number],
  }))
  const tiers = championTiers(rows, 'TOP')
  assert.deepEqual([tiers.get(0), tiers.get(1), tiers.get(2)], ['S', 'S', 'S'])
  assert.equal(championTiers(rows.slice(0, 3), 'TOP').get(0), 'B')
  assert.equal(championTiers(rows, 'JUNGLE').size, 0)
})
