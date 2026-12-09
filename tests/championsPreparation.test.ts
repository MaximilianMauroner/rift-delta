import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeChampions } from '../src/domains/champions/analyze.ts'
import { seededRandom } from '../src/domains/champions/internal/inference.ts'
import { spreadMoments } from '../src/domains/champions/internal/spread.ts'
import { demoDataset } from '../tools/champions/demo.ts'
import { renderReport } from '../tools/champions/report.ts'
import { normalizeRiotExport } from '../tools/champions/riot.ts'
import { riotFixture } from './fixtures/champions/riot.ts'

function playerFixture() {
  const data = structuredClone(demoDataset)
  data.matches = data.matches.slice(0, 4).reverse()
  data.analysis.player = { playerKey: 'selected-private-key', role: 'TOP' }
  for (const match of data.matches) match.participants[0].playerKey = 'selected-private-key'
  return data
}


function near(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} differs from ${expected}`)
}

test('explicit selected-player request gives chronological role-specific history without identity output', () => {
  const data = playerFixture()
  const output = analyzeChampions(data)
  const player = output.privatePlayerHistory!
  assert.equal(player.distinctGames, 4)
  assert.equal(player.wins, 2)
  assert.deepEqual(player.championResults.map(c => [c.championId, c.distinctGames]), [[1, 2], [11, 2]])
  assert.equal(player.concentration.poolSize, 2)
  assert.deepEqual(player.matches.map(m => m.startedAt), data.matches.map(m => m.startedAt).reverse())
  const html = renderReport(output)
  assert.match(html, /PRIVATE PLAYER REVIEW REQUESTED/)
  assert.doesNotMatch(JSON.stringify(output) + html, /selected-private-key/)
  data.analysis.player = { playerKey: 'missing', role: 'TOP' }
  const missing = analyzeChampions(data).privatePlayerHistory!
  assert.equal(missing.status, 'unavailable')
  assert.equal(missing.winRate, null)
  assert.equal(missing.concentration.poolSize, null)
  delete data.analysis.player
  assert.equal(analyzeChampions(data).privatePlayerHistory, null)
})

test('matchup spread moments: Q − N is unbiased for the weighted variance of the true associations', () => {
  // Two equal cells at +25 pp and −25 pp with v = 0.0625: Q = 0.0625 and N = 2 × 0.5 × 0.5 × v = 0.03125.
  const v = 0.0625
  const two = spreadMoments([0.25, -0.25], [v, v], [0.5, 0.5])
  near(two.observed, 0.0625)
  near(two.noise, 0.03125)
  near(two.linear, 0.5 * v)
  near(two.quadratic, 0.25 * v * v)

  // Unequal weights and variances: the mean of Q − N over simulated noise equals S² of the truth.
  const random = seededRandom(5)
  const normal = () => Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random())
  const weight = [0.3, 0.2, 0.15, 0.15, 0.1, 0.05, 0.05]
  const variance = weight.map((_, i) => 0.002 + 0.001 * i)
  const truth = [0.04, -0.03, 0.01, 0, -0.02, 0.05, -0.04]
  const mean = truth.reduce((sum, t, i) => sum + weight[i]! * t, 0)
  const s2 = truth.reduce((sum, t, i) => sum + weight[i]! * (t - mean) ** 2, 0)
  let total = 0
  const runs = 20_000
  for (let r = 0; r < runs; r++) {
    const m = spreadMoments(truth.map((t, i) => t + Math.sqrt(variance[i]!) * normal()), variance, weight)
    total += m.observed - m.noise
  }
  near(total / runs, s2, 0.0002)

  const data = structuredClone(demoDataset)
  data.matches = data.matches.slice(0, 4)
  data.matches.forEach((m, i) => {
    m.participants.forEach((p, j) => { p.championId = j + 1 })
    m.winnerTeamId = i < 3 ? 100 : 200
    m.participants.forEach(p => { p.won = p.teamId === m.winnerTeamId })
    if (i >= 2) m.participants[5].championId = 16
  })
  const lane = analyzeChampions(data).matchupSpread.find(c => c.championId === 1 && c.otherRole === 'TOP')!
  assert.equal(lane.status, 'unresolved')
  assert.equal(lane.faced, null)
  // Each lane opponent played only against champion 1, so its baseline absorbs the whole cell.
  assert.equal(lane.includedCells, 0)
  assert.equal(lane.candidateGames, 4)
  assert.equal(lane.coverage, 0)
  assert.match(lane.unresolvedReason!, /0 of 3 required opponents usable/)
})

test('Riot adapter checks source patch and queue and drops provider identity fields', () => {
  const input = riotFixture()
  const output = analyzeChampions(normalizeRiotExport(input))
  assert.equal(output.scope.patch, '16.18')
  assert.equal(output.coverage.distinctGames, 2)
  assert.equal(output.privatePlayerHistory!.distinctGames, 2)
  assert.doesNotMatch(JSON.stringify(output), /puuid|Never emit|fake-provider|opaque-local-key/)
  input.matches[0].info.queueId = 440
  assert.throws(() => normalizeRiotExport(input), /scope mismatch/)
})

test('tiny counter probabilities retain precision rather than cancel to zero', () => {
  const data = structuredClone(demoDataset)
  data.analysis.counterAvailability = { q: 1e-20, k: 3 }
  const probability = analyzeChampions(data).counterAvailability!.probability
  assert.ok(Math.abs(probability / 3e-20 - 1) < 1e-12)
})

test('Riot adapter keeps unknown positions and partial damage unavailable', () => {
  const input = riotFixture()
  input.matches[0].info.participants[0].teamPosition = 'INVALID'
  delete input.matches[0].info.participants[0].trueDamageDealtToChampions
  const output = analyzeChampions(normalizeRiotExport(input))
  assert.equal(output.coverage.unknownRoleParticipants, 1)
  assert.equal(output.damageComposition.find(c => c.championId === 11 && c.role === null)!.missingDamageGames, 1)
})

test('Riot adapter refuses milliseconds, foreign platform, multiple winners, and collapsed identity mappings', () => {
  const milliseconds = riotFixture()
  milliseconds.matches[0].info.gameDuration *= 1000
  assert.throws(() => normalizeRiotExport(milliseconds), /duration disagrees/)
  const foreign = riotFixture()
  foreign.matches[0].metadata.matchId = 'KR_1'
  assert.throws(() => normalizeRiotExport(foreign), /scope mismatch/)
  const winners = riotFixture()
  winners.matches[0].info.participants.forEach(p => { p.win = true })
  assert.throws(() => normalizeRiotExport(winners), /winning team/)
  const identities = { ...riotFixture(), playerKeysByPuuid: { one: 'same', two: 'same' } }
  assert.throws(() => normalizeRiotExport(identities), /distinct opaque/)
})

test('Riot adapter refuses missing modern end timestamps and early-ended matches before calculation', () => {
  const legacy = riotFixture()
  legacy.matches[0].info.gameDuration *= 1000
  Reflect.deleteProperty(legacy.matches[0].info, 'gameEndTimestamp')
  assert.throws(() => normalizeRiotExport(legacy), /gameEndTimestamp/)
  const early = riotFixture()
  early.matches[0].info.participants[0].gameEndedInEarlySurrender = true
  assert.throws(() => normalizeRiotExport(early), /Early-surrender or remake flag/)
  const unknown = riotFixture()
  Reflect.deleteProperty(unknown.matches[0].info.participants[0], 'gameEndedInEarlySurrender')
  assert.throws(() => normalizeRiotExport(unknown), /gameEndedInEarlySurrender/)
  const reversed = riotFixture()
  reversed.matches[0].info.gameEndTimestamp = reversed.matches[0].info.gameStartTimestamp
  assert.throws(() => normalizeRiotExport(reversed), /end must follow/)
})

test('concentration reaches an exact decimal threshold without counting an extra champion', () => {
  const data = structuredClone(demoDataset)
  data.analysis.concentrationThreshold = 0.14
  data.matches = Array.from({ length: 25 }, (_, i) => {
    const match = structuredClone(demoDataset.matches[0])
    match.matchId = `concentration-${i}`
    match.startedAt = new Date(Date.parse(data.window.start) + i * 600000).toISOString()
    match.participants.forEach((p, j) => { p.championId = i < 7 && j === 0 ? 1 : 1000 + i * 10 + j })
    return match
  })
  const report = analyzeChampions(data)
  const top = report.concentration.find(c => c.role === 'TOP')!
  assert.equal(top.appearances, 50)
  assert.equal(top.poolSize, 1)
  assert.equal(top.cumulativeShare, 0.14)
  const html = renderReport(report)
  assert.match(html, /Table preview is limited. Complete data is in analysis.json/)
  for (const body of html.match(/<tbody>[\s\S]*?<\/tbody>/g) ?? []) {
    assert.ok((body.match(/<tr>/g) ?? []).length <= 200)
  }
})
