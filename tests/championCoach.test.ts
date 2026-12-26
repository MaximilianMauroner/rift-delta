import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bands, inBand } from '../src/browser/game-state/strata'
import { loadStrength } from '../src/browser/game-state/strength'
import type { PublishedTierRow } from '../src/domains/champions/published'
import { buildRequest, canPin, emptyContext, evidenceLabel, gameSlots, helpsAgainst, localAlternative, planBuild, pregameOnly, pregameSlots, readRecommendations, slots } from '../src/views/champions/builds'
import { formatShare } from '../src/views/champions/format'
import { blindOutlook, gameTiers, researchRanking, sortTierRows, tierLists } from '../src/views/champions/ranking'

test('Champion setup and Strength are available in production without preview switches', () => {
  for (const [file, component] of [['champions/ChampionDetailView', 'SetupView'], ['scaling/ScalingRoute', 'StrengthPreview']]) {
    const source = readFileSync(new URL('../src/views/' + file + '.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /import\.meta\.env\.(DEV|VITE_\w+_PREVIEW)/)
    assert.ok(source.includes('<' + component + ' '))
  }
})

test('in-game changes never reach the choices that lock at the start', () => {
  assert.deepEqual([...pregameSlots, ...gameSlots], slots)
  const context = { laneOpponent: 54, enemyTeam: [103], allyTeam: [64], fedThreat: 'Fed AP mage' as const, aheadEnemy: 103 }
  const draft = pregameOnly(context, { runes: 'Conqueror', boots: 'Plated Steelcaps', core1: 'Trinity Force' })
  assert.deepEqual(draft, { context: { laneOpponent: 54, enemyTeam: [103], allyTeam: [64], fedThreat: '' }, pins: { runes: 'Conqueror' } })
  assert.deepEqual(pregameOnly(emptyContext, {}), { context: emptyContext, pins: {} })
})

test('a build never holds one core item twice and marks what an alternative helps against', () => {
  const rows = (...names: string[]) => names.map((name, i) => ({ name, games: 90 - i * 10, wins: 40 }))
  const options = { runes: [], shards: [], spells: [], starters: [], builds: [],
    boots: rows('Plated Steelcaps', 'Mercury\'s Treads'), core1: rows('Trinity Force', 'Black Cleaver'),
    core2: rows('Trinity Force', 'Sterak\'s Gage', 'Black Cleaver'), core3: rows('Black Cleaver', 'Sterak\'s Gage', 'Death\'s Dance') }
  const plan = (threat: string, pins = {}) => {
    const build = planBuild({ published: { options, picks: [] } as never, remote: () => [], fallback: [], threat: () => threat, pins })
    return ['boots', 'core1', 'core2', 'core3'].map(slot => build.find(row => row.slot === slot)?.chosen)
  }
  assert.deepEqual(plan(''), ['Plated Steelcaps', 'Trinity Force', 'Sterak\'s Gage', 'Black Cleaver'])
  assert.deepEqual(plan('Fed tank'), ['Plated Steelcaps', 'Black Cleaver', 'Trinity Force', 'Sterak\'s Gage'])
  assert.deepEqual(plan('', { core3: 'Trinity Force' }), ['Plated Steelcaps', 'Black Cleaver', 'Sterak\'s Gage', 'Trinity Force'])
  const catalog = { items: { 1: { name: 'A', stats: '45 Magic Resist' }, 2: { name: 'B', stats: '50 Armor' }, 3: { name: 'C', stats: '18 Armor Penetration' } } } as never
  assert.deepEqual(['A', 'B', 'C', 'Black Cleaver'].map(name => helpsAgainst(name, catalog)), ['vs magic', 'vs physical', undefined, 'vs tanks'])
})

test('setup covers all slots and preserves the estimate, analogs and confidence of each decision', () => {
  assert.equal(slots.length, 9)
  for (const confidenceTier of ['Strong', 'Lean', 'Transferred', 'Descriptive']) {
    const [pick] = readRecommendations({ modelBest: {}, decisions: [{
      slot: 1, coldStart: true, analogs: [{ name: 'Poppy' }, { name: 'Ornn' }],
      modelBest: { optionName: 'Sunfire', ci90: [-1, 3], adjustedPp: 1, effectiveN: 120, confidenceTier },
    }] })
    assert.equal(evidenceLabel(pick), confidenceTier)
    assert.equal(pick.mostPlayed, undefined)
    assert.deepEqual(pick.analogs, ['Poppy', 'Ornn'])
    assert.equal(evidenceLabel({ ...pick, slot: 'builds' }), 'Descriptive')
    assert.equal(evidenceLabel({ ...pick, interval90Pp: undefined }), 'Descriptive')
  }
  const context = { ...emptyContext, laneOpponent: 86, allyTeam: [64], enemyTeam: [103] }
  const request = buildRequest({ platform: 'KR', championId: 98, role: 'TOP', patch: '16.23' }, context, { spells: 'Flash + Ignite' })
  assert.equal(request.champion, 98)
  assert.deepEqual(request.pinnedChoices.summonerSpells, ['Flash', 'Ignite'])
  const pinned = buildRequest({ platform: 'KR', championId: 98, role: 'TOP', patch: '16.24' }, context,
    { builds: 'Plated Steelcaps → Thornmail', starters: "Doran's Shield" })
  assert.deepEqual(pinned.pinnedChoices.buildPath, [3047, 3075])
  assert.deepEqual(pinned.pinnedChoices.startingItems, [1054])
  const local = localAlternative('boots', ['Plated Steelcaps', "Mercury's Treads"], 'Fed AP mage')
  assert.equal(local?.option, "Mercury's Treads")
  assert.equal(local?.confidence, 'Descriptive')
})

test('six patch questions rank distinct populations and exclude unsupported practice claims', () => {
  assert.deepEqual(Object.keys(tierLists), ['games', 'lane', 'blind', 'experience', 'practice', 'timing'])
  const rows = [1, 2, 3].map(id => ({
    championId: id, role: 'TOP', supported: true, wilson95: [.5 - id * .01, .6], adjustedWinRate: .4 + id * .05,
    lane14: { gold: 100 * id, xp: id === 1 ? 300 : 0, games: 60 }, mains: { winRate: .5 + id * .01, games: 60, players: 12 },
    newcomers: { winRate: .6 - .01 * id, games: 60, players: 60 },
    practice: { players: 12, withinPlayerPp: id, dropoutAdjusted: id !== 3 },
  })) as PublishedTierRow[]
  assert.equal(sortTierRows(rows, 'adjusted', 'desc', String, true)[0].championId, 3)
  assert.equal(gameTiers(rows, 'TOP').get(3), 'A')
  assert.equal(researchRanking(rows, 'lane')[0].id, 1)
  assert.equal(researchRanking(rows, 'mains')[0].id, 3)
  assert.equal(researchRanking(rows, 'newcomers')[0].id, 1)
  const thin = rows.map(row => ({ ...row, supported: false }))
  assert.equal(researchRanking(thin, 'mains').length, 3, 'pooled results do not need games in the selected period')
  assert.equal(researchRanking(thin, 'lane').length, 0)
  assert.deepEqual(researchRanking(rows, 'practice').map(row => row.id), [2, 1])
  const blind = blindOutlook({ typical: .52, tough: .48, hardestId: 1 }, { typical: .5, tough: .41, hardestId: 2, hardestRole: 'JUNGLE' })
  assert.equal(blind.tough, .41)
  assert.equal(blind.typical, .51)
  assert.equal(blind.hardestRole, 'JUNGLE')
})

test('Strength uses the selected dataset and never substitutes even curves in another band', async t => {
  const entry = { championId: 98, championName: 'Shen', role: 'TOP', matches: 50, strength: [], win: [] }
  const dataset = { datasetId: 'kr-16.24', platform: 'KR', patch: '16.24' }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, '/data/game-state/kr-16.24/preview-strength.json')
    return Response.json({ ...dataset, version: 'strength-2', status: 'published', games: 100, entries: [entry],
      strata: { behind: [{ ...entry, matches: 20 }], ahead: [{ ...entry, matches: 30 }] } })
  })
  const data = await loadStrength(new AbortController().signal, dataset)
  assert.ok(data)
  assert.deepEqual(bands.map(band => inBand(data.entries, data.strata, band)?.[0].matches), [20, 50, 30])
  assert.equal(inBand(data.entries, undefined, 'behind'), undefined)
  assert.equal(await loadStrength(new AbortController().signal, { ...dataset, patch: '16.23' }), undefined)
})

