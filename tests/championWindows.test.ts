import assert from 'node:assert/strict'
import test from 'node:test'
import { loadChampionDetail } from '../src/browser/champions/championData.ts'
import { loadWindow, selectWindow } from '../src/browser/champions/windows.ts'
import { parseInventory } from '../src/domains/champions/inventory.ts'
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

test('regions need a published window before they contribute to All regions', () => {
  const br = { ...base, platform: 'BR1', indexUrl: '/data/champions/BR1/7d/index.json' }
  const unseen = { ...inventory.sets[2], platform: 'EUN1' }
  const sets = parseInventory({ ...inventory, sets: [unseen, base, br] })
  assert.deepEqual(selectWindow(sets, null, null).regions, ['ALL', 'EUW', 'BR'])
  assert.equal(selectWindow(sets, 'BR', '7d').selected?.indexUrl, br.indexUrl)
  assert.equal(selectWindow(sets, 'ALL', '7d').selected?.eligibleGames, 4000)
})

test('inventory rejects an unrelated URL, a future game and insufficient coverage', () => {
  for (const patch of [{ indexUrl: '/other.json' }, { lastStart: '2026-12-15T12:00:00Z' }, { eligibleGames: 1 }]) {
    assert.throws(() => parseInventory({ ...inventory, sets: [{ ...base, ...patch }] }))
  }
})

