import { gameVersion } from '../../shared/patch'

const DATA_DRAGON_CDN = 'https://ddragon.leagueoflegends.com/cdn'

// Data Dragon ids drop spaces and punctuation from the display name. These
// names do not follow that rule (checked against 16.20.1 champion.json).
const DATA_DRAGON_ID_EXCEPTIONS = new Map([
  ["Bel'Veth", 'Belveth'],
  ["Cho'Gath", 'Chogath'],
  ["Kai'Sa", 'Kaisa'],
  ["Kha'Zix", 'Khazix'],
  ['LeBlanc', 'Leblanc'],
  ['Nunu & Willump', 'Nunu'],
  ['Renata Glasc', 'Renata'],
  ["Vel'Koz", 'Velkoz'],
  ['Wukong', 'MonkeyKing'],
])

/** Icon URL for a champion on the game's patch, or undefined when the patch or name cannot identify one. */
export function championIconUrl(champion: string, patch: string) {
  const version = dataDragonVersion(patch)
  const id = DATA_DRAGON_ID_EXCEPTIONS.get(champion) ?? champion.replace(/[^A-Za-z0-9]/g, '')
  return version && id ? `${DATA_DRAGON_CDN}/${version}/img/champion/${id}.png` : undefined
}

/** Icon URL from an explicit Data Dragon champion id (e.g. MonkeyKing, Fiddlesticks). */
export function championIconUrlById(ddragonId: string, patch: string) {
  const version = dataDragonVersion(patch)
  const clean = ddragonId.trim()
  return version && /^[A-Za-z0-9]+$/.test(clean) ? `${DATA_DRAGON_CDN}/${version}/img/champion/${clean}.png` : undefined
}

export function championInitials(champion: string) {
  return champion.replace(/[^A-Za-z]/g, '').slice(0, 2) || '?'
}

function dataDragonVersion(patch: string) {
  const version = gameVersion(patch)
  return version ? `${version.major}.${version.minor}.1` : undefined
}
