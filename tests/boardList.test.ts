import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RankingSummaryStanding, TeamHistorySeries } from '../src/domains/rankings/types.ts'
import { BoardList } from '../src/views/rankings/BoardList.tsx'

const team = (name: string, rating: number, rank: number) => ({
  teamId: name.toLowerCase(), team: name, code: name.slice(0, 3).toUpperCase(), league: 'LEC', region: 'LEC', rating, uncertainty: 40,
  rank, wins: 10, losses: 5, form: ['W', 'L'], eligibility: { eligible: true, reasons: [] },
}) as unknown as RankingSummaryStanding

const rows = [team('Alpha', 2200, 1), team('Bravo', 2190, 2), team('Charlie', 2000, 3)]
function render(sortKey: 'rank' | 'wins', visible = rows.slice(1), comparing = false, history?: Record<string, TeamHistorySeries>) {
  return renderToStaticMarkup(createElement(BoardList, {
    visibleRows: visible, history, tournament: history?.alpha.points[0]?.[3]?.kind === 'tournament-start', comparing, sortKey, sortDirection: sortKey === 'rank' ? 'ascending' : 'descending',
    onSort: () => {}, scopeScoreRanks: new Map<string, number>(), pickedKeys: new Set<string>(),
    onOpen: () => {}, onToggle: () => {}, onPrepare: () => {},
  }))
}

test('the board has continuous rows and comparison is opt-in', () => {
  const html = render('rank', [...rows, team('Delta', 1980, 4)])
  assert.doesNotMatch(html, /board-gap|board-tier-row|near tie|compare-toggle/i)
  assert.equal((html.match(/class="board-rank podium"/g) ?? []).length, 3)
  assert.match(html, /class="board-rank">4</)
  assert.equal((render('wins', rows, true).match(/data-slot="compare-toggle"/g) ?? []).length, 3)
})

test('the last five series show exact scores, opponents and the overall rate', () => {
  const sample = team('Alpha', 2200, 1)
  sample.recentMatches = Array.from({ length: 6 }, (_, index) => ({
    date: '2026-03-08', event: 'Spring', opponent: `Opponent ${index}`, result: 'W', wins: 2, losses: 1, rating: 2200, delta: 3,
  }))
  const html = render('rank', [sample])
  assert.doesNotMatch(html, /Opponent 0/)
  assert.match(html, /Opponent 5/)
  assert.equal((html.match(/>2–1</g) ?? []).length, 5)
  assert.match(html, /66.7%/)
})

test('a record sort keeps every row but drops the tier headers and gaps that need rank order', () => {
  const html = render('wins', rows)
  assert.equal((html.match(/data-team-key=/g) ?? []).length, 3)
  assert.doesNotMatch(html, /tier<\/span>/)
  assert.doesNotMatch(html, /board-gap/)
})

test('tournament waves and series scores use the event points and ignore boundary markers for scores', () => {
  const html = render('rank', [rows[0]], false, {
    alpha: {
      team: 'Alpha',
      points: [
        ['2026-03-04', 2150, 3, { kind: 'tournament-start' }],
        ['2026-03-08', 2200, 1, { result: 'W', opponent: 'Bravo', wins: 3, losses: 2 }],
      ],
      currentStanding: { asOf: '2026-03-08', rating: 2200, rank: 1, lastMatchRating: 2200, adjustment: 0 },
    },
  })
  assert.match(html, /class="power-wave"/)
  assert.match(html, /vs Bravo">3–2</)
  assert.equal((html.match(/data-result=/g) ?? []).length, 1)
})

test('row history shows full dated Power, including gaps and the published adjustment, independent of rank', () => {
  const history: TeamHistorySeries = {
    team: 'Alpha',
    points: [['2026-03-01', 1990, 110], ['2026-03-03', 2000, 100]],
    currentStanding: { asOf: '2026-04-04', rating: 2020, rank: 50, lastMatchRating: 2000, adjustment: 20 },
  }
  const sample = team('Alpha', 2020, 50)
  const html = render('rank', [sample], false, { alpha: history })
  assert.match(html, /Power from 1,990 on Mar 1, 2026 to 2,020 on Apr 4, 2026/)
  assert.match(html, /stroke-dasharray="4 4"/)
  history.points[1][2] = 3
  assert.equal(render('rank', [sample], false, { alpha: history }), html)
  assert.doesNotMatch(render('rank', [sample]), /class="power-wave"/)
})
