import { BarChart3, CalendarDays, ChartSpline, Compass, FileSearch, Globe2, History, Swords, UserRound, Users } from 'lucide-react'
import { type AppMode } from '../shared/routes'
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
  { id: 'draft', label: 'Draft', icon: Compass },
  { id: 'review', label: 'Review', icon: FileSearch },
  { id: 'methodology', label: 'Methodology', icon: ChartSpline },
  { id: 'profile', label: 'My pool', icon: UserRound },
]

export type Section = 'esports' | 'soloq' | 'login'

export function sectionOf(mode: Mode | 'login'): Section {
  if (mode === 'login') return 'login'
  return mode === 'scaling' || SOLOQ_PAGES.some((page) => page.id === mode) ? 'soloq' : 'esports'
}

/** The skeleton each view shows while its data loads. */
export const PAGE_LAYOUTS: Record<Mode, PageLayout> = { rankings: 'board', players: 'board', profiles: 'board', scouting: 'board', methodology: 'board', scaling: 'scaling', champions: 'board', draft: 'board', review: 'board', profile: 'board', regions: 'regions', matches: 'ledger', tournaments: 'schedule' }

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
  draft: {
    title: 'Draft adviser',
  },
  review: {
    title: 'Match review',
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
