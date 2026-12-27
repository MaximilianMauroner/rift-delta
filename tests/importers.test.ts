import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeCommunityMatchSources, type LolEsportsReferenceEvent } from '../src/domains/rankings/internal/evidence/communitySources.ts'
import { canonicalTeamNameFor, teamCodeFor } from '../src/domains/rankings/internal/evidence/teamIdentity.ts'
import { importLeaguepediaSnapshot } from '../scripts/rankings/providers/leaguepedia.ts'
import { importLolEsportsScheduleSnapshot } from '../scripts/rankings/providers/lolEsports.ts'
import { importOraclesElixirCsv } from '../scripts/rankings/providers/oraclesElixir.ts'
import { buildRankingModel } from '../src/domains/rankings/internal/replay/model.ts'
import { resolveCanonicalSeries } from '../src/domains/rankings/internal/evidence/seriesResolver.ts'
import type { MatchRecord, TeamProfile } from '../src/domains/rankings/types.ts'

test('Leaguepedia international rows use known team home leagues when explicit fields are absent', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-1',
        date: '2026-05-01',
        event: 'Mid-Season Invitational 2026',
        patch: '26.9',
        teamA: 'T1',
        teamB: 'Bilibili Gaming',
        winner: 'T1',
        teamAKills: 18,
        teamBKills: 12,
        teamAGold: 62000,
        teamBGold: 59000,
        bestOf: 1,
      },
    ],
  })

  const match = result.matches[0]
  assert.equal(match.teamAHomeLeague, 'LCK')
  assert.equal(match.teamBHomeLeague, 'LPL')
  assert.equal(result.teams.T1.league, 'LCK')
  assert.equal(result.teams['Bilibili Gaming'].league, 'LPL')

  const model = buildRankingModel(result.matches, result.teams)
  const lck = model.leagues.find((league) => league.league === 'LCK')
  const lpl = model.leagues.find((league) => league.league === 'LPL')
  assert.ok(lck)
  assert.ok(lpl)
  assert.equal(lck.internationalMatches, 1)
  assert.equal(lpl.internationalMatches, 1)
  assert.notEqual(lck.delta, 0)
  assert.notEqual(lpl.delta, 0)
})

test('Oracle imports preserve known retrieval dates and leave unknown dates absent across repeated imports', () => {
  const csv = [
    'gameid,date,year,league,position,side,teamname,result,kills,totalgold',
    'cached-game,2026-07-26,2026,LCK,team,Blue,T1,1,18,62000',
    'cached-game,2026-07-26,2026,LCK,team,Red,Gen.G,0,12,59000',
  ].join('\n')
  const unknown = importOraclesElixirCsv(csv, { sourceFileName: 'cached.csv' })
  const repeated = importOraclesElixirCsv(csv, { sourceFileName: 'cached.csv' })
  assert.equal(unknown.source.retrievedAt, undefined)
  assert.equal(repeated.source.retrievedAt, undefined)
  assert.deepEqual(repeated, unknown)
  assert.equal(JSON.stringify(unknown.source).includes('"retrievedAt":'), false)

  const retrievedAt = '2026-07-26T16:58:58.255Z'
  const known = importOraclesElixirCsv(csv, { sourceFileName: 'cached.csv', retrievedAt })
  assert.equal(known.source.retrievedAt, retrievedAt)
  assert.equal(known.source.gameCount, 1)
  assert.deepEqual(known.matches, unknown.matches)
  assert.deepEqual(known.source, { ...unknown.source, retrievedAt })
})

test('Leaguepedia import retains the public export URL from a downloaded snapshot', () => {
  const sourceUrl = 'https://lol.fandom.com/wiki/Special:CargoExport?tables=ScoreboardGames'
  const result = importLeaguepediaSnapshot({
    sourceUrl,
    matches: [{ id: 'public-export', date: '2026-10-03', event: '2026 Demacia Cup Global Invitational', patch: 26.18, teamA: 'JD Gaming', teamB: 'HANJIN BRION', winner: 'HANJIN BRION' }],
  })
  assert.equal(result.source.url, sourceUrl)
  assert.equal(result.matches[0].sourceUrl, sourceUrl)
})

test('Leaguepedia import restores trailing zeros in numeric calendar patches', () => {
  const result = importLeaguepediaSnapshot({
    matches: [25.1, 26.01, 26.1, 26.2, 26.14, 26.18].map((patch, index) => ({
      id: `numeric-patch-${index}`, date: '2026-08-01', event: 'LCK 2026', patch, teamA: 'T1', teamB: 'Gen.G', winner: 'T1',
    })),
  })

  assert.deepEqual(result.matches.map((match) => match.patch), ['25.10', '26.01', '26.10', '26.20', '26.14', '26.18'])
})

test('Leaguepedia import restores trailing zeros in retained calendar patch strings', () => {
  const result = importLeaguepediaSnapshot({
    matches: ['25.1', '26.1', '26.2', '26.10', '26.01', '26.18', '26.20'].map((patch, index) => ({
      id: `source-patch-${index}`, date: '2026-08-01', event: 'LCK 2026', patch, teamA: 'T1', teamB: 'Gen.G', winner: 'T1',
    })),
  })

  assert.deepEqual(result.matches.map((match) => match.patch), ['25.10', '26.10', '26.20', '26.10', '26.01', '26.18', '26.20'])
})

test('Leaguepedia import preserves legacy patches and leaves missing or non-finite patches empty', () => {
  const result = importLeaguepediaSnapshot({
    matches: [13.1, '13.1', 24.1, '24.1', '', null, undefined, NaN, Infinity, -Infinity].map((patch, index) => ({
      id: `legacy-patch-${index}`, date: '2023-01-01', event: 'LCK 2023', patch, teamA: 'T1', teamB: 'Gen.G', winner: 'T1',
    })),
  })

  assert.deepEqual(result.matches.map((match) => match.patch), ['13.1', '13.1', '24.1', '24.1', '', '', '', '', '', ''])
})

test('Leaguepedia competition rows resolve exact team aliases before known identity fallback', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-ewc-alias',
        date: '2025-07-19',
        event: 'Esports World Cup 2025',
        patch: '25.14',
        teamA: 'AG.AL',
        teamB: 'T1',
        winner: 'AG.AL',
        bestOf: 3,
      },
    ],
  })

  const match = result.matches[0]
  assert.equal(match.teamA, "Anyone's Legend")
  assert.equal(match.winner, "Anyone's Legend")
  assert.equal(match.teamAHomeLeague, 'LPL')
  assert.equal(match.teamARegion, 'LPL')
  assert.equal(result.teams["Anyone's Legend"].code, 'AL')
  assert.equal(result.teams["Anyone's Legend"].league, 'LPL')
})

test('Leaguepedia domestic rows keep sourced league over static known identity', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-known-domestic',
        date: '2026-01-15',
        event: 'LFL 2026 Spring',
        teamA: 'G2 Esports',
        teamB: 'Solary',
        winner: 'G2 Esports',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match.teamAHomeLeague, 'LFL')
  assert.equal(match.teamARegion, 'LEC')
  assert.equal(result.teams['G2 Esports'].league, 'LFL')
  assert.equal(result.teams['G2 Esports'].region, 'LEC')
})

test('Oracle domestic rows keep sourced league over static known identity', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-known-domestic,2026-01-15,2026,LFL,Spring,0,26.1,team,Blue,G2 Esports,1,20,65000',
    'oe-known-domestic,2026-01-15,2026,LFL,Spring,0,26.1,team,Red,Solary,0,12,59000',
  ].join('\n'))
  const match = result.matches[0]

  assert.equal(match.teamAHomeLeague, 'LFL')
  assert.equal(match.teamARegion, 'LEC')
  assert.equal(result.teams['G2 Esports'].league, 'LFL')
  assert.equal(result.teams['G2 Esports'].region, 'LEC')
})

test('Leaguepedia import decodes HTML entities before storing text fields', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-entity-1',
        date: '2026-01-15',
        event: 'Superliga Domino&#039;s/2026 Season/Spring Split',
        teamA: 'Team&nbsp;One',
        teamB: 'Ruddy &#x26; Co',
        winner: 'Ruddy &#x26; Co',
      },
    ],
  })

  const match = result.matches[0]
  assert.equal(match.event, "Superliga Domino's/2026 Season/Spring Split")
  assert.equal(match.teamA, 'Team One')
  assert.equal(match.teamB, 'Ruddy & Co')
  assert.equal(match.winner, 'Ruddy & Co')
  assert.equal(match.league, 'LVP SL')
  assert.equal(match.region, 'LEC')
  assert.ok(result.teams['Ruddy & Co'])
})

test('Leaguepedia import infers known regional league aliases from event names', () => {
  const game = (id: string, event: string) => ({
    id,
    date: '2026-02-01',
    event,
    teamA: `${id} Alpha`,
    teamB: `${id} Beta`,
    winner: `${id} Alpha`,
  })
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      game('prime', 'Prime League 1st Division/2026 Season/Winter Split'),
      game('hitpoint', 'Hitpoint Masters/2026 Season/Spring Split'),
      game('arabian', 'Arabian League/2026 Season/Spring Split'),
      game('lta-south', 'LTA South/2026 Season/Split 1'),
      game('lck-cl', 'LCK CL/2026 Season/Kickoff'),
      game('lck-academy', 'LCK Academy Series/2026 Season/1st Championship'),
      game('nacl', 'North American Challengers League/2026 Season/Spring Season'),
      game('rol', 'TransIP Road Of Legends/2025 Season/Spring Playoffs'),
      game('lfl2', 'LFL2/2026 Season/Spring Split'),
      game('nexus-league', 'Nexus League 2026'),
      game('circuito-tormenta', 'Circuito Tormenta 2025'),
      game('ebl', 'EBL 2026 Spring'),
      game('hll', 'HLL 2026 Winter'),
      game('lplol', 'LPLOL/2026 Season/Winter Split'),
      game('lrs', 'Liga Regional Sur/2026 Season/Split 1'),
      game('lts', 'LTS/2025 Season/Spring Season'),
    ],
  })
  const byId = new Map(result.matches.map((match) => [match.sourceGameId, match]))

  assert.equal(byId.get('prime')?.league, 'PRM')
  assert.equal(byId.get('hitpoint')?.league, 'HM')
  assert.equal(byId.get('arabian')?.league, 'AL')
  assert.equal(byId.get('lta-south')?.league, 'LTA S')
  assert.equal(byId.get('lta-south')?.region, 'CBLOL')
  assert.equal(byId.get('lck-cl')?.league, 'LCK CL')
  assert.equal(byId.get('lck-academy')?.league, 'LCK Academy')
  assert.equal(byId.get('nacl')?.league, 'NACL')
  assert.equal(byId.get('nacl')?.region, 'LCS')
  assert.equal(byId.get('rol')?.league, 'ROL')
  assert.equal(byId.get('rol')?.region, 'LEC')
  assert.equal(byId.get('lfl2')?.league, 'LFL2')
  assert.equal(byId.get('lfl2')?.region, 'LEC')
  assert.equal(byId.get('nexus-league')?.league, 'NL')
  assert.equal(byId.get('nexus-league')?.region, 'LEC')
  assert.equal(byId.get('circuito-tormenta')?.league, 'CT')
  assert.equal(byId.get('circuito-tormenta')?.region, 'LEC')
  assert.equal(byId.get('ebl')?.league, 'EBL')
  assert.equal(byId.get('ebl')?.region, 'LEC')
  assert.equal(byId.get('hll')?.league, 'HLL')
  assert.equal(byId.get('hll')?.region, 'LEC')
  assert.equal(byId.get('lplol')?.league, 'LPLOL')
  assert.equal(byId.get('lplol')?.region, 'LEC')
  assert.equal(byId.get('lrs')?.league, 'LRS')
  assert.equal(byId.get('lrs')?.region, 'CBLOL')
  assert.equal(byId.get('lts')?.league, 'LTS')
  assert.equal(byId.get('lts')?.region, 'LCP')
})

