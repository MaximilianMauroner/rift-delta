/**
 * Counts how players leveled their skills in an offline match archive and
 * writes the file the draft adviser reads. Descriptive only: shares and raw
 * wins, with no player identifiers in the output.
 *
 * pnpm exec tsx tools/champions/skill-orders.ts --archive <dir with matches/> \
 *   --platform EUW1 --patch 16.23 --output public/data/champions/setup/skills.json
 */
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import type { Role } from '../../src/domains/champions/types.ts'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import { skillOrdersSchema, type Evolution, type SkillCell, type SkillOrders } from '../../src/domains/coach/skillOrders.ts'
import { headerExclusion } from '../soloq/count-late-matches.ts'
import { normalizeArchiveMatch } from './convert-archive.ts'

/** Held out for the pre-registered check (see README.md), so its outcomes stay uncounted. */
const HELD_OUT = new Set(['EUW1 16.24'])
const QUEUE = 420
const MAX_LEVEL = 18
const MAX_RANK = 5
/** Aphelios puts all 18 points into Q, W and E. R ranks up by itself, so its events are not points. */
const APHELIOS = 523
const ULTIMATE = 4
/** Zeri starts with Q already ranked, and the timeline has no event for it. */
const ZERI = 221
/** The one champion whose evolutions come with points in R. Kai'Sa's and Viktor's do not follow levels, so they are not counted. */
const KHAZIX = 121

/** `level` is the champion level when the point was spent. */
type Point = { slot: number; level: number }
type Game = { levels: number[]; won: boolean; onLevel: boolean; evolved?: Point[] }
type RawEvent = { level?: unknown;  type?: unknown; timestamp?: unknown; participantId?: unknown; skillSlot?: unknown; levelUpType?: unknown }

/**
 * Reads the match and only the level and skill events. Minute frames are most
 * of an archived file and are never used here, so they are not parsed. These
 * events are flat objects, which lets a pattern find them. Any other file shape gets
 * a full parse.
 */
export function readArchived(text: string): unknown {
  const split = text.indexOf('"timeline":')
  if (split > 0) {
    try {
      const head = JSON.parse(text.slice(0, split).trimEnd().replace(/,$/, '') + '}') as { match?: unknown }
      if (head.match) {
        const events = Array.from(text.slice(split).matchAll(/\{[^{}]*"(?:SKILL_)?LEVEL_UP"[^{}]*\}/g), found => JSON.parse(found[0]) as RawEvent)
        return { match: head.match, timeline: { info: { frames: [{ events }] } } }
      }
    } catch { /* not the usual envelope */ }
  }
  return JSON.parse(text)
}

/** Each participant's skill points in the order they spent them. Evolutions (Kha'Zix, Kai'Sa, Viktor) are not skill points. */
export const skillPoints = (timeline: unknown) => pointsOf(timeline, false)

function pointsOf(timeline: unknown, evolved: boolean): Map<number, Point[]> {
  const frames = (timeline as { info?: { frames?: { events?: RawEvent[] }[] } } | undefined)?.info?.frames
  const events = (Array.isArray(frames) ? frames : []).flatMap(frame => Array.isArray(frame?.events) ? frame.events : [])
    .filter(event => (event?.type === 'LEVEL_UP' || (event?.type === 'SKILL_LEVEL_UP' && (event.levelUpType === 'EVOLVE') === evolved)) && typeof event.timestamp === 'number')
    // A level gained at the same moment as a point comes first.
    .sort((a, b) => (a.timestamp as number) - (b.timestamp as number) || Number(a.type !== 'LEVEL_UP') - Number(b.type !== 'LEVEL_UP'))
  const players = new Map<number, Point[]>()
  const championLevels = new Map<number, number>()
  for (const { type, level, participantId, skillSlot } of events) {
    if (typeof participantId !== 'number') continue
    if (type === 'LEVEL_UP') {
      if (typeof level === 'number') championLevels.set(participantId, level)
      continue
    }
    if (typeof skillSlot !== 'number' || skillSlot < 1 || skillSlot > 4) continue
    const point = { slot: skillSlot, level: championLevels.get(participantId) ?? 1 }
    const points = players.get(participantId)
    if (points) points.push(point)
    else players.set(participantId, [point])
  }
  return players
}

/** A champion's points without free ranks, and with the first point that Zeri's timeline lacks. */
function spentPoints(championId: number, points: readonly Point[]) {
  if (championId === APHELIOS) return points.filter(({ slot }) => slot !== ULTIMATE)
  if (championId === ZERI && points[0]?.level !== 1) return [{ slot: 1, level: 1 }, ...points]
  return points
}

