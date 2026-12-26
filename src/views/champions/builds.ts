import { itemNames } from '../../domains/coach/catalog.ts'
import { runeAsset, runeIdFromValue, shardAsset, shardIdFromValue, spellAsset } from '../../browser/branding/coachIcons'
import { analogsSchema, personalizationSchema } from '../../domains/coach/types.ts'
import { z } from 'zod'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { formatSignedPp } from './format'
import { popular, runePageKey, type Asset, type Catalog, type Selection, type Setup } from './setup'

export const slotLabels = {
  runes: 'Runes', shards: 'Stat shards', spells: 'Summoner spells', starters: 'Starting items',
  boots: 'Boots', core1: 'Core slot 1', core2: 'Core slot 2', core3: 'Core slot 3', builds: 'Build paths',
}
export type Slot = keyof typeof slotLabels
export const slots = Object.keys(slotLabels) as Slot[]
/** Runes, shards and spells lock when the game starts. Everything bought in the shop stays open. */
export const pregameSlots = ['runes', 'shards', 'spells'] as const satisfies readonly Slot[]
export const gameSlots = slots.filter(slot => !(pregameSlots as readonly Slot[]).includes(slot))
export const threats = ['Fed AP mage', 'Fed AD assassin', 'Fed tank'] as const
export type Context = {
  laneOpponent: number | null
  enemyTeam: number[]
  allyTeam: number[]
  fedThreat: typeof threats[number] | ''
  aheadEnemy?: number
}
export const emptyContext: Context = { laneOpponent: null, enemyTeam: [], allyTeam: [], fedThreat: '' }

/** What is known in champion select. A fed enemy and item swaps come later, so they cannot change a locked choice. */
export function pregameOnly({ laneOpponent, enemyTeam, allyTeam }: Context, pins: Partial<Record<Slot, string>>) {
  const context: Context = { ...emptyContext, laneOpponent, enemyTeam, allyTeam }
  return { context, pins: Object.fromEntries(pregameSlots.flatMap(slot => pins[slot] ? [[slot, pins[slot]]] : [])) as typeof pins }
}

const recommendation = z.object({
  slot: z.enum(slots), option: z.string().min(1), mostPlayed: z.string().optional(),
  confidence: z.enum(['Strong', 'Lean', 'Transferred', 'Toss-up', 'Descriptive']),
  adjustedPp: z.number().optional(), effectiveGames: z.number().nonnegative().optional(),
  interval90Pp: z.tuple([z.number(), z.number()]).refine(([low, high]) => low <= high).optional(),
  analogs: z.array(z.string()).optional(), reason: z.string().optional(),
  includesUnfinished: z.boolean().optional(), firstDifference: z.int().positive().optional(),
})
export type Recommendation = z.infer<typeof recommendation> & { interval95Pp?: [number, number]; pageShards?: string }
const responseSchema = z.object({ recommendations: z.array(recommendation) })

export function evaluateBuilds(body: string, signal: AbortSignal) {
  return fetch('/api/coach/builds/evaluate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
  }).then(async response => {
    if (response.status >= 500) throw new Error('The server could not send this data. Retry in a moment.')
    if (!response.ok) return
    return await response.json() as unknown
  })
}

export function evidenceLabel(pick: Recommendation) {
  if (pick.slot === 'builds' && (!pick.includesUnfinished || !pick.firstDifference)) return 'Descriptive'
  if (pick.confidence === 'Toss-up') return 'Toss-up'
  if (pick.adjustedPp == null || !(pick.interval90Pp || pick.interval95Pp)) return 'Descriptive'
  if (pick.confidence === 'Transferred' && !pick.analogs?.length) return 'Descriptive'
  return pick.confidence
}

export type PublishedSetup = { data: Setup; catalog: Catalog }

