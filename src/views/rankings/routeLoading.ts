import { lazy } from 'react'
import { type Mode } from '../shellConfig'
import { loadTournamentsView } from '../tournaments/routeLoading'

const loadRegionsView = () => import('../regions/RegionsView').then((module) => ({ default: module.RegionsView }))

const loadMatchesView = () => import('../matches/MatchesView').then((module) => ({ default: module.MatchesView }))

function importPlayersView() {
  return import('./PlayersView').then((module) => ({ default: module.PlayersView }))
}

let playersView: ReturnType<typeof importPlayersView> | undefined
const loadPlayersView = () => playersView ??= importPlayersView()

const loadProfilesView = () => import('../style/StyleProfileRoute').then((module) => ({ default: module.StyleProfileRoute }))

const loadScoutingView = () => import('../scouting/ScoutingRoute').then((module) => ({ default: module.ScoutingRoute }))

const loadScalingView = () => import('../scaling/ScalingRoute').then((module) => ({ default: module.ScalingRoute }))
const loadChampionsView = () => import('../champions/ChampionsRoute').then((module) => ({ default: module.ChampionsRoute }))
const loadDraftView = () => import('../draft/DraftRoute').then((module) => ({ default: module.DraftRoute }))
const loadReviewView = () => import('../review/ReviewRoute').then((module) => ({ default: module.ReviewRoute }))

const loadPoolView = () => import('../pool/PoolRoute').then((module) => ({ default: module.PoolRoute }))

const loadTournamentRoute = () => import('../tournaments/TournamentRoute').then((module) => ({ default: module.TournamentRoute }))

const loadCompareAnalysis = () => import('./CompareAnalysis')

const loadComparePage = () => import('./ComparePage').then((module) => ({ default: module.ComparePage }))

const loadRegionCompareDrawer = () => import('./CompareDrawer').then((module) => ({ default: module.RegionCompareDrawer }))

export const RegionsView = lazy(loadRegionsView)

export const MatchesView = lazy(loadMatchesView)

export const PlayersView = lazy(loadPlayersView)

export const StyleProfileRoute = lazy(loadProfilesView)

export const ScoutingRoute = lazy(loadScoutingView)

export const ScalingRoute = lazy(loadScalingView)
export const ChampionsRoute = lazy(loadChampionsView)
export const DraftRoute = lazy(loadDraftView)
export const ReviewRoute = lazy(loadReviewView)

export const PoolRoute = lazy(loadPoolView)

export const TournamentRoute = lazy(loadTournamentRoute)

export const ComparePage = lazy(loadComparePage)

export const RegionCompareDrawer = lazy(loadRegionCompareDrawer)

export const RegionCompareAnalysis = lazy(() => loadCompareAnalysis().then((module) => ({ default: module.RegionCompareAnalysis })))

export const TeamCompareAnalysis = lazy(() => loadCompareAnalysis().then((module) => ({ default: module.TeamCompareAnalysis })))

const VIEW_LOADERS = {
  rankings: undefined,
  players: loadPlayersView,
  profiles: loadProfilesView,
  scouting: loadScoutingView,
  methodology: loadScalingView,
  scaling: loadScalingView,
  champions: loadChampionsView,
  draft: loadDraftView,
  review: loadReviewView,
  profile: loadPoolView,
  regions: loadRegionsView,
  matches: loadMatchesView,
  tournaments: () => Promise.all([loadTournamentRoute(), loadTournamentsView()]),
}

export function preloadView(mode: Mode) {
  const load = VIEW_LOADERS[mode]
  if (load) void load().catch(() => { /* Navigation can retry a failed preload. */ })
}

export function preloadComparison() {
  void loadCompareAnalysis().catch(() => { /* Opening the drawer retries. */ })
  void loadComparePage().catch(() => { /* Opening the comparison page retries. */ })
  void loadRegionCompareDrawer().catch(() => { /* Opening the drawer retries. */ })
}
