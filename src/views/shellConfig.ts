import { BarChart3, CalendarDays, ChartSpline, Globe2, History, Scale, Swords, UserRound, Users } from 'lucide-react'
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

/**
 * The SoloQ pages, in the order a player uses them. `devOnly` pages stay out of the production navigation:
 * Pool's Riot ID lookup runs only on the development server.
 */
export const SOLOQ_PAGES: { id: Mode; label: string; icon: typeof BarChart3; devOnly?: true }[] = [
  { id: 'champions', label: 'Champions', icon: Swords },
  { id: 'builds', label: 'Builds', icon: Scale },
  { id: 'scaling', label: 'Scaling', icon: ChartSpline },
  { id: 'pool', label: 'Pool', icon: UserRound, devOnly: true },
]

/**
 * Where a SoloQ view must load from. The server checks the access password only on the SoloQ page paths,
 * so a SoloQ hash on any other path (for example `/#champions`) moves to `/champions`. Null: stay.
 */
export function soloqPathRedirect(mode: Mode, location: Pick<Location, 'pathname' | 'search' | 'hash'>): string | null {
  if (!SOLOQ_PAGES.some((page) => page.id === mode)) return null
  const path = location.pathname !== '/' && location.pathname.endsWith('/') ? location.pathname.slice(0, -1) : location.pathname
  if (SOLOQ_PAGES.some((page) => `/${page.id}` === path)) return null
  return `/${mode}${location.search}${location.hash}`
}

export type Section = 'esports' | 'soloq' | 'lab'

export function sectionOf(mode: Mode | 'lab'): Section {
  if (mode === 'lab') return 'lab'
  return SOLOQ_PAGES.some((page) => page.id === mode) ? 'soloq' : 'esports'
}

/** One title per view and one short line that says what the numbers are. */
/** The skeleton each view shows while its data loads. */
export const PAGE_LAYOUTS: Record<Mode, PageLayout> = { rankings: 'board', players: 'board', profiles: 'board', scouting: 'board', builds: 'board', scaling: 'board', champions: 'board', pool: 'board', regions: 'regions', matches: 'ledger', tournaments: 'schedule' }

export const MODE_TITLES: Record<Mode, { title: string; intro: string }> = {
  builds: {
    title: 'Build evidence',
    intro: 'State-adjusted ranked item-choice evidence, separate from pro rankings and DPS simulation.',
  },
  scaling: {
    title: 'Game-state scaling',
    intro: 'Minute-by-minute ranked win probability from a held-out-tested model. Associations in sampled games, not effects of choices.',
  },
  pool: {
    title: 'Your champion pool',
    intro: 'Your recent ranked games next to population matchup evidence. Personal results and population estimates stay separate.',
  },
  champions: {
    title: 'Champion evidence',
    intro: 'Observed ranked win rates, matchups, synergies and blind-pick spread with 95% intervals.',
  },
  profiles: {
    title: 'Style profiles',
    intro: 'Observed measures, not strength scores.',
  },
  scouting: {
    title: 'Scouting report',
    intro: 'Observed games, not predictions.',
  },
  rankings: {
    title: 'Team Power Index',
    intro: 'Opponent- and event-weighted results.',
  },
  players: {
    title: 'Player rankings',
    intro: 'Player scores from observed games.',
  },
  regions: {
    title: 'Region power',
    intro: 'Mean Power of the top three per league.',
  },
  matches: {
    title: 'Match history',
    intro: 'Every rated series, newest first.',
  },
  tournaments: {
    title: 'Tournaments',
    intro: 'Schedules, forecasts and team reports.',
  },
}
