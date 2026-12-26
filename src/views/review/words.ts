import { championName } from '../../domains/coach/catalog'
import type { ReviewPlayer } from '../../domains/coach/types'

/** Riot's event codes, which the live review sends as they are. */
const EVENTS: Record<string, string> = {
  CHAMPION_KILL: 'Champion kill', BUILDING_KILL: 'Building destroyed', ELITE_MONSTER_KILL: 'Epic monster', TURRET_PLATE_DESTROYED: 'Turret plate',
  TOWER_BUILDING: 'Turret', INHIBITOR_BUILDING: 'Inhibitor',
  BARON_NASHOR: 'Baron Nashor', RIFTHERALD: 'Rift Herald', HORDE: 'Voidgrubs', ATAKHAN: 'Atakhan', DRAGON: 'Dragon',
  FIRE_DRAGON: 'Infernal Dragon', WATER_DRAGON: 'Ocean Dragon', EARTH_DRAGON: 'Mountain Dragon', AIR_DRAGON: 'Cloud Dragon',
  HEXTECH_DRAGON: 'Hextech Dragon', CHEMTECH_DRAGON: 'Chemtech Dragon', ELDER_DRAGON: 'Elder Dragon',
}

/** Review text with every event code in words. A code without its own words loses the capitals and underscores. */
export function eventWords(text: string) {
  return text.replace(/\b[A-Z]{4,}(?:_[A-Z]+)*\b|\b[A-Z]+(?:_[A-Z]+)+\b/g, code => EVENTS[code]
    ?? (code.includes('_') ? code[0] + code.slice(1).replaceAll('_', ' ').toLowerCase() : code))
}

/** The live review numbers its players. A number names nobody, so the champion stands in for it. */
export function playerName({ playerId, championId }: Pick<ReviewPlayer, 'playerId' | 'championId'>) {
  return /^\d+$/.test(playerId) ? championName(championId) : playerId
}