test('community merge keeps same-day scored series games but drops incomplete Leaguepedia duplicates after Oracle', () => {
  const teams: Record<string, TeamProfile> = {
    T1: { name: 'T1', code: 'T1', region: 'LCK', league: 'LCK' },
    'Gen.G': { name: 'Gen.G', code: 'GEN', region: 'LCK', league: 'LCK' },
  }
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-1',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-game-1',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaDuplicate: MatchRecord = matchFixture({
    id: 'lp-duplicate',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'different-lp-id',
    dataCompleteness: 'match-result-only',
    teamAKills: 0,
    teamBKills: 0,
    teamAGold: 0,
    teamBGold: 0,
  })
  const leaguepediaSecondGame: MatchRecord = matchFixture({
    id: 'lp-game-2',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-game-2',
    dataCompleteness: 'scoreboard-game-stats',
    teamAKills: 14,
    teamBKills: 21,
    teamAGold: 60200,
    teamBGold: 67100,
    winner: 'Gen.G',
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaDuplicate, leaguepediaSecondGame],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-1', 'lp-game-2'])
  assert.equal(buildRankingModel(merged, teams).standings.length, 2)
})

test('LoL Esports schedule import normalizes result references and game ids', () => {
  const result = importLolEsportsScheduleSnapshot({
    source: 'fixture',
    fetchedAt: '2026-07-08T00:00:00.000Z',
    events: [
      {
        startTime: '2026-07-08T12:00:00Z',
        state: 'completed',
        type: 'match',
        blockName: 'Week 1',
        league: { name: 'LCK', slug: 'lck' },
        match: {
          id: 'official-match-1',
          teams: [
            { name: 'T1', code: 'T1', result: { outcome: 'win', gameWins: 1 }, record: { wins: 1, losses: 0 } },
            { name: 'Gen.G', code: 'GEN', result: { outcome: 'loss', gameWins: 0 }, record: { wins: 0, losses: 1 } },
          ],
          strategy: { type: 'bestOf', count: 1 },
        },
      },
    ],
    eventDetails: [
      {
        id: 'official-match-1',
        event: {
          id: 'official-match-1',
          tournament: { id: 'official-tournament-1' },
          league: { id: 'official-league-1', name: 'LCK', slug: 'lck' },
          match: {
            games: [
              {
                id: 'official-game-1',
                number: 1,
                state: 'completed',
                teams: [
                  { id: 'official-team-t1', side: 'blue' },
                  { id: 'official-team-gen', side: 'red' },
                ],
              },
            ],
          },
        },
      },
    ],
  })

  assert.equal(result.source.unsupportedApi, true)
  assert.equal(result.source.eventCount, 1)
  assert.equal(result.source.gameCount, 1)
  assert.equal(result.events[0]?.matchId, 'official-match-1')
  assert.equal(result.events[0]?.leagueId, 'official-league-1')
  assert.deepEqual(result.events[0]?.gameIds, ['official-game-1'])
  assert.equal(result.events[0]?.teams[0]?.record?.wins, 1)
})

test('community merge enriches Oracle rows with unique LoL Esports official ids', () => {
  const oracleMatch = matchFixture({
    id: 'oe-official-ref',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-game-id',
    sourceMatchId: undefined,
    date: '2026-07-08',
    teamA: 'T1',
    teamB: 'Gen.G',
    winner: 'T1',
  })
  const lolEsports = importLolEsportsScheduleSnapshot({
    source: 'fixture',
    fetchedAt: '2026-07-08T00:00:00.000Z',
    events: [
      {
        startTime: '2026-07-08T12:00:00Z',
        state: 'completed',
        type: 'match',
        match: {
          id: 'official-match-1',
          teams: [
            { name: 'T1', result: { outcome: 'win', gameWins: 1 } },
            { name: 'Gen.G', result: { outcome: 'loss', gameWins: 0 } },
          ],
          strategy: { type: 'bestOf', count: 1 },
        },
      },
    ],
    eventDetails: [
      {
        id: 'official-match-1',
        event: {
          id: 'official-match-1',
          match: {
            games: [{ id: 'official-game-1', number: 1, state: 'completed' }],
          },
        },
      },
    ],
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [],
    lolEsportsReferences: lolEsports.events,
  })

  assert.equal(merged[0]?.sourceProvider, 'oracles-elixir')
  assert.equal(merged[0]?.sourceGameId, 'oe-game-id')
  assert.equal(merged[0]?.officialEventId, 'official-match-1')
  assert.equal(merged[0]?.officialMatchId, 'official-match-1')
  assert.equal(merged[0]?.officialGameId, 'official-game-1')
  assert.equal(merged[0]?.officialScheduleState, 'completed')
})

test('community merge reconciles official schedule aliases and format', () => {
  const leaguepediaMatch = matchFixture({
    id: 'lp-ewc-hle-jdg',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'ewc-hle-jdg-1',
    sourceMatchId: undefined,
    date: '2026-07-16',
    teamA: 'JD Gaming',
    teamB: 'Hanwha Life Esports',
    winner: 'Hanwha Life Esports',
    bestOf: 5,
    bestOfBasis: 'fallback',
  })
  const lolEsports = importLolEsportsScheduleSnapshot({
    events: [{
      startTime: '2026-07-16T10:10:00Z',
      state: 'completed',
      type: 'match',
      match: {
        id: 'official-ewc-hle-jdg',
        teams: [
          { name: 'Beijing JDG Esports', result: { outcome: 'loss', gameWins: 0 } },
          { name: 'Hanwha Life Esports', result: { outcome: 'win', gameWins: 1 } },
        ],
        strategy: { type: 'bestOf', count: 1 },
      },
    }],
  })

  const [merged] = mergeCommunityMatchSources({
    oracleMatches: [],
    leaguepediaMatches: [leaguepediaMatch],
    lolEsportsReferences: lolEsports.events,
  })

  assert.equal(merged?.officialMatchId, 'official-ewc-hle-jdg')
  assert.equal(merged?.bestOf, 1)
  assert.equal(merged?.bestOfBasis, 'official')
})

test('duplicate schedule pages preserve an in-progress official Bo5', () => {
  const scheduleEvent = {
    startTime: '2026-07-11T08:00:00Z',
    state: 'inProgress',
    type: 'match',
    match: {
      id: 'official-msi-bo5',
      teams: [
        { name: 'LYON', result: { outcome: null, gameWins: 2 } },
        { name: 'Hanwha Life Esports', result: { outcome: null, gameWins: 1 } },
      ],
      strategy: { type: 'bestOf', count: 5 },
    },
  }
  const lolEsports = importLolEsportsScheduleSnapshot({
    events: [scheduleEvent],
    schedulePages: [{ events: [scheduleEvent] }],
  })
  const leaguepediaMatches = [
    matchFixture({
      id: 'lp-msi-bo5-1',
      sourceProvider: 'leaguepedia-cargo',
      sourceGameId: 'msi_bo5_1',
      date: '2026-07-11',
      teamA: 'LYON',
      teamB: 'Hanwha Life Esports',
      winner: 'LYON',
      bestOf: 5,
      bestOfBasis: 'fallback',
      teamAKills: 18,
      teamAGold: 62000,
    }),
    matchFixture({
      id: 'lp-msi-bo5-2',
      sourceProvider: 'leaguepedia-cargo',
      sourceGameId: 'msi_bo5_2',
      date: '2026-07-11',
      teamA: 'Hanwha Life Esports',
      teamB: 'LYON',
      winner: 'Hanwha Life Esports',
      bestOf: 5,
      bestOfBasis: 'fallback',
      teamAKills: 15,
      teamAGold: 61000,
    }),
    matchFixture({
      id: 'lp-msi-bo5-3',
      sourceProvider: 'leaguepedia-cargo',
      sourceGameId: 'msi_bo5_3',
      date: '2026-07-11',
      teamA: 'LYON',
      teamB: 'Hanwha Life Esports',
      winner: 'LYON',
      bestOf: 5,
      bestOfBasis: 'fallback',
      teamAKills: 22,
      teamAGold: 68000,
    }),
  ]

  assert.equal(lolEsports.events.length, 1)
  const merged = mergeCommunityMatchSources({
    oracleMatches: [],
    leaguepediaMatches,
    lolEsportsReferences: [...lolEsports.events, ...lolEsports.events],
  })
  const [series] = resolveCanonicalSeries(merged)

  assert.equal(merged.every((match) => match.officialMatchId === 'official-msi-bo5'), true)
  assert.equal(merged.every((match) => match.officialScheduleState === 'inProgress'), true)
  assert.equal(merged.every((match) => match.bestOf === 5 && match.bestOfBasis === 'official'), true)
  assert.equal(series.format, 5)
  assert.equal(series.state, 'ongoing')
  assert.deepEqual([series.winsA, series.winsB].sort(), [1, 2])
})

test('community merge drops exact scored Leaguepedia duplicates with different source ids after Oracle', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-scored',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-scored-id',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaScoredDuplicate: MatchRecord = matchFixture({
    id: 'lp-scored',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-scored-id',
    dataCompleteness: 'scoreboard-game-stats',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
    gameLengthSeconds: undefined,
  })
  const leaguepediaExtraSameOutcome: MatchRecord = matchFixture({
    id: 'lp-extra-same-outcome',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-extra-same-outcome',
    dataCompleteness: 'scoreboard-game-stats',
    teamAKills: 22,
    teamBKills: 14,
    teamAGold: 68000,
    teamBGold: 60000,
    gameLengthSeconds: undefined,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaScoredDuplicate, leaguepediaExtraSameOutcome],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-scored', 'lp-extra-same-outcome'])
})

test('community merge keeps Oracle stats but adopts Leaguepedia qualifier metadata for duplicates', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-ewc-qualifier',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-ewc-id',
    event: 'EWC 2026',
    league: 'EWC',
    region: 'International',
    tier: 'minor-international',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaQualifierDuplicate: MatchRecord = matchFixture({
    id: 'lp-ewc-qualifier',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-ewc-qualifier-id',
    event: 'Esports World Cup 2026/Online Qualifiers/North America',
    phase: 'Regular season',
    league: 'EWC',
    region: 'International',
    tier: 'qualifier',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
    gameLengthSeconds: undefined,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaQualifierDuplicate],
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0].sourceProvider, 'oracles-elixir')
  assert.equal(merged[0].sourceGameId, 'oe-ewc-id')
  assert.equal(merged[0].sourceMatchId, 'lp-ewc-qualifier-id')
  assert.equal(merged[0].event, 'Esports World Cup 2026/Online Qualifiers/North America')
  assert.equal(merged[0].tier, 'qualifier')
  assert.equal(merged[0].teamAKills, 20)
  assert.equal(merged[0].teamAGold, 65000)
})

test('community merge corrects Oracle Worlds labels on regional finals', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-worlds-regional-final',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-worlds-regional-final-id',
    event: 'WLDs 2025',
    league: 'WLDs',
    region: 'International',
    tier: 'worlds-main',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaDuplicate: MatchRecord = matchFixture({
    id: 'lp-worlds-regional-final',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-worlds-regional-final-id',
    event: 'LPL/2025 Season/Regional Finals',
    league: 'LPL',
    region: 'LPL',
    phase: 'Regional Finals',
    tier: 'major-playoffs',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
    gameLengthSeconds: undefined,
  })

  const [merged] = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaDuplicate],
  })

  assert.equal(merged?.event, 'LPL/2025 Season/Regional Finals')
  assert.equal(merged?.tier, 'major-playoffs')
  assert.equal(merged?.league, 'LPL')
  assert.equal(merged?.region, 'LPL')
  assert.equal(merged?.sourceProvider, 'oracles-elixir')
})

test('community merge upgrades Oracle duplicate tier and best-of from stronger Leaguepedia metadata', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-msi-final-game',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-msi-final-game-id',
    date: '2025-07-13',
    event: 'MSI 2025',
    phase: 'Regular season',
    region: 'International',
    league: 'MSI',
    tier: 'msi-play-in',
    bestOf: 1,
    teamA: 'Gen.G',
    teamB: 'T1',
    winner: 'Gen.G',
    teamAKills: 24,
    teamBKills: 10,
    teamAGold: 62122,
    teamBGold: 49028,
  })
  const leaguepediaDuplicate: MatchRecord = matchFixture({
    id: 'lp-msi-final-game',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: '2025 Mid-Season Invitational_Finals_1_2',
    date: '2025-07-13',
    event: '2025 Mid-Season Invitational',
    phase: 'Playoffs',
    region: 'International',
    league: 'MSI',
    tier: 'msi-bracket',
    bestOf: 5,
    teamA: 'Gen.G',
    teamB: 'T1',
    winner: 'Gen.G',
    teamAKills: 24,
    teamBKills: 10,
    teamAGold: 62122,
    teamBGold: 49028,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaDuplicate],
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0].sourceProvider, 'oracles-elixir')
  assert.equal(merged[0].event, 'MSI 2025')
  assert.equal(merged[0].phase, 'Playoffs')
  assert.equal(merged[0].tier, 'msi-bracket')
  assert.equal(merged[0].bestOf, 5)
  assert.equal(merged[0].sourceMatchId, '2025 Mid-Season Invitational_Finals_1_2')
})

