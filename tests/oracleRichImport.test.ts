import assert from 'node:assert/strict'
import test from 'node:test'
import { importOraclesElixirCsv } from '../scripts/rankings/providers/oraclesElixir.ts'
import { replayInputDigest } from '../tools/calibration/lib/rankingEvaluationData.ts'

const RICH_COLUMNS = [
  'gameid', 'datacompleteness', 'league', 'year', 'split', 'playoffs', 'date', 'game', 'patch',
  'participantid', 'side', 'position', 'playername', 'playerid', 'teamname', 'teamid',
  'firstPick', 'champion',
  'ban1', 'ban2', 'ban3', 'ban4', 'ban5',
  'pick1', 'pick2', 'pick3', 'pick4', 'pick5',
  'gamelength', 'result', 'kills', 'deaths', 'assists', 'teamkills', 'teamdeaths',
  'doublekills', 'triplekills', 'quadrakills', 'pentakills',
  'firstblood', 'firstbloodkill', 'firstbloodassist', 'firstbloodvictim', 'team kpm', 'ckpm',
  'firstdragon', 'dragons', 'opp_dragons', 'elementaldrakes', 'opp_elementaldrakes',
  'infernals', 'mountains', 'clouds', 'oceans', 'chemtechs', 'hextechs', 'dragons (type unknown)',
  'elders', 'opp_elders', 'firstherald', 'heralds', 'opp_heralds', 'void_grubs', 'opp_void_grubs',
  'firstbaron', 'barons', 'opp_barons', 'atakhans', 'opp_atakhans',
  'firsttower', 'towers', 'opp_towers', 'firstmidtower', 'firsttothreetowers',
  'turretplates', 'opp_turretplates', 'inhibitors', 'opp_inhibitors',
  'damagetochampions', 'dpm', 'damageshare', 'damagetakenperminute', 'damagemitigatedperminute', 'damagetotowers',
  'wardsplaced', 'wpm', 'wardskilled', 'wcpm', 'controlwardsbought', 'visionscore', 'vspm',
  'totalgold', 'earnedgold', 'earned gpm', 'earnedgoldshare', 'goldspent', 'gspd', 'gpr',
  'total cs', 'minionkills', 'monsterkills', 'monsterkillsownjungle', 'monsterkillsenemyjungle', 'cspm',
  'goldat10', 'xpat10', 'csat10', 'opp_goldat10', 'opp_xpat10', 'opp_csat10',
  'golddiffat10', 'xpdiffat10', 'csdiffat10', 'killsat10', 'assistsat10', 'deathsat10',
  'opp_killsat10', 'opp_assistsat10', 'opp_deathsat10',
  'goldat15', 'xpat15', 'csat15', 'opp_goldat15', 'opp_xpat15', 'opp_csat15',
  'golddiffat15', 'xpdiffat15', 'csdiffat15', 'killsat15', 'assistsat15', 'deathsat15',
  'opp_killsat15', 'opp_assistsat15', 'opp_deathsat15',
  'goldat20', 'xpat20', 'csat20', 'opp_goldat20', 'opp_xpat20', 'opp_csat20',
  'golddiffat20', 'xpdiffat20', 'csdiffat20', 'killsat20', 'assistsat20', 'deathsat20',
  'opp_killsat20', 'opp_assistsat20', 'opp_deathsat20',
  'goldat25', 'xpat25', 'csat25', 'opp_goldat25', 'opp_xpat25', 'opp_csat25',
  'golddiffat25', 'xpdiffat25', 'csdiffat25', 'killsat25', 'assistsat25', 'deathsat25',
  'opp_killsat25', 'opp_assistsat25', 'opp_deathsat25',
]

function rowLine(values: Record<string, string | number>) {
  return RICH_COLUMNS.map((column) => String(values[column] ?? '')).join(',')
}