test('inventory accepts either nightly copy but not another region or folder in it', () => {
  for (const root of ['a/', 'b/']) {
    const indexUrl = `/data/champions/${root}EUW1/7d/index.json`
    assert.equal(parseInventory({ ...inventory, sets: [{ ...base, indexUrl }] })[0].indexUrl, indexUrl)
  }
  for (const indexUrl of ['/data/champions/c/EUW1/7d/index.json', '/data/champions/a/KR/7d/index.json', '/data/champions/a/../EUW1/7d/index.json']) {
    assert.throws(() => parseInventory({ ...inventory, sets: [{ ...base, indexUrl }] }))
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

const windows = ['7d', '14d', '30d', '16.23', '16.24']
const regionalSets = parseInventory({
  ...inventory,
  sets: ['EUW1', 'KR'].flatMap(platform => windows.map(value => {
    const patch = value.endsWith('d') ? null : value
    return {
      ...base, platform, kind: patch ? 'patch' : value, patch,
      patches: patch ? [patch] : platform === 'KR' ? ['16.23', '16.24'] : ['16.23'],
      eligibleGames: platform === 'KR' ? 3000 : 2000, heldOutGames: platform === 'KR' ? 100 : 500,
      indexUrl: '/data/champions/' + platform + '/' + value + '/index.json',
    }
  })),
})

test('all regions and EUW support each published day window and patch independently', () => {
  for (const value of windows) {
    const euw = selectWindow(regionalSets, 'EUW', value)
    const all = selectWindow(regionalSets, 'ALL', value)
    assert.equal(euw.selected?.indexUrl, '/data/champions/EUW1/' + value + '/index.json')
    assert.deepEqual(all.regions, ['ALL', 'EUW', 'KR'])
    assert.equal(all.selected?.platform, 'ALL')
    assert.equal(all.selected?.eligibleGames, 5000)
    assert.deepEqual(all.selected?.sources?.map(set => set.indexUrl), [
      '/data/champions/KR/' + value + '/index.json', euw.selected?.indexUrl,
    ])
  }
  assert.equal(selectWindow(regionalSets, 'ALL', null).value, '16.24')
  const partial = [...parseInventory(inventory), ...regionalSets.filter(set => set.platform === 'KR')]
  assert.equal(selectWindow(partial, 'ALL', '16.24').selected?.eligibleGames, 3000)
  assert.equal(selectWindow(parseInventory(inventory), 'ALL', '16.24').selected?.available, false)
  assert.throws(() => parseInventory({ ...inventory, sets: [base, base] }))
})

function regionalIndex(platform: string) {
  const kr = platform === 'KR'
  const scope = { platform, patch: kr ? '16.23, 16.24' : '16.23' }
  const row = {
    role: 'TOP', championId: 98, distinctGames: kr ? 60 : 40, wins: kr ? 35 : 20,
    supported: false, adjustedWinRate: .8, pickRate: .02, pickShare: .01, banRate: kr ? .04 : .06, presence: .08,
    ...(kr && { roleAppearances: 6000, pickCount: 60, banCount: 80 }),
  }
  return {
    version: 6, detailBaseUrl: '/data/champions/' + platform + '/30d/champions',
    meta: {
      scope, coverage: { distinctGames: kr ? 3000 : 2000, gamesWithBans: kr ? 2000 : 1000 },
      source: {}, methods: {}, thresholds: { minRoleGames: 100 }, poolCoverage: {},
    },
    champions: { [kr ? 2 : 1]: { id: kr ? 2 : 1 } },
    roles: [{ role: 'TOP', totalAppearances: kr ? 6000 : 4000 }],
    tierRows: kr ? [row] : [row, { ...row, role: 'JUNGLE', pickShare: 1 }],
    rankTiers: { Challenger: [row] },
  }
}

test('ALL merges validated indexes in parallel and recomputes role rates from counts', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url)
    return Response.json(regionalIndex(url.split('/')[3]))
  })
  const signal = new AbortController().signal
  const load = (sets: typeof regionalSets) => loadWindow(selectWindow(sets, 'ALL', '30d').selected!, signal)
  const pending = load(regionalSets)
  assert.equal(requests.length, 2)
  const index = await pending
  assert.ok(index && 'regionalIndexes' in index)
  assert.deepEqual(await load(regionalSets.toReversed()), index)
  assert.equal(index.meta.scope.platform, 'ALL')
  assert.equal(index.meta.scope.patch, '16.23, 16.24')
  assert.deepEqual(index.meta.patches, ['16.23', '16.24'])
  assert.equal(index.meta.coverage.distinctGames, 5000)
  assert.equal(index.meta.coverage.gamesWithBans, 3000)
  assert.equal(index.meta.heldOutGames, 600)
  assert.deepEqual(Object.keys(index.champions), ['1', '2'])
  assert.equal(index.tierRows.length, 2)
  const top = index.tierRows.find(row => row.role === 'TOP')!
  assert.equal(top.distinctGames, 100)
  assert.equal(top.wins, 55)
  assert.equal(top.winRate, .55)
  assert.ok(top.wilson95 && Math.abs(top.wilson95[0] - .45244603) < 1e-7 && Math.abs(top.wilson95[1] - .64385462) < 1e-7)
  assert.equal(top.lowerCi, top.wilson95[0])
  assert.ok(!('adjustedWinRate' in top))
  assert.equal(top.supported, true)
  assert.equal(top.pickCount, 100)
  assert.equal(top.roleAppearances, 10000)
  assert.equal(top.pickShare, .01)
  assert.equal(top.banCount, 140)
  assert.equal(top.banRate, 140 / 3000)
  assert.equal(index.roles[0].totalAppearances, 10000)
  assert.equal(index.roles[0].supportedChampions, 1)
  assert.equal(index.roles[1].supportedChampions, 0)
  assert.equal(index.rankTiers.Challenger[0].wins, 55)
})

test('ALL loads detail from the largest eligible region with that role and skips missing shards', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const platform = url.split('/')[3]
    const index = regionalIndex(platform)
    if (url.endsWith('index.json')) return Response.json(index)
    requests.push(url)
    if (platform === 'KR' && requests.length > 1) return new Response(null, { status: 404 })
    return Response.json({ version: 6, championId: 98, scope: index.meta.scope, roles: [] })
  })
  const signal = new AbortController().signal
  const load = () => loadWindow(selectWindow(regionalSets, 'ALL', '30d').selected!, signal)
  const index = await load()
  assert.ok(index)
  assert.equal((await loadChampionDetail(index, 98, signal, 'TOP')).scope.platform, 'KR')
  assert.equal((await loadChampionDetail(index, 98, signal, 'JUNGLE')).scope.platform, 'EUW1')
  assert.equal((await loadChampionDetail((await load())!, 98, signal, 'TOP')).scope.platform, 'EUW1')
  assert.deepEqual(requests.map(url => url.split('/')[3]), ['KR', 'EUW1', 'KR', 'EUW1'])
})