test('community merge does not promote domestic Oracle playoff rows to international tiers', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-lck-road-to-msi-game',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-lck-road-to-msi-game-id',
    date: '2026-06-13',
    event: 'LCK 2026 Rounds 1-2',
    phase: 'Playoffs',
    region: 'LCK',
    league: 'LCK',
    tier: 'major-playoffs',
    bestOf: 5,
    teamA: 'Gen.G',
    teamB: 'KT Rolster',
    winner: 'Gen.G',
    teamAKills: 19,
    teamBKills: 20,
    teamAGold: 124584,
    teamBGold: 120221,
  })
  const leaguepediaDuplicate: MatchRecord = matchFixture({
    id: 'lp-lck-road-to-msi-game',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'LCK/2026 Season/Road to MSI_Round 3_2_3',
    date: '2026-06-13',
    event: 'LCK/2026 Season/Road to MSI',
    phase: 'Playoffs',
    region: 'International',
    league: 'MSI',
    tier: 'msi-play-in',
    bestOf: 5,
    teamA: 'Gen.G',
    teamB: 'KT Rolster',
    winner: 'Gen.G',
    teamAKills: 19,
    teamBKills: 20,
    teamAGold: 124584,
    teamBGold: 120221,
    gameLengthSeconds: undefined,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaDuplicate],
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0].sourceProvider, 'oracles-elixir')
  assert.equal(merged[0].event, 'LCK 2026 Rounds 1-2')
  assert.equal(merged[0].region, 'LCK')
  assert.equal(merged[0].league, 'LCK')
  assert.equal(merged[0].tier, 'major-playoffs')
  assert.equal(merged[0].sourceMatchId, 'LCK/2026 Season/Road to MSI_Round 3_2_3')
  assert.equal(merged[0].gameNumber, 3)
})

test('unique domestic scoreboard duplicates link retained Oracle games to a Leaguepedia series gap fill', () => {
  const games = [
    matchFixture({ id: 'domestic-1', teamA: 'Fnatic', teamB: 'Karmine Corp', winner: 'Fnatic' }),
    matchFixture({ id: 'domestic-2', teamA: 'Fnatic', teamB: 'Karmine Corp', winner: 'Karmine Corp',
      teamAKills: 12, teamBKills: 20, teamAGold: 59000, teamBGold: 65000 }),
    matchFixture({ id: 'domestic-3', teamA: 'Fnatic', teamB: 'Karmine Corp', winner: 'Fnatic',
      teamAKills: 24, teamBKills: 10, teamAGold: 68000, teamBGold: 57000 }),
  ].map((match) => ({ ...match, event: 'LEC 2026 Winter', league: 'LEC', region: 'LEC' as const, bestOfBasis: 'provider' as const }))
  const leaguepedia = games.map((match, index) => ({ ...match, id: `lp-domestic-${index + 1}`,
    sourceProvider: 'leaguepedia-cargo' as const, sourceGameId: `LEC/2026 Winter_Playoffs_Round2_1_${index + 1}`,
    datetimeUtc: ['2026-01-01T15:31:00Z', '2026-01-01T16:37:00Z', '2026-01-01T17:23:00Z'][index] }))
  const oracle = games.slice(0, 2).map((match, index) => ({ ...match, id: `oe-domestic-${index + 1}`,
    sourceProvider: 'oracles-elixir' as const, sourceGameId: `opaque-oracle-${index}`,
    datetimeUtc: ['2026-01-01T15:31:49Z', '2026-01-01T16:37:04Z'][index] }))
  const merged = mergeCommunityMatchSources({ oracleMatches: oracle, leaguepediaMatches: leaguepedia })
  assert.deepEqual(merged.map((match) => match.id), ['oe-domestic-1', 'oe-domestic-2', 'lp-domestic-3'])
  assert.deepEqual(merged.map((match) => match.sourceMatchId), leaguepedia.map((match) => match.sourceGameId))
  assert.deepEqual(merged.map((match) => match.gameNumber), [1, 2, 3])
  const series = resolveCanonicalSeries(merged)
  assert.equal(series.length, 1)
  assert.equal(series[0].format, 3)
  assert.equal(series[0].state, 'completed')
  assert.deepEqual([series[0].winsA, series[0].winsB].sort(), [1, 2])
})

test('exact timestamped anchors keep same-day rematches and ordinal-bearing series identifiers separate', () => {
  const oracle = [10, 18].map((hour, index) => matchFixture({ id: `oe-rematch-${index}`,
    sourceProvider: 'oracles-elixir', sourceGameId: `oracle-rematch-${index}-opaque`,
    datetimeUtc: `2026-01-01T${hour}:00:00Z` }))
  const leaguepedia = oracle.flatMap((match, index) => [
    { ...match, id: `lp-rematch-${index}-1`, sourceProvider: 'leaguepedia-cargo' as const,
      sourceGameId: `LCK/2026 Spring_Round2_${index + 1}_1` },
    { ...match, id: `lp-rematch-${index}-2`, sourceProvider: 'leaguepedia-cargo' as const,
      sourceGameId: `LCK/2026 Spring_Round2_${index + 1}_2`, datetimeUtc: `2026-01-01T${index === 0 ? 12 : 20}:00:00Z`,
      teamAKills: 22, teamBKills: 11, teamAGold: 67000, teamBGold: 58000 },
  ])
  let expectedSeries: ReturnType<typeof resolveCanonicalSeries> | undefined
  const clockCorrectedDuplicate = { ...leaguepedia[0], id: 'lp-rematch-clock-correction',
    datetimeUtc: '2026-01-01T08:00:00Z' }
  const leaguepediaOrders = [leaguepedia, [...leaguepedia].reverse(),
    [clockCorrectedDuplicate, ...leaguepedia], [...leaguepedia].reverse().concat(clockCorrectedDuplicate)]
  for (const oracleOrder of [oracle, [...oracle].reverse()]) for (const leaguepediaOrder of leaguepediaOrders) {
    const merged = mergeCommunityMatchSources({ oracleMatches: oracleOrder, leaguepediaMatches: leaguepediaOrder })
    assert.equal(merged.length, 4)
    const series = resolveCanonicalSeries(merged)
    assert.equal(series.length, 2)
    assert.ok(series.every((item) => item.state === 'completed' && item.games.length === 2))
    assert.notEqual(series[0].id, series[1].id)
    assert.ok(merged.every((match) => /Round2_[12]_[12]$/.test(match.sourceMatchId ?? '')))
    if (expectedSeries) assert.deepEqual(series, expectedSeries)
    else expectedSeries = series
  }
})

test('small provider clock differences preserve the corroborated GiantX EWC qualifier sweep as one series', () => {
  const oracle = importOraclesElixirCsv([
    'gameid,date,year,league,playoffs,patch,position,side,teamname,result,kills,totalgold,gamelength',
    'LOLTMNT05_185795,2026-04-29 15:01:23,2026,EWC,0,16.08,team,Blue,Natus Vincere,1,22,69790,1952',
    'LOLTMNT05_185795,2026-04-29 15:01:23,2026,EWC,0,16.08,team,Red,GIANTX,0,13,61121,1952',
    'LOLTMNT05_185805,2026-04-29 16:02:27,2026,EWC,0,16.08,team,Blue,Natus Vincere,1,24,62522,1591',
    'LOLTMNT05_185805,2026-04-29 16:02:27,2026,EWC,0,16.08,team,Red,GIANTX,0,9,47979,1591',
  ].join('\n')).matches
  const leaguepedia = importLeaguepediaSnapshot({ matches: [
    { id: 'Esports World Cup 2026/Online Qualifiers/EMEA_Round 2_2_1', date: '2026-04-29',
      datetimeUtc: '2026-04-29 15:04:00', event: 'Esports World Cup 2026/Online Qualifiers/EMEA', patch: '26.08',
      teamA: 'Natus Vincere', teamB: 'GIANTX', winner: 'Natus Vincere',
      teamAKills: 22, teamBKills: 13, teamAGold: 69790, teamBGold: 61121 },
    { id: 'Esports World Cup 2026/Online Qualifiers/EMEA_Round 2_2_2', date: '2026-04-29',
      datetimeUtc: '2026-04-29 16:02:00', event: 'Esports World Cup 2026/Online Qualifiers/EMEA', patch: '26.08',
      teamA: 'Natus Vincere', teamB: 'GIANTX', winner: 'Natus Vincere',
      teamAKills: 24, teamBKills: 9, teamAGold: 62522, teamBGold: 47979 },
  ] }).matches
  assert.ok([...oracle, ...leaguepedia].every((match) => match.bestOfBasis === 'fallback'))
  const merged = mergeCommunityMatchSources({ oracleMatches: oracle, leaguepediaMatches: leaguepedia })
  assert.deepEqual(merged.map((match) => match.id), oracle.map((match) => match.id))
  assert.deepEqual(merged.map((match) => match.sourceMatchId), leaguepedia.map((match) => match.sourceGameId))
  assert.deepEqual(merged.map((match) => match.gameNumber), [1, 2])
  const series = resolveCanonicalSeries(merged)
  assert.equal(series.length, 1)
  assert.equal(series[0].format, 3)
  assert.equal(series[0].state, 'completed')
  assert.deepEqual([series[0].winsA, series[0].winsB].sort(), [0, 2])
})

test('bounded provider clock differences still require unique scoreboard identities in both directions', () => {
  const oracle = matchFixture({ id: 'oe-bounded-clock', sourceProvider: 'oracles-elixir', sourceGameId: 'opaque-bounded-clock',
    datetimeUtc: '2026-01-01T10:00:00Z' })
  const leaguepedia = { ...oracle, id: 'lp-bounded-clock', sourceProvider: 'leaguepedia-cargo' as const,
    sourceGameId: 'LCK/2026 Spring_ClockBound_1' }
  for (const seconds of [300, 301]) {
    const timedDuplicate = { ...leaguepedia, datetimeUtc: new Date(Date.parse(oracle.datetimeUtc!) + seconds * 1000).toISOString() }
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [timedDuplicate] })
    assert.equal(merged.length, 1)
    assert.equal(merged[0].sourceMatchId, seconds === 300 ? leaguepedia.sourceGameId : undefined)
  }
  const sameStatsLeaguepedia = [60, 180].map((seconds, index) => ({ ...leaguepedia,
    id: `lp-close-clock-${index}`, sourceGameId: `LCK/2026 Spring_CloseClock${index}_1`,
    datetimeUtc: new Date(Date.parse(oracle.datetimeUtc!) + seconds * 1000).toISOString() }))
  for (const order of [sameStatsLeaguepedia, [...sameStatsLeaguepedia].reverse()]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: order })
    assert.ok(merged.every((match) => match.sourceMatchId === undefined))
  }
  const sameStatsOracles = [oracle, { ...oracle, id: 'oe-close-clock', sourceGameId: 'opaque-close-clock',
    datetimeUtc: '2026-01-01T10:04:00Z' }]
  for (const order of [sameStatsOracles, [...sameStatsOracles].reverse()]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: order,
      leaguepediaMatches: [{ ...leaguepedia, datetimeUtc: '2026-01-01T10:02:00Z' }] })
    assert.equal(merged.length, 2)
    assert.ok(merged.every((match) => match.sourceMatchId === undefined))
  }
})

test('same-provider stable game IDs retain equal-score games and remove repeated IDs despite clock corrections', () => {
  for (const provider of ['oracles-elixir', 'leaguepedia-cargo'] as const) {
    const first = matchFixture({ id: 'identified-first', sourceProvider: provider,
      sourceGameId: 'identified-game-1', datetimeUtc: '2026-01-01T10:00:00Z', gameLengthSeconds: 1800 })
    const second = { ...first, id: 'identified-second', sourceGameId: 'identified_game_1' }
    const repeatedFirst = { ...first, id: 'repeat-first', datetimeUtc: '2026-01-01T18:00:00Z', gameLengthSeconds: 1900, patch: '16.1' }
    const repeatedSecond = { ...second, id: 'repeat-second', teamAKills: first.teamAKills + 1 }
    const input = [first, second, repeatedFirst, repeatedSecond]
    const merged = mergeCommunityMatchSources({
      oracleMatches: provider === 'oracles-elixir' ? input : [],
      leaguepediaMatches: provider === 'leaguepedia-cargo' ? input : [],
    })
    assert.deepEqual(merged.map((match) => match.id), [first.id, second.id])
    const missingIds = [first, second].map((match) => ({ ...match, sourceGameId: undefined }))
    const unidentified = mergeCommunityMatchSources({
      oracleMatches: provider === 'oracles-elixir' ? missingIds : [],
      leaguepediaMatches: provider === 'leaguepedia-cargo' ? missingIds : [],
    })
    assert.equal(unidentified.length, 1)
  }
})

