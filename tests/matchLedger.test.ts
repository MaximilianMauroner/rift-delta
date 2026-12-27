import assert from 'node:assert/strict'
import test from 'node:test'
import { seriesRatingChange } from '../src/views/matches/seriesOutcome.ts'
import { compatibleMatchEvents, hasConsistentImpactDirection, matchEventFilterLabels, matchEventLabel } from '../src/domains/rankings/internal/queries/matchLedger.ts'
import { impactReportUrl } from '../src/browser/rankings/impactReport'
import type { PublicMatchHistoryEntry, PublicMatchHistorySeriesRef } from '../src/domains/rankings/internal/published/schema.ts'

test('league options exclude incompatible events without changing event identifiers', () => {
  const refs = [
    { league: 'LCK', event: 'LCK/2026 Season/Rounds 3-4' },
    { league: 'LEC', event: 'LEC/2026 Season/Summer Season' },
    { league: 'MSI', event: 'MSI 2026' },
  ] as PublicMatchHistorySeriesRef[]
  assert.deepEqual(compatibleMatchEvents(refs, 'LCK'), ['LCK/2026 Season/Rounds 3-4'])
  assert.equal(compatibleMatchEvents(refs, 'All').length, 3)
  assert.equal(matchEventLabel(refs[0].event), 'LCK · 2026 · Rounds 3-4')
  assert.equal(matchEventLabel('DCup 2025'), 'Demacia Cup 2025')
})

test('colliding event choices show catalog coverage and raw identity without changing other labels', () => {
  const refs = [
    ...Array.from({ length: 27 }, () => ({ league: 'LPL', event: 'DCup 2025' })),
    { league: 'LPL', event: 'Demacia Cup 2025' },
    { league: 'LCK', event: 'DCup 2025' },
    { league: 'LCK', event: 'Unknown Invitational 2025' },
  ]
  const labels = matchEventFilterLabels(refs, 'All')
  assert.equal(labels.get('DCup 2025'), 'Demacia Cup 2025 · 28 series (DCup 2025)')
  assert.equal(labels.get('Demacia Cup 2025'), 'Demacia Cup 2025 · 1 series (Demacia Cup 2025)')
  assert.equal(labels.get('Unknown Invitational 2025'), 'Unknown Invitational 2025')
  assert.equal(matchEventFilterLabels(refs, 'LPL').get('DCup 2025'), 'Demacia Cup 2025 · 27 series (DCup 2025)')
  assert.deepEqual([...matchEventFilterLabels(refs, 'LCK')], [
    ['DCup 2025', 'Demacia Cup 2025'], ['Unknown Invitational 2025', 'Unknown Invitational 2025'],
  ])
  assert.deepEqual([...matchEventFilterLabels(refs.toReversed(), 'All')].sort(), [...labels].sort())
  assert.deepEqual([...matchEventFilterLabels(refs, 'Missing')], [])
})

test('raw event identities keep colliding labels distinct even when coverage is equal', () => {
  const labels = matchEventFilterLabels([
    { league: 'LPL', event: 'DCup 2025' }, { league: 'LPL', event: 'Demacia Cup 2025' },
    { league: 'Unknown', event: 'New/Cup' }, { league: 'Unknown', event: 'New · Cup' },
  ], 'All')
  assert.equal(labels.size, 4)
  assert.equal(new Set(labels.values()).size, 4)
  assert.equal(labels.get('DCup 2025'), 'Demacia Cup 2025 · 1 series (DCup 2025)')
  assert.equal(labels.get('New/Cup'), 'New · Cup · 1 series (New/Cup)')
})

test('old MSI impact remains rejected and reports the exact affected record and publication', () => {
  // Verified against immutable live generation run_20260926060805,
  // transparent-power-index-v0.2.0 / fnv1a-169aeb58. No upstream truth assumed.
  const match = {
    id: 'LOLTMNT01_418707', seriesId: 'official-match\u0000115570934355614551',
    date: '2026-07-06', event: 'MSI 2026',
    teamA: { id: 'blg', name: 'Bilibili Gaming' }, teamB: { id: 'lyon', name: 'LYON' },
    winnerId: 'blg', impact: { unit: 'series-applied', teamA: -32, teamB: -16 },
    source: { provider: 'oracles-elixir' },
  } as PublicMatchHistoryEntry
  assert.equal(hasConsistentImpactDirection(match), false)
  const body = new URL(impactReportUrl(match, 'run_20260926060805 / fnv1a-169aeb58')).searchParams.get('body')!
  assert.ok(body.includes(match.id))
  assert.ok(body.includes(JSON.stringify(match.seriesId)))
  assert.ok(body.includes('fnv1a-169aeb58'))
  assert.equal(hasConsistentImpactDirection({ ...match, impact: { ...match.impact, teamA: NaN } }), false)
})