test('Strength counts as not published when the server answers a missing file with a page', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))
  assert.equal(await loadStrength(new AbortController().signal, { datasetId: 'x', platform: 'KR', patch: '16.24' }), undefined)
})

test('a share that rounds to nothing is not shown as zero', () => {
  assert.deepEqual([0, .0004, .001, .5].map(value => formatShare(value)), ['0.0%', '<0.1%', '0.1%', '50.0%'])
  assert.deepEqual([0, .004, .01].map(value => formatShare(value, 0)), ['0%', '<1%', '1%'])
  assert.equal(formatShare(null), '—')
})

test('build evidence separates boots and compares the proposed path against the common path', () => {
  const evidence = { ci90: [-1, 3], adjustedPp: 1, effectiveN: 120, confidenceTier: 'Lean' }
  const picks = readRecommendations({ modelBest: {}, decisions: [
    { slot: 1, boot: true, modelBest: { ...evidence, optionName: 'Mercury' } },
    { slot: 2, modelBest: { ...evidence, optionName: 'Sunfire' } },
    { slot: 3, modelBest: { ...evidence, optionName: 'Thornmail' } },
    { slot: 4, modelBest: { ...evidence, optionName: 'Jak’Sho' } },
  ], pathComparison: {
    ...evidence, pathANames: ['Steelcaps', 'Sunfire'], pathBNames: ['Mercury', 'Sunfire'],
    forkSlot: 1, survivalAwarePp: 1.2, unfinishedGamesRetained: 0,
  } })
  assert.equal(picks.find(p => p.slot === 'boots')?.option, 'Mercury')
  assert.equal(picks.find(p => p.slot === 'core1')?.option, 'Sunfire')
  assert.equal(picks.find(p => p.slot === 'core3')?.option, 'Jak’Sho')
  const path = picks.find(p => p.slot === 'builds')
  assert.equal(path?.option, 'Mercury → Sunfire')
  assert.equal(path?.mostPlayed, 'Steelcaps → Sunfire')
  assert.equal(path?.includesUnfinished, false)
})