export function setupChoices({ data, catalog }: PublishedSetup) {
  const names = (ids: number[], assets: Record<number, Asset>, separator = ' + ') =>
    ids.map(id => assets[id]?.name ?? '#' + id).join(separator)
  const items = (ids: number[]) => names(ids, catalog.items)
  const core = (slot: number) => popular(data.items.completed.filter(row => row.slot === slot))
  const options = {
    runes: popular(data.runes.pages).map(row => ({ ...row, name: names(row.perks, catalog.perks) })),
    shards: popular(data.runes.shards).map(row => ({ ...row, name: names([row.offense, row.flex, row.defense], catalog.statShards) })),
    spells: popular(data.spells).map(row => ({ ...row, name: names(row.ids, catalog.summonerSpells) })),
    starters: popular(data.items.starterSets).map(row => ({ ...row, name: items(row.ids) })),
    boots: popular(data.items.boots).map(row => ({ ...row, name: items([row.itemId]) })),
    core1: core(1).map(row => ({ ...row, name: items([row.itemId]) })),
    core2: core(2).map(row => ({ ...row, name: items([row.itemId]) })),
    core3: core(3).map(row => ({ ...row, name: items([row.itemId]) })),
    builds: popular(data.builds.filter(row => row.keystone == null))
      .map(row => ({ ...row, name: names([row.ids[0], row.boots, ...row.ids.slice(1)].filter(Boolean), catalog.items, ' → ') })),
  }
  const picks: Recommendation[] = []
  for (const decision of data.decisions) {
    const pick = decision.recommendation
    if (!pick || pick.referenceOption !== decision.mostPlayed) continue
    const slot = decision.table === 'completed' ? 'core' + decision.slot
      : decision.table === 'pages' ? 'runes' : decision.table === 'starterSets' ? 'starters' : decision.table
    if (!slots.includes(slot as Slot) || slot === 'builds') continue
    const ids = pick.option.split('-').map(Number)
    if (slot === 'runes') {
      // The estimate compares two pages in one order each. It says nothing once either is joined with its other order.
      const page = (option: string) => data.runes.pages.find(row =>
        runePageKey(row.perks) === runePageKey(option.split('-').map(Number).filter(id => catalog.perks[id])))
      const reference = page(pick.referenceOption)
      if (!reference || reference !== popular(data.runes.pages)[0] || [reference, page(pick.option)].some(row => row?.adjustedPp == null)) continue
    }
    const option = slot === 'runes' ? names(ids.filter(id => catalog.perks[id]), catalog.perks)
      : slot === 'shards' ? names(ids, catalog.statShards)
      : slot === 'spells' ? names(ids, catalog.summonerSpells) : items(ids)
    if (option) picks.push({ slot: slot as Slot, option, confidence: 'Strong', adjustedPp: pick.differencePp, interval95Pp: pick.interval95Pp })
  }
  return { options, picks }
}

export function localThreat(context: Context, index: PublishedChampionsIndex, role: Selection['role']) {
  if (context.fedThreat) return context.fedThreat
  function damage(id: number) {
    const rows = index.tierRows.filter(row => row.championId === id)
    return (id === context.laneOpponent && rows.find(row => row.role === role) || rows.sort((a, b) => b.distinctGames - a.distinctGames)[0])?.damage
  }
  const enemies = context.aheadEnemy ? [context.aheadEnemy] : [...context.enemyTeam, ...(context.laneOpponent ? [context.laneOpponent] : [])]
  const mix = enemies.flatMap(id => {
    const row = damage(id)
    return row?.magicShare != null && row.physicalShare != null ? [row.magicShare - row.physicalShare] : []
  })
  const edge = mix.reduce((sum, value) => sum + value, 0)
  return Math.abs(edge) <= .2 * mix.length ? '' : edge > 0 ? 'Magic-heavy opponents' : 'Physical-heavy opponents'
}

export function localAlternative(slot: Slot, choices: string[], threat: string): Recommendation | undefined {
  if (!threat) return
  const tank = threat === 'Fed tank'
  const magic = threat === 'Fed AP mage' || threat === 'Magic-heavy opponents'
  const pattern = tank ? /Liandry|Ruined King|Lord Dominik|Black Cleaver|Void Staff/i
    : magic ? /Mercury|Hexdrinker|Malmortius|Banshee|Kaenic|Spirit Visage|Magic Resist/i
    : /Steelcaps|Zhonya|Death.s Dance|Randuin|Frozen Heart|Exhaust|Armor/i
  const option = choices.find(name => pattern.test(name))
  if (!option) return
  const aim = tank ? 'damage against durable targets' : magic ? 'magic resistance' : 'physical damage protection'
  return { slot, option, confidence: 'Descriptive', reason: threat + ': ' + aim }
}

const CORE: readonly Slot[] = ['core1', 'core2', 'core3']
export function canPin(slot: Slot, name: string, pins: Partial<Record<Slot, string>>) {
  return !CORE.includes(slot) || !CORE.some(other => other !== slot && pins[other] === name)
}

type PlanInput = {
  published?: ReturnType<typeof setupChoices>
  /** Model picks for this game, by phase. */
  remote: (slot: Slot) => Recommendation[]
  fallback: Recommendation[]
  threat: (slot: Slot) => string
  pins: Partial<Record<Slot, string>>
}

