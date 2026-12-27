import type { TeamProfile } from '../../types.ts'
import { teamBrandingFor } from '../../../../data/teamBranding.ts'
export { regionForLeague } from './competitionTaxonomy.ts'

const baseKnownTeamIdentities: Record<string, TeamProfile> = {
  "Anyone's Legend": { name: "Anyone's Legend", code: 'AL', region: 'LPL', league: 'LPL' },
  'Bilibili Gaming': { name: 'Bilibili Gaming', code: 'BLG', region: 'LPL', league: 'LPL' },
  'BNK FEARX': { name: 'BNK FEARX', code: 'BFX', region: 'LCK', league: 'LCK' },
  Cloud9: { name: 'Cloud9', code: 'C9', region: 'LCS', league: 'LCS' },
  'CTBC Flying Oyster': { name: 'CTBC Flying Oyster', code: 'CFO', region: 'LCP', league: 'LCP' },
  'Dplus KIA': { name: 'Dplus KIA', code: 'DK', region: 'LCK', league: 'LCK' },
  'EDward Gaming': { name: 'EDward Gaming', code: 'EDG', region: 'LPL', league: 'LPL' },
  Fnatic: { name: 'Fnatic', code: 'FNC', region: 'LEC', league: 'LEC' },
  FlyQuest: { name: 'FlyQuest', code: 'FLY', region: 'LCS', league: 'LCS' },
  FURIA: { name: 'FURIA', code: 'FURI', region: 'CBLOL', league: 'CBLOL' },
  'G2 Esports': { name: 'G2 Esports', code: 'G2', region: 'LEC', league: 'LEC' },
  'GAM Esports': { name: 'GAM Esports', code: 'GAM', region: 'LCP', league: 'LCP' },
  'Gen.G': { name: 'Gen.G', code: 'GEN', region: 'LCK', league: 'LCK' },
  'Hanwha Life Esports': { name: 'Hanwha Life Esports', code: 'HLE', region: 'LCK', league: 'LCK' },
  'HANJIN BRION': { name: 'HANJIN BRION', code: 'BRO', region: 'LCK', league: 'LCK' },
  'JD Gaming': { name: 'JD Gaming', code: 'JDG', region: 'LPL', league: 'LPL' },
  'Kiwoom DRX': { name: 'Kiwoom DRX', code: 'KRX', region: 'LCK', league: 'LCK' },
  'KT Rolster': { name: 'KT Rolster', code: 'KT', region: 'LCK', league: 'LCK' },
  'Karmine Corp': { name: 'Karmine Corp', code: 'KC', region: 'LEC', league: 'LEC' },
  'LNG Esports': { name: 'LNG Esports', code: 'LNG', region: 'LPL', league: 'LPL' },
  LOUD: { name: 'LOUD', code: 'LLL', region: 'CBLOL', league: 'CBLOL' },
  'LØS': { name: 'LØS', code: 'LS', region: 'CBLOL', league: 'CBLOL' },
  LYON: { name: 'LYON', code: 'LYON', region: 'LCS', league: 'LCS' },
  'Movistar KOI': { name: 'Movistar KOI', code: 'MK', region: 'LEC', league: 'LEC' },
  'MVK Esports': { name: 'MVK Esports', code: 'MVK', region: 'LCP', league: 'LCP' },
  Sentinels: { name: 'Sentinels', code: 'SENT', region: 'LCS', league: 'LCS' },
  T1: { name: 'T1', code: 'T1', region: 'LCK', league: 'LCK' },
  'Team Liquid': { name: 'Team Liquid', code: 'TL', region: 'LCS', league: 'LCS' },
  'Team Secret': { name: 'Team Secret', code: 'TS', region: 'LCP', league: 'LCP' },
  'Team Secret Whales': { name: 'Team Secret Whales', code: 'TSW', region: 'LCP', league: 'LCP' },
  'Top Esports': { name: 'Top Esports', code: 'TES', region: 'LPL', league: 'LPL' },
  'Vivo Keyd Stars': { name: 'Vivo Keyd Stars', code: 'VKS', region: 'CBLOL', league: 'CBLOL' },
  'Weibo Gaming': { name: 'Weibo Gaming', code: 'WBG', region: 'LPL', league: 'LPL' },
}

