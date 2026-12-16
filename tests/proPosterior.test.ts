import { describe, expect, it } from 'vitest'
import {
  posteriorLeagues,
  posteriorStandings,
  type ProPublication,
} from '../src/domains/rankings/internal/projections/proPosterior'
import type { LeagueStrength, LeagueStrengthHistoryPoint, TeamHistoryPoint, TeamStanding } from '../src/domains/rankings/types'

function makePoint(date: string, rating: number, rank: number): TeamHistoryPoint {
  return {
    date,
    event: 'LCK',
    opponent: 'Other',
    rating,
    baseRating: rating,
    leagueAdjustment: 0,
    sideAdjustment: 0,
    ratingComponents: {
      leagueAnchor: 1500,
      teamStableOffset: rating - 1500,
      rosterPriorOffset: 0,
      momentum: 0,
      contextAdjustment: 0,
      uncertainty: 50,
    },
    ratingUpdate: {} as TeamHistoryPoint['ratingUpdate'],
    rank,
    delta: 10,
    tier: 'regional-regular',
    result: 'W',
    source: {
      provider: 'oracles-elixir',
      seriesState: 'completed',
      seriesOutcome: 1,
    } as TeamHistoryPoint['source'],
  }
}

function makeStanding(team: string, history: TeamHistoryPoint[]): TeamStanding {
  const latest = history[history.length - 1]
  return {
    team,
    code: team.slice(0, 3).toUpperCase(),
    league: 'LCK',
    region: 'LCK',
    rating: latest.rating,
    previousRating: history[0].rating,
    delta: 0,
    baseRating: latest.rating,
    leagueAdjustment: 0,
    uncertainty: 50,
    rank: 1,
    wins: 10,
    losses: 2,
    games: 12,
    matches: 6,
    seriesWins: 5,
    seriesLosses: 1,
    winRate: 5 / 6,
    history,
    ratingComponents: latest.ratingComponents,
    eligibility: { eligible: true, status: 'eligible', reasons: [] },
  } as unknown as TeamStanding
}

const samplePro: ProPublication = {
  modelVersion: 'p1-state-space-v1',
  modelConfigHash: 'abc123',
  throughMs: Date.parse('2026-11-14T00:00:00Z'),
  asOfMs: Date.parse('2026-11-14T00:00:00Z'),
  meta: [-0.15, 0.18, -0.1],
  edge: 0.01,
  quadrature: [[0, 1]],
  teams: {
    'Gen.G': { predictiveRating: 1710, predictiveUncertainty: 51, league: 'LCK', leagueVariance: 0.3, rawLogit: 0.8 },
    'T1': { predictiveRating: 1650, predictiveUncertainty: 52, league: 'LCK', leagueVariance: 0.3, rawLogit: 0.5 },
  },
  history: {
    'Gen.G': { '2026-03-01': 1620, '2026-11-14': 1710 },
    'T1': { '2026-03-01': 1660, '2026-11-14': 1650 },
  },
  leagueHistory: {
    LCK: { '2026-03-01': 1580, '2026-11-14': 1615 },
  },
}

describe('proPosterior history and checkpoints', () => {
  it('overlays P1 daily history ratings and recomputes per-date ranks', () => {
    const standings = [
      makeStanding('Gen.G', [makePoint('2026-03-01', 2100, 1), makePoint('2026-11-14', 2275, 1)]),
      makeStanding('T1', [makePoint('2026-03-01', 2000, 2), makePoint('2026-11-14', 2080, 2)]),
    ]
    const projected = posteriorStandings(standings, samplePro, '2026-12-15T21:00:00Z')
    const gen = projected.find((s) => s.team === 'Gen.G')!
    const t1 = projected.find((s) => s.team === 'T1')!

    expect(gen.rating).toBe(1710)
    expect(gen.previousRating).toBe(1620)
    expect(gen.delta).toBe(90)
    expect(gen.history.map((p) => p.rating)).toEqual([1620, 1710])
    expect(t1.history.map((p) => p.rating)).toEqual([1660, 1650])
    // On 2026-03-01 T1 (1660) led Gen.G (1620); by 2026-11-14 Gen.G (1710) led T1 (1650).
    expect(t1.history[0].rank).toBe(1)
    expect(gen.history[0].rank).toBe(2)
    expect(gen.history[1].rank).toBe(1)
    expect(t1.history[1].rank).toBe(2)
  })

  it('uses the per-game P1 update for match impact when the game is known', () => {
    const first = makePoint('2026-11-14', 2100, 1)
    const second = makePoint('2026-11-14', 2275, 1)
    first.source = { ...first.source, gameId: 'G1' }
    second.source = { ...second.source, gameId: 'G2' }
    const standings = [makeStanding('Gen.G', [first, second]), makeStanding('T1', [makePoint('2026-11-14', 2080, 2)])]
    const pro: ProPublication = { ...samplePro, gameHistory: { 'Gen.G': { G1: [1700, 1712], G2: [1712, 1706] } } }
    const gen = posteriorStandings(standings, pro, '2026-12-15T21:00:00Z').find((s) => s.team === 'Gen.G')!
    // Both games share a day, so the daily lookup alone would give both 1710 and hide the drop.
    expect(gen.history.map((p) => p.rating)).toEqual([1712, 1706])
    expect(gen.history.map((p) => p.delta)).toEqual([12, -6])
  })

  it('projects historical checkpoint scopes using asOfDate', () => {
    const standings = [
      makeStanding('Gen.G', [makePoint('2026-03-01', 2100, 1)]),
      makeStanding('T1', [makePoint('2026-03-01', 2000, 2)]),
    ]
    const checkpoint = posteriorStandings(standings, samplePro, '2026-12-15T21:00:00Z', { asOfDate: '2026-03-15' })
    expect(checkpoint.find((s) => s.team === 'Gen.G')!.rating).toBe(1620)
    expect(checkpoint.find((s) => s.team === 'T1')!.rating).toBe(1660)
  })

  it('overlays P1 league strength history onto leagues and leagueHistory', () => {
    const leagues = [{ league: 'LCK', region: 'LCK', score: 2000 }] as unknown as LeagueStrength[]
    const leagueHistory = [
      { date: '2026-03-01', league: 'LCK', score: 1950, delta: 0 },
      { date: '2026-11-14', league: 'LCK', score: 2000, delta: 50 },
    ] as unknown as LeagueStrengthHistoryPoint[]

    const res = posteriorLeagues(leagues, leagueHistory, samplePro)
    expect(res.leagues[0].score).toBe(1615)
    expect(res.leagueHistory.map((p) => p.score)).toEqual([1580, 1615])
    expect(res.leagueHistory[1].delta).toBe(35)
  })
})
