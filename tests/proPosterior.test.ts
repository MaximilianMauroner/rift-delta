import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { buildStaticSnapshot } from '../scripts/build-static-snapshot'
import {
  posteriorLeagues,
  posteriorOdds,
  posteriorStandings,
  projectWalkForwardPredictions,
  parseProPublication,
  proRulesVersion,
  type ProPublication,
} from '../src/domains/rankings/internal/projections/proPosterior'
import { summarizePredictions } from '../src/domains/rankings/internal/projections/predictionModel'
import type { LeagueStrength, LeagueStrengthHistoryPoint, MatchRecord, PregamePrediction, TeamHistoryPoint, TeamStanding } from '../src/domains/rankings/types'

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

    assert.equal(gen.rating, 1710)
    assert.equal(gen.previousRating, 1620)
    assert.equal(gen.delta, 90)
    assert.deepEqual(gen.history.map((p) => p.rating), [1620, 1710])
    assert.deepEqual(t1.history.map((p) => p.rating), [1660, 1650])
    // On 2026-03-01 T1 (1660) led Gen.G (1620); by 2026-11-14 Gen.G (1710) led T1 (1650).
    assert.equal(t1.history[0].rank, 1)
    assert.equal(gen.history[0].rank, 2)
    assert.equal(gen.history[1].rank, 1)
    assert.equal(t1.history[1].rank, 2)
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
    assert.deepEqual(gen.history.map((p) => p.rating), [1712, 1706])
    assert.deepEqual(gen.history.map((p) => p.delta), [12, -6])
  })

  it('projects historical checkpoint scopes using asOfDate', () => {
    const standings = [
      makeStanding('Gen.G', [makePoint('2026-03-01', 2100, 1)]),
      makeStanding('T1', [makePoint('2026-03-01', 2000, 2)]),
    ]
    const checkpoint = posteriorStandings(standings, samplePro, '2026-12-15T21:00:00Z', { asOfDate: '2026-03-15' })
    assert.equal(checkpoint.find((s) => s.team === 'Gen.G')!.rating, 1620)
    assert.equal(checkpoint.find((s) => s.team === 'T1')!.rating, 1660)
  })

  it('overlays P1 league strength history onto leagues and leagueHistory', () => {
    const leagues = [{ league: 'LCK', region: 'LCK', score: 2000 }] as unknown as LeagueStrength[]
    const leagueHistory = [
      { date: '2026-03-01', league: 'LCK', score: 1950, delta: 0 },
      { date: '2026-11-14', league: 'LCK', score: 2000, delta: 50 },
    ] as unknown as LeagueStrengthHistoryPoint[]

    const res = posteriorLeagues(leagues, leagueHistory, samplePro)
    assert.equal(res.leagues[0].score, 1615)
    assert.deepEqual(res.leagueHistory.map((p) => p.score), [1580, 1615])
    assert.equal(res.leagueHistory[1].delta, 35)
  })

  it('projects P1 pregame probabilities onto walk-forward predictions and summary model metadata', () => {
    const matches = [
      { id: 'm1', sourceGameId: 'G1', teamA: 'Gen.G', teamB: 'T1', winner: 'Gen.G' },
      { id: 'm2', sourceGameId: 'G2', teamA: 'T1', teamB: 'Gen.G', winner: 'Gen.G' },
    ] as unknown as MatchRecord[]
    const basePredictions = [
      {
        id: 'm1', seriesId: 's1', date: '2026-03-01', event: 'LCK', bestOf: 3,
        teamA: 'Gen.G', teamB: 'T1', actualWinner: 'Gen.G', predictedWinner: 'T1',
        teamAGameWinProbability: 0.45, teamBGameWinProbability: 0.55,
        teamASeriesWinProbability: 0.45, teamBSeriesWinProbability: 0.55,
        teamAExpectedSeriesPoints: 0.45, teamBExpectedSeriesPoints: 0.55,
        teamAGameWinProbabilityTeamOnly: 0.45, teamBGameWinProbabilityTeamOnly: 0.55,
        teamASeriesWinProbabilityTeamOnly: 0.45, teamBSeriesWinProbabilityTeamOnly: 0.55,
        teamAGameWinProbabilityExecutionBaseline: 0.45, teamBGameWinProbabilityExecutionBaseline: 0.55,
        teamASeriesWinProbabilityExecutionBaseline: 0.45, teamBSeriesWinProbabilityExecutionBaseline: 0.55,
        uncertaintyPenalty: 0, teamARating: 1600, teamBRating: 1600,
        teamAUncertainty: 50, teamBUncertainty: 50,
        teamAPregameWins: 1, teamAPregameLosses: 0, teamBPregameWins: 1, teamBPregameLosses: 0,
        teamAPlayerRatingAdjustment: 0, teamBPlayerRatingAdjustment: 0,
        teamASideAdjustment: 0, teamBSideAdjustment: 0,
        teamAPlayerRatingCoverage: 1, teamBPlayerRatingCoverage: 1,
        teamALineupEvidenceBasis: 'observed-game-roster', teamBLineupEvidenceBasis: 'observed-game-roster',
        teamALineupFreshnessWeight: 1, teamBLineupFreshnessWeight: 1,
        teamAGameWinProbabilityPlayerAdjusted: 0.45, teamBGameWinProbabilityPlayerAdjusted: 0.55,
        teamASeriesWinProbabilityPlayerAdjusted: 0.45, teamBSeriesWinProbabilityPlayerAdjusted: 0.55,
        playerRatingPredictionWeight: 0,
        teamAExecutionResidualAdjustment: 0, teamBExecutionResidualAdjustment: 0,
        teamAGameWinProbabilityExecutionAdjusted: 0.45, teamBGameWinProbabilityExecutionAdjusted: 0.55,
        teamASeriesWinProbabilityExecutionAdjusted: 0.45, teamBSeriesWinProbabilityExecutionAdjusted: 0.55,
        executionResidualPredictionWeight: 0,
        variants: {
          published: {
            teamAGameWinProbability: 0.45, teamBGameWinProbability: 0.55,
            teamASeriesWinProbability: 0.45, teamBSeriesWinProbability: 0.55,
          },
        }, segments: ['bo3-bo5'], trainingMatchCount: 10,
        modelVersion: 'transparent-power-index-v0.2.0', modelConfigHash: 'legacy',
      },
      {
        id: 'm2', seriesId: 's1', date: '2026-03-01', event: 'LCK', bestOf: 3,
        teamA: 'T1', teamB: 'Gen.G', actualWinner: 'Gen.G', predictedWinner: 'T1',
        teamAGameWinProbability: 0.52, teamBGameWinProbability: 0.48,
        teamASeriesWinProbability: 0.52, teamBSeriesWinProbability: 0.48,
        teamAExpectedSeriesPoints: 0.52, teamBExpectedSeriesPoints: 0.48,
        teamAGameWinProbabilityTeamOnly: 0.52, teamBGameWinProbabilityTeamOnly: 0.48,
        teamASeriesWinProbabilityTeamOnly: 0.52, teamBSeriesWinProbabilityTeamOnly: 0.48,
        teamAGameWinProbabilityExecutionBaseline: 0.52, teamBGameWinProbabilityExecutionBaseline: 0.48,
        teamASeriesWinProbabilityExecutionBaseline: 0.52, teamBSeriesWinProbabilityExecutionBaseline: 0.48,
        uncertaintyPenalty: 0, teamARating: 1600, teamBRating: 1600,
        teamAUncertainty: 50, teamBUncertainty: 50,
        teamAPregameWins: 1, teamAPregameLosses: 0, teamBPregameWins: 1, teamBPregameLosses: 0,
        teamAPlayerRatingAdjustment: 0, teamBPlayerRatingAdjustment: 0,
        teamASideAdjustment: 0, teamBSideAdjustment: 0,
        teamAPlayerRatingCoverage: 1, teamBPlayerRatingCoverage: 1,
        teamALineupEvidenceBasis: 'observed-game-roster', teamBLineupEvidenceBasis: 'observed-game-roster',
        teamALineupFreshnessWeight: 1, teamBLineupFreshnessWeight: 1,
        teamAGameWinProbabilityPlayerAdjusted: 0.52, teamBGameWinProbabilityPlayerAdjusted: 0.48,
        teamASeriesWinProbabilityPlayerAdjusted: 0.52, teamBSeriesWinProbabilityPlayerAdjusted: 0.48,
        playerRatingPredictionWeight: 0,
        teamAExecutionResidualAdjustment: 0, teamBExecutionResidualAdjustment: 0,
        teamAGameWinProbabilityExecutionAdjusted: 0.52, teamBGameWinProbabilityExecutionAdjusted: 0.48,
        teamASeriesWinProbabilityExecutionAdjusted: 0.52, teamBSeriesWinProbabilityExecutionAdjusted: 0.48,
        executionResidualPredictionWeight: 0,
        variants: {
          published: {
            teamAGameWinProbability: 0.45, teamBGameWinProbability: 0.55,
            teamASeriesWinProbability: 0.45, teamBSeriesWinProbability: 0.55,
          },
        }, segments: ['bo3-bo5'], trainingMatchCount: 10,
        modelVersion: 'transparent-power-index-v0.2.0', modelConfigHash: 'legacy',
      },
    ] as unknown as PregamePrediction[]
    const pro: ProPublication = {
      ...samplePro,
      gamePredictions: {
        G1: ['Gen.G', 0.72], // teamA is blue
        G2: ['Gen.G', 0.68], // teamB is blue -> teamA (T1) gets 0.32
      },
    }
    const projected = projectWalkForwardPredictions(basePredictions, matches, pro)
    assert.equal(projected[0].teamAGameWinProbability, 0.72)
    assert.equal(projected[0].variants.published.teamAGameWinProbability, 0.72)
    assert.equal(projected[0].variants.published.teamBGameWinProbability, 0.28)
    assert.equal(projected[0].predictedWinner, 'Gen.G')
    assert.equal(projected[1].teamAGameWinProbability, 0.32)
    assert.equal(projected[1].teamBGameWinProbability, 0.68)
    assert.equal(projected[1].predictedWinner, 'Gen.G')
    assert.equal(projected[0].modelVersion, 'p1-state-space-v1')

    const metrics = summarizePredictions(projected, { version: pro.modelVersion, configHash: pro.modelConfigHash })
    assert.equal(metrics.modelVersion, 'p1-state-space-v1')
    assert.equal(metrics.modelConfigHash, 'abc123')
    assert.equal(metrics.accuracy, 1)
  })

  it('excludes unmatched games regardless of final calibration', () => {
    const predictions = [
      { id: 'missing', date: '2026-03-02', teamA: 'Gen.G', teamB: 'T1' },
    ] as PregamePrediction[]
    const matches = [{ id: 'missing', sourceGameId: 'absent' }] as MatchRecord[]
    for (const raw of [0, 0.2]) {
      const pro = {
        ...samplePro,
        gamePredictions: {},
        history: { 'Gen.G': { '2026-03-01': 1550 }, T1: { '2026-03-01': 1500 } },
        meta: [0, raw, 0],
      }
      assert.deepEqual(projectWalkForwardPredictions(predictions, matches, pro), [])
    }
  })

  it('uses dated uncertaintyHistory on checkpoints and priorDefault for unseen teams', () => {
    const pro: ProPublication = {
      ...samplePro,
      uncertaintyHistory: {
        'Gen.G': { '2026-03-01': 38, '2026-11-14': 26 },
        'T1': { '2026-03-01': 42, '2026-11-14': 29 },
      },
      priorDefault: {
        predictiveRating: 1500,
        predictiveUncertainty: 95,
        withinLeagueUncertainty: 55,
        leagueBridgeUncertainty: 75,
        league: 'unknown',
        leagueVariance: 2.0,
        rawLogit: 0,
      },
    }
    const standings = [
      makeStanding('Gen.G', [makePoint('2026-03-01', 2100, 1), makePoint('2026-11-14', 2275, 1)]),
      makeStanding('Newcomer', [makePoint('2026-11-14', 1800, 2)]),
    ]
    const full = posteriorStandings(standings, pro, '2026-12-15T21:00:00Z')
    const gen = full.find((s) => s.team === 'Gen.G')!
    const newcomer = full.find((s) => s.team === 'Newcomer')!
    assert.deepEqual(gen.history.map((p) => p.ratingComponents.uncertainty), [38, 26])
    assert.equal(newcomer.rating, 1500)
    assert.equal(newcomer.uncertainty, 95)
    assert.equal(newcomer.eligibility.eligible, false, 'teams unknown to P1 must be unranked instead of ranking at the default prior')
    assert.ok(newcomer.eligibility.reasons.includes('high-uncertainty'))
    assert.equal(gen.eligibility.eligible, true)

    const checkpoint = posteriorStandings(standings, pro, '2026-12-15T21:00:00Z', { asOfDate: '2026-03-15' })
    assert.equal(checkpoint.find((s) => s.team === 'Gen.G')!.uncertainty, 38)
  })

  it('keeps past ranks of teams that are inactive today and puts only P1-unknown teams last', () => {
    const row = { predictiveRating: 1500, predictiveUncertainty: 40, league: 'LCK', leagueVariance: 0.2, rawLogit: 0 }
    const pro: ProPublication = {
      ...samplePro,
      teams: { Retired: row, Active: row },
      history: { Retired: { '2025-03-01': 2100 }, Active: { '2025-03-01': 1600 } },
      uncertaintyHistory: undefined, gameHistory: undefined,
      priorDefault: { ...row, league: 'unknown', predictiveRating: 1900 },
    }
    const retired = makeStanding('Retired', [makePoint('2025-03-01', 2100, 1)])
    retired.eligibility = { ...retired.eligibility, eligible: false }
    const projected = posteriorStandings([
      retired,
      makeStanding('Active', [makePoint('2025-03-01', 1600, 2)]),
      makeStanding('Unknown Roster', [makePoint('2025-03-01', 1900, 3)]),
    ], pro, '2026-12-15T21:00:00Z')
    assert.deepEqual(projected.map(({ team, history }) => [team, history[0].rank]), [['Retired', 1], ['Active', 2], ['Unknown Roster', 3]])
  })

  it('keeps Dplus KIA rated even when pro.json keys its alias and leaves unknown P1 teams unranked below rated teams', () => {
    const pro: ProPublication = {
      ...samplePro,
      teams: {
        'Dplus Kia': { predictiveRating: 1420, predictiveUncertainty: 40, league: 'LCK', leagueVariance: 0.2, rawLogit: -0.2 },
        'Vivo Keyd Stars': { predictiveRating: 1460, predictiveUncertainty: 45, league: 'CBLOL', leagueVariance: 0.3, rawLogit: -0.1 },
      },
      priorDefault: {
        predictiveRating: 1500,
        predictiveUncertainty: 80,
        league: 'unknown',
        leagueVariance: 1.5,
        rawLogit: 0,
      },
    }
    const standings = [
      makeStanding('Dplus KIA', [makePoint('2026-03-01', 1420, 2)]),
      makeStanding('Vivo Keyd Stars', [makePoint('2026-03-01', 1460, 1)]),
      makeStanding('Unknown Roster', [makePoint('2026-03-01', 1500, 3)]),
    ]
    const projected = posteriorStandings(standings, pro, '2026-12-15T21:00:00Z')
    const dk = projected.find((s) => s.team === 'Dplus KIA')!
    const vks = projected.find((s) => s.team === 'Vivo Keyd Stars')!
    const unknown = projected.find((s) => s.team === 'Unknown Roster')!
    assert.equal(dk.eligibility.eligible, true)
    assert.equal(dk.rating, 1420)
    assert.equal(vks.eligibility.eligible, true)
    assert.equal(vks.rating, 1460)
    assert.equal(unknown.eligibility.eligible, false)
  })

  it('computes calibrated P1 uncertainty bands with same-league variance cancellation', () => {
    const a = { predictiveRating: 1650, predictiveUncertainty: 45, league: 'LCK', leagueVariance: 0.3, rawLogit: 0.6 }
    const bSame = { predictiveRating: 1600, predictiveUncertainty: 45, league: 'LCK', leagueVariance: 0.3, rawLogit: 0.4 }
    const bCross = { ...bSame, league: 'LPL' }
    const same = posteriorOdds(a, bSame, samplePro, 3, 0)
    const cross = posteriorOdds(a, bCross, samplePro, 3, 0)
    const sameWidth = same.uncertaintyBand.teamASeriesWinProbability.upper - same.uncertaintyBand.teamASeriesWinProbability.lower
    const crossWidth = cross.uncertaintyBand.teamASeriesWinProbability.upper - cross.uncertaintyBand.teamASeriesWinProbability.lower
    assert.ok(sameWidth > 0 && sameWidth < crossWidth)
    assert.ok(same.uncertaintyBand.teamASeriesWinProbability.lower < same.series)
    assert.ok(same.series < same.uncertaintyBand.teamASeriesWinProbability.upper)
  })
})

