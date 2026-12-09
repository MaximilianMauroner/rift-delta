import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { countTable, createMatchTableBuilder, inferTable } from '../src/domains/champions/internal/inference.ts'
import type { ChampionDataset } from '../src/domains/champions/types.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { renderReport } from '../tools/champions/report.ts'

function fixture(games = 4): ChampionDataset {
  const data = structuredClone(demoDataset)
  data.matches = data.matches.slice(0, games)
  data.matches.forEach((match, index) => {
    match.winnerTeamId = index < 3 ? 100 : 200
    match.participants.forEach((p, i) => {
      p.championId = i + 1
      p.won = p.teamId === match.winnerTeamId
    })
  })
  return data
}
function near(actual: number | null, expected: number, tolerance = 1e-12) {
  assert.notEqual(actual, null)
  assert.ok(Math.abs(actual! - expected) < tolerance, `${actual} differs from ${expected}`)
}

test('retained example equals the deterministic typed example', async () => {
  const json: unknown = JSON.parse(await readFile(new URL('./fixtures/champions/example.json', import.meta.url), 'utf8'))
  assert.deepEqual(json, demoDataset)
})

test('one game is one champion-role or directional pair observation, not ten samples', () => {
  const a = analyzeChampions(fixture(1))
  assert.equal(a.coverage.distinctGames, 1)
  assert.equal(a.coverage.participants, 10)
  assert.equal(a.championRoles.length, 10)
  assert.equal(a.enemyMatchups.length, 50)
  assert.equal(a.allySynergies.length, 40)
  assert.ok(a.championRoles.every(c => c.distinctGames === 1 && c.appearances === 1))
  assert.ok([...a.enemyMatchups, ...a.allySynergies].every(c => c.distinctGames === 1))
  const win = a.championRoles.find(c => c.championId === 1)!
  assert.equal(win.wins, 1)
  near(win.wilson95![0], 0.20654931437723745)
  near(win.wilson95![1], 1)
  // Red won 0 of 1 game, so δ = logit(0.5/2). Each champion played only its side and matches its
  // side's record, so every side-neutral strength is 0 and a blue focal expects σ(−δ) = 0.75.
  near(a.enemyMatchups.find(c => c.focalChampionId === 1 && c.otherChampionId === 6)!.expectedProbability, 0.75)
  near(a.allySynergies.find(c => c.focalChampionId === 1 && c.otherChampionId === 2)!.expectedProbability, 0.75)
  assert.equal(a.roleInteractions.find(c => c.relation === 'enemy' && c.focalRole === 'TOP' && c.otherRole === 'JUNGLE')!.distinctGames, 1)
})

test('Wilson and the side-adjusted baseline use independent hand-calculated four-game values', () => {
  const a = analyzeChampions(fixture())
  const top = a.championRoles.find(c => c.championId === 1)!
  assert.equal(top.distinctGames, 4)
  near(top.winRate, 0.75)
  near(top.wilson95![0], 0.30064184258240184)
  near(top.wilson95![1], 0.9544127391902995)
  // Red won 1 of 4: δ = logit(1.5/5) = logit(0.3). Blue champion 1 has p = 3.5/5 = 0.7, so
  // α1 = logit(0.7) + δ = 0; red champion 7 has p = 0.3, so α7 = logit(0.3) − δ = 0. Blue focal: σ(0 − δ) = 0.7.
  near(a.side.redWinShare, 0.3)
  const enemy = a.enemyMatchups.find(c => c.focalChampionId === 1 && c.otherChampionId === 7)!
  near(enemy.expectedProbability, 0.7)
  near(enemy.association, 3 / 4 - 0.7)
  const reverse = a.enemyMatchups.find(c => c.focalChampionId === 7 && c.otherChampionId === 1)!
  near(reverse.expectedProbability, 0.3)
  near(reverse.winRate, 1 / 4)
  near(reverse.association, -enemy.association)
  const ally = a.allySynergies.find(c => c.focalChampionId === 1 && c.otherChampionId === 2)!
  near(ally.expectedProbability, 0.7)
  near(ally.association, 3 / 4 - 0.7)
  const allyReverse = a.allySynergies.find(c => c.focalChampionId === 2 && c.otherChampionId === 1)!
  near(allyReverse.association, ally.association)
})

