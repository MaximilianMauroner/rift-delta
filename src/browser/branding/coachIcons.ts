import { championName, itemNames } from '../../domains/coach/catalog'
import { gameVersion } from '../../shared/patch'
import { championIconUrl, championInitials } from './championIcons'

export const DEFAULT_ICON_PATCH = '16.24'
const DDRAGON_CDN = 'https://ddragon.leagueoflegends.com/cdn'

export interface CoachAsset {
  name: string
  iconUrl?: string
  initials?: string
}

export interface RuneTreeDef {
  id: number
  name: string
  accent: string
  iconUrl: string
  slots: readonly (readonly number[])[]
}

export const RUNE_TREES: readonly RuneTreeDef[] = [
  {
    id: 8000,
    name: 'Precision',
    accent: 'var(--rune-precision)',
    iconUrl: `${DDRAGON_CDN}/img/perk-images/Styles/7201_Precision.png`,
    slots: [
      [8005, 8008, 8021, 8010],
      [9101, 9111, 8009],
      [9104, 9105, 9103],
      [8014, 8017, 8299],
    ],
  },
  {
    id: 8100,
    name: 'Domination',
    accent: 'var(--rune-domination)',
    iconUrl: `${DDRAGON_CDN}/img/perk-images/Styles/7200_Domination.png`,
    slots: [
      [8112, 8128, 9923],
      [8126, 8139, 8143],
      [8137, 8140, 8141],
      [8135, 8105, 8106],
    ],
  },
  {
    id: 8200,
    name: 'Sorcery',
    accent: 'var(--rune-sorcery)',
    iconUrl: `${DDRAGON_CDN}/img/perk-images/Styles/7202_Sorcery.png`,
    slots: [
      [8214, 8229, 8230, 8992],
      [8224, 8226, 8275],
      [8210, 8234, 8233],
      [8237, 8232, 8236],
    ],
  },
  {
    id: 8400,
    name: 'Resolve',
    accent: 'var(--rune-resolve)',
    iconUrl: `${DDRAGON_CDN}/img/perk-images/Styles/7204_Resolve.png`,
    slots: [
      [8437, 8439, 8465],
      [8446, 8463, 8401],
      [8429, 8444, 8473],
      [8451, 8453, 8242],
    ],
  },
  {
    id: 8300,
    name: 'Inspiration',
    accent: 'var(--rune-inspiration)',
    iconUrl: `${DDRAGON_CDN}/img/perk-images/Styles/7203_Whimsy.png`,
    slots: [
      [8351, 8360, 8369],
      [8306, 8304, 8321],
      [8313, 8352, 8345],
      [8347, 8410, 8316],
    ],
  },
]

export const STAT_SHARD_ROWS: readonly (readonly number[])[] = [
  [5008, 5005, 5007],
  [5008, 5010, 5001],
  [5011, 5013, 5001],
]

