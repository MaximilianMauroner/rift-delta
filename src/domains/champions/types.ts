/** Lane roles in wire order: encoded role indices, packed role pairs and published tuples all use it. */
export const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const
export type Role = (typeof ROLES)[number]
export const ROLE_INDEX = Object.fromEntries(ROLES.map((role, index) => [role, index])) as Record<Role, number>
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
  /** Distinct champion IDs banned by either team. Absent when the record carries no ban list. */
  bans?: number[]
  /** Optional positive match weight (e.g. ladder-population post-stratification weight; defaults to 1). */
  weight?: number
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
export interface ChampionRole extends ChampionExposure, ClusteredRateFields {
  /** Sum of match weights for this champion-role (equals appearances when unweighted). */
  weightedGames?: number
}
export interface PairCell extends Rate {
  focalRole: Role
  focalChampionId: number
  otherRole: Role
  otherChampionId: number
  /** Sum of match weights for this cell (equals distinctGames when unweighted). */
  weightedGames?: number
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
  /** Share of the shrunken estimate that comes from this cell's own games (0 = role prior alone, 1 = no shrinkage). */
  dataWeight: number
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
/**
 * A rate tested against 50% at its player-clustered effective games, with Benjamini-Hochberg control
 * over the family it was published in.
 */
export interface HalfTest {
  /** Two-sided p-value of rate = 50%; 1 when untestable. */
  pValue: number
  qValue: number
  /** Set only when qValue ≤ 0.05 and the entry has enough games. */
  verdict: 'above' | 'below' | null
}
/**
 * Win rate of one champion-role in one completed-duration bucket. wilson95 uses the effective
 * games (repeated players). The bucket is compared with the champion-role's own overall rate.
 */
export interface DurationResult extends Rate {
  role: Role
  championId: number
  window: string
  minSeconds: number
  maxSeconds: number | null
  designEffect: number
  /** The champion-role's win rate over all its games. */
  overallWinRate: number
  /** Bucket rate minus overall rate; null when the bucket or the rest of the games is empty. */
  difference: number | null
  /** 95% interval of the difference, clustered by player. */
  difference95: [number, number] | null
  /** Two-sided p-value of difference = 0; 1 when untestable. */
  pValue: number
  /** Benjamini-Hochberg q-value over every published bucket. */
  qValue: number
  /** Set only when qValue ≤ 0.05 and the bucket has at least minCellGames games. */
  verdict: 'above' | 'below' | null
  /** The bucket's own rate against 50%, under Benjamini-Hochberg control over every published bucket. */
  versusHalf: HalfTest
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
/** Shrunken spread of true matchup associations under one opponent weighting. */
export interface SpreadEstimate {
  /** Posterior mean of the true spread S (an SD on the win-probability scale). */
  spread: number
  /** Central 95% posterior interval: the 2.5% and 97.5% points. */
  spread95: [number, number]
  /** Unbiased Ŝ² = Q − N from this champion's games alone; negative when the cells vary less than noise. */
  rawVariance: number
  /** 1 − posterior variance / role prior variance: 0 is the role average alone, 1 is this champion's games alone. */
  dataWeight: number
}

/**
 * SD of true enemy-matchup associations for one champion-role against one enemy role, over the
 * opponents it met at least minCellGames times. `faced` weighs opponents by games against this
 * champion; `meta` weighs them by their pick count in their role.
 */
export interface MatchupSpread {
  role: Role
  championId: number
  otherRole: Role
  status: 'estimated' | 'unresolved'
  includedCells: number
  includedGames: number
  candidateGames: number
  coverage: number
  unresolvedReason: string | null
  faced: SpreadEstimate | null
  meta: SpreadEstimate | null
}

/** The fitted distribution of true spreads over the champions of one role against one enemy role. */
export interface MatchupSpreadGroup {
  role: Role
  otherRole: Role
  champions: number
  /** Posterior mean and 95% interval of the role's mean true spread, per weighting. */
  faced: { typical: number; typical95: [number, number] }
  meta: { typical: number; typical95: [number, number] }
  /** Spearman correlation of the faced and meta shrunken spreads over the group's champions. */
  rankCorrelation: number | null
}

/** Pick and ban counts of one champion over all roles. */
export interface ChampionPresence {
  championId: number
  pickedGames: number
  /** Weighted pick rate over all matches (equals pickedGames / distinctGames when unweighted). */
  pickRate?: number
  /** Null when no game carries a ban list. */
  bannedGames: number | null
  /** Weighted ban rate over games with a ban list (null when no game carries a ban list). */
  banRate?: number | null
  /** Weighted share of games with a ban list where the champion was picked or banned. */
  presence: number | null
}
export interface PlayerHistory extends Rate {
  role: Role
  status: 'observed' | 'unavailable'
  championResults: ChampionExposure[]
  concentration: Concentration
  matches: Array<{ startedAt: string; championId: number; won: boolean; durationSeconds: number }>
}

// The method label and validation report travel with the published aggregate.
export const PUBLISHED_CHAMPIONS_VERSION = 6
export const CHAMPION_METHODS_VERSION = `rift-delta-champions-${PUBLISHED_CHAMPIONS_VERSION}` as const

export interface ChampionAnalysis {
  version: 1
  source: ChampionDataset['source']
  scope: Scope
  window: ChampionDataset['window']
  methods: {
    version: typeof CHAMPION_METHODS_VERSION
    eligibility: string
    unit: string
    intervals: string
    baseline: string
    association: string
    shrinkage: string
    clustering: string
    matchupSpread: string
    duration: string
    presence: string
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
    gamesWithBans: number
  }
  /** Pooled intra-player correlation of results on the same champion-role. */
  playerCorrelation: number
  /** Map side in the pair baseline: the share of games the red side won and its log-odds (0 when off). */
  side: { redWinShare: number; logOdds: number }
  /** Match-level weighting summary when unequal weights are present. */
  weighting?: { weighted: boolean; designEffect: number; effectiveGames: number }
  /**
   * Grid posterior of the prior SD τ of lane-matchup associations, per role: the prior that shrinks
   * every lane cell. Publishing derives the pool coverage floor from it.
   */
  lanePriorSd: Array<{ role: Role; tau: number[]; weight: number[] }>
  championRoles: ChampionRole[]
  enemyMatchups: PairCell[]
  allySynergies: PairCell[]
  matchupSpread: MatchupSpread[]
  matchupSpreadGroups: MatchupSpreadGroup[]
  championPresence: ChampionPresence[]
  roleInteractions: RoleInteraction[]
  damageComposition: DamageComposition[]
  durationResults: DurationResult[]
  concentration: Concentration[]
  poolEvidence: PoolEvidence | null
  privatePlayerHistory: PlayerHistory | null
  counterAvailability: { q: number; k: number; probability: number; label: string } | null
  unavailableCapabilities: Array<{ capability: string; reason: string; requiredFields: string[] }>
}
