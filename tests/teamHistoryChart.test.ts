import assert from 'node:assert/strict'
import test from 'node:test'
import { powerWaveSegments, chartPointFromHistoryPoint, dailyChartPointsFromHistory, deriveDailyRankSeries, internationalChartEvents, tournamentChartPoints } from '../src/views/rankings/teamHistoryChart.ts'
import { powerTimeline } from '../src/views/rankings/trajectory.ts'
import type { PublicTournamentMovementIndexEntry } from '../src/domains/rankings/types.ts'
import { formatChartInfluence, powerChangeFor } from '../src/shared/chartPoints.ts'
import type { TeamHistorySeries } from '../src/domains/rankings/internal/projections/snapshot.ts'

type HistoryPoint = TeamHistorySeries['points'][number]

/** A series whose current standing is its last recorded point. */
function seriesEndingAtLastPoint(points: HistoryPoint[]): TeamHistorySeries {
  const [asOf, rating, rank] = points.at(-1)!
  return { team: 'Alpha', points, currentStanding: { asOf, rating, rank, lastMatchRating: rating, adjustment: 0 } }
}

test('chart point conversion expands compact model context for tooltip display', () => {
  const point = chartPointFromHistoryPoint([
    '2026-06-14',
    1612,
    2,
    {
      event: 'LCK 2026 Rounds 1-2',
      opponent: 'Gen.G',
      result: 'W',
      wins: 3,
      losses: 2,
      delta: 11,
      model: {
        e: 0.778,
        r: 0.222,
        v: 4.8,
        s: 1.12,
        a: [['s', 4], ['l', 2], ['p', -4.9], ['f', 0.4]],
        c: [1509, 57, 40, 1.1, 0],
      },
    },
  ])

  assert.equal(point.detail?.model?.expectedWinProbability, 0.778)
  assert.equal(point.detail?.model?.residual, 0.222)
  assert.equal(point.detail?.model?.attribution?.[0]?.label, 'Team strength')
  assert.equal(point.detail?.model?.attribution?.[1]?.label, 'League strength')
  assert.deepEqual(point.detail?.model?.attribution?.map((entry) => [entry.key, entry.value]), [
    ['stable', 4],
    ['league', 2],
    ['placement', -4.9],
    ['form', 0.4],
  ])
  assert.deepEqual(point.detail?.model?.components?.map((entry) => [entry.key, entry.value]), [
    ['league', 1509],
    ['stable', 57],
    ['roster', 40],
    ['form', 1.1],
    ['context', 0],
  ])
  assert.equal(point.detail?.model?.components?.[0]?.label, 'League strength')
})

test('daily chart aggregation preserves same-day matches and reconciles visible movement', () => {
  const points: HistoryPoint[] = [
    [
      '2026-06-01',
      1500,
      4,
      { event: 'Opening', opponent: 'Alpha', result: 'W', wins: 1, losses: 0, delta: 3, model: { a: [['s', 3]], c: [1500, 0, 40, 0, 0] } },
    ],
    [
      '2026-06-02',
      1510,
      3,
      { event: 'Cup', opponent: 'Beta', result: 'W', wins: 1, losses: 0, delta: 10, model: { a: [['s', 6], ['f', 4]], c: [1500, 6, 40, 4, 0] } },
    ],
    [
      '2026-06-02',
      1507,
      4,
      { event: 'Cup', opponent: 'Gamma', result: 'L', wins: 0, losses: 1, delta: -3, model: { a: [['s', -2], ['f', -1]], c: [1500, 4, 40, 3, 0] } },
    ],
  ]

  const daily = dailyChartPointsFromHistory(seriesEndingAtLastPoint(points))

  assert.equal(daily.length, 2)
  assert.equal(daily[1].y, 1507)
  assert.equal(daily[1].detail?.visibleDelta, 7)
  assert.equal(daily[1].detail?.delta, 7)
  assert.equal(daily[1].detail?.dayMatchCount, 2)
  assert.equal(daily[1].detail?.dayMatches?.map((match) => match.opponent).join(','), 'Beta,Gamma')
  assert.deepEqual(daily[1].detail?.model?.attribution?.map((entry) => [entry.key, entry.value]), [
    ['stable', 4],
    ['form', 3],
  ])
  assert.deepEqual(daily[1].detail?.model?.componentAttribution?.map((entry) => [entry.key, entry.value]), [
    ['stable', 4],
    ['form', 3],
  ])
})