test('setup attributes a joint estimate only to the exact complete page and preserves spell evidence', () => {
  const page = [8005, 8009, 9104, 8014, 8473, 8451, 5005, 5008, 5001]
  function study(option: number[]) {
    return { modelBest: option, alternatives: [{
      option, adjustedPp: 1.2, ci90: [0.2, 2.2], confidenceTier: 'Lean', effectiveN: 120,
    }] }
  }
  const modelBest = { runes: page.slice(0, 6), statShards: page.slice(6), summonerSpells: [4, 14] }
  const choices = { runePage: study(page), summonerSpells: study([4, 14]) }
  const parsed = readRecommendations({ modelBest, choiceEvidence: choices })
  assert.equal(parsed.find(row => row.slot === 'runes')?.confidence, 'Lean')
  assert.equal(parsed.find(row => row.slot === 'shards')?.adjustedPp, undefined)
  const changed = planBuild({ remote: () => parsed, fallback: [], threat: () => '', pins: { shards: 'Different shards' } })
  assert.equal(changed.find(row => row.slot === 'runes')?.pick?.adjustedPp, undefined)
  assert.equal(parsed.find(row => row.slot === 'spells')?.effectiveGames, 120)
  const pinned = readRecommendations({ modelBest: { ...modelBest, statShards: [5008, 5008, 5003] }, choiceEvidence: choices })
  assert.equal(pinned.find(row => row.slot === 'runes')?.adjustedPp, undefined)
})

test('only the unchanged nine-choice page shows the model estimate, once', () => {
  const evidence = { confidence: 'Strong', adjustedPp: 4, interval90Pp: [2, 6] }
  const picks = readRecommendations({ recommendations: [
    { slot: 'runes', option: '8005 + 8009 + 9104 + 8014 + 8473 + 8451', ...evidence },
    { slot: 'shards', option: '5005 + 5008 + 5001', ...evidence },
  ] })
  const estimates = (pins: Partial<Record<'runes' | 'shards', string>>) =>
    planBuild({ remote: () => picks, fallback: [], threat: () => '', pins })
      .filter(row => row.pick && row.chosen === row.pick.option && row.pick.adjustedPp === 4)
      .map(row => row.slot)
  assert.deepEqual(estimates({ shards: 'Different shards' }), [])
  assert.deepEqual(estimates({ runes: 'Different runes' }), [])
  assert.deepEqual(estimates({ runes: picks[0].option, shards: picks[1].option }), ['runes'])
  assert.deepEqual(estimates({}), ['runes'])
})