/**
 * One choice per slot: the pin, else the model's or published pick, else a
 * local answer to the threat, else the most played. Core slots never repeat an
 * item, because nobody buys the same one twice.
 */
export function planBuild({ published, remote, fallback, threat, pins }: PlanInput) {
  const found = slots.map(slot => {
    const options = published?.options[slot] ?? []
    // The model and an older pin can name a rune page with its secondary runes the other way round.
    const listed = (name: string) => {
      if (slot !== 'runes') return name
      const key = runePageKey(name.split(' + '))
      return options.find(option => runePageKey(option.name.split(' + ')) === key)?.name ?? key
    }
    const same = (row?: Recommendation): Recommendation | undefined => {
      if (!row) return
      const option = listed(row.option), mostPlayed = row.mostPlayed && listed(row.mostPlayed)
      // Two orders of one page: any comparison would be of the page with itself.
      return row.option !== row.mostPlayed && option === mostPlayed
        ? { ...row, option, mostPlayed, confidence: 'Descriptive', adjustedPp: undefined, interval90Pp: undefined, interval95Pp: undefined, pageShards: undefined, reason: row.pageShards ? undefined : row.reason }
        : { ...row, option, mostPlayed }
    }
    const model = same(remote(slot).find(row => row.slot === slot))
    const base = same(published?.picks.find(row => row.slot === slot) ?? fallback.find(row => row.slot === slot))
    const pin = pins[slot] && listed(pins[slot])
    return { slot, options, model, base, pin, popular: options[0]?.name ?? model?.mostPlayed ?? base?.mostPlayed }
  })
  // Reserve pins first, then model and published choices, before filling gaps locally.
  const taken = new Map<Slot, string>()
  const reserve = (slot: Slot, name?: string) => {
    if (CORE.includes(slot) && name && !taken.has(slot) && ![...taken.values()].includes(name)) taken.set(slot, name)
  }
  for (const { slot, pin } of found) reserve(slot, pin)
  for (const { slot, model } of found) reserve(slot, model?.option)
  for (const { slot, base } of found) reserve(slot, base?.option)
  const rows = found.map(({ slot, options, model, base, pin: asked, popular }) => {
    const elsewhere = [...taken].filter(([other]) => CORE.includes(slot) && other !== slot).map(([, name]) => name)
    const open = options.filter(option => !elsewhere.includes(option.name))
    const pick = [model, base].find(row => row && !elsewhere.includes(row.option))
      ?? localAlternative(slot, open.map(option => option.name), threat(slot))
    const auto = pick?.option ?? open[0]?.name ?? (popular && !elsewhere.includes(popular) ? popular : undefined)
    const pin = CORE.includes(slot) && asked !== taken.get(slot) ? undefined : asked
    const chosen = pin ?? auto
    reserve(slot, chosen)
    return { slot, options, open, popular, pick, auto, pin, chosen }
  })
  const runes = rows.find(row => row.slot === 'runes')
  const shards = rows.find(row => row.slot === 'shards')
  if (runes?.pick?.pageShards && (runes.chosen !== runes.pick.option || shards?.chosen !== runes.pick.pageShards)) {
    runes.pick = undefined
  }
  return rows
}

/** What a defensive or tank-killing item helps against, read from its own stats. */
export function helpsAgainst(name: string, catalog?: Catalog) {
  const stats = Object.values(catalog?.items ?? {}).find(item => item.name === name)?.stats ?? ''
  const magic = /Magic Resist/i.test(stats), armor = /\bArmor\b(?! Pen)/i.test(stats)
  return magic && armor ? 'vs all damage' : magic ? 'vs magic' : armor ? 'vs physical'
    : /Liandry|Lord Dominik|Black Cleaver|Void Staff/i.test(name) ? 'vs tanks' : undefined
}