export const knownTeamIdentities: Record<string, TeamProfile> = Object.fromEntries(
  Object.entries(baseKnownTeamIdentities).map(([name, identity]) => [
    name,
    { ...identity, code: teamBrandingFor(name)?.code ?? identity.code },
  ]),
)

const exactTeamAliases: Record<string, string> = {
  '9Gaming Esports': '9Gaming',
  'AG.AL': "Anyone's Legend",
  'Beijing JDG Esports': 'JD Gaming',
  'BILIBILI GAMING': 'Bilibili Gaming',
  BRION: 'HANJIN BRION',
  'Cloud9 Kia': 'Cloud9',
  'DN Freecs': 'DN SOOPers',
  DRX: 'Kiwoom DRX',
  'Dplus Kia': 'Dplus KIA',
  'Dplus KIA': 'Dplus KIA',
  'Dplus KIA Academy': 'Dplus Kia Academy',
  'Dplus KIA Challengers': 'Dplus Kia Challengers',
  'Dplus KIA Youth': 'Dplus Kia Youth',
  GIANTX: 'GiantX',
  'Gen.G Esports': 'Gen.G',
  'Keyd Stars': 'Vivo Keyd Stars',
  'LYON (2024 American Team)': 'LYON',
  LOS: 'LØS',
  'MIBR.LOS': 'LØS',
  'Ninjas in Pyjamas.CN': 'Ninjas in Pyjamas',
  'OKSavingsBank BRION': 'HANJIN BRION',
  'Rogue (European Team)': 'Rogue',
  'Team Secret (Vietnamese Team)': 'Team Secret',
  'Team Liquid Alienware': 'Team Liquid',
  'TOP ESPORTS': 'Top Esports',
  'ZEN Esports (Vietnamese Team)': 'ZEN Esports',
}

const normalizedTeamAliases = new Map(
  Object.entries(exactTeamAliases).map(([alias, canonical]) => [normalizeIdentityKey(alias), canonical]),
)

export function cleanDisplayName(value: string) {
  return decodeHtmlEntities(value).replace(/\s+/g, ' ').trim()
}

export function canonicalTeamNameFor(teamName: string) {
  const cleaned = cleanDisplayName(teamName)
  return exactTeamAliases[cleaned] ?? normalizedTeamAliases.get(normalizeIdentityKey(cleaned)) ?? cleaned
}

export function teamIdentityFor(teamName: string): TeamProfile | undefined {
  const canonicalName = canonicalTeamNameFor(teamName)
  const identity = knownTeamIdentities[canonicalName] ?? knownTeamIdentities[cleanDisplayName(teamName)]
  const branding = teamBrandingFor(canonicalName)
  return identity && branding ? { ...identity, code: branding.code } : identity
}

export function teamCodeFor(teamName: string) {
  const branding = teamBrandingFor(canonicalTeamNameFor(teamName))
  if (branding) return branding.code
  const identity = teamIdentityFor(teamName)
  if (identity) return identity.code
  const cleaned = canonicalTeamNameFor(teamName)
  const acronym = cleaned
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .map((part) => part.replace(/[^A-Za-z0-9]/g, '')[0])
    .filter(Boolean)
    .join('')
    .slice(0, 4)
    .toUpperCase()
  if (acronym.length >= 2) return acronym
  return cleaned.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || 'UNK'
}

function normalizeIdentityKey(value: string) {
  return decodeHtmlEntities(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(e-?sports|gaming)\b/g, '')
    .replace(/[^a-z0-9]+/g, '')
}

function decodeHtmlEntities(value: string) {
  return value.replace(/&(#\d+|#x[\da-f]+|[a-z][a-z\d]+);/gi, (entity, rawName: string) => {
    const name = rawName.toLowerCase()
    if (name.startsWith('#x')) return decodeCodePoint(entity, Number.parseInt(name.slice(2), 16))
    if (name.startsWith('#')) return decodeCodePoint(entity, Number.parseInt(name.slice(1), 10))
    return htmlEntityMap[name] ?? entity
  })
}

function decodeCodePoint(entity: string, codePoint: number) {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return entity
  return String.fromCodePoint(codePoint)
}

const htmlEntityMap: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
}