// Retained Data Dragon 16.24.1 runesReforged.json id -> [name, icon path under /cdn/img/].
const RUNES: Record<number, readonly [name: string, icon: string]> = {
  8005: ['Press the Attack', 'perk-images/Styles/Precision/PressTheAttack/PressTheAttack.png'],
  8008: ['Lethal Tempo', 'perk-images/Styles/Precision/LethalTempo/LethalTempoTemp.png'],
  8009: ['Presence of Mind', 'perk-images/Styles/Precision/PresenceOfMind/PresenceOfMind.png'],
  8010: ['Conqueror', 'perk-images/Styles/Precision/Conqueror/Conqueror.png'],
  8014: ['Coup de Grace', 'perk-images/Styles/Precision/CoupDeGrace/CoupDeGrace.png'],
  8017: ['Cut Down', 'perk-images/Styles/Precision/CutDown/CutDown.png'],
  8021: ['Fleet Footwork', 'perk-images/Styles/Precision/FleetFootwork/FleetFootwork.png'],
  8105: ['Relentless Hunter', 'perk-images/Styles/Domination/RelentlessHunter/RelentlessHunter.png'],
  8106: ['Ultimate Hunter', 'perk-images/Styles/Domination/UltimateHunter/UltimateHunter.png'],
  8112: ['Electrocute', 'perk-images/Styles/Domination/Electrocute/Electrocute.png'],
  8126: ['Cheap Shot', 'perk-images/Styles/Domination/CheapShot/CheapShot.png'],
  8128: ['Dark Harvest', 'perk-images/Styles/Domination/DarkHarvest/DarkHarvest.png'],
  8135: ['Treasure Hunter', 'perk-images/Styles/Domination/TreasureHunter/TreasureHunter.png'],
  8137: ['Sixth Sense', 'perk-images/Styles/Domination/SixthSense/SixthSense.png'],
  8139: ['Taste of Blood', 'perk-images/Styles/Domination/TasteOfBlood/GreenTerror_TasteOfBlood.png'],
  8140: ['Grisly Mementos', 'perk-images/Styles/Domination/GrislyMementos/GrislyMementos.png'],
  8141: ['Deep Ward', 'perk-images/Styles/Domination/DeepWard/DeepWard.png'],
  8143: ['Sudden Impact', 'perk-images/Styles/Domination/SuddenImpact/SuddenImpact.png'],
  8210: ['Transcendence', 'perk-images/Styles/Sorcery/Transcendence/Transcendence.png'],
  8214: ['Summon Aery', 'perk-images/Styles/Sorcery/SummonAery/SummonAery.png'],
  8224: ['Axiom Arcanist', 'perk-images/Styles/Sorcery/NullifyingOrb/Axiom_Arcanist.png'],
  8226: ['Manaflow Band', 'perk-images/Styles/Sorcery/ManaflowBand/ManaflowBand.png'],
  8229: ['Arcane Comet', 'perk-images/Styles/Sorcery/ArcaneComet/ArcaneComet.png'],
  8230: ['Phase Rush', 'perk-images/Styles/Sorcery/PhaseRush/StormraidersSurgeRuneIcon2.png'],
  8232: ['Waterwalking', 'perk-images/Styles/Sorcery/Waterwalking/Waterwalking.png'],
  8233: ['Absolute Focus', 'perk-images/Styles/Sorcery/AbsoluteFocus/AbsoluteFocus.png'],
  8234: ['Celerity', 'perk-images/Styles/Sorcery/Celerity/CelerityTemp.png'],
  8236: ['Gathering Storm', 'perk-images/Styles/Sorcery/GatheringStorm/GatheringStorm.png'],
  8237: ['Scorch', 'perk-images/Styles/Sorcery/Scorch/Scorch.png'],
  8242: ['Unflinching', 'perk-images/Styles/Sorcery/Unflinching/Unflinching.png'],
  8275: ['Nimbus Cloak', 'perk-images/Styles/Sorcery/NimbusCloak/6361.png'],
  8299: ['Last Stand', 'perk-images/Styles/Sorcery/LastStand/LastStand.png'],
  8304: ['Magical Footwear', 'perk-images/Styles/Inspiration/MagicalFootwear/MagicalFootwear.png'],
  8306: ['Hextech Flashtraption', 'perk-images/Styles/Inspiration/HextechFlashtraption/HextechFlashtraption.png'],
  8313: ['Triple Tonic', 'perk-images/Styles/Inspiration/PerfectTiming/AlchemistCabinet.png'],
  8316: ['Jack Of All Trades', 'perk-images/Styles/Inspiration/JackOfAllTrades/JackofAllTrades2.png'],
  8321: ['Cash Back', 'perk-images/Styles/Inspiration/CashBack/CashBack2.png'],
  8345: ['Biscuit Delivery', 'perk-images/Styles/Inspiration/BiscuitDelivery/BiscuitDelivery.png'],
  8347: ['Cosmic Insight', 'perk-images/Styles/Inspiration/CosmicInsight/CosmicInsight.png'],
  8351: ['Glacial Augment', 'perk-images/Styles/Inspiration/GlacialAugment/GlacialAugment.png'],
  8352: ['Time Warp Tonic', 'perk-images/Styles/Inspiration/TimeWarpTonic/TimeWarpTonic.png'],
  8360: ['Unsealed Spellbook', 'perk-images/Styles/Inspiration/UnsealedSpellbook/UnsealedSpellbook.png'],
  8369: ['First Strike', 'perk-images/Styles/Inspiration/FirstStrike/FirstStrike.png'],
  8401: ['Shield Bash', 'perk-images/Styles/Resolve/MirrorShell/MirrorShell.png'],
  8410: ['Approach Velocity', 'perk-images/Styles/Resolve/ApproachVelocity/ApproachVelocity.png'],
  8429: ['Conditioning', 'perk-images/Styles/Resolve/Conditioning/Conditioning.png'],
  8437: ['Grasp of the Undying', 'perk-images/Styles/Resolve/GraspOfTheUndying/GraspOfTheUndying.png'],
  8439: ['Aftershock', 'perk-images/Styles/Resolve/VeteranAftershock/VeteranAftershock.png'],
  8444: ['Second Wind', 'perk-images/Styles/Resolve/SecondWind/SecondWind.png'],
  8446: ['Demolish', 'perk-images/Styles/Resolve/Demolish/Demolish.png'],
  8451: ['Overgrowth', 'perk-images/Styles/Resolve/Overgrowth/Overgrowth.png'],
  8453: ['Revitalize', 'perk-images/Styles/Resolve/Revitalize/Revitalize.png'],
  8463: ['Font of Life', 'perk-images/Styles/Resolve/FontOfLife/FontOfLife.png'],
  8465: ['Guardian', 'perk-images/Styles/Resolve/Guardian/Guardian.png'],
  8473: ['Bone Plating', 'perk-images/Styles/Resolve/BonePlating/BonePlating.png'],
  8992: ['Deathfire Touch', 'perk-images/Styles/Sorcery/DeathfireTouch/DEATHFIRE_TOUCH_KEYSTONE.png'],
  9101: ['Absorb Life', 'perk-images/Styles/Precision/AbsorbLife/AbsorbLife.png'],
  9103: ['Legend: Bloodline', 'perk-images/Styles/Precision/LegendBloodline/LegendBloodline.png'],
  9104: ['Legend: Alacrity', 'perk-images/Styles/Precision/LegendAlacrity/LegendAlacrity.png'],
  9105: ['Legend: Haste', 'perk-images/Styles/Precision/LegendHaste/LegendHaste.png'],
  9111: ['Triumph', 'perk-images/Styles/Precision/Triumph.png'],
  9923: ['Hail of Blades', 'perk-images/Styles/Domination/HailOfBlades/HailOfBlades.png'],
}