test('a toss-up does not attribute the alternative’s gain to the reference boots', () => {
  const [boots] = readRecommendations({ recommendations: [{
    slot: 'boots', option: 'Plated Steelcaps', mostPlayed: 'Plated Steelcaps',
    confidence: 'Toss-up', adjustedPp: 1, interval90Pp: [-0.645, 2.645], effectiveGames: 500,
  }] })
  assert.equal(evidenceLabel(boots), 'Toss-up')
  assert.equal(boots.adjustedPp, undefined)
  assert.equal(boots.interval90Pp, undefined)
})

test('core pins take priority over model picks and exhausted slots stay empty', () => {
  const picks = readRecommendations({ recommendations: [
    { slot: 'core1', option: 'Trinity Force', confidence: 'Lean' },
    { slot: 'core2', option: 'Trinity Force', confidence: 'Lean' },
    { slot: 'core3', option: 'Black Cleaver', confidence: 'Lean' },
  ] })
  const rows = (...names: string[]) => names.map(name => ({ name, games: 10, wins: 5 }))
  const options = { core1: rows('Trinity Force', 'Sterak’s Gage'), core2: rows('Trinity Force', 'Black Cleaver'), core3: rows('Black Cleaver') }
  const plan = (pins = {}, model = picks) => planBuild({
    published: { options, picks: [] } as never, remote: () => model, fallback: [], threat: () => '', pins,
  }).filter(row => row.slot.startsWith('core')).map(row => row.chosen)
  assert.equal(canPin('core2', 'Trinity Force', { core1: 'Trinity Force' }), false)
  assert.deepEqual(plan({ core2: 'Trinity Force' }), ['Sterak’s Gage', 'Trinity Force', 'Black Cleaver'])
  assert.deepEqual(plan(), ['Trinity Force', undefined, 'Black Cleaver'])
  assert.deepEqual(plan({ core1: 'Trinity Force', core2: 'Trinity Force' }), ['Trinity Force', undefined, 'Black Cleaver'])
  assert.deepEqual(plan({ core2: 'Black Cleaver' }, []), ['Trinity Force', 'Black Cleaver', undefined])
})

test('a rune page compared with its own other order makes no claim, not even about its shards', () => {
  const evidence = { adjustedPp: 4, interval90Pp: [2, 6] }
  const page = '8005 + 8009 + 9104 + 8014 + 8473 + 8451', reversed = '8005 + 8009 + 9104 + 8014 + 8451 + 8473'
  for (const confidence of ['Strong', 'Toss-up']) {
    const picks = readRecommendations({ recommendations: [
      { slot: 'runes', option: page, mostPlayed: reversed, confidence, ...evidence },
      { slot: 'shards', option: '5005 + 5008 + 5001', confidence, ...evidence },
    ] })
    const runes = planBuild({ remote: () => picks, fallback: [], threat: () => '', pins: {} }).find(row => row.slot === 'runes')?.pick
    assert.ok(runes)
    assert.equal(evidenceLabel(runes), 'Descriptive')
    assert.equal(runes.reason, undefined)
  }
})

test('a pin that another core slot already took is not returned as a pin', () => {
  const rows = planBuild({ remote: () => [], fallback: [], threat: () => '', pins: { core1: 'Trinity Force', core2: 'Trinity Force' } })
  assert.deepEqual(rows.filter(row => row.slot.startsWith('core')).map(row => row.pin), ['Trinity Force', undefined, undefined])
})

test('changing shards removes the entire rune toss-up until the page matches again', () => {
  const page = { confidence: 'Toss-up', effectiveGames: 500, adjustedPp: 1, interval90Pp: [-.6, 2.6] }
  const picks = readRecommendations({ recommendations: [
    { ...page, slot: 'runes', option: '8005 + 8009 + 9104 + 8014 + 8473 + 8451' },
    { ...page, slot: 'shards', option: '5005 + 5008 + 5001' },
  ] })
  const verdict = (shards: string) => planBuild({
    remote: () => picks, fallback: [], threat: () => '', pins: { shards },
  }).find(row => row.slot === 'runes')?.pick
  assert.equal(verdict(picks[1].option)?.effectiveGames, 500)
  assert.equal(verdict('Different shards'), undefined)
  assert.equal(verdict(picks[1].option)?.confidence, 'Toss-up')
  assert.equal(verdict(picks[1].option)?.adjustedPp, undefined)
})
