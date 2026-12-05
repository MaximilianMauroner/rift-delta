import assert from 'node:assert/strict'
import test from 'node:test'
import { importLeaguepediaSnapshot } from '../scripts/rankings/providers/leaguepedia.ts'
import { filterPublishedRatingUniverseInput } from '../src/domains/rankings/internal/evidence/ratingUniverse.ts'

test('LCP Wildcard playoffs do not enter the flagship LCP rating universe', () => {
  const imported = importLeaguepediaSnapshot({ matches: [{
    id: 'LCP Wildcard/2026 Season/Playoffs_Grand Final_1_1',
    date: '2026-10-13', event: 'LCP Wildcard/2026 Season/Playoffs', patch: '26.19',
    teamA: 'Essences', teamB: "Nothin'Here", winner: 'Essences',
  }] })

  assert.equal(imported.matches[0].league, 'LCP Wildcard')
  assert.deepEqual(filterPublishedRatingUniverseInput(imported.matches, imported.teams), { matches: [], teams: {} })
})
