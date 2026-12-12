import { BarChart3, CalendarDays, ChartSpline, Globe2, History, Swords, UserRound, Users } from 'lucide-react'
import { type AppMode } from '../browser/bootstrap'
import { type PageLayout } from '../components/ui/loading'

export type Mode = AppMode

export const MODES: { id: Mode; label: string; icon: typeof BarChart3 }[] = [
  { id: 'rankings', label: 'Rankings', icon: BarChart3 },
  { id: 'players', label: 'Players', icon: Users },
  { id: 'regions', label: 'Regions', icon: Globe2 },
  { id: 'matches', label: 'Matches', icon: History },
  { id: 'tournaments', label: 'Tournaments', icon: CalendarDays },
]

export const SOLOQ_PAGES: { id: Mode; label: string; icon: typeof BarChart3 }[] = [
  { id: 'champions', label: 'Champion stats', icon: Swords },
  { id: 'methodology', label: 'Methodology', icon: ChartSpline },
  { id: 'profile', label: 'My pool', icon: UserRound },
]

/**
 * Where a SoloQ view must load from. The server checks the access password only on the SoloQ page paths,
 * so a SoloQ hash on any other path (for example `/#champions`) moves to `/champions`. Null: stay.
 */
export function soloqPathRedirect(mode: Mode, location: Pick<Location, 'pathname' | 'search' | 'hash'>): string | null {
  const pageMode = mode === 'scaling' ? 'champions' : mode
  if (!SOLOQ_PAGES.some((page) => page.id === pageMode)) return null
  const path = location.pathname !== '/' && location.pathname.endsWith('/') ? location.pathname.slice(0, -1) : location.pathname
  if (SOLOQ_PAGES.some((page) => `/${page.id}` === path)) return null
  return `/${pageMode}${location.search}${location.hash}`
}

export type Section = 'esports' | 'soloq' | 'login'

export function sectionOf(mode: Mode | 'login'): Section {
  if (mode === 'login') return 'login'
  return mode === 'scaling' || SOLOQ_PAGES.some((page) => page.id === mode) ? 'soloq' : 'esports'
}

/** The skeleton each view shows while its data loads. */
export const PAGE_LAYOUTS: Record<Mode, PageLayout> = { rankings: 'board', players: 'board', profiles: 'board', scouting: 'board', methodology: 'board', scaling: 'scaling', champions: 'board', profile: 'board', regions: 'regions', matches: 'ledger', tournaments: 'schedule' }

export const MODE_TITLES: Record<Mode, { title: string }> = {
  methodology: {
    title: 'Model accuracy',
  },
  scaling: {
    title: 'Game-state scaling',
  },
  profile: {
    title: 'My pool',
  },
  champions: {
    title: 'Champion evidence',
  },
  profiles: {
    title: 'Style profiles',
  },
  scouting: {
    title: 'Scouting report',
  },
  rankings: {
    title: 'Team rankings',
  },
  players: {
    title: 'Player statistics',
  },
  regions: {
    title: 'Region power',
  },
  matches: {
    title: 'Matches',
  },
  tournaments: {
    title: 'Tournaments',
  },
}