test('Oracle rich importer parses draft, objectives, trajectories, combat, jungle, and economy fields', () => {
  const shared = {
    gameid: 'rich-game-1',
    datacompleteness: 'complete',
    league: 'LCK',
    year: 2026,
    split: 'Spring',
    playoffs: 1,
    date: '2026-03-15 10:00:00',
    game: 2,
    patch: '16.05',
    gamelength: 1740,
  }
  const csv = [
    RICH_COLUMNS.join(','),
    rowLine({
      ...shared,
      participantid: 100,
      side: 'Blue',
      position: 'team',
      teamname: 'T1',
      teamid: 'oe:team:t1',
      firstPick: 0,
      ban1: 'Vi', ban2: 'Skarner', ban3: 'Azir', ban4: 'Poppy', ban5: 'Renata Glasc',
      pick1: 'Rumble', pick2: 'Wukong', pick3: 'Orianna', pick4: 'Varus', pick5: 'Rakan',
      result: 1, kills: 17, deaths: 8, assists: 42, teamkills: 17, teamdeaths: 8,
      doublekills: 2, triplekills: 1, quadrakills: 0, pentakills: 0,
      firstblood: 1, 'team kpm': 0.59, ckpm: 0.86,
      firstdragon: 1, dragons: 4, opp_dragons: 1, elementaldrakes: 3, opp_elementaldrakes: 1,
      infernals: 2, mountains: 1, clouds: 0, oceans: 0, chemtechs: 0, hextechs: 0, 'dragons (type unknown)': 0,
      elders: 1, opp_elders: 0, firstherald: 1, heralds: 1, opp_heralds: 0,
      void_grubs: 5, opp_void_grubs: 1, firstbaron: 1, barons: 2, opp_barons: 0,
      atakhans: 1, opp_atakhans: 0, firsttower: 1, towers: 9, opp_towers: 3,
      firstmidtower: 1, firsttothreetowers: 1, turretplates: 7, opp_turretplates: 2,
      inhibitors: 2, opp_inhibitors: 0,
      damagetochampions: 95000, dpm: 3275, damagetakenperminute: 2800, damagemitigatedperminute: 2100,
      damagetotowers: 24500, wardsplaced: 112, wpm: 3.86, wardskilled: 54, wcpm: 1.86,
      controlwardsbought: 36, visionscore: 240, vspm: 8.27,
      totalgold: 64200, earnedgold: 46100, 'earned gpm': 1589, goldspent: 58000, gspd: 0.115, gpr: 2.1,
      'total cs': 1020, minionkills: 810, monsterkills: 210, monsterkillsownjungle: 155, monsterkillsenemyjungle: 55, cspm: 35.1,
      goldat10: 16200, xpat10: 18900, csat10: 330, opp_goldat10: 15200, opp_xpat10: 18100, opp_csat10: 312,
      golddiffat10: 1000, xpdiffat10: 800, csdiffat10: 18, killsat10: 3, assistsat10: 6, deathsat10: 1,
      opp_killsat10: 1, opp_assistsat10: 2, opp_deathsat10: 3,
      golddiffat15: 2400, xpdiffat15: 1900, csdiffat15: 32,
      golddiffat20: 4800, xpdiffat20: 3400, csdiffat20: 54,
      golddiffat25: 7100, xpdiffat25: 5200, csdiffat25: 78,
    }),
    rowLine({
      ...shared,
      participantid: 200,
      side: 'Red',
      position: 'team',
      teamname: 'Gen.G',
      teamid: 'oe:team:geng',
      firstPick: 1,
      ban1: 'Kalista', ban2: 'Maokai', ban3: 'Corki', ban4: 'Gnar', ban5: 'Braum',
      pick1: "K'Sante", pick2: 'Sejuani', pick3: 'Taliyah', pick4: "Kai'Sa", pick5: 'Nautilus',
      result: 0, kills: 8, deaths: 17, assists: 19, teamkills: 8, teamdeaths: 17,
      firstblood: 0, firstdragon: 0, dragons: 1, opp_dragons: 4, elementaldrakes: 1, opp_elementaldrakes: 3,
      elders: 0, opp_elders: 1, firstherald: 0, heralds: 0, opp_heralds: 1,
      void_grubs: 1, opp_void_grubs: 5, firstbaron: 0, barons: 0, opp_barons: 2,
      atakhans: 0, opp_atakhans: 1, firsttower: 0, towers: 3, opp_towers: 9,
      firstmidtower: 0, firsttothreetowers: 0, turretplates: 2, opp_turretplates: 7,
      inhibitors: 0, opp_inhibitors: 2,
      damagetotowers: 9200, controlwardsbought: 28,
      totalgold: 53400, earnedgold: 35300, gspd: -0.115, gpr: -2.1,
      monsterkillsownjungle: 130, monsterkillsenemyjungle: 18,
      golddiffat10: -1000, xpdiffat10: -800, csdiffat10: -18,
      golddiffat15: -2400, xpdiffat15: -1900, csdiffat15: -32,
      golddiffat20: -4800, xpdiffat20: -3400, csdiffat20: -54,
      golddiffat25: -7100, xpdiffat25: -5200, csdiffat25: -78,
    }),
    rowLine({
      ...shared,
      participantid: 2,
      side: 'Blue',
      position: 'jng',
      playername: 'Oner',
      playerid: 'oe:player:oner',
      teamname: 'T1',
      teamid: 'oe:team:t1',
      champion: 'Wukong',
      result: 1, kills: 6, deaths: 1, assists: 10, teamkills: 17,
      firstbloodkill: 1, firstbloodassist: 0, firstbloodvictim: 0,
      damagetotowers: 4100, controlwardsbought: 11, gspd: 0.14,
      monsterkillsownjungle: 120, monsterkillsenemyjungle: 42,
      golddiffat10: 450, xpdiffat10: 320, csdiffat10: 12,
      golddiffat15: 900, xpdiffat15: 650, csdiffat15: 18,
      golddiffat20: 1500, xpdiffat20: 1100, csdiffat20: 24,
      golddiffat25: 2200, xpdiffat25: 1600, csdiffat25: 31,
    }),
  ].join('\n')

  const result = importOraclesElixirCsv(csv)
  assert.equal(result.matches.length, 1)
  const [match] = result.matches

  assert.equal(match.oracleDraft?.firstPickSide, 'red')
  assert.equal(match.oracleDraft?.blueFirstPick, false)
  assert.equal(match.oracleDraft?.redFirstPick, true)
  assert.deepEqual(match.oracleDraft?.blueBans, ['Vi', 'Skarner', 'Azir', 'Poppy', 'Renata Glasc'])
  assert.deepEqual(match.oracleDraft?.redPickOrder, ["K'Sante", 'Sejuani', 'Taliyah', "Kai'Sa", 'Nautilus'])

  assert.equal(match.oracleTelemetry?.blue.objectives?.firstBlood, true)
  assert.equal(match.oracleTelemetry?.blue.objectives?.firstDragon, true)
  assert.equal(match.oracleTelemetry?.blue.objectives?.elementalDrakes, 3)
  assert.equal(match.oracleTelemetry?.blue.objectives?.infernals, 2)
  assert.equal(match.oracleTelemetry?.blue.objectives?.elders, 1)
  assert.equal(match.oracleTelemetry?.blue.objectives?.voidGrubs, 5)
  assert.equal(match.oracleTelemetry?.blue.objectives?.atakhans, 1)
  assert.equal(match.oracleTelemetry?.blue.objectives?.firstMidTower, true)
  assert.equal(match.oracleTelemetry?.blue.objectives?.firstToThreeTowers, true)
  assert.equal(match.oracleTelemetry?.blue.objectives?.turretPlates, 7)
  assert.equal(match.oracleTelemetry?.blue.objectives?.inhibitors, 2)

  assert.equal(match.oracleTelemetry?.blue.gspd, 0.115)
  assert.equal(match.oracleTelemetry?.blue.damageToTowers, 24500)
  assert.equal(match.oracleTelemetry?.blue.monsterKillsOwnJungle, 155)
  assert.equal(match.oracleTelemetry?.blue.monsterKillsEnemyJungle, 55)
  assert.equal(match.oracleTelemetry?.blue.controlWardsBought, 36)

  assert.equal(match.oracleTelemetry?.blue.trajectory?.[10]?.goldDiff, 1000)
  assert.equal(match.oracleTelemetry?.blue.trajectory?.[15]?.goldDiff, 2400)
  assert.equal(match.oracleTelemetry?.blue.trajectory?.[20]?.xpDiff, 3400)
  assert.equal(match.oracleTelemetry?.blue.trajectory?.[25]?.csDiff, 78)
  assert.equal(match.oracleTelemetry?.red.trajectory?.[25]?.goldDiff, -7100)

  const onerStats = match.teamARoster?.players[0]?.stats
  assert.equal(onerStats?.firstBloodKill, true)
  assert.equal(onerStats?.monsterKillsEnemyJungle, 42)
  assert.equal(onerStats?.controlWardsBought, 11)
  assert.equal(onerStats?.goldDiffAt10, 450)
  assert.equal(onerStats?.goldDiffAt15, 900)
  assert.equal(onerStats?.goldDiffAt20, 1500)
  assert.equal(onerStats?.goldDiffAt25, 2200)
  assert.equal(onerStats?.trajectory?.[25]?.csDiff, 31)

  // Replay digest remains deterministic and valid with rich telemetry present.
  const digest = replayInputDigest([{ matches: result.matches, teams: result.teams, tournamentLifecycles: null }])
  assert.match(digest, /^replay-inputs\/v1:[0-9a-f]{64}$/)
})

