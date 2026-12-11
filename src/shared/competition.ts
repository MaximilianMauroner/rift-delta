export const reportEditionPattern = /^(?:(?:worlds|msi|first-stand|ewc):\d{4}|[a-z0-9-]+:\d{4}:(?:winter|spring|summer|fall|split-[1-4]))$/

export function normalizedSplitIdentity({ season, event }: { season: number | string; event: string }) {
  const named = event.match(/\b(Winter|Spring|Summer|Fall|Autumn)\b/i)?.[1]?.toLowerCase()
  if (named) return `${season}:${named === 'autumn' ? 'fall' : named}`
  const numbered = event.match(/\bsplit\s*([1-4])\b/i)?.[1]
  return numbered ? `${season}:split-${numbered}` : undefined
}

export function splitEdition(league: string, season: number | string, event: string) {
  const split = normalizedSplitIdentity({ season, event })
  const code = league.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-')
  return code && split ? `${code}:${split}` : undefined
}
