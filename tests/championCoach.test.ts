import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bands, inBand } from '../src/browser/game-state/strata'
import { loadStrength } from '../src/browser/game-state/strength'
import type { PublishedTierRow } from '../src/domains/champions/published'
import { buildRequest, emptyContext, evidenceLabel, gameSlots, helpsAgainst, localAlternative, planBuild, pregameOnly, pregameSlots, readRecommendations, slots } from '../src/views/champions/builds'
import { availableTierLists, blindOutlook, gameTiers, researchRanking, sortTierRows, tierLists } from '../src/views/champions/ranking'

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

test('five patch questions rank distinct populations and exclude unsupported practice claims', () => {
  assert.deepEqual(Object.keys(tierLists), ['games', 'lane', 'blind', 'experience', 'practice'])
  const rows = [1, 2, 3].map(id => ({
    championId: id, role: 'TOP', supported: true, wilson95: [.5 - id * .01, .6], adjustedWinRate: .4 + id * .05,
    lane14: { gold: 100 * id, xp: id === 1 ? 300 : 0 }, mains: { winRate: .5 + id * .01, games: 30 },
    firstObserved: { winRate: .6 - .01 * id, games: 10 },
    firstAttempt: id === 2 ? { winRate: .45, games: 2 } : undefined,
    practice: { players: 12, withinPlayerPp: id, dropoutAdjusted: id !== 3 },
  })) as PublishedTierRow[]
  assert.equal(sortTierRows(rows, 'adjusted', 'desc', String, true)[0].championId, 3)
  assert.equal(gameTiers(rows, 'TOP').get(3), 'A')
  assert.equal(researchRanking(rows, 'lane')[0].id, 1)
  assert.equal(researchRanking(rows, 'mains')[0].id, 3)
  assert.equal(researchRanking(rows, 'firstObserved')[0].id, 1)
  assert.deepEqual(researchRanking(rows, 'firstAttempt').map(row => row.id), [2])
  assert.deepEqual(researchRanking(rows, 'practice').map(row => row.id), [2, 1])
  assert.deepEqual(availableTierLists(rows), Object.keys(tierLists))
  assert.deepEqual(availableTierLists([rows[0]]), ['games', 'lane', 'blind', 'experience', 'practice'])
  assert.deepEqual(availableTierLists([{ ...rows[2], lane14: undefined }]), ['games', 'blind', 'experience'])
  assert.deepEqual(availableTierLists(), ['games', 'blind'])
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
  assert.equal(parsed.find(row => row.slot === 'spells')?.effectiveGames, 120)
  const pinned = readRecommendations({ modelBest: { ...modelBest, statShards: [5008, 5008, 5003] }, choiceEvidence: choices })
  assert.equal(pinned.find(row => row.slot === 'runes')?.adjustedPp, undefined)
})