const ids = z.array(z.union([z.number(), z.string()]))
const pageSchema = z.object({
  items: ids.optional(), runes: ids.optional(), statShards: ids.optional(), summonerSpells: ids.optional(),
  buildPath: ids.optional(), startingItems: ids.optional(), boots: ids.optional(),
})
const analog = z.union([z.string(), z.object({ name: z.string() }).transform(value => value.name)])
const interval = z.tuple([z.number(), z.number()]).refine(([low, high]) => low <= high)
const tier = z.enum(['Strong', 'Lean', 'Transferred', 'Toss-up', 'Descriptive'])
const decision = z.object({
  slot: z.int().min(1).max(4), boot: z.boolean().optional(), coldStart: z.boolean().optional(), analogs: z.array(analog).optional(),
  mostPlayed: z.object({ optionName: z.string() }).nullish(),
  modelBest: z.object({
    optionName: z.string(), adjustedPp: z.number(), ci90: interval, effectiveN: z.number().nonnegative(),
    confidenceTier: tier, contextShiftPp: z.number().optional(), analogs: z.array(analog).optional(),
  }).nullable(),
})
const choiceStudy = z.object({
  modelBest: z.array(z.number()),
  alternatives: z.array(z.object({
    option: z.array(z.number()), adjustedPp: z.number().nullable(), ci90: interval.nullable(),
    confidenceTier: tier, effectiveN: z.number().nonnegative(),
  })),
})
export const evaluation = z.object({
  personalization: personalizationSchema.optional(), loadoutAnalogs: analogsSchema.optional(),
  choiceEvidence: z.record(z.string(), z.unknown()).optional(),
  mostPlayed: pageSchema.nullish(), modelBest: pageSchema, decisions: z.array(decision).optional(),
  changedChoices: z.array(z.object({ choice: z.string(), reason: z.string() })).optional(),
  pathComparison: z.object({
    pathANames: z.array(z.string()), pathBNames: z.array(z.string()), forkSlot: z.int().positive(),
    survivalAwarePp: z.number(), ci90: interval, effectiveN: z.number(), confidenceTier: tier, unfinishedGamesRetained: z.int(),
  }).optional(),
})

const bootIds = new Set([1001, 3006, 3009, 3020, 3047, 3111, 3117, 3158])

function describe(page: z.infer<typeof pageSchema>, catalog?: Catalog) {
  function names(values?: (string | number)[], assets?: Record<number, Asset>, separator = ' + ') {
    // Model pages send ids as numbers or as numeric strings; both resolve to the catalog name.
    return values?.map(id => assets?.[Number(id)]?.name ?? (typeof id === 'string' ? id : '#' + id)).join(separator)
  }
  const boots = page.boots ?? page.items?.filter(id => bootIds.has(Number(id)))
  const core = page.items?.filter(id => !bootIds.has(Number(id)))
  return {
    runes: names(page.runes, catalog?.perks), spells: names(page.summonerSpells, catalog?.summonerSpells),
    shards: names(page.statShards, catalog?.statShards), starters: names(page.startingItems, catalog?.items),
    boots: names(boots, catalog?.items), builds: names(page.buildPath, catalog?.items, ' → '),
    core1: names(core?.slice(0, 1), catalog?.items), core2: names(core?.slice(1, 2), catalog?.items),
    core3: names(core?.slice(2, 3), catalog?.items),
  }
}

/**
 * When the patch catalog is missing, the model's rune, shard and spell choices
 * arrive as ids ("8437 + 8401"). The retained Data Dragon tables name them.
 */
