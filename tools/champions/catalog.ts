import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'

export interface ChampionCatalogEntry {
  id: number
  name: string
  ddragonId: string
}

/**
 * Riot MatchV5 participant.championName mostly matches the Data Dragon image id,
 * except for FiddleSticks (capital S in MatchV5, lowercase s in Data Dragon CDN).
 */
const MATCHV5_TO_DDRAGON_ID: Record<string, string> = {
  FiddleSticks: 'Fiddlesticks',
}

/**
 * Official English display names for Data Dragon ids that do not equal their display name
 * (spaces, punctuation, apostrophes, or alternate internal key like MonkeyKing -> Wukong).
 */
const DDRAGON_ID_TO_DISPLAY_NAME: Record<string, string> = {
  AurelionSol: 'Aurelion Sol',
  Belveth: "Bel'Veth",
  Chogath: "Cho'Gath",
  DrMundo: 'Dr. Mundo',
  Fiddlesticks: 'Fiddlesticks',
  JarvanIV: 'Jarvan IV',
  Kaisa: "Kai'Sa",
  Khazix: "Kha'Zix",
  KogMaw: "Kog'Maw",
  KSante: "K'Sante",
  Leblanc: 'LeBlanc',
  LeeSin: 'Lee Sin',
  MasterYi: 'Master Yi',
  MissFortune: 'Miss Fortune',
  MonkeyKing: 'Wukong',
  Nunu: 'Nunu & Willump',
  RekSai: "Rek'Sai",
  Renata: 'Renata Glasc',
  TahmKench: 'Tahm Kench',
  TwistedFate: 'Twisted Fate',
  Velkoz: "Vel'Koz",
  XinZhao: 'Xin Zhao',
}

export function normalizeDdragonId(rawName: string): string {
  const trimmed = rawName.trim()
  return MATCHV5_TO_DDRAGON_ID[trimmed] ?? trimmed
}

export function displayNameFromDdragonId(ddragonId: string): string {
  const mapped = DDRAGON_ID_TO_DISPLAY_NAME[ddragonId]
  if (mapped) return mapped
  return ddragonId.replace(/([a-z])([A-Z])/g, '$1 $2')
}

export function entryFromRawMatchName(championId: number, rawName?: string): ChampionCatalogEntry {
  const cleaned = typeof rawName === 'string' ? rawName.trim() : ''
  if (!cleaned) {
    return { id: championId, name: `Champion #${championId}`, ddragonId: '' }
  }
  const ddragonId = normalizeDdragonId(cleaned)
  return { id: championId, name: displayNameFromDdragonId(ddragonId), ddragonId }
}

/**
 * Loads Data Dragon champion.json from `<archiveDir>/static/` if present.
 * Works strictly offline on local retained static files.
 */
export async function loadStaticChampionCatalog(archiveDir: string, patch?: string): Promise<Map<number, ChampionCatalogEntry>> {
  const catalog = new Map<number, ChampionCatalogEntry>()
  const staticDir = join(archiveDir, 'static')
  let entries: string[]
  try {
    entries = await readdir(staticDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return catalog
    throw error
  }

  const candidates = entries
    .filter(name => /^champions?(?:[-_].+)?\.json$/i.test(name))
    .sort((a, b) => {
      if (patch) {
        const aPatch = a.includes(patch) ? 0 : 1
        const bPatch = b.includes(patch) ? 0 : 1
        if (aPatch !== bPatch) return aPatch - bPatch
      }
      const aLatest = a.includes('latest') ? 0 : 1
      const bLatest = b.includes('latest') ? 0 : 1
      if (aLatest !== bLatest) return aLatest - bLatest
      return compareCodeUnits(a, b)
    })

  for (const filename of candidates) {
    const path = join(staticDir, filename)
    const text = await readFile(path, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`Champion catalog ${path} is not valid JSON`, { cause: error })
    }
    if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) continue
    const data = (parsed as { data?: unknown }).data
    if (!data || typeof data !== 'object') continue
    for (const value of Object.values(data as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const rec = value as Record<string, unknown>
      const id = Number(rec.key)
      const ddragonId = typeof rec.id === 'string' ? normalizeDdragonId(rec.id) : ''
      const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : displayNameFromDdragonId(ddragonId)
      if (Number.isInteger(id) && id > 0 && ddragonId) {
        catalog.set(id, { id, name, ddragonId })
      }
    }
    if (catalog.size > 0) break
  }

  return catalog
}

export function serializeCatalog(catalog: Map<number, ChampionCatalogEntry>): Record<string, ChampionCatalogEntry> {
  const result: Record<string, ChampionCatalogEntry> = {}
  for (const id of [...catalog.keys()].sort((a, b) => a - b)) {
    result[String(id)] = catalog.get(id)!
  }
  return result
}