test('Oracle rich importer guards trajectory timestamps beyond game duration and omits empty telemetry on minimal CSVs', () => {
  const shortCsv = [
    'gameid,date,year,league,position,side,teamname,result,gamelength,golddiffat10,golddiffat15,golddiffat20,golddiffat25',
    'short-1,2026-03-15,2026,LCK,team,Blue,T1,1,1100,800,1900,3200,5000',
    'short-1,2026-03-15,2026,LCK,team,Red,Gen.G,0,1100,-800,-1900,-3200,-5000',
  ].join('\n')
  const [shortGame] = importOraclesElixirCsv(shortCsv).matches
  assert.equal(shortGame.oracleTelemetry?.blue.trajectory?.[10]?.goldDiff, 800)
  assert.equal(shortGame.oracleTelemetry?.blue.trajectory?.[15]?.goldDiff, 1900)
  assert.equal(shortGame.oracleTelemetry?.blue.trajectory?.[20], undefined)
  assert.equal(shortGame.oracleTelemetry?.blue.trajectory?.[25], undefined)

  const minimalCsv = [
    'gameid,date,year,league,position,side,teamname,result,kills,totalgold',
    'min-1,2026-03-15,2026,LCK,team,Blue,T1,1,15,60000',
    'min-1,2026-03-15,2026,LCK,team,Red,Gen.G,0,10,55000',
  ].join('\n')
  const [minimal] = importOraclesElixirCsv(minimalCsv).matches
  assert.equal(minimal.oracleDraft, undefined)
  assert.equal(minimal.oracleTelemetry, undefined)
})