const NAMERS: Partial<Record<Slot, (value: string) => { name: string }>> = { runes: runeOrShard, shards: shardAsset, spells: value => spellAsset(value) }
function runeOrShard(value: string) {
  return shardIdFromValue(value) !== null && runeIdFromValue(value) === null ? shardAsset(value) : runeAsset(value)
}
function readable(slot: Slot, option?: string) {
  const namer = NAMERS[slot]
  if (!option || !namer || !/\d/.test(option)) return option
  return option.split(' + ').map(part => /^#?\d+$/.test(part.trim()) ? namer(part).name : part).join(' + ')
}

export function readRecommendations(raw: unknown, catalog?: Catalog): Recommendation[] {
  const rows = readRecommendationRows(raw, catalog).map(pick => ({
    ...pick, option: readable(pick.slot, pick.option) ?? pick.option, mostPlayed: readable(pick.slot, pick.mostPlayed),
  }))
  // The serving response splits a single nine-choice estimate across two rows.
  const shards = rows.find(row => row.slot === 'shards')
  return rows.map((pick): Recommendation => {
    if (pick.slot === 'shards') return { ...pick, confidence: 'Descriptive', adjustedPp: undefined, interval90Pp: undefined }
    const toss = pick.confidence === 'Toss-up'
    const verdict = toss ? { ...pick, adjustedPp: undefined, interval90Pp: undefined, reason: undefined } : pick
    if (pick.slot === 'runes' && (toss || pick.adjustedPp != null)) {
      if (pick.option.split(' + ').length !== 6 || shards?.option.split(' + ').length !== 3) {
        return { ...pick, confidence: 'Descriptive', adjustedPp: undefined, interval90Pp: undefined, reason: undefined }
      }
      return { ...verdict, pageShards: shards.option, reason: 'Estimate includes the complete rune page and all three shards.' }
    }
    return verdict
  })
}

function readRecommendationRows(raw: unknown, catalog?: Catalog): Recommendation[] {
  const direct = responseSchema.safeParse(raw)
  if (direct.success) return direct.data.recommendations
  const result = evaluation.safeParse(raw)
  if (!result.success) return []
  const { mostPlayed, modelBest, decisions, changedChoices, pathComparison } = result.data
  const common = describe(mostPlayed ?? {}, catalog)
  const best = describe(modelBest, catalog)
  const picks: Recommendation[] = []
  for (const [field, slot, selected] of [
    ['startingItems', 'starters', modelBest.startingItems],
    ['summonerSpells', 'spells', modelBest.summonerSpells],
    ['runePage', 'runes', [...(modelBest.runes ?? []), ...(modelBest.statShards ?? [])]],
  ] as const) {
    const study = choiceStudy.safeParse(result.data.choiceEvidence?.[field])
    const option = best[slot]
    if (!study.success || !option || selected?.join() !== study.data.modelBest.join()) continue
    const estimate = study.data.alternatives.find(row => row.option.join() === selected.join())
    if (estimate?.adjustedPp == null || !estimate.ci90) continue
    picks.push({
      slot, option, mostPlayed: common[slot], confidence: estimate.confidenceTier,
      adjustedPp: estimate.adjustedPp, interval90Pp: estimate.ci90, effectiveGames: estimate.effectiveN,
      reason: field === 'runePage' ? 'Estimate includes the complete rune page and all three shards.' : undefined,
    })
  }
  let boots = 0
  for (const row of decisions ?? []) {
    const choice = row.modelBest
    if (!choice) continue
    if (row.boot) boots++
    if (row.slot - boots > 3) continue
    picks.push({
      slot: row.boot ? 'boots' : ('core' + (row.slot - boots)) as Slot, option: choice.optionName,
      mostPlayed: row.coldStart ? undefined : row.mostPlayed?.optionName,
      confidence: choice.confidenceTier, analogs: choice.analogs?.length ? choice.analogs : row.analogs,
      adjustedPp: choice.adjustedPp, interval90Pp: choice.ci90, effectiveGames: choice.effectiveN,
      reason: choice.contextShiftPp ? 'Draft adjustment ' + formatSignedPp(choice.contextShiftPp / 100, 2) : undefined,
    })
  }
  if (pathComparison) {
    const path = pathComparison
    picks.push({ slot: 'builds', option: path.pathBNames.join(' → '), mostPlayed: path.pathANames.join(' → '),
      firstDifference: path.forkSlot, includesUnfinished: path.unfinishedGamesRetained > 0,
      adjustedPp: path.survivalAwarePp, interval90Pp: path.ci90, effectiveGames: path.effectiveN, confidence: path.confidenceTier })
  }
  for (const slot of slots) {
    const option = best[slot]
    if (!option || picks.some(row => row.slot === slot)) continue
    const field = slot === 'builds' ? 'buildPath' : slot === 'boots' || slot.startsWith('core') ? 'items' : slot
    const reason = changedChoices?.find(change => change.choice === field)?.reason
    picks.push({ slot, option, mostPlayed: common[slot], confidence: 'Descriptive', reason })
  }
  return picks
}

export function buildRequest(selection: Selection, context: Context, pins: Partial<Record<Slot, string>>, catalog?: Catalog) {
  function itemIds(label?: string, separator = ' + ') {
    if (!label) return
    const values = label.split(separator).map(name => Number(
      Object.entries(catalog?.items ?? {}).find(([, item]) => item.name === name)?.[0]
      ?? Object.entries(itemNames).find(([, item]) => item === name)?.[0] ?? name.replace(/^#/, ''),
    ))
    return values.every(value => Number.isInteger(value) && value > 0) ? values : undefined
  }
  const items = [pins.core1, pins.boots, pins.core2, pins.core3].flatMap(pin => itemIds(pin) ?? [])
  const pinnedChoices = {
    startingItems: itemIds(pins.starters), runes: pins.runes?.split(' + '), statShards: pins.shards?.split(' + '),
    summonerSpells: pins.spells?.split(' + '), buildPath: itemIds(pins.builds, ' → '),
    items: items.length ? items : undefined,
  }
  return { ...context, champion: selection.championId, region: selection.platform, patch: selection.patch,
    role: selection.role, pinnedChoices, pins }
}