const STAT_SHARDS: Record<number, readonly [name: string, file: string]> = {
  5001: ['Scaling Health', 'StatModsHealthScalingIcon.png'],
  5002: ['Armor', 'StatModsArmorIcon.png'],
  5003: ['Magic Resist', 'StatModsMagicResIcon.png'],
  5005: ['Attack Speed', 'StatModsAttackSpeedIcon.png'],
  5007: ['Ability Haste', 'StatModsCDRScalingIcon.png'],
  5008: ['Adaptive Force', 'StatModsAdaptiveForceIcon.png'],
  5010: ['Move Speed', 'StatModsMovementSpeedIcon.png'],
  5011: ['Health', 'StatModsHealthPlusIcon.png'],
  5013: ['Tenacity & Slow Resist', 'StatModsTenacityIcon.png'],
}

const SUMMONER_SPELLS: Record<number, readonly [name: string, file: string]> = {
  1: ['Cleanse', 'SummonerBoost.png'],
  3: ['Exhaust', 'SummonerExhaust.png'],
  4: ['Flash', 'SummonerFlash.png'],
  6: ['Ghost', 'SummonerHaste.png'],
  7: ['Heal', 'SummonerHeal.png'],
  11: ['Smite', 'SummonerSmite.png'],
  12: ['Teleport', 'SummonerTeleport.png'],
  13: ['Clarity', 'SummonerMana.png'],
  14: ['Ignite', 'SummonerDot.png'],
  21: ['Barrier', 'SummonerBarrier.png'],
  32: ['Mark', 'SummonerSnowball.png'],
}

const normalize = (value: string) => value.trim().toLowerCase()

const RUNE_BY_NAME = new Map<string, readonly [string, string]>([
  ...Object.values(RUNES).map((entry) => [normalize(entry[0]), entry] as const),
  ["stormraider's surge", RUNES[8230]],
])

const SHARD_BY_NAME = new Map<string, readonly [string, string]>([
  ...Object.values(STAT_SHARDS).map((entry) => [normalize(entry[0]), entry] as const),
  ['health scaling', STAT_SHARDS[5001]],
  ['tenacity', STAT_SHARDS[5013]],
  ['movement speed', STAT_SHARDS[5010]],
  ['flat health', STAT_SHARDS[5011]],
])

const SPELL_BY_NAME = new Map<string, readonly [string, string]>(
  Object.values(SUMMONER_SPELLS).map((entry) => [normalize(entry[0]), entry] as const),
)

const ITEM_ID_BY_NAME = new Map<string, number>(
  Object.entries(itemNames).map(([id, name]) => [normalize(name), Number(id)]),
)

function parseNumericId(value: string): number | null {
  const match = /^(?:(?:Rune|Shard|Spell|Item)\s*)?#?(\d+)$/i.exec(value.trim())
  return match ? Number(match[1]) : null
}