test('a Leaguepedia alias of Oracle cannot hide a different identified Leaguepedia game in either input order', () => {
  const oracle = matchFixture({ id: 'oe-mixed-identity', sourceProvider: 'oracles-elixir', sourceGameId: 'oracle-mixed-opaque',
    datetimeUtc: '2026-01-01T10:00:00Z', patch: '25.1' })
  const alias = { ...oracle, id: 'lp-mixed-alias', sourceProvider: 'leaguepedia-cargo' as const,
    sourceGameId: 'LCK/2026 Spring_SeriesA_1', patch: '15.1' }
  const distinct = { ...oracle, id: 'lp-mixed-distinct', sourceProvider: 'leaguepedia-cargo' as const,
    sourceGameId: 'LCK/2026 Spring_SeriesB_1', datetimeUtc: '2026-01-01T18:00:00Z' }
  const correctedAlias = { ...alias, id: 'lp-mixed-alias-correction', datetimeUtc: '2026-01-01T20:00:00Z', teamAKills: alias.teamAKills + 1 }
  const correctedDistinct = { ...distinct, id: 'lp-mixed-distinct-correction', datetimeUtc: '2026-01-01T22:00:00Z' }
  const weakAlias = { ...alias, id: 'lp-mixed-weak-snapshot', sourceGameId: undefined, datetimeUtc: '2026-01-01T20:00:00Z' }
  for (const order of [[alias, distinct], [distinct, alias], [alias, weakAlias, distinct], [distinct, alias, weakAlias]]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle],
      leaguepediaMatches: [...order, correctedAlias, correctedDistinct] })
    assert.deepEqual(merged.map((match) => match.id).sort(), [oracle.id, distinct.id].sort())
    assert.equal(merged.find((match) => match.id === oracle.id)?.sourceMatchId, alias.sourceGameId)
    assert.equal(merged.find((match) => match.id === distinct.id)?.sourceGameId, distinct.sourceGameId)
  }
  const resultOnlyDistinct = { ...distinct, dataCompleteness: 'match-result-only' as const,
    teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0 }
  for (const order of [[alias, resultOnlyDistinct], [resultOnlyDistinct, alias]]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: order })
    assert.deepEqual(merged.map((match) => match.id).sort(), [oracle.id, distinct.id].sort())
    assert.equal(merged.find((match) => match.id === oracle.id)?.sourceMatchId, alias.sourceGameId)
  }
  const unverifiedAlias = { ...alias, datetimeUtc: '2026-01-01T20:00:00Z' }
  const unverifiedResultOnlyAlias = { ...unverifiedAlias, dataCompleteness: 'match-result-only' as const,
    teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0 }
  for (const [first, second] of [
    [unverifiedAlias, resultOnlyDistinct], [resultOnlyDistinct, unverifiedAlias],
    [unverifiedResultOnlyAlias, distinct], [distinct, unverifiedResultOnlyAlias],
  ]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [first, second] })
    assert.deepEqual(merged.map((match) => match.id).sort(), [oracle.id, second.id].sort())
    assert.equal(merged.find((match) => match.id === oracle.id)?.sourceMatchId, undefined)
  }
})

test('ambiguous scoreboard anchors cannot assign provider series identities', () => {
  const oracle = matchFixture({ id: 'oe-ambiguous-link', sourceProvider: 'oracles-elixir', sourceGameId: 'oracle-opaque' })
  const leaguepedia = [1, 2].map((index) => ({ ...oracle, id: `lp-ambiguous-${index}`,
    sourceProvider: 'leaguepedia-cargo' as const, sourceGameId: `LCK/2026 Spring_Rematch${index}_1` }))
  const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: leaguepedia })
  assert.equal(merged.find((match) => match.id === oracle.id)?.sourceMatchId, undefined)
  const sameStatsOracles = [10, 18].map((hour, index) => ({ ...oracle, id: `oe-ambiguous-${index}`,
    sourceGameId: `opaque-ambiguous-${index}`, datetimeUtc: `2026-01-01T${hour}:00:00Z` }))
  const reverseAmbiguous = mergeCommunityMatchSources({ oracleMatches: sameStatsOracles, leaguepediaMatches: [leaguepedia[0]] })
  assert.equal(reverseAmbiguous.filter((match) => match.sourceProvider === 'oracles-elixir').length, 2)
  assert.ok(reverseAmbiguous.filter((match) => match.sourceProvider === 'oracles-elixir').every((match) => match.sourceMatchId === undefined))
})

test('corrected clocks for one Leaguepedia game ID cannot certify two Oracle game identities', () => {
  const oracle = [10, 18].map((hour, index) => matchFixture({ id: `oe-snapshot-${index}`,
    sourceProvider: 'oracles-elixir', sourceGameId: `oracle-snapshot-${index}-opaque`,
    datetimeUtc: `2026-01-01T${hour}:00:00Z` }))
  const leaguepedia = oracle.map((match, index) => ({ ...match, id: `lp-snapshot-${index}`,
    sourceProvider: 'leaguepedia-cargo' as const, sourceGameId: 'LCK/2026 Spring_SameIdentity_1' }))
  for (const oracleOrder of [oracle, [...oracle].reverse()]) for (const leaguepediaOrder of [leaguepedia, [...leaguepedia].reverse()]) {
    const merged = mergeCommunityMatchSources({ oracleMatches: oracleOrder, leaguepediaMatches: leaguepediaOrder })
    assert.deepEqual(merged.map((match) => match.id).sort(), oracle.map((match) => match.id).sort())
    assert.ok(merged.every((match) => match.sourceMatchId === undefined && match.gameNumber === undefined))
  }
})

test('result-only and conflicting-time duplicates cannot provide scored series anchors', () => {
  const oracle = matchFixture({ id: 'oe-unverified-link', sourceProvider: 'oracles-elixir', sourceGameId: 'oracle-unverified-opaque',
    datetimeUtc: '2026-01-01T10:00:00Z', gameLengthSeconds: 1800 })
  const resultOnly = matchFixture({ id: 'lp-result-only-link', sourceProvider: 'leaguepedia-cargo', sourceGameId: 'LCK/2026 Spring_Result_1',
    dataCompleteness: 'match-result-only', teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0 })
  const missingStats = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [resultOnly] })
  assert.equal(missingStats[0].sourceMatchId, undefined)
  const conflictingTime = { ...oracle, id: 'lp-conflicting-time', sourceProvider: 'leaguepedia-cargo' as const,
    sourceGameId: 'LCK/2026 Spring_Conflicting_1', datetimeUtc: '2026-01-01T18:00:00Z' }
  const correctedSnapshot = { ...conflictingTime, id: 'lp-conflicting-update', datetimeUtc: '2026-01-01T20:00:00Z', gameLengthSeconds: 1900 }
  const conflict = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [conflictingTime, correctedSnapshot] })
  assert.equal(conflict.length, 1)
  assert.equal(conflict[0].id, oracle.id)
  assert.equal(conflict.find((match) => match.id === oracle.id)?.sourceMatchId, undefined)
  const conflictingDuration = { ...conflictingTime, datetimeUtc: oracle.datetimeUtc, gameLengthSeconds: 1900 }
  const durationConflict = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [conflictingDuration] })
  assert.equal(durationConflict.length, 1)
  assert.equal(durationConflict[0].sourceMatchId, undefined)
})

test('eight exact scoreboard duplicates with source patch aliases add no game rows and link only bounded clocks', () => {
  const offsets = [82, 121, 159, 409, 714, 1236, 2151, 2821]
  const oracle = offsets.map((_, index) => matchFixture({ id: `oe-clock-${index}`,
    sourceProvider: 'oracles-elixir', sourceGameId: `oracle-clock-${index}-opaque`,
    patch: index < 4 ? '25.17' : '26.1', teamAKills: 20 + index, teamAGold: 65000 + index,
    datetimeUtc: new Date(Date.UTC(2026, 0, 1, 12, index)).toISOString(), gameLengthSeconds: 1800 + index }))
  const leaguepedia = oracle.map((match, index) => ({ ...match, id: `lp-clock-${index}`,
    sourceProvider: 'leaguepedia-cargo' as const, sourceGameId: `LCK/2026 Spring_Clock${index}_1`,
    patch: index < 4 ? '15.17' : '16.1', gameLengthSeconds: undefined,
    datetimeUtc: new Date(Date.parse(match.datetimeUtc!) + offsets[index] * 1000).toISOString() }))
  const merged = mergeCommunityMatchSources({ oracleMatches: oracle, leaguepediaMatches: leaguepedia })
  assert.equal(merged.length, 8)
  const ordered = merged.toSorted((left, right) => left.id.localeCompare(right.id))
  assert.deepEqual(ordered.map((match) => match.id), oracle.map((match) => match.id))
  assert.deepEqual(ordered.map((match) => match.sourceMatchId), leaguepedia.map((match, index) => offsets[index] <= 300 ? match.sourceGameId : undefined))
  assert.deepEqual(ordered.map((match) => match.gameNumber), offsets.map((seconds) => seconds <= 300 ? 1 : undefined))
})

test('community merge keeps distinct scored same-winner series games', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-series-game-3',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-series-game-3-id',
    teamA: 'G2 Esports',
    teamB: 'Bilibili Gaming',
    winner: 'Bilibili Gaming',
    teamAKills: 2,
    teamBKills: 17,
    teamAGold: 54647,
    teamBGold: 67901,
  })
  const leaguepediaEarlierSameWinnerGame: MatchRecord = matchFixture({
    id: 'lp-series-game-2',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-series-game-2-id',
    teamA: 'G2 Esports',
    teamB: 'Bilibili Gaming',
    winner: 'Bilibili Gaming',
    teamAKills: 9,
    teamBKills: 20,
    teamAGold: 51895,
    teamBGold: 59358,
  })
  const leaguepediaExactDuplicate: MatchRecord = matchFixture({
    id: 'lp-series-game-3',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-series-game-3-id',
    teamA: 'G2 Esports',
    teamB: 'Bilibili Gaming',
    winner: 'Bilibili Gaming',
    teamAKills: 2,
    teamBKills: 17,
    teamAGold: 54647,
    teamBGold: 67901,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaEarlierSameWinnerGame, leaguepediaExactDuplicate],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-series-game-3', 'lp-series-game-2'])
})

test('team identity cleanup maps exact source display aliases only', () => {
  assert.equal(canonicalTeamNameFor('LYON (2024 American Team)'), 'LYON')
  assert.equal(canonicalTeamNameFor('Ninjas in Pyjamas.CN'), 'Ninjas in Pyjamas')
  assert.equal(canonicalTeamNameFor('Rogue (European Team)'), 'Rogue')
  assert.equal(canonicalTeamNameFor('Team Secret (Vietnamese Team)'), 'Team Secret')
  assert.equal(canonicalTeamNameFor('Team Secret Whales'), 'Team Secret Whales')
  assert.equal(canonicalTeamNameFor('ZEN Esports (Vietnamese Team)'), 'ZEN Esports')
  assert.equal(canonicalTeamNameFor('9Gaming Esports'), '9Gaming')
  assert.equal(canonicalTeamNameFor('AG.AL'), "Anyone's Legend")
  assert.equal(canonicalTeamNameFor('Beijing JDG Esports'), 'JD Gaming')
  assert.equal(canonicalTeamNameFor('BILIBILI GAMING'), 'Bilibili Gaming')
  assert.equal(canonicalTeamNameFor('Gen.G Esports'), 'Gen.G')
  assert.equal(canonicalTeamNameFor('MIBR.LOS'), 'LØS')
  assert.equal(canonicalTeamNameFor('OKSavingsBank BRION'), 'HANJIN BRION')
  assert.equal(canonicalTeamNameFor('BRION'), 'HANJIN BRION')
  assert.equal(canonicalTeamNameFor('DN Freecs'), 'DN SOOPers')
  assert.equal(canonicalTeamNameFor('DRX'), 'Kiwoom DRX')
  assert.equal(canonicalTeamNameFor('Dplus Kia'), 'Dplus KIA')
  assert.equal(canonicalTeamNameFor('Dplus KIA'), 'Dplus KIA')
  assert.equal(canonicalTeamNameFor('Keyd Stars'), 'Vivo Keyd Stars')
  assert.equal(canonicalTeamNameFor('Vivo Keyd Stars'), 'Vivo Keyd Stars')
})

