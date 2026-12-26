import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evidenceLabel, planBuild, setupChoices } from '../src/views/champions/builds'
import { adjustment, mergeRunePages, popular, type Catalog, type Entry, type Setup } from '../src/views/champions/setup'

const row: Entry = { games: 46, wins: 29, display: true, adjustedPp: 13, interval95Pp: [2, 24], confidence: 'supported' }

test('a descriptive choice never borrows a raw win rate for an adjusted result', () => {
  for (const confidence of ['pending', 'reference-failed', 'insufficient-games', 'descriptive'] as const) {
    assert.equal(adjustment({ ...row, confidence }), null)
  }
  assert.equal(adjustment({ ...row, display: false }), null)
  assert.equal(adjustment({ ...row, games: 19 }), null)
  assert.equal(adjustment({ ...row, forecastGames: 19 }), null)
  assert.equal(adjustment({ ...row, interval95Pp: null }), null)
  assert.equal(adjustment({ ...row, interval95Pp: [NaN, 30] }), null)
  assert.equal(adjustment({ ...row, adjustedPp: null }), null)
})

test('only clear and stable adjustments get direction, most played always uses games', () => {
  assert.equal(adjustment(row)?.tone, 'up')
  assert.equal(adjustment({ ...row, confidence: 'unstable' })?.tone, 'uncertain')
  assert.equal(adjustment({ ...row, confidence: 'unclear' })?.tone, 'uncertain')
  assert.equal(adjustment({ ...row, interval95Pp: [0, 24] })?.tone, 'uncertain')
  const common = { ...row, games: 90, adjustedPp: -2, interval95Pp: [-4, -1] as [number, number] }
  assert.equal(adjustment(common)?.tone, 'down')
  assert.equal(popular([row, common])[0], common)
})

test('a rune page counts once whatever the order of its secondary runes', () => {
  const page = (games: number, wins: number, ...perks: number[]) => ({ ...row, primary: 1, secondary: 2, perks, games, wins })
  const source = [page(100, 60, 1, 2, 3, 4, 5, 6), page(80, 40, 7, 2, 3, 4, 5, 6), page(40, 10, 7, 2, 3, 4, 6, 5), page(9, 4, 2, 1, 3, 4, 5, 6)]
  const pages = mergeRunePages(source)
  const [top] = popular(pages)
  // The primary runes have fixed places, so only the last two may trade.
  assert.deepEqual(pages.map(({ games, wins }) => [games, wins]).sort(), [[100, 60], [120, 50], [9, 4]].sort())
  assert.deepEqual(top.perks, [7, 2, 3, 4, 5, 6])
  assert.equal(adjustment(top), null)
  assert.equal(pages.find(entry => entry.games === 100), source[0])
  const failed = mergeRunePages(source.slice(1, 3).map(entry => ({ ...entry, confidence: 'reference-failed' as const })))
  assert.equal(failed[0].confidence, 'reference-failed')

  const names = Object.fromEntries('ABCDEFG'.split('').map((name, i) => [i + 1, { name }]))
  const decision = { table: 'pages', slot: null, mostPlayed: '1-2-3-4-5-6', recommendation: {
    option: '7-2-3-4-6-5', games: 40, referenceOption: '1-2-3-4-5-6', referenceGames: 100, differencePp: 5, interval95Pp: [1, 9] } }
  const data = { decisions: [decision], runes: { pages, shards: [] }, spells: [], builds: [], items: { completed: [], starterSets: [], boots: [] } }
  const published = setupChoices({ data: data as unknown as Setup, catalog: { perks: names } as Catalog })
  assert.deepEqual(published.picks, [], 'an estimate for one order is not shown for the joined page')
  const reversed = 'G + B + C + D + F + E'
  const plan = (pins: { runes?: string }) => planBuild({ published, pins, fallback: [], threat: () => '',
    remote: slot => slot === 'runes' ? [{ slot, option: reversed, confidence: 'Strong' }] : [] }).find(entry => entry.slot === 'runes')
  assert.equal(plan({})?.chosen, 'G + B + C + D + E + F')
  assert.equal(plan({ runes: reversed })?.pin, 'G + B + C + D + E + F')
  assert.equal(plan({ runes: 'A + B + C + D + F + E' })?.chosen, 'A + B + C + D + E + F')
  const overItself = planBuild({ published, pins: {}, fallback: [], threat: () => '', remote: slot => slot === 'runes'
    ? [{ slot, option: reversed, mostPlayed: 'G + B + C + D + E + F', confidence: 'Strong', adjustedPp: 3, interval90Pp: [1, 5] }] : [] })[0].pick!
  assert.equal(overItself.adjustedPp, undefined, 'a page is no gain over itself')
  assert.equal(evidenceLabel(overItself), 'Descriptive')
})
