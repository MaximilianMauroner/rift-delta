import { ROLES } from '../champions/types.ts'
import { championById } from './catalog.ts'
import type { MatchReviewRequest, MatchReviewResponse, ReviewPlayer } from './types.ts'

export const samples = [
  { id: 'DEMO_01', title: 'Baron turnaround' },
  { id: 'DEMO_02', title: 'Red holds the river' },
]
const itemClasses: Record<string, string> = {
  'Infinity Edge': 'Marksman', 'Trinity Force': 'Fighter', 'Sunfire Aegis': 'Tank',
  'Black Cleaver': 'Fighter', Stormsurge: 'Mage', 'Locket of the Iron Solari': 'Support',
  Redemption: 'Support', "Liandry's Torment": 'Mage', Bloodthirster: 'Marksman', Thornmail: 'Tank',
}
export const items = Object.keys(itemClasses)

const lineup: [string, number, number, string, string][] = [
  ['Cedar', 98, 1, 'Sunfire Aegis', 'Thornmail'],
  ['Kite', 64, -3, 'Trinity Force', 'Black Cleaver'],
  ['Moss', 103, 5, 'Stormsurge', "Liandry's Torment"],
  ['Ember', 222, 2, 'Infinity Edge', 'Bloodthirster'],
  ['Bell', 412, 0, 'Locket of the Iron Solari', 'Redemption'],
  ['Aster', 58, -1, 'Black Cleaver', 'Trinity Force'],
  ['Cloud', 254, 3, 'Trinity Force', 'Black Cleaver'],
  ['Flint', 61, -5, "Liandry's Torment", 'Stormsurge'],
  ['Reed', 51, -2, 'Bloodthirster', 'Infinity Edge'],
  ['Lake', 89, 0, 'Locket of the Iron Solari', 'Thornmail'],
]

function fixturePlayer(row: typeof lineup[number], index: number, mirror: boolean): ReviewPlayer {
  const [playerId, championId, d, first, second] = row
  const side = (index < 5) !== mirror ? 'Blue' : 'Red'
  const role = ROLES[index % 5]
  const farm = role === 'UTILITY' ? 14 : role === 'JUNGLE' ? 58 : 70
  const income = role === 'UTILITY' ? 260 : 410
  const pillars = {
    Laning: { score: 55 + d * 4, evidence: `${farm + d} CS at 10 min against a peer median of ${farm}.` },
    Economy: { score: 50 + d * 5, evidence: `${income + 8 * d} gold/min against ${income} at similar starting gold.` },
    Combat: { score: 62 + d * 3, evidence: `${9 + d} takedowns against 8 in similar fights.` },
    Vision: { score: 47 - d * 4, evidence: `${12 - d} wards placed against a role median of 12.` },
    Objectives: { score: 58 + d * 2, evidence: `${3 + Math.sign(d)} objective assists against a median of 3.` },
  }
  return {
    championId, side, playerId, role, missingHistory: index === 1 || index === 9,
    performance: {
      score: Math.round(Object.values(pillars).reduce((sum, p) => sum + p.score, 0) / 5),
      fallbackRate: 0, peerGames: 120, pillars,
    },
    impact: {
      score: 50 + 6 * d, economyPp: d * 0.4,
      events: [{ eventId: playerId + '-lane', deltaPp: d * 0.6,
        evidence: d > 0 ? 'Solo takedown before first recall' : d < 0 ? 'Solo death before first recall' : 'Even lane trade' }],
    },
    purchases: [{ second: 720 + index * 12, item: first }, { second: 1310 + index * 15, item: second }],
  }
}

export function previewReview({ lookup, change }: MatchReviewRequest): MatchReviewResponse {
  if (!samples.some(sample => sample.id === lookup)) {
    throw new Error('Match lookup unavailable. Select a sample or retry when the service is online.')
  }
  const mirror = lookup === samples[1].id
  const sign = mirror ? -1 : 1
  const blue = (percent: number) => (mirror ? 100 - percent : percent) / 100
  const first = mirror ? 'Red' : 'Blue'
  const other = mirror ? 'Blue' : 'Red'
  const roster = lineup.map((row, i) => fixturePlayer(row, i, mirror))
  const decisiveMoments = [
    { second: 1492, title: `${first} steals Baron`, deltaPp: 26 * sign, deathCostPp: 8,
      crossMap: `${other} loses its jungler. A bot tower offsets part of the Baron swing.` },
    { second: 1137, title: `${other} claims third dragon`, deltaPp: -18 * sign, deathCostPp: 6,
      crossMap: `${first} loses two in the river but takes the outer top tower.` },
    { second: 1724, title: `${first} breaks mid`, deltaPp: 13 * sign, deathCostPp: 5,
      crossMap: `${other} trades a side wave for a support death and the mid inhibitor.` },
  ]
  const minutes = [52, 52, 51, 54, 53, 55, 59, 57, 55, 54, 58, 56, 61, 63, 59, 58, 57, 59, 61,
    42, 39, 43, 41, 38, 42, 69, 72, 70, 76, 91, 94]
  const timelineCurve = [
    ...minutes.map((value, i) => ({ second: i * 60, blueProb: blue(value) })),
    ...decisiveMoments.map(m => ({ second: m.second, event: m.title,
      blueProb: blue(minutes[Math.floor(m.second / 60)] + m.deltaPp * sign) })),
  ].sort((a, b) => a.second - b.second)
  const review: MatchReviewResponse = {
    matchId: lookup, scope: 'Synthetic match · 16.24 · illustrative peer and probability data',
    championOnlyProb: blue(48), pregameWithHistoryProb: blue(52), timelineCurve, players: roster, decisiveMoments,
    sharedTeamImpact: decisiveMoments.map(m => ({
      side: m.deltaPp > 0 ? 'Blue' : 'Red', eventId: String(m.second), deltaPp: Math.abs(m.deltaPp), evidence: m.title,
    })),
    conversion: mirror ? { leads: 4, objectives: 1, duoKills: 0, followUpGold: null }
      : { leads: 5, objectives: 3, duoKills: 2, followUpGold: 640 },
  }
  if (!change) return review
  const player = roster.find(p => p.playerId === change.playerId)
  if (!player) throw new Error('Choose a player in this match.')
  const style = championById.get(player.championId)?.style
  const strength = change.kind === 'champion'
    ? championById.get(change.championId)?.roles.includes(player.role) ? 0.04 : -0.06
    : itemClasses[change.replacement] === style ? 0.03 : -0.035
  review.simulation = {
    label: 'Simulation', change,
    timelineCurve: timelineCurve.map(({ second, blueProb }) => {
      const elapsed = Math.max(0, second - change.second)
      const delta = (player.side === 'Blue' ? 1 : -1) * strength * Math.min(elapsed / 180, 1)
      return { second, blueProb: Math.min(1, Math.max(0, blueProb + delta)) }
    }),
  }
  return review
}