test('community merge deduplicates Vivo Keyd Stars and Keyd Stars across sources without double-counting the extra win', () => {
  const oracleMatches = [
    {
      id: 'oe-1', date: '2026-01-17', season: 2026, patch: '26.01', event: 'CBLOL 2026 Split 1', league: 'CBLOL', region: 'CBLOL',
      tier: 'regional-regular', phase: 'regular-season', bestOf: 1, bestOfBasis: 'provider',
      teamA: canonicalTeamNameFor('Vivo Keyd Stars'), teamB: 'LOUD', winner: canonicalTeamNameFor('Vivo Keyd Stars'),
      teamASide: 'blue', teamBSide: 'red', sourceProvider: 'oracles-elixir', sourceGameId: 'OE_1',
      teamAKills: 15, teamBKills: 7, teamAGold: 64000, teamBGold: 59800,
    },
    {
      id: 'oe-2', date: '2026-01-18', season: 2026, patch: '26.01', event: 'CBLOL 2026 Split 1', league: 'CBLOL', region: 'CBLOL',
      tier: 'regional-regular', phase: 'regular-season', bestOf: 1, bestOfBasis: 'provider',
      teamA: 'FURIA', teamB: canonicalTeamNameFor('Vivo Keyd Stars'), winner: 'FURIA',
      teamASide: 'blue', teamBSide: 'red', sourceProvider: 'oracles-elixir', sourceGameId: 'OE_2',
      teamAKills: 18, teamBKills: 9, teamAGold: 66000, teamBGold: 60900,
    },
  ] as Parameters<typeof mergeCommunityMatchSources>[0]['oracleMatches']
  const leaguepediaMatches = [
    {
      id: 'lp-1', date: '2026-01-17', season: 2026, patch: '26.01', event: 'CBLOL 2026 Split 1', league: 'CBLOL', region: 'CBLOL',
      tier: 'regional-regular', phase: 'regular-season', bestOf: 1, bestOfBasis: 'provider',
      teamA: canonicalTeamNameFor('Keyd Stars'), teamB: 'LOUD', winner: canonicalTeamNameFor('Keyd Stars'),
      teamASide: 'blue', teamBSide: 'red', sourceProvider: 'leaguepedia-cargo', sourceGameId: 'LP_1',
      teamAKills: 15, teamBKills: 7, teamAGold: 64000, teamBGold: 59800,
    },
    {
      id: 'lp-2', date: '2026-01-18', season: 2026, patch: '26.01', event: 'CBLOL 2026 Split 1', league: 'CBLOL', region: 'CBLOL',
      tier: 'regional-regular', phase: 'regular-season', bestOf: 1, bestOfBasis: 'provider',
      teamA: 'FURIA', teamB: canonicalTeamNameFor('Keyd Stars'), winner: 'FURIA',
      teamASide: 'blue', teamBSide: 'red', sourceProvider: 'leaguepedia-cargo', sourceGameId: 'LP_2',
      teamAKills: 18, teamBKills: 9, teamAGold: 66000, teamBGold: 60900,
    },
    {
      id: 'lp-3', date: '2026-01-24', season: 2026, patch: '26.01', event: 'CBLOL 2026 Split 1', league: 'CBLOL', region: 'CBLOL',
      tier: 'regional-regular', phase: 'regular-season', bestOf: 1, bestOfBasis: 'provider',
      teamA: canonicalTeamNameFor('Keyd Stars'), teamB: 'LØS', winner: canonicalTeamNameFor('Keyd Stars'),
      teamASide: 'blue', teamBSide: 'red', sourceProvider: 'leaguepedia-cargo', sourceGameId: 'LP_3',
      teamAKills: 14, teamBKills: 5, teamAGold: 62000, teamBGold: 56000,
    },
  ] as Parameters<typeof mergeCommunityMatchSources>[0]['leaguepediaMatches']
  const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
  assert.equal(merged.length, 3, 'shared games must deduplicate while keeping the one extra Leaguepedia win')
  const vksGames = merged.filter((m) => m.teamA === 'Vivo Keyd Stars' || m.teamB === 'Vivo Keyd Stars')
  assert.equal(vksGames.length, 3)
  assert.equal(vksGames.filter((m) => m.winner === 'Vivo Keyd Stars').length, 2)
  assert.equal(merged.some((m) => m.teamA === 'Keyd Stars' || m.teamB === 'Keyd Stars'), false)
})

test('team identity cleanup preserves non-alias names', () => {
  assert.equal(canonicalTeamNameFor('Dplus KIA Challengers'), 'Dplus Kia Challengers')
  assert.equal(canonicalTeamNameFor('Dplus KIA Youth'), 'Dplus Kia Youth')
  assert.equal(canonicalTeamNameFor('LYON Academy'), 'LYON Academy')
  assert.equal(canonicalTeamNameFor('The Secret Club'), 'The Secret Club')
})

test('community merge removes unidentified duplicate Oracle games across canonical tournament event labels', () => {
  const first = matchFixture({
    id: 'oe-msi-short-label',
    sourceProvider: 'oracles-elixir',
    sourceGameId: undefined,
    event: 'MSI 2026',
    league: 'MSI',
    region: 'International',
  })
  const duplicate = matchFixture({
    ...first,
    id: 'oe-msi-long-label',
    sourceGameId: undefined,
    event: '2026 Mid-Season Invitational',
  })

  const merged = mergeCommunityMatchSources({ oracleMatches: [first, duplicate], leaguepediaMatches: [] })

  assert.deepEqual(merged.map((match) => match.id), ['oe-msi-short-label'])
})

test('community merge reconciles overlapping Oracle and Leaguepedia MSI series once', () => {
  const confirmedSeries = [
    ['2026-07-04', 'Bracket Round 1_4', 'Bilibili Gaming', 'T1', ['Bilibili Gaming', 'Bilibili Gaming', 'T1', 'Bilibili Gaming', 'T1']],
    ['2026-07-05', 'Bracket Round 2_1', 'Hanwha Life Esports', 'G2 Esports', ['Hanwha Life Esports', 'Hanwha Life Esports', 'Hanwha Life Esports']],
    ['2026-07-05', 'Bracket Round 1_5', 'Top Esports', 'Team Secret Whales', ['Team Secret Whales', 'Team Secret Whales', 'Top Esports', 'Team Secret Whales']],
    ['2026-07-06', 'Bracket Round 2_2', 'Bilibili Gaming', 'LYON', ['Bilibili Gaming', 'Bilibili Gaming', 'Bilibili Gaming']],
    ['2026-07-08', 'Bracket Round 2_3', 'LYON', 'Team Secret Whales', ['LYON', 'LYON', 'LYON']],
    ['2026-07-08', 'Bracket Round 2_4', 'G2 Esports', 'T1', ['G2 Esports', 'G2 Esports', 'T1', 'G2 Esports']],
    ['2026-07-09', 'Bracket Round 4_1', 'Bilibili Gaming', 'Hanwha Life Esports', ['Bilibili Gaming', 'Bilibili Gaming', 'Hanwha Life Esports', 'Bilibili Gaming']],
  ] as const

  const oracleMatches: MatchRecord[] = []
  const leaguepediaMatches: MatchRecord[] = []
  for (const [date, round, teamA, teamB, winners] of confirmedSeries) {
    const seriesId = `2026 Mid-Season Invitational_${round}`
    winners.forEach((winner, index) => {
      const game = index + 1
      const stats = { teamAKills: 20 + game, teamBKills: 10 + game, teamAGold: 60000 + game, teamBGold: 55000 + game }
      oracleMatches.push(matchFixture({
        id: `oe-${round}-${game}`,
        sourceProvider: 'oracles-elixir',
        sourceGameId: `oe-${round}-${game}`,
        date,
        event: 'MSI 2026',
        league: 'MSI',
        region: 'International',
        phase: 'Playoffs',
        tier: 'msi-bracket',
        bestOf: 5,
        teamA,
        teamB,
        winner,
        ...stats,
      }))
      for (const snapshot of ['first', 'overlap']) {
        leaguepediaMatches.push(matchFixture({
          id: `lp-${snapshot}-${round}-${game}`,
          sourceProvider: 'leaguepedia-cargo',
          sourceGameId: `${seriesId}_${game}`,
          date,
          event: '2026 Mid-Season Invitational',
          league: 'MSI',
          region: 'International',
          phase: 'Playoffs',
          tier: 'msi-bracket',
          bestOf: 5,
          bestOfBasis: 'provider',
          teamA,
          teamB,
          winner,
          ...stats,
        }))
      }
    })
  }

  const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
  const resolved = resolveCanonicalSeries(merged)
  assert.equal(merged.length, oracleMatches.length)
  assert.equal(resolved.length, confirmedSeries.length)
  assert.equal(resolved.every((series) => series.state === 'completed'), true)
  assert.equal(merged.every((match) => match.sourceProvider === 'oracles-elixir'), true)
})

for (const lastGameDate of ['2026-07-10', '2026-07-11']) {
  test(`community merge completes a partial Oracle series with the missing Leaguepedia game on ${lastGameDate}`, () => {
    const merged = mergeCommunityMatchSources(partialOracleSeriesSources(lastGameDate))
    const resolved = resolveCanonicalSeries(merged)
    assert.equal(resolved.length, 1)
    const [series] = resolved
    assert.equal(merged.length, 3)
    assert.deepEqual(merged.map((match) => match.sourceProvider).sort(), ['leaguepedia-cargo', 'oracles-elixir', 'oracles-elixir'])
    assert.equal(merged.every((match) => match.event === 'MSI 2026'), true)
    assert.equal(series.games.length, 3)
    assert.equal(series.format, 5)
    assert.equal(series.state, 'completed')
    assert.equal(Math.max(series.winsA, series.winsB), 3)
    assert.equal(Math.min(series.winsA, series.winsB), 0)
    const standings = buildRankingModel(merged, {}).standings
    const sameDate = buildRankingModel(mergeCommunityMatchSources(partialOracleSeriesSources('2026-07-10')), {}).standings
    assert.deepEqual(standings.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })),
      sameDate.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })))
    const history = standings.find(({ team }) => team === 'LYON')!.history
    assert.deepEqual(history.map((point) => point.ratingUpdate.updateUnit),
      ['series-member-no-team-update', 'series-member-no-team-update', 'series-atomic'])
    assert.ok(history.at(-1)!.delta > 0)
  })
}

function partialOracleSeriesSources(lastGameDate: string) {
  const seriesId = '2026 Mid-Season Invitational_Bracket Round 3_1'
  const oracleMatches = [1, 2].map((game) => matchFixture({
    id: `oe-lyon-g2-${game}`,
    sourceProvider: 'oracles-elixir',
    sourceGameId: `oe-lyon-g2-${game}`,
    date: '2026-07-10',
    event: 'MSI 2026',
    phase: 'Playoffs',
    region: 'International',
    league: 'MSI',
    tier: 'msi-bracket',
    bestOf: 3,
    teamA: 'LYON',
    teamB: 'G2 Esports',
    winner: 'LYON',
    teamAKills: 20 + game,
    teamBKills: 10 + game,
    teamAGold: 60000 + game,
    teamBGold: 55000 + game,
  }))
  const leaguepediaMatches = [1, 2, 3].flatMap((game) => ['first', 'overlap'].map((snapshot) => matchFixture({
    id: `lp-${snapshot}-lyon-g2-${game}`,
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: `${seriesId}_${game}`,
    date: game === 3 ? lastGameDate : '2026-07-10',
    event: '2026 Mid-Season Invitational',
    phase: 'Playoffs',
    region: 'International',
    league: 'MSI',
    tier: 'msi-bracket',
    bestOf: 5,
    bestOfBasis: 'provider',
    teamA: 'LYON',
    teamB: 'G2 Esports',
    winner: 'LYON',
    teamAKills: 20 + game,
    teamBKills: 10 + game,
    teamAGold: 60000 + game,
    teamBGold: 55000 + game,
  })))

  return { oracleMatches, leaguepediaMatches }
}