test('a close win or draw can cost the favourite Power across games', () => {
  const match = {
    teamA: { id: 'a' }, teamB: { id: 'b' }, winnerId: 'a',
    seriesState: 'completed', bestOf: 3, seriesWinsA: 2, seriesWinsB: 1,
    impact: { unit: 'series-applied', teamA: -4.2, teamB: 4.2, expectedTeamA: 0.92, expectedTeamB: 0.08 },
  } as PublicMatchHistoryEntry
  const change = seriesRatingChange(match)
  assert.equal(change.kind, 'applied')
  assert.deepEqual([change.teamA, change.teamB, change.chance], [-4.2, 4.2, 0.92])
  const draw = seriesRatingChange({ ...match, bestOf: 2, seriesWinsA: 1 })
  assert.equal(draw.kind, 'applied')
  assert.equal(draw.upset, false)
  assert.equal(draw.chance, 0.92)
  assert.equal(seriesRatingChange({ ...match, seriesWinsB: 0 }).kind, 'missing')
  for (const [teamA, teamB] of [[0, 0], [1, 2], [-1, -2], [Infinity, -2]]) {
    assert.equal(seriesRatingChange({ ...match, impact: { ...match.impact, teamA, teamB } }).kind, 'missing')
  }
})

test('P1 keeps valid impact but requires a matched pregame source before showing a chance or upset', () => {
  const match = {
    teamA: { id: 'a' }, teamB: { id: 'b' }, winnerId: 'a', seriesState: 'completed',
    bestOf: 3, seriesWinsA: 2, seriesWinsB: 1,
    impact: { unit: 'series-applied', teamA: -5, teamB: 5, expectedTeamA: 0.1, expectedTeamB: 0.9 },
  } as PublicMatchHistoryEntry
  const old = seriesRatingChange(match, true)
  assert.equal(old.kind, 'applied')
  assert.deepEqual([old.teamA, old.teamB, old.chance, old.upset], [-5, 5, undefined, false])
  const single = { ...match, gameNumber: 1, bestOf: 1 as const, seriesWinsA: 1, seriesWinsB: 0, impact: { ...match.impact, teamA: 5, teamB: -5 } }
  const unmarked = seriesRatingChange(single, true)
  assert.equal(unmarked.kind, 'applied')
  assert.equal(unmarked.chance, undefined)
  const marked = { ...single, impact: { ...single.impact, chanceSource: 'p1-pregame' as const } }
  for (const invalid of [{ seriesState: 'unknown' as const }, { seriesWinsB: 1 }]) {
    const change = seriesRatingChange({ ...marked, ...invalid }, true)
    assert.equal(change.kind, 'applied')
    assert.deepEqual([change.chance, change.upset], [undefined, false])
  }
  for (const gameNumber of [undefined, 2, 3, 4, 5]) {
    const change = seriesRatingChange({ ...marked, gameNumber } as PublicMatchHistoryEntry, true, 1)
    assert.equal(change.kind, 'applied')
    assert.deepEqual([change.chance, change.upset], [undefined, false])
  }
  const verified = seriesRatingChange(marked, true, 1)
  assert.equal(verified.kind, 'applied')
  assert.deepEqual([verified.chance, verified.upset], [0.1, true])
  const series = { ...match, impact: { ...match.impact, chanceSource: 'p1-pregame-series' as const } }
  const shown = seriesRatingChange(series, true)
  assert.equal(shown.kind, 'applied')
  assert.deepEqual([shown.chance, shown.upset], [0.1, true])
  for (const invalid of [{ seriesState: 'unknown' as const }, { seriesWinsA: 1, seriesWinsB: 0 }, { bestOf: 1 as const }]) {
    const change = seriesRatingChange({ ...series, ...invalid }, true)
    assert.equal('chance' in change ? change.chance : undefined, undefined)
  }
})
