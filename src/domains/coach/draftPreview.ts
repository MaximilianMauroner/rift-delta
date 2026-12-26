import type { Role } from '../champions/types.ts'
import { championById, champions, roleNames, type Champion } from './catalog.ts'
import type { DraftBoardState, DraftPick, DraftRecommendationResponse, Side } from './types.ts'

const turns = { Blue: [1, 4, 5, 8, 9], Red: [2, 3, 6, 7, 10] }
export function pickTurn(side: Side, order: number[], slot: number) {
  return turns[side][order.indexOf(slot)]
}

export function emptyBoard(pool: DraftBoardState['pool'] = []): DraftBoardState {
  const team = () => Array.from({ length: 5 }, () => ({ championId: null, hover: false, flex: [] }))
  return {
    side: 'Blue', role: 'MIDDLE', pickSlot: 1, pickOrder: [1, 2, 3, 4, 5],
    bans: Array(10).fill(null), Blue: team(), Red: team(), pool,
  }
}

function setup(champ: Champion, role: Role, enemyMagic: boolean) {
  const tank = champ.style === 'Tank'
  const support = role === 'UTILITY'
  const jungle = role === 'JUNGLE'
  const mage = champ.magic && !tank
  const boots = enemyMagic ? "Mercury's Treads" : 'Plated Steelcaps'
  return {
    championId: champ.id,
    primary: tank ? [support || jungle ? 'Aftershock' : 'Grasp of the Undying', 'Demolish', 'Conditioning', 'Overgrowth']
      : mage ? ['Summon Aery', 'Manaflow Band', 'Transcendence', 'Scorch']
      : ['Press the Attack', 'Triumph', 'Legend: Alacrity', 'Last Stand'],
    secondary: tank ? ['Triumph', 'Legend: Haste'] : ['Bone Plating', 'Overgrowth'],
    shards: [mage ? 'Adaptive force' : 'Attack speed', tank ? 'Scaling health' : 'Adaptive force', 'Health'],
    spells: ['Flash', jungle ? 'Smite' : support ? 'Exhaust' : role === 'BOTTOM' ? 'Barrier' : 'Teleport'],
    build: [jungle ? 'Mosstomper Seedling' : support ? 'World Atlas' : tank ? "Doran's Shield" : mage ? "Doran's Ring" : "Doran's Blade",
      boots, support ? tank ? 'Locket of the Iron Solari' : 'Moonstone Renewer'
        : tank ? 'Sunfire Aegis' : mage ? "Liandry's Torment" : champ.style === 'Marksman' ? 'Infinity Edge' : 'Trinity Force'],
    reason: `Example ${champ.style.toLowerCase()} page. ${boots} cover ${enemyMagic ? 'magic damage' : 'basic attacks'}. No matchup-specific rune evidence.`,
  }
}

const counters: Record<string, string> = {
  Tank: 'Assassin', Assassin: 'Mage', Mage: 'Fighter', Fighter: 'Marksman', Marksman: 'Tank', Support: 'Fighter',
}
const pressure = (a: Champion, b: Champion): number =>
  counters[a.style] === b.style ? 3 : counters[b.style] === a.style ? -3 : 0
const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
const round = (n: number) => Math.round(n * 10) / 10

function lineup(rows: DraftPick[], role: Role) {
  return rows.flatMap(row => {
    const champion = championById.get(row.championId ?? 0)
    const lane = row.roleOverride ? Number(row.roleOverride === role)
      : row.flex.find(p => p.role === role)?.probability ?? 0
    return champion ? [{ champion, lane, weight: row.hover ? 0.4 : 1 }] : []
  })
}