test('daily chart aggregation contains match results only', () => {
  const points: HistoryPoint[] = [
    [
      '2026-06-01',
      1500,
      4,
      { event: 'Opening', opponent: 'Alpha', result: 'W', wins: 1, losses: 0, delta: 3, model: { c: [1500, 0, 40, 0, 0] } },
    ],
    [
      '2026-06-02',
      1510,
      3,
      { event: 'MSI 2026', opponent: 'Team Liquid', result: 'W', wins: 3, losses: 0, delta: 6, model: { e: 0.778, c: [1500, 6, 40, 4, 0] } },
    ],
  ]

  const daily = dailyChartPointsFromHistory(seriesEndingAtLastPoint(points))

  assert.equal(daily[1].y, 1510)
  assert.equal(daily[1].detail?.visibleDelta, 10)
  assert.equal(daily[1].detail?.kind, 'match')
  assert.equal(daily[1].detail?.delta, 6)
  assert.equal(daily[1].detail?.opponent, 'Team Liquid')
  assert.equal(daily[1].detail?.model?.expectedWinProbability, 0.778)
})

test('tournament boundaries remain annotations instead of counted match results', () => {
  const points: HistoryPoint[] = [
    ['2026-07-01', 1500, 4, { kind: 'tournament-start', event: 'MSI 2026 start' }],
    ['2026-07-01', 1512, 3, { kind: 'match', event: 'MSI 2026', opponent: 'Alpha', result: 'W', delta: 12 }],
    ['2026-07-10', 1520, 2, { kind: 'tournament-today', event: 'MSI 2026 today' }],
  ]

  const daily = dailyChartPointsFromHistory(seriesEndingAtLastPoint(points))

  assert.equal(daily[0]?.detail?.dayMatchCount, 1)
  assert.equal(daily[0]?.detail?.dayMatches?.[0]?.kind, 'tournament-start')
  assert.equal(daily[1]?.detail?.kind, 'tournament-today')
  assert.equal(formatChartInfluence(daily[1]?.detail), 'MSI 2026 today')
})


test('rank chart keeps Power match annotations separate from unchanged rank', () => {
  const history = { alpha: seriesEndingAtLastPoint([
    ['2026-03-18', 2000, 1, { delta: 10, opponent: 'Beta', result: 'W' }],
    ['2026-03-19', 1974, 1, { delta: -26, opponent: 'Beta', result: 'L' }],
  ]) }
  const detail = deriveDailyRankSeries(history).get('alpha')?.[1].detail
  assert.equal(detail?.visibleDelta, 0)
  assert.equal(detail?.visibleDeltaUnit, 'rank')
  assert.equal(detail?.delta, -26)
  assert.equal(powerChangeFor(detail), undefined)
  assert.match(formatChartInfluence(detail)!, /match impact −26 Power/)
})

test('tournament rank movement never reconciles Power attribution as rank positions', () => {
  const points: HistoryPoint[] = [
    ['2026-07-01', 2000, 1, { kind: 'tournament-start' }],
    ['2026-07-02', 1974, 1, { result: 'L', delta: -26, model: { a: [['s', -26]] } }],
  ]
  const rank = tournamentChartPoints(points, 'rank')[1]
  assert.equal(rank.y, 1)
  assert.equal(rank.detail?.visibleDelta, 0)
  assert.equal(rank.detail?.visibleDeltaUnit, 'rank')
  assert.equal(powerChangeFor(rank.detail), undefined)
  const power = tournamentChartPoints(points, 'rating')[1]
  assert.equal(power.detail?.visibleDelta, -26)
  assert.equal(power.detail?.visibleDeltaUnit, 'power')
  assert.deepEqual(powerChangeFor(power.detail), { total: -26, match: -26, other: 0 })
})