test('without the side term the baseline is the plain odds combination of Jeffreys-smoothed rates', () => {
  const builder = createMatchTableBuilder()
  for (const match of fixture().matches) builder.add(match)
  const counted = countTable(builder.finish())
  const plain = inferTable(counted, { priorMinGames: 5, intervalMinGames: 2, sideAdjust: false })
  const sided = inferTable(counted, { priorMinGames: 5, intervalMinGames: 2 })
  assert.equal(plain.side.logOdds, 0)
  const find = (relation: 'enemy' | 'ally', focal: number, other: number) => counted.cells.findIndex(c =>
    c.relation === relation && counted.rows[c.focal]!.championId === focal && counted.rows[c.other]!.championId === other)
  // p1 = 3.5/5 = 0.7, p7 = 1.5/5 = 0.3: enemy 0.7·0.7/(0.7·0.7 + 0.3·0.3) = 49/58; ally p1 = p2 = 0.7 gives the same.
  near(plain.cells[find('enemy', 1, 7)]!.expectedProbability, 49 / 58)
  near(plain.cells[find('enemy', 7, 1)]!.expectedProbability, 9 / 58)
  near(plain.cells[find('ally', 1, 2)]!.expectedProbability, 49 / 58)
  // With the side term the two views of an enemy pair still sum to one.
  counted.cells.forEach((cell, index) => {
    if (cell.relation === 'enemy') near(sided.cells[index]!.expectedProbability + sided.cells[cell.reverse]!.expectedProbability, 1)
  })
})

test('neutral odds baseline and scenario boundary values remain finite', () => {
  const data = fixture(2)
  data.matches[1].winnerTeamId = 200
  data.matches[1].participants.forEach(p => { p.won = p.teamId === 200 })
  near(analyzeChampions(data).enemyMatchups[0].expectedProbability, 0.5)
  const cases = [[0.2, 3, 0.488], [0, 5, 0], [1, 5, 1], [1, 0, 0], [0.5, 2, 0.75]]
  for (const [q, k, expected] of cases) {
    data.analysis.counterAvailability = { q, k }
    near(analyzeChampions(data).counterAvailability!.probability, expected)
  }
})

test('pool evidence keeps an unobserved champion unavailable and uses the requested denominator', () => {
  const a = analyzeChampions(fixture())
  const pool = a.poolEvidence!
  assert.equal(pool.requestedChampionCount, 3)
  assert.equal(pool.observedRequestedChampions, 1)
  assert.equal(pool.distinctGamesWithPool, 4)
  assert.equal(pool.requestedChampions.find(c => c.championId === 999)!.status, 'unavailable')
  assert.deepEqual(pool.requestedChampions.find(c => c.championId === 999)!.evidence, { distinctGames: 0, wins: 0, winRate: null, wilson95: null })
  assert.equal(pool.opponentCoverage.length, 10)
  assert.equal(pool.opponentCoverage.filter(c => c.supportedPoolChampions === 1).length, 5)
  assert.equal(pool.opponentCoverage.filter(c => c.supportedPoolChampions === 0).length, 5)
  assert.ok(pool.opponentCoverage.every(c => c.requestedPoolChampions === 3))
  const top = a.concentration.find(c => c.role === 'TOP')!
  assert.equal(top.appearances, 8)
  assert.equal(top.poolSize, 2)
  near(top.cumulativeShare, 1)
})

test('unknown roles are excluded from estimates and retained in coverage and damage', () => {
  const data = fixture(1)
  data.matches[0].participants[0].role = null
  data.matches[0].participants[5].role = null
  const a = analyzeChampions(data)
  assert.equal(a.coverage.unknownRoleParticipants, 2)
  assert.equal(a.coverage.knownRoleParticipants, 8)
  assert.equal(a.coverage.gamesWithAllRoles, 0)
  assert.equal(a.championRoles.length, 8)
  assert.equal(a.enemyMatchups.length, 32)
  assert.equal(a.allySynergies.length, 24)
  assert.ok(!a.championRoles.some(c => c.role === 'TOP'))
  assert.equal(a.concentration.find(c => c.role === 'TOP')!.poolSize, null)
  assert.equal(a.damageComposition.filter(c => c.role === null).length, 2)
})