/**
 * False when a point came before its level, as with the Triple Tonic rune's
 * extra point at level 9. Later points then no longer line up with levels.
 */
const onePointPerLevel = (points: readonly Point[]) => points.every(({ level }, i) => i < level)

/** Skills in the order they reached rank five. */
export function maxOrder(levels: readonly number[]) {
  const ranks = [0, 0, 0, 0, 0]
  const order: number[] = []
  for (const slot of levels) if (++ranks[slot] === MAX_RANK) order.push(slot)
  return order
}

function tally(games: { order: number[]; won: boolean }[], top = 3) {
  const rows = new Map<string, { order: number[]; games: number; wins: number }>()
  for (const { order, won } of games) {
    const row = rows.get(order.join()) ?? { order, games: 0, wins: 0 }
    row.games++
    if (won) row.wins++
    rows.set(order.join(), row)
  }
  return [...rows.values()].sort((a, b) => b.games - a.games || compareCodeUnits(a.order.join(), b.order.join())).slice(0, top)
}

/**
 * The usual skill at each level. Each step only counts games that raised a
 * skill to its next rank at that level, so the result is always a legal order,
 * also for champions with unusual ranks such as Udyr, Jayce and Elise.
 */
export function usualPath(games: readonly number[][]) {
  const steps = new Map<string, number>()
  for (const levels of games) {
    const ranks = [0, 0, 0, 0, 0]
    levels.slice(0, MAX_LEVEL).forEach((slot, i) => {
      const key = [i, slot, ++ranks[slot]].join()
      steps.set(key, (steps.get(key) ?? 0) + 1)
    })
  }
  const path: number[] = []
  const ranks = [0, 0, 0, 0, 0]
  for (let level = 0; level < MAX_LEVEL; level++) {
    let best = 0, bestGames = 0
    for (const slot of [1, 2, 3, 4]) {
      const played = steps.get([level, slot, ranks[slot] + 1].join()) ?? 0
      if (played > bestGames) { best = slot; bestGames = played }
    }
    if (!best) break
    ranks[best]++
    path.push(best)
  }
  return path
}

/** What was evolved next after each set of earlier evolutions, in order. An evolution logged twice counts once. */
export function evolutionSteps(games: readonly (readonly Point[])[]): Evolution[] {
  const steps = new Map<string, { after: number[]; next: Point[] }>()
  for (const points of games) {
    const once = points.filter(({ slot }, i) => points.findIndex(point => point.slot === slot) === i).slice(0, 3)
    once.forEach((point, i) => {
      const after = once.slice(0, i).map(({ slot }) => slot)
      const step = steps.get(after.join()) ?? { after, next: [] }
      steps.set(after.join(), step)
      step.next.push(point)
    })
  }
  const mostCommon = (values: number[]) => {
    const seen = new Map<number, number>()
    for (const value of values) seen.set(value, (seen.get(value) ?? 0) + 1)
    return [...seen].sort(([a, x], [b, y]) => y - x || a - b)
  }
  return [...steps.values()].sort((a, b) => a.after.length - b.after.length || b.next.length - a.next.length || compareCodeUnits(a.after.join(), b.after.join()))
    .map(({ after, next }) => ({ after, games: next.length, level: mostCommon(next.map(({ level }) => level))[0][0],
      options: mostCommon(next.map(({ slot }) => slot)).map(([slot, count]) => ({ slot, games: count })) }))
}

export function summarize(games: Game[]): SkillCell {
  const started = games.filter(game => game.levels.length >= 3)
  const finished = games.map(game => ({ ...game, order: maxOrder(game.levels).slice(0, 2) })).filter(game => game.order.length === 2)
  const maxed = tally(finished)
  const usual = maxed[0]?.order.join()
  const evolved = games.flatMap(game => game.evolved?.length ? [game.evolved] : [])
  return {
    games: games.length,
    starts: tally(started.map(game => ({ order: game.levels.slice(0, 3), won: game.won }))),
    startGames: started.length,
    maxed,
    maxedGames: finished.length,
    path: usualPath(finished.filter(game => game.onLevel && game.order.join() === usual).map(game => game.levels)),
    ...(evolved.length && { evolutions: evolutionSteps(evolved) }),
  }
}