test('the Power chart and its summary end on the current standing the header shows', () => {
  // G2 on 2026 data through Oct 6: header 2,070, last match Sep 20 at 2,011, context edge +59.1.
  const g2: TeamHistorySeries = {
    team: 'G2 Esports',
    points: [
      ['2026-09-06', 2002, 6, { opponent: 'Karmine Corp', result: 'W', delta: 16, model: { c: [1631, 165.8, 203.8, 1.6, 0] } }],
      ['2026-09-20', 2011, 6, { opponent: 'Movistar KOI', result: 'W', delta: 13, model: { c: [1631, 172.3, 203.8, 3.6, 0] } }],
    ],
    currentStanding: { asOf: '2026-10-06', rating: 2070, rank: 5, lastMatchRating: 2011, adjustment: 59, model: { c: [1631, 172.3, 203.8, 3.6, 59.1] } },
  }

  const power = dailyChartPointsFromHistory(g2)
  const end = power.at(-1)!
  assert.equal(end.y, 2070)
  assert.equal(end.t, Date.parse('2026-10-06'))
  assert.equal(end.detail?.kind, 'current-standing')
  assert.deepEqual(end.detail?.model?.componentAttribution?.map((entry) => [entry.key, entry.value]), [['context', 59.1]])
  assert.deepEqual(powerChangeFor(end.detail), { total: 59, other: 59 })
  assert.deepEqual(deriveDailyRankSeries({ g2 }).get('g2')?.map((point) => point.y), [6, 6, 5])
  assert.equal(formatChartInfluence(end.detail), 'Current Power, as the rankings show it')
  assert.equal(formatChartInfluence(deriveDailyRankSeries({ g2 }).get('g2')?.at(-1)?.detail), 'Current rank, as the rankings show it')
  assert.deepEqual(powerTimeline(g2).at(-1), ['2026-10-06', 2070, 5])
})

test('a same-day standing adjustment follows the day\'s last match instead of replacing it', () => {
  const series: TeamHistorySeries = {
    team: 'G2 Esports',
    points: [
      ['2026-09-06', 2002, 6, { opponent: 'Karmine Corp', result: 'W', delta: 16 }],
      ['2026-09-20', 2011, 6, { opponent: 'Movistar KOI', result: 'W', delta: 13 }],
    ],
    currentStanding: { asOf: '2026-09-20', rating: 2070, rank: 5, lastMatchRating: 2011, adjustment: 59 },
  }
  const power = dailyChartPointsFromHistory(series)
  assert.deepEqual(power.map((point) => point.y), [2002, 2011, 2070])
  assert.equal(power[1].detail?.opponent, 'Movistar KOI')
  assert.ok(power[2].t > power[1].t)
})

test('a win keeps its positive match impact when Power fell since the previous point', () => {
  // G2 3-0 Team Vitality: match impact +10, but form decay left the rating only +3 above Aug 24.
  const points: HistoryPoint[] = [
    ['2026-08-24', 1982, 8, { opponent: 'GiantX', result: 'L', delta: -19, model: { c: [1631, 152.8, 203.8, -5.5, 0] } }],
    ['2026-09-05', 1975, 7, { opponent: 'Team Vitality', result: 'W', wins: 3, losses: 0, delta: 10, model: { c: [1631, 152.8, 203.8, -11.6, 0] } }],
  ]
  const detail = dailyChartPointsFromHistory(seriesEndingAtLastPoint(points))[1].detail
  const change = powerChangeFor(detail)
  assert.deepEqual(change, { total: -7, match: 10, other: -17 })
  assert.equal(change!.match! + change!.other, change!.total)
  assert.equal(formatChartInfluence(detail), 'W 3-0 vs Team Vitality · match impact +10 Power')
})