test('empty data has unavailable estimates and no invented damage, spread, or pool evidence', () => {
  const a = analyzeChampions(fixture(0))
  assert.equal(a.coverage.distinctGames, 0)
  for (const rows of [a.championRoles, a.enemyMatchups, a.allySynergies, a.matchupSpread, a.matchupSpreadGroups, a.championPresence, a.roleInteractions, a.damageComposition, a.durationResults]) assert.equal(rows.length, 0)
  assert.ok(a.concentration.every(c => c.poolSize === null && c.cumulativeShare === null))
  assert.ok(a.poolEvidence!.requestedChampions.every(c => c.evidence.winRate === null))
  assert.match(renderReport(a), /No supported rows/)
})

test('missing damage and observed zero totals stay distinct from measured type shares', () => {
  const data = fixture(2)
  delete data.matches[0].participants[0].finalDamage
  data.matches[1].participants[0].finalDamage = { physical: 30, magic: 60, true: 10 }
  data.matches.forEach(m => { m.participants[1].finalDamage = { physical: 0, magic: 0, true: 0 } })
  const a = analyzeChampions(data)
  const top = a.damageComposition.find(c => c.championId === 1)!
  assert.equal(top.observedDamageGames, 1)
  assert.equal(top.missingDamageGames, 1)
  near(top.physicalShare, 0.3)
  near(top.magicShare, 0.6)
  near(top.trueShare, 0.1)
  const zero = a.damageComposition.find(c => c.championId === 2)!
  assert.equal(zero.observedDamageGames, 2)
  assert.equal(zero.physicalShare, null)
})

test('duration strata use inclusive minimum and exclusive maximum and remain NOT scaling', () => {
  const data = fixture(2)
  data.matches[0].durationSeconds = 1799
  data.matches[1].durationSeconds = 1800
  const a = analyzeChampions(data)
  const rows = a.durationResults.filter(c => c.championId === 1)
  assert.deepEqual(rows.map(c => c.distinctGames), [1, 1])
  assert.match(renderReport(a), /Results by final duration. NOT scaling/)
})

test('duration buckets compare with the champion-role rate and give no verdict without a clear difference', () => {
  const data = fixture()
  data.matches.forEach((m, i) => { m.durationSeconds = i < 2 ? 1000 : 2000 })
  const a = analyzeChampions(data)
  const rows = a.durationResults.filter(c => c.role === 'TOP' && c.championId === 1)
  const short = rows.find(r => r.window === 'Under 30 minutes')!
  assert.equal(short.distinctGames, 2)
  near(short.overallWinRate, 0.75)
  near(short.winRate, 1)
  near(short.difference, 0.25)
  assert.ok(rows.every(r => r.verdict === null && r.qValue >= r.pValue))
})

test('presence counts a champion picked in any role or banned, over games with ban lists', () => {
  const data = fixture()
  data.matches[0].bans = [50, 51]
  data.matches[1].bans = [50]
  const a = analyzeChampions(data)
  assert.equal(a.coverage.gamesWithBans, 2)
  const banned = a.championPresence.find(p => p.championId === 50)!
  assert.equal(banned.pickedGames, 0)
  assert.equal(banned.bannedGames, 2)
  near(banned.presence, 1)
  const picked = a.championPresence.find(p => p.championId === 1)!
  assert.equal(picked.pickedGames, 4)
  near(picked.presence, 1)
})

test('input is not mutated and aggregate output excludes match and player identity', () => {
  const data = fixture(1)
  data.matches[0].matchId = 'private-match-do-not-publish'
  data.matches[0].participants[0].participantId = 'private-participant-do-not-publish'
  data.matches[0].participants[0].playerKey = 'private-player-do-not-publish'
  const before = structuredClone(data)
  const a = analyzeChampions(data)
  assert.deepEqual(data, before)
  assert.equal(a.coverage.participantsWithOpaquePlayerKey, 1)
  const serialized = JSON.stringify(a) + renderReport(a)
  assert.doesNotMatch(serialized, /private-match|private-participant|private-player/)
})