test('a Bo3 that crosses UTC midnight moves ratings the same as the series on one UTC date', () => {
  const ratingsWithSecondGameAt = (datetimeUtc: string) => {
    const leaguepedia = importLeaguepediaSnapshot({
      matches: [lockInGame(1, '2026-01-24 23:30:00'), lockInGame(2, datetimeUtc)],
    })
    const matches = mergeCommunityMatchSources({ oracleMatches: [], leaguepediaMatches: leaguepedia.matches })
    return buildRankingModel(matches, leaguepedia.teams).standings
      .map(({ team, baseRating, rating }) => ({ team, baseRating, rating }))
      .sort((left, right) => left.team.localeCompare(right.team))
  }
  const sameDate = ratingsWithSecondGameAt('2026-01-24 23:55:00')

  assert.ok(sameDate.find((standing) => standing.team === 'Team Liquid')!.baseRating > 1500)
  assert.ok(sameDate.find((standing) => standing.team === 'Shopify Rebellion')!.baseRating < 1500)
  assert.deepEqual(ratingsWithSecondGameAt('2026-01-25 00:20:00'), sameDate)
})

for (const matchBestOf of [3, undefined]) {
  test(`official schedule references keep a cross-midnight Bo3 whole with provider format ${matchBestOf ?? 'unknown'}`, () => {
    const standingsWithSecondGameAt = (datetimeUtc: string) => {
      const leaguepedia = importLeaguepediaSnapshot({
        matches: [lockInGame(1, '2026-01-24 23:30:00'), lockInGame(2, datetimeUtc)]
          .map((game) => ({ ...game, matchBestOf })),
      })
      const matches = mergeCommunityMatchSources({
        oracleMatches: [], leaguepediaMatches: leaguepedia.matches,
        lolEsportsReferences: [lockInReference()],
      })
      return buildRankingModel(matches, leaguepedia.teams).standings
        .map(({ team, baseRating, rating }) => ({ team, baseRating, rating }))
        .sort((left, right) => left.team.localeCompare(right.team))
    }
    const sameDate = standingsWithSecondGameAt('2026-01-24 23:55:00')
    assert.ok(sameDate.find((standing) => standing.team === 'Team Liquid')!.baseRating > 1500)
    assert.deepEqual(standingsWithSecondGameAt('2026-01-25 00:20:00'), sameDate)
  })
}

test('a next-day Bo1 reference does not take the last game of a cross-midnight Bo3', () => {
  const standingsWithSecondGameAt = (datetimeUtc: string) => {
    const leaguepedia = importLeaguepediaSnapshot({
      matches: [
        { ...lockInGame(1, '2026-01-25 18:00:00'), id: 'LCS 2026 Lock-In_Week 1_2_1', matchBestOf: 1 },
        { ...lockInGame(2, datetimeUtc), matchBestOf: undefined },
        { ...lockInGame(1, '2026-01-24 23:30:00'), matchBestOf: undefined },
      ],
    })
    const matches = mergeCommunityMatchSources({
      oracleMatches: [], leaguepediaMatches: leaguepedia.matches,
      lolEsportsReferences: [
        lockInReference(),
        { ...lockInReference(), matchId: 'next-day-bo1', date: '2026-01-25', startTime: '2026-01-25T18:00:00Z',
          strategy: { type: 'bestOf', count: 1 }, gameIds: ['next-day-game'] },
      ],
    })
    return buildRankingModel(matches, leaguepedia.teams).standings
      .map(({ team, baseRating, rating, history }) => ({
        team, baseRating, rating,
        history: history.map(({ date, delta, source }) => ({ date, delta, officialMatchId: source.officialMatchId })),
      }))
      .sort((left, right) => left.team.localeCompare(right.team))
  }
  assert.deepEqual(standingsWithSecondGameAt('2026-01-25 00:20:00'), standingsWithSecondGameAt('2026-01-24 23:55:00'))
})

test('consecutive Bo3 rematches with ordinal source match IDs keep their own official results', () => {
  const oracleMatches = [1, 2].flatMap((round) => [1, 2].map((gameNumber) => matchFixture({
    id: `round-${round}-game-${gameNumber}`, sourceGameId: `opaque-${round}-${gameNumber}`,
    sourceProvider: 'oracles-elixir', sourceMatchId: `round_${round}`, gameNumber,
    date: `2026-01-${23 + round}`, datetimeUtc: `2026-01-${23 + round}T18:${gameNumber * 10}:00Z`,
    bestOf: 3, bestOfBasis: 'provider', teamA: 'Team Liquid', teamB: 'Shopify Rebellion', winner: 'Team Liquid',
  })))
  const references = [1, 2].map((round) => ({ ...lockInReference(),
    matchId: `synthetic-official-round-${round}`, date: `2026-01-${23 + round}`,
    startTime: `2026-01-${23 + round}T18:00:00Z`,
  }))
  for (const ordered of [oracleMatches, [...oracleMatches].reverse()]) {
    const matches = mergeCommunityMatchSources({ oracleMatches: ordered, leaguepediaMatches: [], lolEsportsReferences: references })
    const series = resolveCanonicalSeries(matches)
    assert.equal(series.length, 2)
    assert.deepEqual(series.map(({ date, state, games }) => ({ date, state, games: games.length })), [
      { date: '2026-01-24', state: 'completed', games: 2 },
      { date: '2026-01-25', state: 'completed', games: 2 },
    ])
    assert.deepEqual(matches.map(({ sourceMatchId, officialMatchId }) => ({ sourceMatchId, officialMatchId }))
      .sort((left, right) => left.sourceMatchId!.localeCompare(right.sourceMatchId!)),
    oracleMatches.map(({ sourceMatchId }) => ({ sourceMatchId, officialMatchId: `synthetic-official-round-${sourceMatchId!.at(-1)}` })))
    const history = buildRankingModel(matches, {}).standings.find(({ team }) => team === 'Team Liquid')!.history
    const updates = history.filter((point) => point.ratingUpdate.updateUnit === 'series-atomic')
    assert.deepEqual(updates.map((point) => point.source.officialMatchId), references.map((reference) => reference.matchId))
    assert.ok(updates.every((point) => point.delta > 0))
  }
})

function lockInReference(): LolEsportsReferenceEvent {
  return {
    sourceProvider: 'lol-esports-api', matchId: 'official-lock-in', date: '2026-01-24',
    startTime: '2026-01-24T23:00:00Z', state: 'completed', strategy: { type: 'bestOf', count: 3 },
    teams: [{ name: 'Team Liquid', outcome: 'win', gameWins: 2 }, { name: 'Shopify Rebellion', outcome: 'loss', gameWins: 0 }],
    gameIds: [], games: [],
  }
}

function lockInGame(gameNumber: number, datetimeUtc: string) {
  return {
    id: `LCS 2026 Lock-In_Week 1_1_${gameNumber}`,
    date: datetimeUtc.slice(0, 10),
    datetimeUtc,
    event: 'LCS 2026 Lock-In',
    patch: '26.1',
    matchBestOf: 3,
    teamA: 'Team Liquid',
    teamB: 'Shopify Rebellion',
    winner: 'Team Liquid',
    loser: 'Shopify Rebellion',
    teamAKills: 20,
    teamBKills: 9,
    teamAGold: 62000,
    teamBGold: 54000,
  }
}

test('team code cleanup uses known source abbreviations for major teams', () => {
  const identities = [
    ['LNG Esports', 'LNG'],
    ['EDward Gaming', 'EDG'],
    ["Anyone's Legend", 'AL'],
    ['AG.AL', 'AL'],
    ['LYON (2024 American Team)', 'LYON'],
    ['KT Rolster', 'KT'],
    ['BNK FEARX', 'BFX'],
    ['Dplus Kia', 'DK'],
    ['DRX', 'KRX'],
  ] as const

  for (const [team, code] of identities) {
    assert.equal(teamCodeFor(team), code)
  }
})

test('Leaguepedia MSI rows resolve LYON alias to its published home league', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-07-08T00:00:00.000Z',
    matches: [
      {
        id: 'lp-msi-lyon-alias',
        date: '2026-07-08',
        event: '2026 Mid-Season Invitational',
        teamA: 'LYON (2024 American Team)',
        teamB: 'Team Secret Whales',
        winner: 'LYON (2024 American Team)',
        bestOf: 5,
      },
    ],
  })

  const match = result.matches[0]
  assert.equal(match.teamA, 'LYON')
  assert.equal(match.winner, 'LYON')
  assert.equal(match.teamAHomeLeague, 'LCS')
  assert.equal(match.teamARegion, 'LCS')
  assert.equal(result.teams.LYON.code, 'LYON')
  assert.equal(result.teams.LYON.league, 'LCS')
})

test('community merge drops Leaguepedia alias duplicates after Oracle while keeping real second games', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-alias',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-alias-id',
    teamA: 'Dplus Kia',
    teamB: 'Ninjas in Pyjamas',
    winner: 'Dplus Kia',
  })
  const leaguepediaAliasDuplicate: MatchRecord = matchFixture({
    id: 'lp-alias-duplicate',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-alias-duplicate-id',
    teamA: 'Dplus KIA',
    teamB: 'Ninjas in Pyjamas.CN',
    winner: 'Dplus KIA',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaSecondGame: MatchRecord = matchFixture({
    id: 'lp-alias-game-2',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-alias-game-2-id',
    teamA: 'Dplus KIA',
    teamB: 'Ninjas in Pyjamas.CN',
    winner: 'Ninjas in Pyjamas.CN',
    teamAKills: 11,
    teamBKills: 18,
    teamAGold: 58500,
    teamBGold: 64200,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaAliasDuplicate, leaguepediaSecondGame],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-alias', 'lp-alias-game-2'])
})

test('community merge adopts qualifier metadata across Team Secret rebrand aliases', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-team-secret-ewc',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-team-secret-ewc-id',
    date: '2026-05-20',
    event: 'EWC 2026',
    league: 'EWC',
    region: 'International',
    tier: 'minor-international',
    teamA: 'Team Secret',
    teamB: 'GAM Esports',
    winner: 'Team Secret',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
  })
  const leaguepediaQualifierDuplicate: MatchRecord = matchFixture({
    id: 'lp-team-secret-ewc',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-team-secret-ewc-id',
    date: '2026-05-20',
    event: 'Esports World Cup 2026/Online Qualifiers/Asia-Pacific',
    phase: 'Regular season',
    league: 'EWC',
    region: 'International',
    tier: 'qualifier',
    teamA: 'Team Secret (Vietnamese Team)',
    teamB: 'GAM Esports',
    winner: 'Team Secret (Vietnamese Team)',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
    gameLengthSeconds: undefined,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaQualifierDuplicate],
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, 'oe-team-secret-ewc')
  assert.equal(merged[0].teamA, 'Team Secret')
  assert.equal(merged[0].sourceMatchId, 'lp-team-secret-ewc-id')
  assert.equal(merged[0].event, 'Esports World Cup 2026/Online Qualifiers/Asia-Pacific')
  assert.equal(merged[0].tier, 'qualifier')
})

test('community merge drops Leaguepedia sponsor-name duplicates after Oracle', () => {
  const oracleBrionGame: MatchRecord = matchFixture({
    id: 'oe-brion',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-brion-id',
    date: '2025-01-23',
    teamA: 'Gen.G',
    teamB: 'HANJIN BRION',
    winner: 'HANJIN BRION',
  })
  const leaguepediaBrionDuplicate: MatchRecord = matchFixture({
    id: 'lp-brion',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-brion-id',
    date: '2025-01-23',
    teamA: 'Gen.G',
    teamB: 'OKSavingsBank BRION',
    winner: 'OKSavingsBank BRION',
  })
  const oracleDnGame: MatchRecord = matchFixture({
    id: 'oe-dn',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-dn-id',
    date: '2025-01-25',
    teamA: 'Gen.G',
    teamB: 'DN SOOPers',
    winner: 'Gen.G',
  })
  const leaguepediaDnDuplicate: MatchRecord = matchFixture({
    id: 'lp-dn',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-dn-id',
    date: '2025-01-25',
    teamA: 'Gen.G',
    teamB: 'DN Freecs',
    winner: 'Gen.G',
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleBrionGame, oracleDnGame],
    leaguepediaMatches: [leaguepediaBrionDuplicate, leaguepediaDnDuplicate],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-brion', 'oe-dn'])
})

test('community merge keeps affiliate teams distinct from parent team aliases', () => {
  const oracleMatch: MatchRecord = matchFixture({
    id: 'oe-parent',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'oe-parent-id',
    teamA: 'Dplus Kia',
    teamB: 'LYON',
    winner: 'Dplus Kia',
  })
  const leaguepediaAffiliateGame: MatchRecord = matchFixture({
    id: 'lp-affiliate',
    sourceProvider: 'leaguepedia-cargo',
    sourceGameId: 'lp-affiliate-id',
    teamA: 'Dplus KIA Challengers',
    teamB: 'LYON Academy',
    winner: 'Dplus KIA Challengers',
    teamAKills: 21,
    teamBKills: 13,
    teamAGold: 66200,
    teamBGold: 60100,
  })

  const merged = mergeCommunityMatchSources({
    oracleMatches: [oracleMatch],
    leaguepediaMatches: [leaguepediaAffiliateGame],
  })

  assert.deepEqual(merged.map((match) => match.id), ['oe-parent', 'lp-affiliate'])
})

test('Oracle import preserves blue and red side metadata', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-side-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Blue,T1,1,20,65000',
    'oe-side-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Red,Gen.G,0,12,59000',
  ].join('\n'))

  assert.equal(result.matches[0]?.teamASide, 'blue')
  assert.equal(result.matches[0]?.teamBSide, 'red')
})