it('refuses a Pro file built under other rules, and knows the same version as the pipeline', async () => {
  const file = (rulesVersion?: number) => JSON.stringify({ ...samplePro, rulesVersion })
  assert.equal(parseProPublication(file(proRulesVersion)).rulesVersion, proRulesVersion)
  assert.throws(() => parseProPublication(file()), /rules none/)
  assert.throws(() => parseProPublication(file(proRulesVersion - 1)), /Rebuild it/)
  const pipeline = await readFile(new URL('../tools/ml/rift_ml/lake/pro.py', import.meta.url), 'utf8')
  assert.match(pipeline, new RegExp(`^RULES_VERSION = ${proRulesVersion}$`, 'm'))
})

it('refuses an outdated Pro file before the site build writes anything', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pro-rules-'))
  try {
    const proJsonPath = join(folder, 'pro.json')
    const reconciliationOutput = join(folder, 'reconciliation.json')
    await writeFile(proJsonPath, JSON.stringify({ ...samplePro, rulesVersion: undefined }))
    await assert.rejects(buildStaticSnapshot({
      proJsonPath,
      reconciliationOutput,
      output: join(folder, 'snapshot.json'),
      publicDataDir: join(folder, 'public'),
      sourceData: { importedMatches: [], matches: [], teams: {}, mergedTeams: {} } as never,
      silent: true,
    }), /rules none/)
    await assert.rejects(access(reconciliationOutput), { code: 'ENOENT' })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