export function skillOrderCounter(platform: string, patch: string) {
  if (HELD_OUT.has(`${platform} ${patch}`)) throw new Error(`${platform} ${patch} is held out for the pre-registered check`)
  const seenMatchIds = new Set<string>()
  const cells = new Map<string, Game[]>()
  let start = Infinity, end = -Infinity
  return {
    add(doc: unknown) {
      const source = doc as { match?: unknown; timeline?: unknown } | null
      const result = normalizeArchiveMatch(source?.match, {
        scope: { patch, queueId: QUEUE, platform, population: 'solo-queue' }, minDurationSeconds: 300, seenMatchIds,
      })
      if (result.status === 'excluded') return result.reason
      const players = skillPoints(source?.timeline)
      if (!players.size) return 'noSkillEvents'
      const evolutions = pointsOf(source?.timeline, true)
      const started = Date.parse(result.match.startedAt)
      start = Math.min(start, started)
      end = Math.max(end, started)
      for (const player of result.match.participants) {
        const logged = players.get(Number(player.participantId))
        if (!player.role || !logged) continue
        const points = spentPoints(player.championId, logged)
        if (!points.length) continue
        const key = `${player.championId} ${player.role}`
        const games = cells.get(key)
        const game = { levels: points.map(({ slot }) => slot), won: player.won, onLevel: onePointPerLevel(points),
          evolved: player.championId === KHAZIX ? evolutions.get(Number(player.participantId)) : undefined }
        if (games) games.push(game)
        else cells.set(key, [game])
      }
      return 'kept'
    },
    build(matches: number, minGames: number): SkillOrders {
      if (!matches) throw new Error('No eligible matches')
      const champions: SkillOrders['champions'] = {}
      for (const [key, games] of [...cells].sort(([a], [b]) => compareCodeUnits(a, b))) {
        if (games.length < minGames) continue
        const [id, role] = key.split(' ')
        const cell = summarize(games)
        if (cell.starts.length) (champions[id] ??= {})[role as Role] = cell
      }
      return skillOrdersSchema.parse({
        version: 1, platform, patch, queueId: QUEUE, matches, minGames,
        window: { start: new Date(start).toISOString(), end: new Date(end).toISOString() }, champions,
      })
    },
  }
}

/** Ability names and icons from Data Dragon's championFull.json. Aphelios is left out: those points raise stats, not abilities. */
export function abilityNames(raw: unknown): NonNullable<SkillOrders['abilities']> {
  const { data } = raw as { data: Record<string, { key: string; spells: { name: string; image: { full: string } }[] }> }
  return Object.fromEntries(Object.values(data).filter(({ key }) => Number(key) !== APHELIOS)
    .map(({ key, spells }) => [key, spells.map(({ name, image }) => ({ name, icon: image.full }))]))
}

async function save(target: string, result: SkillOrders) {
  await mkdir(dirname(target), { recursive: true })
  await writeFile(`${target}.tmp`, JSON.stringify(result))
  await rename(`${target}.tmp`, target)
}

export async function main() {
  const { values } = parseArgs({ options: {
    'champion-data': { type: 'string' }, archive: { type: 'string' }, platform: { type: 'string' }, patch: { type: 'string' },
    output: { type: 'string' }, 'min-games': { type: 'string', default: '20' },
  } })
  const { archive, platform, patch, output, 'champion-data': championData } = values
  const abilities = championData ? abilityNames(JSON.parse(await readFile(championData, 'utf8'))) : undefined
  if (abilities && output && !archive) {
    const target = resolve(output)
    await save(target, skillOrdersSchema.parse({ ...JSON.parse(await readFile(target, 'utf8')), abilities }))
    console.log(JSON.stringify({ output: target, abilities: Object.keys(abilities).length }))
    return
  }
  const minGames = Number(values['min-games'])
  if (!archive || !platform || !patch || !output || !Number.isInteger(minGames) || minGames < 1) {
    throw new Error('Usage: tsx tools/champions/skill-orders.ts --archive <dir> --platform EUW1 --patch 16.23 --output <file> [--min-games 20] [--champion-data <championFull.json>]')
  }
  const counter = skillOrderCounter(platform, patch)
  const outcomes: Record<string, number> = {}
  const dir = join(archive, 'matches')
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.json.gz')).sort()) {
    let outcome: string
    try {
      const bytes = await readFile(join(dir, file))
      const skip = headerExclusion(bytes, file, { platform, patch, after: 0 })
      outcome = skip?.kind === 'excluded' ? skip.reason : counter.add(readArchived(gunzipSync(bytes).toString('utf8')))
    } catch {
      outcome = 'unreadable'
    }
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
  }
  const result = { ...counter.build(outcomes.kept ?? 0, minGames), abilities }
  const target = resolve(output)
  await save(target, result)
  console.log(JSON.stringify({ output: target, outcomes, champions: Object.keys(result.champions).length, window: result.window }))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