export function previewDraft(board: DraftBoardState): DraftRecommendationResponse {
  const { side, role, pickSlot, pickOrder, pool } = board
  const own = board[side][pickSlot - 1]
  const locked = !own.hover && championById.get(own.championId ?? 0)
  const allies = lineup(board[side].filter(row => row !== own), role)
  const enemies = lineup(board[side === 'Blue' ? 'Red' : 'Blue'], role)
  const taken = new Set([...board.bans, ...board.Blue.concat(board.Red)
    .filter(row => row !== own || locked).map(row => row.championId)])
  const available = champions.filter(c => !taken.has(c.id))
  const lane = available.filter(c => c.roles.includes(role))
  const known = Math.min(1, enemies.reduce((sum, e) => sum + e.lane * e.weight, 0))
  const mix = (rows: typeof allies) => rows.reduce((sum, e) => sum + (e.champion.magic ? 1 : -1) * e.weight, 0)
  const sample = { confidence: 'Low' as const, games: 0 }
  const sparseHistory = pool.reduce((sum, p) => sum + p.games, 0) < 10
  const ranking = lane.map(champ => {
    const experience = pool.find(p => p.championId === champ.id)
    const comfort = experience ? Math.min(5, (experience.games + experience.wins) / 4) : 0
    const damageMix = round((champ.magic ? -1 : 1) * mix(allies))
    const synergy = round(allies.reduce((sum, a) => sum + a.weight * (a.champion.style === champ.style ? -1 : 1), 0))
    const counter = round(enemies.reduce((sum, e) => sum + pressure(champ, e.champion) * e.weight * (0.3 + e.lane), 0))
    const worst = lane.filter(c => c !== champ).map(c => pressure(champ, c)).sort((a, b) => a - b)
      .slice(0, Math.ceil((lane.length - 1) / 5))
    const blindCvarPp = round((1 - known) * worst.reduce((sum, x) => sum + x, 0) / (worst.length || 1))
    const reason = comfort > 0 ? `${counted(experience!.wins, 'win')} in ${counted(experience!.games, 'profile game')}`
      : counter > 0 ? 'Favorable into the revealed lineup' : damageMix > 0 ? 'Balances allied damage'
      : synergy > 0 ? 'Adds a complementary class' : `${champ.style} for ${roleNames[role].toLowerCase()} · projected replies`
    return { championId: champ.id, score: round(50 + synergy + counter + damageMix + comfort + blindCvarPp),
      synergy, counter, damageMix, blindCvarPp, reason, ...sample }
  }).sort((a, b) => b.score - a.score)
  const best = ranking[0]
  const bestPoolPick = ranking.find(row => pool.some(p => row.championId === p.championId))?.championId ?? null
  function bestBan(options: Champion[], targets: Champion[]) {
    const choices = options.filter(c => c.id !== best?.championId && c.id !== bestPoolPick && c.id !== own.championId)
    const threats = choices.map(champ => {
      const pickRate = 1 / options.length
      const exposed = targets.filter(t => pressure(champ, t) > 0)
      return { championId: champ.id, pickRate, priority: pickRate * (1 + exposed.length),
        threat: exposed.length ? `Pressures ${exposed.slice(0, 3).map(c => c.name).join(', ')}` : `${champ.style} threat · tied on exposure`,
        ...sample }
    }).sort((a, b) => b.priority - a.priority)
    const first = threats[0]
    return first ? { championId: first.championId, threat: first.threat, pickRate: first.pickRate, ...sample } : null
  }
  const poolTargets = lane.filter(c => pool.some(p => p.championId === c.id))
  const targets = locked ? [locked] : poolTargets.length ? poolTargets : lane
  const last = pickOrder.findLast(slot => !board[side][slot - 1].championId || board[side][slot - 1].hover)
  const delay = last ? pickTurn(side, pickOrder, last) - pickTurn(side, pickOrder, pickSlot) : 0
  return {
    scope: '16.24.1 catalog · illustrative class matchups and uniform reply odds',
    bestOverallBan: bestBan(available, [...targets, ...allies.map(a => a.champion)]),
    bestLaneBan: bestBan(lane, targets), sparseHistory, ranking,
    bestPoolPick,
    bestOverallPick: best?.championId ?? null,
    swap: !locked && last && delay > 0 && best ? { slot: last, deltaPp: round(-best.blindCvarPp * delay / 10) } : null,
    postLock: locked ? setup(locked, role, mix(enemies) > 0) : null,
  }
}
