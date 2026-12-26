import { teamBranding } from './teamBranding.generated.ts'
import type { LogoTreatment } from '../shared/teamLogo.mjs'

export type TeamBranding = {
  code: string
  source: 'lol-esports' | 'leaguepedia' | 'name-derived'
  sourceName: string
  sourceUrl?: string
  logo?: string
  /** How the mark shows the logo, decided by the branding sync. Absent means as published. */
  logoTreatment?: Exclude<LogoTreatment, 'logo'>
  remoteLogoUrl?: string
}

export function teamBrandingFor(teamName: string): TeamBranding | undefined {
  return (teamBranding as Record<string, TeamBranding>)[teamName]
}

/**
 * Codes set by hand for teams the sync has no code for. For display only: the
 * collection builds published team IDs from `teamBrandingFor`, so a code added
 * there would give the team a new ID.
 */
const handWrittenCodes: Record<string, string> = {
  '100 Thieves': '100T',
}

export function teamDisplayCodeFor(teamName: string) {
  return handWrittenCodes[teamName] ?? teamBrandingFor(teamName)?.code
}

export function withAuditedTeamCodes<T>(value: T): T {
  const visited = new Set<object>()

  function visit(candidate: unknown) {
    if (!candidate || typeof candidate !== 'object' || visited.has(candidate)) return
    visited.add(candidate)
    if (Array.isArray(candidate)) {
      candidate.forEach(visit)
      return
    }

    const record = candidate as Record<string, unknown>
    const teamName = typeof record.team === 'string'
      ? record.team
      : typeof record.name === 'string' && typeof record.code === 'string'
        ? record.name
        : undefined
    const auditedCode = teamName ? teamDisplayCodeFor(teamName) : undefined
    if (auditedCode && typeof record.code === 'string') record.code = auditedCode
    Object.values(record).forEach(visit)
  }

  visit(value)
  return value
}