function dataDragonVersion(patch?: string | null): string {
  const parsed = gameVersion(patch ?? DEFAULT_ICON_PATCH) ?? gameVersion(DEFAULT_ICON_PATCH)!
  return `${parsed.major}.${parsed.minor}.1`
}

export function championAsset(championId: number, patch?: string | null): CoachAsset {
  const name = championName(championId)
  const resolvedPatch = patch?.trim() || DEFAULT_ICON_PATCH
  return {
    name,
    iconUrl: championIconUrl(name, resolvedPatch),
    initials: championInitials(name),
  }
}

const RUNE_ID_BY_NAME = new Map<string, number>([
  ...Object.entries(RUNES).map(([id, entry]) => [normalize(entry[0]), Number(id)] as const),
  ["stormraider's surge", 8230],
])

const SHARD_ID_BY_NAME = new Map<string, number>([
  ...Object.entries(STAT_SHARDS).map(([id, entry]) => [normalize(entry[0]), Number(id)] as const),
  ['health scaling', 5001],
  ['tenacity', 5013],
  ['movement speed', 5010],
  ['flat health', 5011],
])

const TREE_BY_RUNE_ID = new Map<number, RuneTreeDef>(
  RUNE_TREES.flatMap((tree) => tree.slots.flat().map((id) => [id, tree] as const)),
)

export function runeIdFromValue(value: string): number | null {
  const id = parseNumericId(value)
  if (id !== null && RUNES[id]) return id
  return RUNE_ID_BY_NAME.get(normalize(value)) ?? null
}

export function shardIdFromValue(value: string): number | null {
  const id = parseNumericId(value)
  if (id !== null && STAT_SHARDS[id]) return id
  return SHARD_ID_BY_NAME.get(normalize(value)) ?? null
}

export function runeTreeForRunes(values: readonly string[]): RuneTreeDef | null {
  for (const value of values) {
    const id = runeIdFromValue(value)
    if (id !== null) {
      const tree = TREE_BY_RUNE_ID.get(id)
      if (tree) return tree
    }
  }
  return null
}

export function runeAsset(value: string): CoachAsset {
  const id = parseNumericId(value)
  const entry = id !== null ? RUNES[id] : RUNE_BY_NAME.get(normalize(value))
  if (!entry) return { name: value.trim() || 'Rune' }
  return { name: entry[0], iconUrl: `${DDRAGON_CDN}/img/${entry[1]}` }
}

export function shardAsset(value: string): CoachAsset {
  const id = parseNumericId(value)
  const entry = id !== null ? STAT_SHARDS[id] : SHARD_BY_NAME.get(normalize(value))
  if (!entry) return { name: value.trim() || 'Shard' }
  return { name: entry[0], iconUrl: `${DDRAGON_CDN}/img/perk-images/StatMods/${entry[1]}` }
}

export function spellAsset(value: string, patch?: string | null): CoachAsset {
  const id = parseNumericId(value)
  const entry = id !== null ? SUMMONER_SPELLS[id] : SPELL_BY_NAME.get(normalize(value))
  if (!entry) return { name: value.trim() || 'Spell' }
  return { name: entry[0], iconUrl: `${DDRAGON_CDN}/${dataDragonVersion(patch)}/img/spell/${entry[1]}` }
}

export function itemAsset(value: string, patch?: string | null): CoachAsset {
  const parsedId = parseNumericId(value)
  const id = parsedId ?? ITEM_ID_BY_NAME.get(normalize(value)) ?? null
  if (id === null) return { name: value.trim() || 'Item' }
  return {
    name: itemNames[id] ?? `Item #${id}`,
    iconUrl: `${DDRAGON_CDN}/${dataDragonVersion(patch)}/img/item/${id}.png`,
  }
}

export type SetupAssetKind = 'rune' | 'shard' | 'spell' | 'item'

/** The icon for one build choice, by the kind of slot it fills. */
export function resolveSetupAsset(kind: SetupAssetKind, value: string, patch?: string | null): CoachAsset {
  switch (kind) {
    case 'rune':
      return runeAsset(value)
    case 'shard':
      return shardAsset(value)
    case 'spell':
      return spellAsset(value, patch)
    case 'item':
      return itemAsset(value, patch)
  }
}

export const abilityIconUrl = (file: string, patch: string) => `${DDRAGON_CDN}/${dataDragonVersion(patch)}/img/spell/${file}`
