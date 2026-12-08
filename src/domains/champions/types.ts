export type Role = 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOTTOM' | 'UTILITY'
export interface Scope {
  patch: string
  queueId: number
  platform: string
  population: 'solo-queue' | 'professional'
  rankSnapshotLabel?: string
}
export interface Participant {
  participantId: string
  teamId: 100 | 200
  championId: number
  role: Role | null
  won: boolean
  playerKey?: string
  finalDamage?: { physical: number; magic: number; true: number }
}
export interface ChampionMatch {
  matchId: string
  scope: Scope
  startedAt: string
  durationSeconds: number
  winnerTeamId: 100 | 200
  participants: Participant[]
}
export interface DurationWindow {
  label: string
  minSeconds: number
  maxSeconds: number | null
}
export interface ChampionDataset {
  version: 1
  source: {
    kind: 'synthetic' | 'riot' | 'other-recorded'
    id: string
    collectedAt: string
    selectionDescription: string
  }
  scope: Scope
  window: { start: string; end: string }
  matches: ChampionMatch[]
  analysis: {
    minCellGames: number
    concentrationThreshold: number
    durationWindows: DurationWindow[]
    pool?: { role: Role; championIds: number[] }
    player?: { playerKey: string; role: Role }
    counterAvailability?: { q: number; k: number }
  }
}
export interface Rate {
  distinctGames: number
  wins: number
  winRate: number | null
  wilson95: [number, number] | null
}
/** Rate whose wilson95 uses the effective sample size n / designEffect (repeated players). */
export interface ClusteredRateFields {
  /** Wilson interval that treats every game as independent. */
  naiveWilson95: [number, number] | null
  /** Variance inflation from repeated players; at least 1. */
  designEffect: number
  effectiveGames: number
}
export interface ChampionExposure extends Rate {
  role: Role
  championId: number
  appearances: number
}
export interface ChampionRole extends ChampionExposure, ClusteredRateFields {}
export interface PairCell extends Rate {
  focalRole: Role
  focalChampionId: number
  otherRole: Role
  otherChampionId: number
  expectedProbability: number
  /** Raw observed rate minus the odds baseline. Includes sampling noise. */
  association: number
  /** Two-way (focal and other player) design effect applied to this cell's variance. */
  designEffect: number
  /** Sampling SD of the raw association, with the design effect and the baseline leverage (1 − h). */
  samplingSd: number
  /**
   * Posterior mean of the true association, shrunk toward the baseline. The posterior integrates
   * over the role pair's prior SD and corrects for the cell's leverage on its own baseline.
   */
  shrunkAssociation: number
  /** Central 95% posterior interval; null below minCellGames. */
  shrunk95: [number, number] | null
  /** Whether the shrunken 95% interval excludes zero. */
  evidence: 'above' | 'below' | 'unclear'
}
/** One unordered role pair. Each unordered champion pair counts once (canonical cell). */
export interface RoleInteraction {
  relation: 'enemy' | 'ally'
  focalRole: Role
  otherRole: Role
  distinctGames: number
  cells: number
  supportedCells: number
  meanAbsoluteAssociation: number | null
  /** Posterior mean of the SD of true associations in this role pair (the shrinkage prior). */
  priorSd: number
  /** One-sided 95% upper bound of that SD. */
  priorSdUpper95: number
  estimationCells: number
}
export interface ProfileSimilarity {
  role: Role
  championA: number
  championB: number
  commonOpponentDimensions: number
  associationRmse: number | null
  centeredCorrelation: number | null
  /**
   * Precision-weighted mean squared difference of the true association profiles:
   * (Σ w_i d_i² − k) / Σ w_i with w_i = 1 / (v_A,i + v_B,i), where v is the focal-side
   * profile variance (1 − n/n_focal) · e(1 − e)/n · deff. Unbiased; can be negative.
   */
  noiseCorrectedMsd: number | null
  /** One-sided 95% upper bound of noiseCorrectedMsd. Similar lists rank by it. */
  noiseCorrectedMsdUpper95: number | null
}
export interface DamageComposition {
  role: Role | null
  championId: number
  distinctGames: number
  observedDamageGames: number
  missingDamageGames: number
  /** Damage-volume-weighted shares: summed damage by type over summed total damage. */
  physicalShare: number | null
  magicShare: number | null
  trueShare: number | null
  /** Mean of per-game shares over games with non-zero total damage. */
  meanGameShares: { physical: number; magic: number; true: number } | null
  shareGames: number
}
export interface DurationResult extends Rate {
  role: Role
  championId: number
  window: string
  minSeconds: number
  maxSeconds: number | null
}
export interface PoolEvidence {
  role: Role
  requestedChampions: Array<{ championId: number; status: 'observed' | 'unavailable'; evidence: Rate }>
  observedRequestedChampions: number
  requestedChampionCount: number
  distinctGamesWithPool: number
  opponentCoverage: Array<{ opponentRole: Role; opponentChampionId: number; supportedPoolChampions: number; requestedPoolChampions: number }>
}
export interface Concentration {
  role: Role
  appearances: number
  threshold: number
  poolSize: number | null
  cumulativeShare: number | null
}
/**
 * Game-weighted SD of true enemy-matchup associations for one champion-role against one
 * enemy role, over the opponents it faced with at least minCellGames games.
 */
export interface MatchupSpread {
  role: Role
  championId: number
  otherRole: Role
  status: 'estimated' | 'unresolved'
  spread: number | null
  /** Percentile interval from a bootstrap over this champion's players. */
  spread95: [number, number] | null
  includedCells: number
  includedGames: number
  candidateGames: number
  coverage: number
  unresolvedReason: string | null
}
export interface PlayerHistory extends Rate {
  role: Role
  status: 'observed' | 'unavailable'
  championResults: ChampionExposure[]
  concentration: Concentration
  matches: Array<{ startedAt: string; championId: number; won: boolean; durationSeconds: number }>
}
export interface ChampionAnalysis {
  version: 1
  source: ChampionDataset['source']
  scope: Scope
  window: ChampionDataset['window']
  methods: {
    version: 'rift-delta-champions-2'
    eligibility: string
    unit: string
    intervals: string
    baseline: string
    association: string
    shrinkage: string
    clustering: string
    matchupSpread: string
    minCellGames: number
    priorMinGames: number
    concentrationThreshold: number
    durationWindows: DurationWindow[]
  }
  coverage: {
    distinctGames: number
    participants: number
    knownRoleParticipants: number
    unknownRoleParticipants: number
    gamesWithAllRoles: number
    participantsWithOpaquePlayerKey: number
    distinctPlayerKeys: number
    participantsWithDamage: number
  }
  /** Pooled intra-player correlation of results on the same champion-role. */
  playerCorrelation: number
  championRoles: ChampionRole[]
  enemyMatchups: PairCell[]
  allySynergies: PairCell[]
  matchupSpread: MatchupSpread[]
  roleInteractions: RoleInteraction[]
  profileSimilarity: ProfileSimilarity[]
  damageComposition: DamageComposition[]
  durationResults: DurationResult[]
  concentration: Concentration[]
  poolEvidence: PoolEvidence | null
  privatePlayerHistory: PlayerHistory | null
  counterAvailability: { q: number; k: number; probability: number; label: string } | null
  unavailableCapabilities: Array<{ capability: string; reason: string; requiredFields: string[] }>
}