test('HTML escapes user strings and consumes chart arrays without executable script or CDN', () => {
  const data = fixture(1)
  data.source.id = '<script>alert("source")</script>'
  data.source.selectionDescription = '<img src=x onerror=alert(1)>'
  data.analysis.durationWindows[0].label = '<svg onload="evil()">'
  data.scope.rankSnapshotLabel = "<a href='javascript:evil()'>x</a>"
  data.matches.forEach(m => { m.scope = structuredClone(data.scope) })
  const a = analyzeChampions(data)
  const html = renderReport(a)
  assert.match(html, /&lt;script&gt;alert\(&quot;source&quot;\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(html, /&lt;svg onload=&quot;evil\(\)&quot;&gt;/)
  assert.doesNotMatch(html, /<script|<img|<a href|<svg onload/)
  assert.match(html, /SYNTHETIC DATA/)
  assert.match(html, /<svg xmlns=/)
  for (const title of ['Directional enemy matchups', 'Directional ally synergy', 'Matchup spread against one enemy role', 'Role interactions', 'Observed final damage', 'Observed role pool concentration', 'Caller pool evidence']) assert.ok(html.includes(title))
})

const invalidCases: Array<[string, (d: ChampionDataset) => void]> = [
  ['duplicate match', d => { d.matches.push(structuredClone(d.matches[0])) }],
  ['trim-normalized duplicate match', d => { d.matches[1].matchId = ` ${d.matches[0].matchId} ` }],
  ['conflicting duplicate match', d => { const m = structuredClone(d.matches[0]); m.durationSeconds += 1; d.matches.push(m) }],
  ['control character in ID', d => { d.matches[0].matchId = 'bad\u0000id' }],
  ['empty ID', d => { d.matches[0].matchId = '  ' }],
  ['duplicate participant', d => { d.matches[0].participants[1].participantId = '1' }],
  ['duplicate player key', d => { d.matches[0].participants[0].playerKey = 'a'; d.matches[0].participants[1].playerKey = 'a' }],
  ['mirror', d => { d.matches[0].participants[5].championId = 1 }],
  ['duplicate role', d => { d.matches[0].participants[1].role = 'TOP' }],
  ['impossible team', d => { d.matches[0].participants[5].teamId = 100 }],
  ['missing participant', d => { d.matches[0].participants.pop() }],
  ['winner mismatch', d => { d.matches[0].participants[0].won = false }],
  ['NaN damage', d => { d.matches[0].participants[0].finalDamage!.magic = NaN }],
  ['infinite duration', d => { d.matches[0].durationSeconds = Infinity }],
  ['negative damage', d => { d.matches[0].participants[0].finalDamage!.true = -1 }],
  ['invalid timestamp', d => { d.matches[0].startedAt = 'yesterday' }],
  ['outside start window', d => { d.matches[0].startedAt = '2026-09-01T00:00:00Z' }],
  ['exclusive end', d => { d.matches[0].startedAt = d.window.end }],
  ['backward window', d => { d.window.end = d.window.start }],
  ['early collection', d => { d.source.collectedAt = d.window.start }],
  ['overlapping durations', d => { d.analysis.durationWindows[1].minSeconds = 1200 }],
  ['empty duration window', d => { d.analysis.durationWindows[0].maxSeconds = 0 }],
  ['unbounded overlap', d => { d.analysis.durationWindows[0].maxSeconds = null }],
  ['duplicate window label', d => { d.analysis.durationWindows[1].label = d.analysis.durationWindows[0].label }],
  ['duplicate pool champion', d => { d.analysis.pool!.championIds = [1, 1] }],
  ['bad q', d => { d.analysis.counterAvailability!.q = 1.1 }],
  ['fractional k', d => { d.analysis.counterAvailability!.k = 1.2 }],
  ['bad support cutoff', d => { d.analysis.minCellGames = 1 }],
  ['bad threshold', d => { d.analysis.concentrationThreshold = 0 }],
]
for (const [label, mutate] of invalidCases) test(`rejects ${label}`, () => {
  const data = fixture()
  mutate(data)
  assert.throws(() => analyzeChampions(data))
})
for (const [field, value] of [['patch', 'other'], ['platform', 'KR'], ['queueId', 440], ['population', 'professional'], ['rankSnapshotLabel', 'Different historical rank']] as const) test(`isolates cohort field ${field}`, () => {
  const data = fixture()
  data.matches[0].scope = { ...data.scope, [field]: value }
  assert.throws(() => analyzeChampions(data), /Mixed cohort/)
})
test('rejects undeclared fields and partial optional damage', () => {
  const data = fixture(1)
  assert.throws(() => analyzeChampions({ ...data, timeline: [] }))
  const participant = data.matches[0].participants[0]
  assert.throws(() => analyzeChampions({ ...data, matches: [{ ...data.matches[0], participants: [{ ...participant, puuid: 'secret' }, ...data.matches[0].participants.slice(1)] }] }))
  assert.throws(() => analyzeChampions({ ...data, matches: [{ ...data.matches[0], participants: [{ ...participant, finalDamage: { physical: 1 } }, ...data.matches[0].participants.slice(1)] }] }))
})