test('Oracle import treats First Stand preliminary games as early international signal', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-fst-1,2026-03-21,2026,FST,,0,26.5,team,Blue,G2 Esports,1,20,65000',
    'oe-fst-1,2026-03-21,2026,FST,,0,26.5,team,Red,Gen.G,0,12,59000',
  ].join('\n'))
  const match = result.matches[0]

  assert.equal(match?.region, 'International')
  assert.equal(match?.tier, 'msi-play-in')
  assert.equal(match?.teamAHomeLeague, 'LEC')
  assert.equal(match?.teamBHomeLeague, 'LCK')
  assert.equal(result.teams['G2 Esports'].league, 'LEC')
  assert.equal(result.teams['Gen.G'].league, 'LCK')
})

test('Leaguepedia import treats First Stand as an MSI-level international bracket signal', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-fst-1',
        date: '2026-03-21',
        event: 'First Stand 2026/Bracket Stage',
        teamA: 'G2 Esports',
        teamB: 'Gen.G',
        winner: 'G2 Esports',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match?.league, 'FST')
  assert.equal(match?.region, 'International')
  assert.equal(match?.tier, 'msi-bracket')
  assert.equal(match?.teamAHomeLeague, 'LEC')
  assert.equal(match?.teamBHomeLeague, 'LCK')
})

test('Leaguepedia import treats Mid-Season Invitational bracket and final ids as MSI bracket signal', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: '2025 Mid-Season Invitational_Bracket Round 2_1_5',
        date: '2025-07-05',
        datetimeUtc: '2025-07-05 03:17:00',
        event: '2025 Mid-Season Invitational',
        teamA: 'Gen.G',
        teamB: "Anyone's Legend",
        winner: 'Gen.G',
      },
      {
        id: '2025 Mid-Season Invitational_Finals_1_1',
        date: '2025-07-13',
        datetimeUtc: '2025-07-13 00:16:00',
        event: '2025 Mid-Season Invitational',
        teamA: 'Gen.G',
        teamB: 'T1',
        winner: 'Gen.G',
      },
    ],
  })

  assert.deepEqual(result.matches.map((match) => match.phase), ['Bracket', 'Final'])
  assert.deepEqual(result.matches.map((match) => match.tier), ['msi-bracket', 'msi-bracket'])
  assert.deepEqual(result.matches.map((match) => match.bestOf), [5, 5])
})

test('Leaguepedia import treats LCK Road to MSI as a domestic playoff path', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'LCK/2026 Season/Road to MSI_Round 3_2_3',
        date: '2026-06-13',
        event: 'LCK/2026 Season/Road to MSI',
        teamA: 'Gen.G',
        teamB: 'KT Rolster',
        winner: 'Gen.G',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match?.league, 'LCK')
  assert.equal(match?.region, 'LCK')
  assert.equal(match?.tier, 'major-playoffs')
  assert.equal(match?.teamAHomeLeague, 'LCK')
  assert.equal(match?.teamBHomeLeague, 'LCK')
})

test('Oracle import treats EMEA Masters as competition-only instead of a team home league', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-em-1,2026-06-12,2026,EM,Spring,0,26.11,team,Blue,Karmine Corp Blue,1,20,65000',
    'oe-em-1,2026-06-12,2026,EM,Spring,0,26.11,team,Red,Forsaken,0,12,59000',
  ].join('\n'))
  const match = result.matches[0]

  assert.equal(match?.tier, 'minor-international')
  assert.equal(match?.teamAHomeLeague, undefined)
  assert.equal(result.teams['Karmine Corp Blue'].league, 'Unknown')
})

test('Oracle import treats generic LTA as a competition layer instead of team home league', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-lta-1,2025-09-27,2025,LTA,,0,25.18,team,Blue,100 Thieves,1,20,65000',
    'oe-lta-1,2025-09-27,2025,LTA,,0,25.18,team,Red,Shopify Rebellion,0,12,59000',
  ].join('\n'))
  const match = result.matches[0]

  assert.equal(match?.league, 'LTA')
  assert.equal(match?.teamAHomeLeague, undefined)
  assert.equal(match?.teamBHomeLeague, undefined)
  assert.equal(result.teams['100 Thieves'].league, 'Unknown')
})

test('Leaguepedia import treats generic LTA as a competition layer instead of current identity', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-lta-1',
        date: '2025-09-27',
        event: 'LTA 2025 Championship',
        teamA: '100 Thieves',
        teamB: 'Shopify Rebellion',
        winner: '100 Thieves',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match?.league, 'LTA')
  assert.equal(match?.teamAHomeLeague, 'Unknown')
  assert.equal(match?.teamARegion, 'International')
  assert.equal(result.teams['100 Thieves'].league, 'Unknown')
})

test('Leaguepedia import treats global invitationals as competition-only events', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-ewc-1',
        date: '2026-05-05',
        event: 'Esports World Cup 2026/Online Qualifiers/Asia-Pacific',
        teamA: 'G2 Esports',
        teamB: 'T1',
        winner: 'G2 Esports',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match?.league, 'EWC')
  assert.equal(match?.region, 'International')
  assert.equal(match?.tier, 'qualifier')
  assert.equal(match?.teamAHomeLeague, 'LEC')
  assert.equal(match?.teamBHomeLeague, 'LCK')
})

test('Oracle import classifies WLDs abbreviation as Worlds tier', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-wlds-1,2025-10-20,2025,WLDs,,0,25.20,team,Blue,T1,1,20,65000',
    'oe-wlds-1,2025-10-20,2025,WLDs,,0,25.20,team,Red,Bilibili Gaming,0,12,59000',
  ].join('\n'))
  const match = result.matches[0]

  assert.equal(match?.region, 'International')
  assert.equal(match?.tier, 'worlds-main')
  assert.equal(match?.teamAHomeLeague, 'LCK')
  assert.equal(match?.teamBHomeLeague, 'LPL')
})

test('importers do not classify academic world tournaments as Worlds tier', () => {
  const leaguepedia = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-academic-world-1',
        date: '2026-02-01',
        event: '2026 Academic Esports World Tournament Sydney',
        teamA: 'University Alpha',
        teamB: 'University Beta',
        winner: 'University Alpha',
      },
    ],
  })
  const oracle = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-academic-world-1,2026-02-01,2026,Academic Esports World Tournament Sydney,,0,26.2,team,Blue,University Alpha,1,20,65000',
    'oe-academic-world-1,2026-02-01,2026,Academic Esports World Tournament Sydney,,0,26.2,team,Red,University Beta,0,12,59000',
  ].join('\n'))

  assert.equal(leaguepedia.matches[0]?.tier, 'qualifier')
  assert.equal(oracle.matches[0]?.tier, 'qualifier')
})

test('Demacia Cup stays in LPL and receives EWC event weight', () => {
  const leaguepedia = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-dcup-1',
        date: '2025-12-20',
        event: 'Demacia Cup 2025',
        teamA: 'Bilibili Gaming',
        teamB: 'JD Gaming',
        winner: 'Bilibili Gaming',
      },
    ],
  })
  const oracle = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-dcup-1,2025-12-20,2025,DCup,,0,25.24,team,Blue,Bilibili Gaming,1,20,65000',
    'oe-dcup-1,2025-12-20,2025,DCup,,0,25.24,team,Red,JD Gaming,0,12,59000',
  ].join('\n'))

  assert.equal(leaguepedia.matches[0]?.league, 'DCup')
  assert.equal(leaguepedia.matches[0]?.region, 'LPL')
  assert.equal(leaguepedia.matches[0]?.tier, 'minor-international')
  assert.equal(oracle.matches[0]?.region, 'LPL')
  assert.equal(oracle.matches[0]?.tier, 'minor-international')
  const playoff = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,teamname,result,kills,totalgold',
    'oe-dcup-final,2025-12-31,2025,DCup,,1,25.24,team,Blue,Bilibili Gaming,1,20,65000',
    'oe-dcup-final,2025-12-31,2025,DCup,,1,25.24,team,Red,JD Gaming,0,12,59000',
  ].join('\n'))
  assert.equal(playoff.matches[0]?.tier, 'minor-international')
  assert.equal(playoff.matches[0]?.region, 'LPL')
})

test('Leaguepedia import treats EMEA Masters as competition-only without explicit home leagues', () => {
  const result = importLeaguepediaSnapshot({
    source: 'fixture',
    fetchedAt: '2026-06-26T00:00:00.000Z',
    matches: [
      {
        id: 'lp-em-1',
        date: '2026-06-12',
        event: 'EMEA Masters/2026 Season/Spring Main Event',
        teamA: 'Karmine Corp Blue',
        teamB: 'Forsaken',
        winner: 'Karmine Corp Blue',
      },
    ],
  })
  const match = result.matches[0]

  assert.equal(match?.league, 'EMEA Masters')
  assert.equal(match?.tier, 'minor-international')
  assert.equal(match?.teamAHomeLeague, 'Unknown')
  assert.equal(result.teams['Karmine Corp Blue'].league, 'Unknown')
})

test('Oracle import maps player rows into sourced game rosters', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,playername,playerid,teamname,teamid,result,kills,deaths,assists,totalgold,earnedgold,damageshare,earnedgoldshare,visionscore,vspm,champion',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Blue,,team-blue,T1,team-t1,1,20,0,0,65000,61000,,,,,',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Red,,team-red,Gen.G,team-gen,0,12,0,0,59000,55500,,,,,',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,top,Blue,Zeus,p-top,T1,team-t1,1,4,1,8,12000,11000,0.22,0.20,28,0.85,Aatrox',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,jng,Blue,Oner,p-jng,T1,team-t1,1,3,2,9,11000,10200,0.14,0.17,44,1.35,Vi',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,mid,Blue,Faker,p-mid,T1,team-t1,1,5,1,10,13000,12200,0.27,0.22,34,1.05,Azir',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,bot,Blue,Gumayusi,p-bot,T1,team-t1,1,7,0,7,15000,14200,0.31,0.25,26,0.78,Jinx',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,sup,Blue,Keria,p-sup,T1,team-t1,1,1,3,16,9000,8200,0.06,0.13,82,2.54,Rakan',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,top,Red,Kiin,g-top,Gen.G,team-gen,0,1,4,5,11000,10400,0.19,0.19,23,0.7,Ksante',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,jng,Red,Canyon,g-jng,Gen.G,team-gen,0,2,4,6,10500,9900,0.13,0.18,38,1.2,Sejuani',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,mid,Red,Chovy,g-mid,Gen.G,team-gen,0,3,3,4,12500,11900,0.25,0.21,31,0.95,Orianna',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,bot,Red,Ruler,g-bot,Gen.G,team-gen,0,5,3,3,14500,13600,0.29,0.24,24,0.72,Aphelios',
    'oe-roster-1,2026-01-01,2026,LCK,Spring,0,26.1,sup,Red,Duro,g-sup,Gen.G,team-gen,0,1,6,7,8500,7900,0.05,0.12,74,2.3,Nautilus',
  ].join('\n'))
  const match = result.matches[0]
  const faker = match?.teamARoster?.players.find((player) => player.id === 'p-mid')

  assert.equal(match?.teamARoster?.completeness, 'complete-five-role')
  assert.equal(match?.teamBRoster?.completeness, 'complete-five-role')
  assert.equal(match?.teamARoster?.teamId, 'team-t1')
  assert.equal(match?.teamARoster?.observedAt, '2026-01-01')
  assert.deepEqual(match?.teamARoster?.players.map((player) => player.role), ['Top', 'Jungle', 'Mid', 'Bot', 'Support'])
  assert.equal(match?.teamARoster?.players.find((player) => player.id === 'p-jng')?.name, 'Oner')
  assert.equal(match?.teamARoster?.players.find((player) => player.id === 'p-sup')?.role, 'Support')
  assert.equal(faker?.stats?.champion, 'Azir')
  assert.equal(faker?.stats?.won, true)
  assert.equal(faker?.stats?.kills, 5)
  assert.equal(faker?.stats?.deaths, 1)
  assert.equal(faker?.stats?.assists, 10)
  assert.equal(faker?.stats?.totalGold, 13000)
  assert.equal(faker?.stats?.earnedGold, 12200)
  assert.equal(faker?.stats?.damageShare, 0.27)
  assert.equal(faker?.stats?.earnedGoldShare, 0.22)
  assert.equal(faker?.stats?.visionScore, 34)
  assert.equal(faker?.stats?.vspm, 1.05)
})