test('loading another team does not renumber published historical ranks', () => {
  const alpha: TeamHistorySeries = { team: 'Alpha', currentStanding: { asOf: '2026-03-19', rating: 2010, rank: 9, lastMatchRating: 2010, adjustment: 0 }, points: [
    ['2026-03-18', 2000, 12],
    ['2026-03-19', 2010, 9],
  ] }
  const beta: TeamHistorySeries = { team: 'Beta', currentStanding: { asOf: '2026-03-19', rating: 2110, rank: 3, lastMatchRating: 2110, adjustment: 0 }, points: [
    ['2026-03-18', 2100, 4],
    ['2026-03-19', 2110, 3],
  ] }
  const alone = deriveDailyRankSeries({ alpha }).get('alpha')!
  const together = deriveDailyRankSeries({ alpha, beta }).get('alpha')!
  assert.deepEqual(alone.map((point) => point.y), [12, 9])
  assert.deepEqual(together, alone)
  assert.equal(alone[1].detail?.visibleDelta, -3)
  assert.equal(alone[1].detail?.visibleDeltaUnit, 'rank')
})

test('rank history uses the last recorded rank of each day and skips invalid ranks', () => {
  const alpha: TeamHistorySeries = { team: 'Alpha', currentStanding: { asOf: '2026-03-20', rating: 2020, rank: 61, lastMatchRating: 2020, adjustment: 0 }, points: [
    ['2026-03-18', 2000, 70],
    ['2026-03-18', 2010, 65],
    ['2026-03-19', 2010, 0],
    ['2026-03-20', 2020, 61],
  ] }
  assert.deepEqual(deriveDailyRankSeries({ alpha }).get('alpha')?.map((point) => point.y), [65, 61])
})

test('event bands cover every played day and only the three Riot internationals', () => {
  const entry = (family: PublicTournamentMovementIndexEntry['family'], dates: Partial<PublicTournamentMovementIndexEntry>) => ({
    id: `${family}:2026`, family, season: '2026', label: family, status: 'completed', startDate: '2026-06-20', boundaryDate: '2026-07-12',
    ratedThroughDate: '2026-07-12', dataLag: false, participantCount: 10, url: '/data/history/tournament-moves/x.json', ...dates,
  }) as PublicTournamentMovementIndexEntry
  const events = internationalChartEvents([
    entry('msi', { scheduledEndDate: '2026-06-28' }),
    entry('worlds', { startDate: '2026-10-01', boundaryDate: '2026-10-20', scheduledEndDate: '2026-11-08', status: 'ongoing' }),
    entry('ewc', {}),
  ])
  assert.deepEqual(events.map((event) => [event.label, new Date(event.start).toISOString().slice(0, 10), new Date(event.end).toISOString().slice(0, 10)]), [
    ['MSI', '2026-06-20', '2026-07-12'],
    ['Worlds', '2026-10-01', '2026-11-08'],
  ])
})

test('the row smooths dense Power observations but retains endpoints and both sides of long gaps', () => {
  const day = 86_400_000
  const points = Array.from({ length: 60 }, (_, i) => ({ t: (i < 30 ? i : i + 25) * day, y: 1700 + i }))
  const segments = powerWaveSegments(points)
  assert.equal(segments.length, 2)
  assert.deepEqual(segments.map(segment => [segment[0], segment.at(-1)]), [[points[0], points[29]], [points[30], points[59]]])
  assert.ok(segments.flat().length < 20)
  for (const point of segments.flat()) assert.equal(point.y, 1700 + point.t / day - (point.t >= 55 * day ? 25 : 0))
})