test('Oracle import applies exact player id aliases without fuzzy same-name merging', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,playername,playerid,teamname,teamid,result,kills,totalgold',
    'new-meta-1,2026-02-23,2026,LJL,Winter,1,16.04,team,Blue,,team-blue,New Meta,team-new-meta,1,18,65000',
    'new-meta-1,2026-02-23,2026,LJL,Winter,1,16.04,team,Red,,team-red,DetonatioN FocusMe,team-dfm,0,12,59000',
    'new-meta-1,2026-02-23,2026,LJL,Winter,1,16.04,top,Blue,advance,oe:player:ec32405553073660d757af1100d45b7,New Meta,team-new-meta,1,4,12000',
    'new-meta-1,2026-02-23,2026,LJL,Winter,1,16.04,top,Red,advance,oe:player:unrelated-same-handle,DetonatioN FocusMe,team-dfm,0,2,11000',
    'new-meta-2,2026-03-08,2026,LJL,Winter,1,16.05,team,Blue,,team-blue,New Meta,team-new-meta,1,18,65000',
    'new-meta-2,2026-03-08,2026,LJL,Winter,1,16.05,team,Red,,team-red,DetonatioN FocusMe,team-dfm,0,12,59000',
    'new-meta-2,2026-03-08,2026,LJL,Winter,1,16.05,top,Blue,advance,oe:player:0a86dddc699c7e6fe7f1e43153a5cbe,New Meta,team-new-meta,1,4,12000',
    'new-meta-2,2026-03-08,2026,LJL,Winter,1,16.05,top,Red,advance,oe:player:unrelated-same-handle,DetonatioN FocusMe,team-dfm,0,2,11000',
    'mvk-1,2025-05-30,2025,LCP,Split 2,0,15.10,team,Blue,,team-mvk,MGN Vikings Esports,team-mvk,1,17,64000',
    'mvk-1,2025-05-30,2025,LCP,Split 2,0,15.10,team,Red,,team-tsw,Team Secret Whales,team-tsw,0,10,58000',
    'mvk-1,2025-05-30,2025,LCP,Split 2,0,15.10,top,Blue,Kratos,oe:player:fa6ab005227d25bf19d02ca58f00cab,MGN Vikings Esports,team-mvk,1,5,12500',
    'mvk-1,2025-05-30,2025,LCP,Split 2,0,15.10,top,Red,Hasmed,oe:player:hasmed,Team Secret Whales,team-tsw,0,2,11200',
    'mvk-2,2026-06-05,2026,LCP,Split 2,0,16.11,team,Blue,,team-mvk,MVK Esports,team-mvk,1,19,65500',
    'mvk-2,2026-06-05,2026,LCP,Split 2,0,16.11,team,Red,,team-tsw,Team Secret Whales,team-tsw,0,9,57100',
    'mvk-2,2026-06-05,2026,LCP,Split 2,0,16.11,top,Blue,Kratos,oe:player:75019a36fdf85666fbd9396ae4fc7ec,MVK Esports,team-mvk,1,6,13200',
    'mvk-2,2026-06-05,2026,LCP,Split 2,0,16.11,top,Red,Hasmed,oe:player:hasmed,Team Secret Whales,team-tsw,0,1,10900',
  ].join('\n'))

  const firstNewMeta = result.matches.find((match) => match.sourceGameId === 'new-meta-1')
  const secondNewMeta = result.matches.find((match) => match.sourceGameId === 'new-meta-2')
  const firstMvk = result.matches.find((match) => match.sourceGameId === 'mvk-1')
  const secondMvk = result.matches.find((match) => match.sourceGameId === 'mvk-2')
  const firstNewMetaTop = firstNewMeta?.teamARoster?.players[0]
  const secondNewMetaTop = secondNewMeta?.teamARoster?.players[0]
  const firstMvkTop = firstMvk?.teamARoster?.players[0]
  const secondMvkTop = secondMvk?.teamARoster?.players[0]
  const unrelatedSameHandle = firstNewMeta?.teamBRoster?.players[0]

  assert.equal(firstNewMetaTop?.id, 'oe:player:0a86dddc699c7e6fe7f1e43153a5cbe')
  assert.equal(secondNewMetaTop?.id, 'oe:player:0a86dddc699c7e6fe7f1e43153a5cbe')
  assert.equal(firstMvkTop?.id, 'oe:player:75019a36fdf85666fbd9396ae4fc7ec')
  assert.equal(secondMvkTop?.id, 'oe:player:75019a36fdf85666fbd9396ae4fc7ec')
  assert.equal(unrelatedSameHandle?.id, 'oe:player:unrelated-same-handle')
})

test('Oracle import marks incomplete player rows as a partial roster', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,playername,playerid,teamname,teamid,result,kills,totalgold',
    'oe-partial-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Blue,,team-blue,T1,team-t1,1,20,65000',
    'oe-partial-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Red,,team-red,Gen.G,team-gen,0,12,59000',
    'oe-partial-1,2026-01-01,2026,LCK,Spring,0,26.1,top,Blue,Zeus,p-top,T1,team-t1,1,4,12000',
    'oe-partial-1,2026-01-01,2026,LCK,Spring,0,26.1,jng,Blue,Oner,p-jng,T1,team-t1,1,3,11000',
  ].join('\n'))

  assert.equal(result.matches[0]?.teamARoster?.completeness, 'partial')
  assert.equal(result.matches[0]?.teamBRoster, undefined)
})

test('Oracle import scopes missing player ids to the unresolved source team', () => {
  const result = importOraclesElixirCsv([
    'gameid,date,year,league,split,playoffs,patch,position,side,playername,playerid,teamname,teamid,result,kills,totalgold',
    'oe-missing-player-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Blue,,,T1,team-t1,1,20,65000',
    'oe-missing-player-1,2026-01-01,2026,LCK,Spring,0,26.1,team,Red,,,Gen.G,team-gen,0,12,59000',
    'oe-missing-player-1,2026-01-01,2026,LCK,Spring,0,26.1,top,Blue,Shared Handle,,T1,team-t1,1,4,12000',
    'oe-missing-player-1,2026-01-01,2026,LCK,Spring,0,26.1,top,Red,Shared Handle,,Gen.G,team-gen,0,2,11000',
    'oe-missing-player-2,2026-01-02,2026,LCK,Spring,0,26.1,team,Blue,,,T1,team-t1,1,20,65000',
    'oe-missing-player-2,2026-01-02,2026,LCK,Spring,0,26.1,team,Red,,,Dplus Kia,team-dk,0,12,59000',
    'oe-missing-player-2,2026-01-02,2026,LCK,Spring,0,26.1,top,Blue,Shared Handle,,T1,team-t1,1,4,12000',
  ].join('\n'))
  const [first, second] = result.matches
  const t1First = first?.teamARoster?.players[0]
  const genFirst = first?.teamBRoster?.players[0]
  const t1Second = second?.teamARoster?.players[0]

  assert.ok(t1First?.id.startsWith('oe:player:unresolved:'))
  assert.equal(t1First?.name, 'Shared Handle')
  assert.notEqual(t1First?.id, genFirst?.id)
  assert.equal(t1First?.id, t1Second?.id)
})

function matchFixture(overrides: Partial<MatchRecord>): MatchRecord {
  return {
    id: 'fixture',
    sourceProvider: 'seed',
    sourceGameId: 'fixture',
    dataCompleteness: 'scoreboard-game-stats',
    date: '2026-01-01',
    season: 2026,
    event: 'LCK 2026 Spring',
    phase: 'Regular season',
    region: 'LCK',
    league: 'LCK',
    teamAHomeLeague: 'LCK',
    teamBHomeLeague: 'LCK',
    teamARegion: 'LCK',
    teamBRegion: 'LCK',
    patch: '26.1',
    bestOf: 3,
    tier: 'regional-regular',
    teamA: 'T1',
    teamB: 'Gen.G',
    winner: 'T1',
    teamAKills: 20,
    teamBKills: 12,
    teamAGold: 65000,
    teamBGold: 59000,
    ...overrides,
  }
}

test('Oracle imports order picks by role and mark a missing champion as unknown', () => {
  const csv = [
    'gameid,date,year,league,position,side,teamname,result,champion',
    'picked,2026-07-26,2026,LCK,team,Blue,T1,1,',
    'picked,2026-07-26,2026,LCK,team,Red,Gen.G,0,',
    'picked,2026-07-26,2026,LCK,sup,Blue,T1,1,Rakan',
    'picked,2026-07-26,2026,LCK,mid,Blue,T1,1,Azir',
    'picked,2026-07-26,2026,LCK,top,Blue,T1,1,Rumble',
    'picked,2026-07-26,2026,LCK,bot,Blue,T1,1,Varus',
    'picked,2026-07-26,2026,LCK,jng,Blue,T1,1,Wukong',
    "picked,2026-07-26,2026,LCK,bot,Red,Gen.G,0,Kai'Sa",
    "picked,2026-07-26,2026,LCK,top,Red,Gen.G,0,K'Sante",
    'picked,2026-07-26,2026,LCK,jng,Red,Gen.G,0,',
    'picked,2026-07-26,2026,LCK,sup,Red,Gen.G,0,Nautilus',
    'picked,2026-07-26,2026,LCK,mid,Red,Gen.G,0,Taliyah',
    'unpicked,2026-07-26,2026,LCK,team,Blue,T1,0,',
    'unpicked,2026-07-26,2026,LCK,team,Red,Gen.G,1,',
  ].join('\n')
  const matches = importOraclesElixirCsv(csv).matches
  const picked = matches.find((match) => match.sourceGameId === 'picked')
  const unpicked = matches.find((match) => match.sourceGameId === 'unpicked')

  assert.deepEqual(picked?.teamAPicks, ['Rumble', 'Wukong', 'Azir', 'Varus', 'Rakan'])
  assert.deepEqual(picked?.teamBPicks, ["K'Sante", null, 'Taliyah', "Kai'Sa", 'Nautilus'])
  assert.equal(unpicked?.teamAPicks, undefined)
  assert.equal(unpicked?.teamBPicks, undefined)
})

test('Leaguepedia imports keep five scoreboard picks and drop lists that cannot be role ordered', () => {
  const game = { date: '2026-10-15', event: 'LCK 2026 Rounds 3-5', patch: '26.20', teamA: 'T1', teamB: 'Gen.G', winner: 'Gen.G' }
  const matches = importLeaguepediaSnapshot({ matches: [
    { ...game, id: 'full', teamAPicks: ['Ambessa', 'Jarvan IV', '', 'Jhin', 'Karma'], teamBPicks: [] },
    { ...game, id: 'short', teamAPicks: ['Ahri'], teamBPicks: ['Rumble', 'Skarner', 'Ryze', 'Ezreal', 'Seraphine'] },
  ] }).matches
  const full = matches.find((match) => match.sourceGameId === 'full')
  const short = matches.find((match) => match.sourceGameId === 'short')

  assert.deepEqual(full?.teamAPicks, ['Ambessa', 'Jarvan IV', null, 'Jhin', 'Karma'])
  assert.equal(full?.teamBPicks, undefined)
  assert.equal(short?.teamAPicks, undefined)
  assert.deepEqual(short?.teamBPicks, ['Rumble', 'Skarner', 'Ryze', 'Ezreal', 'Seraphine'])
})

test('Oracle team objectives distinguish missing counts from observed zeros', () => {
  const csv = [
    'gameid,date,year,league,position,side,teamname,result,towers,dragons,barons',
    'game,2026-07-26,2026,LCK,team,Blue,T1,1,9,3,1',
    'game,2026-07-26,2026,LCK,team,Red,Gen.G,0,0,,',
  ].join('\n')
  const [match] = importOraclesElixirCsv(csv).matches
  assert.equal(match.teamADragons, 3)
  assert.equal(match.teamBTowers, 0)
  assert.equal(match.teamBDragons, undefined)
  assert.equal(match.teamBBarons, undefined)
})
