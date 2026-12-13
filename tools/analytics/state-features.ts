import type {
  ChampionStatsFrame,
  ParticipantFrame,
  RiotTimeline,
  TimelineFrame,
} from "../../src/domains/dps/observation-types.ts";
import {
  buildLiveTimeline,
  INHIBITOR_RESPAWN_MS,
  LIVE_STATE_NEGATED,
  LIVE_STATE_SWAPPED_PAIRS,
  liveStateAt,
  PER_PLAYER_FIELDS,
  PER_TEAM_FIELDS,
  type LiveEvent,
  type LiveStateFeatures,
  type LiveTimeline,
} from "./live-state.ts";

/** Riot Summoner's Rift coordinate bound used by the anti-diagonal team-swap map. */
export const SUMMONERS_RIFT_MAP_MAX = 14870;

export const SR_LANDMARKS = {
  blueNexus: { x: 400, y: 400 },
  redNexus: { x: 14400, y: 14400 },
  dragonPit: { x: 9866, y: 4414 },
  baronPit: { x: 5007, y: 10471 },
} as const;

export const ROLE_ORDER = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] as const;
export type RoleName = (typeof ROLE_ORDER)[number];

const BLUE_TEAM = 100;
const RED_TEAM = 200;
const MINUTE_MS = 60_000;
const MINUTE_TOLERANCE_MS = 5000;
const DEFAULT_PIT_RADIUS = 2000;
const DEFAULT_BASE_RADIUS = 2500;
export const DEFAULT_WARD_WINDOW_MS = 60_000;
const PROB_EPS = 1e-15;

export const WARD_CATEGORIES = [
  "control",
  "stealth",
  "yellow_trinket",
  "blue_trinket",
  "other",
] as const;
export type WardCategory = (typeof WARD_CATEGORIES)[number];

export function classifyWardType(wardType: string | undefined): WardCategory {
  const normalized = (wardType ?? "").toUpperCase();
  if (normalized === "CONTROL_WARD" || normalized === "VISION_WARD") return "control";
  if (normalized === "SIGHT_WARD") return "stealth";
  if (normalized === "YELLOW_TRINKET" || normalized === "YELLOW_TRINKET_UPGRADE") return "yellow_trinket";
  if (normalized === "BLUE_TRINKET") return "blue_trinket";
  return "other";
}

export interface TimelineV5ParticipantFrame extends ParticipantFrame {
  xp?: number;
  minionsKilled?: number;
  jungleMinionsKilled?: number;
  timeEnemySpentControlled?: number;
  position?: { x: number; y: number };
  damageStats?: {
    totalDamageDoneToChampions?: number;
    physicalDamageDoneToChampions?: number;
    magicDamageDoneToChampions?: number;
    trueDamageDoneToChampions?: number;
    totalDamageTaken?: number;
  };
  championStats: ChampionStatsFrame & {
    abilityHaste?: number;
    cooldownReduction?: number;
    attackSpeed?: number;
    crit?: number;
    critChance?: number;
    armorPen?: number;
    armorPenPercent?: number;
    bonusArmorPenPercent?: number;
    magicPen?: number;
    magicPenPercent?: number;
    bonusMagicPenPercent?: number;
    lifesteal?: number;
    omnivamp?: number;
    movementSpeed?: number;
    power?: number;
    powerMax?: number;
  };
}

export interface TimelineV5Event {
  type: string;
  timestamp: number;
  participantId?: number;
  killerId?: number;
  victimId?: number;
  assistingParticipantIds?: number[];
  teamId?: number;
  buildingType?: string;
  towerType?: string;
  laneType?: string;
  monsterType?: string;
  monsterSubType?: string;
  creatorId?: number;
  wardType?: string;
  killerTeamId?: number;
  level?: number;
  itemId?: number;
  name?: string;
  actualStartTime?: number;
}

export const OBJECTIVE_KINDS = [
  "dragon",
  "elder",
  "voidgrub",
  "herald",
  "baron",
  "atakhan",
  "outer_turret",
  "inner_turret",
  "base_turret",
  "nexus_turret",
  "inhibitor",
] as const;
export type ObjectiveKind = (typeof OBJECTIVE_KINDS)[number];

export interface ObjectiveEvent {
  timestampMs: number;
  kind: ObjectiveKind;
  /** Team that took the objective (100 blue, 200 red). */
  team: 100 | 200;
}

export interface TimelineV5Frame {
  timestamp: number;
  participantFrames: Record<string, TimelineV5ParticipantFrame | ParticipantFrame>;
  events: TimelineV5Event[];
}

export interface TimelineV5 {
  metadata?: { matchId?: string };
  info: { frames: TimelineV5Frame[] | TimelineFrame[]; frameInterval?: number };
}

export interface MatchV5Participant {
  participantId: number;
  puuid?: string;
  teamId: number;
  championId?: number;
  teamPosition?: string;
  individualPosition?: string;
  lane?: string;
  summoner1Id?: number;
  summoner2Id?: number;
  perks?: {
    statPerks?: { offense?: number; flex?: number; defense?: number };
    styles?: Array<{
      style?: number;
      description?: string;
      selections?: Array<{ perk?: number }>;
    }>;
  };
  win?: boolean;
  gameEndedInEarlySurrender?: boolean;
}

export interface MatchV5 {
  metadata?: { matchId?: string };
  info: {
    queueId?: number;
    mapId?: number;
    gameDuration?: number;
    gameEndedInEarlySurrender?: boolean;
    participants: MatchV5Participant[];
    teams?: Array<{
      teamId: number;
      win?: boolean | string;
      earlySurrender?: boolean;
      bans?: Array<{ championId?: number; pickTurn?: number }>;
    }>;
  };
}

export interface ParticipantRunePage {
  primaryStyle: number;
  subStyle: number;
  primaryRunes: [number, number, number, number];
  secondaryRunes: [number, number];
  statShards: [number, number, number];
}

export interface RichDraftParticipant {
  participantId: number;
  teamId: number;
  role: RoleName | undefined;
  championId: number;
  spells: [number, number];
  runes: ParticipantRunePage;
}

export interface RichMatchDraft {
  bans: { blue: number[]; red: number[] };
  participants: RichDraftParticipant[];
}

export interface WardTypeCounts {
  controlPlaced: number;
  controlKilled: number;
  stealthPlaced: number;
  stealthKilled: number;
  yellowTrinketPlaced: number;
  yellowTrinketKilled: number;
  blueTrinketPlaced: number;
  blueTrinketKilled: number;
  otherPlaced: number;
  otherKilled: number;
}

export interface LaneStructureState {
  outerTurretDown: 0 | 1;
  innerTurretDown: 0 | 1;
  baseTurretDown: 0 | 1;
  inhibitorDown: 0 | 1;
  inhibitorRespawnMs: number;
}

export interface PerLaneStructures {
  top: LaneStructureState;
  mid: LaneStructureState;
  bot: LaneStructureState;
  nexusTurretsDown: number;
}

export interface RichCombatDiff {
  physicalDamageToChampsDiff: number;
  magicDamageToChampsDiff: number;
  trueDamageToChampsDiff: number;
  attackSpeedDiff: number;
  critDiff: number;
  armorPenDiff: number;
  armorPenPercentDiff: number;
  magicPenDiff: number;
  magicPenPercentDiff: number;
  lifestealDiff: number;
  omnivampDiff: number;
  movementSpeedDiff: number;
  powerDiff: number;
  powerMaxDiff: number;
}

export interface RichMinuteState {
  timestampMs: number;
  minuteFloat: number;
  isFinalSnapshot: boolean;
  atakhanBlue: number;
  atakhanRed: number;
  atakhanDiff: number;
  combat: RichCombatDiff;
  wards: {
    blue: WardTypeCounts;
    red: WardTypeCounts;
  };
  laneStructures: {
    blue: PerLaneStructures;
    red: PerLaneStructures;
  };
}

export interface RichMatchState {
  draft: RichMatchDraft;
  frames: MinuteStateFrame[];
  finalSnapshot: MinuteStateFrame | null;
}

export interface RoleDiff {
  totalGold: number;
  itemizedGold: number;
  currentGold: number;
  xp: number;
  level: number;
  cs: number;
  ultSpike6: number;
  ultSpike11: number;
  ultSpike16: number;
  kills: number;
  deaths: number;
  assists: number;
}

export interface MinuteStateFrame extends LiveStateFeatures {
  matchId: string;
  minute: number;
  side: 0 | 1;
  y: number;
  teamGoldDiff: number;
  roles: Record<RoleName, RoleDiff>;
  attackDamageDiff: number;
  abilityPowerDiff: number;
  armorDiff: number;
  magicResistDiff: number;
  maxHealthDiff: number;
  abilityHasteDiff: number;
  top1CarryGoldShareDiff: number;
  top2CarryGoldShareDiff: number;
  carryVsSupportGoldLeadDiff: number;
  dragonPitBlueCount: number;
  dragonPitRedCount: number;
  baronPitBlueCount: number;
  baronPitRedCount: number;
  inBaseBlueCount: number;
  inBaseRedCount: number;
  meanDistanceToEnemyNexusDiff: number;
  blueMeanX: number;
  blueMeanY: number;
  redMeanX: number;
  redMeanY: number;
  platesTakenBlue: number;
  platesTakenRed: number;
  platesTakenDiff: number;
  outerTurretsBlue: number;
  outerTurretsRed: number;
  outerTurretsDiff: number;
  innerTurretsBlue: number;
  innerTurretsRed: number;
  innerTurretsDiff: number;
  inhibTurretsBlue: number;
  inhibTurretsRed: number;
  inhibTurretsDiff: number;
  nexusTurretsBlue: number;
  nexusTurretsRed: number;
  nexusTurretsDiff: number;
  inhibsDownBlue: number;
  inhibsDownRed: number;
  inhibsDownDiff: number;
  dragonKillsBlue: number;
  dragonKillsRed: number;
  dragonKillsDiff: number;
  soulPointsBlue: number;
  soulPointsRed: number;
  soulPointsDiff: number;
  soulOwner: -1 | 0 | 1;
  voidgrubsBlue: number;
  voidgrubsRed: number;
  voidgrubsDiff: number;
  heraldBlue: number;
  heraldRed: number;
  heraldDiff: number;
  baronBlue: number;
  baronRed: number;
  baronDiff: number;
  elderBlue: number;
  elderRed: number;
  elderDiff: number;
  wardPlacedDiff: number;
  wardKilledDiff: number;
  teamXpDiff: number;
  /** Team gold difference over both teams' gold; the same lead matters less in a richer game. */
  goldDiffShare: number;
  xpDiffShare: number;
  /** Per-player benchmark block (PER_PLAYER_FIELDS for blue then red roles); not a V feature. */
  perPlayer: number[];
  /** Cumulative team counts (PER_TEAM_FIELDS, blue then red each); not a V feature. */
  perTeam: number[];
  /** Expanded rich mechanics (damage split, pen/vamp/MS, ward types, per-lane structures, Atakhan). */
  rich?: RichMinuteState;
}

export interface ExtractMinuteStateOptions {
  pitRadius?: number;
  baseRadius?: number;
  wardWindowMs?: number;
  includeFinalSnapshot?: boolean;
}

export interface CalibrationRow {
  y: number;
  p: number;
  minute: number;
  goldDiff?: number;
  weight?: number;
}

export interface MetricSummary {
  logLoss: number;
  brier: number;
  ece: number;
  n: number;
}

export interface CalibrationSlice extends MetricSummary {
  minuteBucket: string;
  goldDiffBucket: string;
}

export interface CalibrationReport {
  overall: MetricSummary;
  slices: CalibrationSlice[];
}

export interface SmoothMinuteCalibrator {
  degree: number;
  intercept: number[];
  slope: number[];
  minuteShift: number;
  minuteScale: number;
  /** Lowest calibration minute; both terms hold their value below it. */
  minuteMin: number;
  /** The slope on logit(p) holds its value past this minute (last minute with enough calibration matches). */
  minuteMax: number;
  /** The side term (intercept) holds its value past this minute. */
  sideMinuteMax: number;
  /** Minutes where the slope bends: one hinge max(0, minute - knot) / minuteScale per knot, after the polynomial terms in `slope`. Missing means none. */
  slopeKnots?: number[];
}

/**
 * The calibrator is fit on every minute (state_frames.py mirrors this). When applied, the linear
 * side term is held past the last minute with 400 calibration matches still running, and the
 * cubic slope past the last minute with 50. The slope bends only at `slopeKnots`; by default it
 * does not bend (train_state_models.choose_slope_knots decides).
 */
export const CALIBRATOR_SIDE_DEGREE = 1;
export const CALIBRATOR_SIDE_SUPPORT_MATCHES = 400;
export const CALIBRATOR_SLOPE_SUPPORT_MATCHES = 50;
export const CALIBRATOR_SLOPE_KNOTS: readonly number[] = [];

export interface FitCalibratorOptions {
  degree?: number;
  lambda?: number;
  slopeKnots?: readonly number[];
}

/**
 * Anti-diagonal reflection across x + y = c. Point reflection (c - x, c - y)
 * swaps Dragon pit with Baron pit; this map keeps each pit on its own side.
 */
export function mirrorSrCoordinate(x: number, y: number): { x: number; y: number } {
  const c = SUMMONERS_RIFT_MAP_MAX;
  return { x: c - y, y: c - x };
}

export function extractParticipantRunes(participant: MatchV5Participant): ParticipantRunePage {
  const styles = participant.perks?.styles ?? [];
  const primary = styles.find((s) => s.description === "primaryStyle") ?? styles[0];
  const secondary = styles.find((s) => s.description === "subStyle") ?? styles[1];
  const pSel = primary?.selections ?? [];
  const sSel = secondary?.selections ?? [];
  const statPerks = participant.perks?.statPerks;
  return {
    primaryStyle: num(primary?.style),
    subStyle: num(secondary?.style),
    primaryRunes: [
      num(pSel[0]?.perk),
      num(pSel[1]?.perk),
      num(pSel[2]?.perk),
      num(pSel[3]?.perk),
    ],
    secondaryRunes: [num(sSel[0]?.perk), num(sSel[1]?.perk)],
    statShards: [num(statPerks?.offense), num(statPerks?.flex), num(statPerks?.defense)],
  };
}

export function extractRichDraft(match: MatchV5): RichMatchDraft {
  const teamBans = (teamId: number): number[] => {
    const team = match.info.teams?.find((entry) => entry.teamId === teamId);
    const raw = (team?.bans ?? []).map((ban) => num(ban.championId));
    return Array.from({ length: 5 }, (_, index) => raw[index] ?? 0);
  };
  return {
    bans: { blue: teamBans(BLUE_TEAM), red: teamBans(RED_TEAM) },
    participants: match.info.participants.map((participant) => ({
      participantId: participant.participantId,
      teamId: participant.teamId,
      role: normalizeRole(participant.teamPosition || participant.individualPosition || participant.lane),
      championId: num(participant.championId),
      spells: [num(participant.summoner1Id), num(participant.summoner2Id)],
      runes: extractParticipantRunes(participant),
    })),
  };
}

export function extractMinuteStateFrames(
  match: MatchV5,
  timeline: TimelineV5 | RiotTimeline,
  options: ExtractMinuteStateOptions = {},
): MinuteStateFrame[] {
  if (!isEligibleMatch(match)) return [];
  const frames = [...(timeline.info?.frames ?? [])].sort(
    (left, right) => left.timestamp - right.timestamp,
  );
  if (frames.length < 2) return [];
  // Timeline-V5 ends with a game-end snapshot, even at a minute boundary.
  const byMinute = new Map<number, (typeof frames)[number]>();
  for (const frame of frames.slice(0, -1)) {
    const minute = Math.round(frame.timestamp / MINUTE_MS);
    const offset = Math.abs(frame.timestamp - minute * MINUTE_MS);
    if (!Number.isFinite(offset) || minute < 2 || offset > MINUTE_TOLERANCE_MS) continue;
    if (!byMinute.has(minute)) byMinute.set(minute, frame);
  }
  const retained = [...byMinute.values()];
  const terminal = options.includeFinalSnapshot ? frames[frames.length - 1] : undefined;
  if (retained.length === 0 && !terminal) return [];

  const matchId = timeline.metadata?.matchId ?? match.metadata?.matchId ?? "";
  const y = blueWon(match);
  const participants = match.info.participants;
  const teamByParticipant = new Map<number, number>();
  const roleByParticipant = new Map<number, RoleName>();
  for (const participant of participants) {
    teamByParticipant.set(participant.participantId, participant.teamId);
    const role = normalizeRole(participant.teamPosition || participant.individualPosition || participant.lane);
    if (role) roleByParticipant.set(participant.participantId, role);
  }

  const events = frames
    .flatMap((frame) => frame.events ?? [])
    .map((event) => event as TimelineV5Event)
    .sort((left, right) => left.timestamp - right.timestamp);

  const live = buildLiveTimeline(events as LiveEvent[], teamByParticipant);
  const pitRadius = options.pitRadius ?? DEFAULT_PIT_RADIUS;
  const baseRadius = options.baseRadius ?? DEFAULT_BASE_RADIUS;
  const wardWindowMs = options.wardWindowMs ?? DEFAULT_WARD_WINDOW_MS;

  const out = retained.map((frame) =>
    extractFrame({
      frame: frame as TimelineV5Frame,
      matchId,
      y,
      teamByParticipant,
      roleByParticipant,
      events,
      live,
      pitRadius,
      baseRadius,
      wardWindowMs,
      isFinalSnapshot: false,
    }),
  );
  if (terminal) {
    out.push(
      extractFrame({
        frame: terminal as TimelineV5Frame,
        matchId,
        y,
        teamByParticipant,
        roleByParticipant,
        events,
        live,
        pitRadius,
        baseRadius,
        wardWindowMs,
        isFinalSnapshot: true,
      }),
    );
  }
  return out;
}

/** Extract full rich match state: 10 bans, 6 runes + 3 shards, minute frames, and final partial-minute snapshot. */
export function extractRichMatchState(
  match: MatchV5,
  timeline: TimelineV5 | RiotTimeline,
  options: ExtractMinuteStateOptions = {},
): RichMatchState {
  const draft = extractRichDraft(match);
  const all = extractMinuteStateFrames(match, timeline, { ...options, includeFinalSnapshot: true });
  const finalSnapshot = all.length > 0 && all[all.length - 1]!.rich?.isFinalSnapshot ? all[all.length - 1]! : null;
  const frames = finalSnapshot ? all.slice(0, -1) : all;
  return { draft, frames, finalSnapshot };
}

export function swapTeamPerspective(frame: MinuteStateFrame): MinuteStateFrame {
  const swappedRoles = Object.fromEntries(
    ROLE_ORDER.map((role) => [role, negateRole(frame.roles[role])]),
  ) as Record<RoleName, RoleDiff>;
  const mirroredBlue = mirrorPoint(frame.blueMeanX, frame.blueMeanY);
  const mirroredRed = mirrorPoint(frame.redMeanX, frame.redMeanY);
  return {
    ...frame,
    side: frame.side === 1 ? 0 : 1,
    y: 1 - frame.y,
    teamGoldDiff: -frame.teamGoldDiff,
    roles: swappedRoles,
    attackDamageDiff: -frame.attackDamageDiff,
    abilityPowerDiff: -frame.abilityPowerDiff,
    armorDiff: -frame.armorDiff,
    magicResistDiff: -frame.magicResistDiff,
    maxHealthDiff: -frame.maxHealthDiff,
    abilityHasteDiff: -frame.abilityHasteDiff,
    top1CarryGoldShareDiff: -frame.top1CarryGoldShareDiff,
    top2CarryGoldShareDiff: -frame.top2CarryGoldShareDiff,
    carryVsSupportGoldLeadDiff: -frame.carryVsSupportGoldLeadDiff,
    dragonPitBlueCount: frame.dragonPitRedCount,
    dragonPitRedCount: frame.dragonPitBlueCount,
    baronPitBlueCount: frame.baronPitRedCount,
    baronPitRedCount: frame.baronPitBlueCount,
    inBaseBlueCount: frame.inBaseRedCount,
    inBaseRedCount: frame.inBaseBlueCount,
    meanDistanceToEnemyNexusDiff: -frame.meanDistanceToEnemyNexusDiff,
    blueMeanX: mirroredRed.x,
    blueMeanY: mirroredRed.y,
    redMeanX: mirroredBlue.x,
    redMeanY: mirroredBlue.y,
    platesTakenBlue: frame.platesTakenRed,
    platesTakenRed: frame.platesTakenBlue,
    platesTakenDiff: -frame.platesTakenDiff,
    outerTurretsBlue: frame.outerTurretsRed,
    outerTurretsRed: frame.outerTurretsBlue,
    outerTurretsDiff: -frame.outerTurretsDiff,
    innerTurretsBlue: frame.innerTurretsRed,
    innerTurretsRed: frame.innerTurretsBlue,
    innerTurretsDiff: -frame.innerTurretsDiff,
    inhibTurretsBlue: frame.inhibTurretsRed,
    inhibTurretsRed: frame.inhibTurretsBlue,
    inhibTurretsDiff: -frame.inhibTurretsDiff,
    nexusTurretsBlue: frame.nexusTurretsRed,
    nexusTurretsRed: frame.nexusTurretsBlue,
    nexusTurretsDiff: -frame.nexusTurretsDiff,
    inhibsDownBlue: frame.inhibsDownRed,
    inhibsDownRed: frame.inhibsDownBlue,
    inhibsDownDiff: -frame.inhibsDownDiff,
    dragonKillsBlue: frame.dragonKillsRed,
    dragonKillsRed: frame.dragonKillsBlue,
    dragonKillsDiff: -frame.dragonKillsDiff,
    soulPointsBlue: frame.soulPointsRed,
    soulPointsRed: frame.soulPointsBlue,
    soulPointsDiff: -frame.soulPointsDiff,
    soulOwner: (frame.soulOwner === 0 ? 0 : -frame.soulOwner) as -1 | 0 | 1,
    voidgrubsBlue: frame.voidgrubsRed,
    voidgrubsRed: frame.voidgrubsBlue,
    voidgrubsDiff: -frame.voidgrubsDiff,
    heraldBlue: frame.heraldRed,
    heraldRed: frame.heraldBlue,
    heraldDiff: -frame.heraldDiff,
    baronBlue: frame.baronRed,
    baronRed: frame.baronBlue,
    baronDiff: -frame.baronDiff,
    elderBlue: frame.elderRed,
    elderRed: frame.elderBlue,
    elderDiff: -frame.elderDiff,
    wardPlacedDiff: -frame.wardPlacedDiff,
    wardKilledDiff: -frame.wardKilledDiff,
    teamXpDiff: -frame.teamXpDiff,
    goldDiffShare: -frame.goldDiffShare,
    xpDiffShare: -frame.xpDiffShare,
    ...swapLiveState(frame),
    perPlayer: swapPerPlayer(frame.perPlayer),
    perTeam: frame.perTeam.map((_, index) => frame.perTeam[index ^ 1]!),
    ...(frame.rich ? { rich: swapRichMinuteState(frame.rich) } : {}),
  };
}

function negateZeroSafe(value: number): number {
  return value === 0 ? 0 : -value;
}

function swapRichMinuteState(rich: RichMinuteState): RichMinuteState {
  return {
    timestampMs: rich.timestampMs,
    minuteFloat: rich.minuteFloat,
    isFinalSnapshot: rich.isFinalSnapshot,
    atakhanBlue: rich.atakhanRed,
    atakhanRed: rich.atakhanBlue,
    atakhanDiff: negateZeroSafe(rich.atakhanDiff),
    combat: {
      physicalDamageToChampsDiff: negateZeroSafe(rich.combat.physicalDamageToChampsDiff),
      magicDamageToChampsDiff: negateZeroSafe(rich.combat.magicDamageToChampsDiff),
      trueDamageToChampsDiff: negateZeroSafe(rich.combat.trueDamageToChampsDiff),
      attackSpeedDiff: negateZeroSafe(rich.combat.attackSpeedDiff),
      critDiff: negateZeroSafe(rich.combat.critDiff),
      armorPenDiff: negateZeroSafe(rich.combat.armorPenDiff),
      armorPenPercentDiff: negateZeroSafe(rich.combat.armorPenPercentDiff),
      magicPenDiff: negateZeroSafe(rich.combat.magicPenDiff),
      magicPenPercentDiff: negateZeroSafe(rich.combat.magicPenPercentDiff),
      lifestealDiff: negateZeroSafe(rich.combat.lifestealDiff),
      omnivampDiff: negateZeroSafe(rich.combat.omnivampDiff),
      movementSpeedDiff: negateZeroSafe(rich.combat.movementSpeedDiff),
      powerDiff: negateZeroSafe(rich.combat.powerDiff),
      powerMaxDiff: negateZeroSafe(rich.combat.powerMaxDiff),
    },
    wards: {
      blue: { ...rich.wards.red },
      red: { ...rich.wards.blue },
    },
    laneStructures: {
      blue: clonePerLaneStructures(rich.laneStructures.red),
      red: clonePerLaneStructures(rich.laneStructures.blue),
    },
  };
}

function clonePerLaneStructures(structures: PerLaneStructures): PerLaneStructures {
  return {
    top: { ...structures.top },
    mid: { ...structures.mid },
    bot: { ...structures.bot },
    nexusTurretsDown: structures.nexusTurretsDown,
  };
}

function swapLiveState(frame: LiveStateFeatures): LiveStateFeatures {
  const swapped = {} as LiveStateFeatures;
  for (const [blue, red] of LIVE_STATE_SWAPPED_PAIRS) {
    swapped[blue] = frame[red];
    swapped[red] = frame[blue];
  }
  for (const name of LIVE_STATE_NEGATED) swapped[name] = frame[name] === 0 ? 0 : -frame[name];
  return swapped;
}

/** Red's players take blue's slots and every position is mirrored across the anti-diagonal. */
function swapPerPlayer(block: readonly number[]): number[] {
  const width = PER_PLAYER_FIELDS.length;
  const half = width * ROLE_ORDER.length;
  const x = PER_PLAYER_FIELDS.indexOf("x");
  const y = PER_PLAYER_FIELDS.indexOf("y");
  const out = [...block.slice(half), ...block.slice(0, half)];
  for (let start = 0; start < out.length; start += width) {
    const point = mirrorPoint(out[start + x]!, out[start + y]!);
    out[start + x] = point.x;
    out[start + y] = point.y;
  }
  return out;
}

export function predictAntisymmetric(
  predictFn: (frame: MinuteStateFrame) => number,
  frame: MinuteStateFrame,
): number {
  return 0.5 * (predictFn(frame) + 1 - predictFn(swapTeamPerspective(frame)));
}

export function evaluateCalibrationSlices(rows: CalibrationRow[]): CalibrationReport {
  const overall = summarizeMetrics(rows);
  const groups = new Map<string, CalibrationRow[]>();
  for (const row of rows) {
    const key = `${minuteBucket(row.minute)}|${goldDiffBucket(row.goldDiff ?? 0)}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const slices = [...groups.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, group]) => {
      const [minute, gold] = key.split("|");
      return {
        minuteBucket: minute ?? "unknown",
        goldDiffBucket: gold ?? "unknown",
        ...summarizeMetrics(group),
      };
    });
  return { overall, slices };
}

export function fitSmoothMinuteCalibrator(
  rows: CalibrationRow[],
  options: FitCalibratorOptions = {},
): SmoothMinuteCalibrator {
  const degree = options.degree ?? 3;
  const lambda = options.lambda ?? 1;
  const slopeKnots = [...(options.slopeKnots ?? CALIBRATOR_SLOPE_KNOTS)];
  const minuteShift = 15;
  const minuteScale = 10;
  const intercept = new Array(degree + 1).fill(0);
  const slope = new Array(degree + 1 + slopeKnots.length).fill(0);
  slope[0] = 1;
  const identity = { degree, intercept, slope, slopeKnots, minuteShift, minuteScale, minuteMin: 0, minuteMax: 60, sideMinuteMax: 60 };
  const sampleWeights = rows.map((row) => {
    const weight = row.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError("Calibration weights must be finite and non-negative");
    }
    return weight;
  });
  if (sampleWeights.filter((weight) => weight > 0).length < 8) return identity;

  const minutes = rows.filter((_, index) => sampleWeights[index]! > 0).map((row) => row.minute);
  const minuteMin = Math.min(...minutes);
  const sideTerms = Math.min(degree, CALIBRATOR_SIDE_DEGREE) + 1;
  const features: number[][] = [];
  const y: number[] = [];
  for (const row of rows) {
    const basis = minuteBasis(row.minute, degree, minuteShift, minuteScale);
    const logitP = logit(clipProb(row.p));
    const slopeTerms = slopeBasis(row.minute, degree, slopeKnots, minuteShift, minuteScale);
    features.push([...basis.slice(0, sideTerms), ...slopeTerms.map((value) => value * logitP)]);
    y.push(row.y);
  }
  const weights = fitLogistic(features, y, sampleWeights, lambda);
  if (!weights) return identity;
  return {
    degree,
    intercept: [...weights.slice(0, sideTerms), ...new Array(degree + 1 - sideTerms).fill(0)],
    slope: weights.slice(sideTerms),
    slopeKnots,
    minuteShift,
    minuteScale,
    minuteMin,
    minuteMax: supportedMinute(minutes, CALIBRATOR_SLOPE_SUPPORT_MATCHES),
    sideMinuteMax: supportedMinute(minutes, CALIBRATOR_SIDE_SUPPORT_MATCHES),
  };
}

/**
 * Last whole minute that at least `matches` calibration frames sit on (one frame per match and
 * minute, so: matches still running). With fewer matches than 2 x `matches`, half of the busiest
 * minute counts as support.
 */
function supportedMinute(minutes: readonly number[], matches: number): number {
  const counts = new Map<number, number>();
  for (const minute of minutes) counts.set(Math.floor(minute), (counts.get(Math.floor(minute)) ?? 0) + 1);
  const need = Math.min(matches, Math.max(...counts.values()) / 2);
  return Math.max(...[...counts].filter(([, count]) => count >= need).map(([minute]) => minute));
}

/**
 * The intercept is the blue-side term: it is added for a blue-perspective frame (side 1) and
 * subtracted for a red-perspective frame (side 0). Applied to an antisymmetric p, this keeps
 * P(blue) + P(red) = 1 while side keeps its own effect.
 */
export function applySmoothMinuteCalibrator(
  calibrator: SmoothMinuteCalibrator,
  p: number,
  minute: number,
  side: 0 | 1 = 1,
): number {
  const clip = (upper: number) => Math.min(Math.max(minute, calibrator.minuteMin), upper);
  const { degree, minuteShift, minuteScale } = calibrator;
  const sideTerms = minuteBasis(clip(calibrator.sideMinuteMax), degree, minuteShift, minuteScale);
  const slopeTerms = slopeBasis(clip(calibrator.minuteMax), degree, calibrator.slopeKnots ?? [], minuteShift, minuteScale);
  let intercept = 0;
  let slope = 0;
  for (let i = 0; i <= degree; i++) intercept += (calibrator.intercept[i] ?? 0) * sideTerms[i]!;
  for (const [i, term] of slopeTerms.entries()) slope += (calibrator.slope[i] ?? 0) * term;
  return sigmoid((side === 1 ? intercept : -intercept) + slope * logit(clipProb(p)));
}

function extractFrame(input: {
  frame: TimelineV5Frame;
  matchId: string;
  y: number;
  teamByParticipant: Map<number, number>;
  roleByParticipant: Map<number, RoleName>;
  events: TimelineV5Event[];
  live: LiveTimeline;
  pitRadius: number;
  baseRadius: number;
  wardWindowMs: number;
  isFinalSnapshot: boolean;
}): MinuteStateFrame {
  const minute = Math.round(input.frame.timestamp / MINUTE_MS);
  const bluePlayers: PlayerSnapshot[] = [];
  const redPlayers: PlayerSnapshot[] = [];
  for (const [key, raw] of Object.entries(input.frame.participantFrames ?? {})) {
    const snapshot = snapshotPlayer(
      Number(key),
      raw as TimelineV5ParticipantFrame,
      input.teamByParticipant,
      input.roleByParticipant,
    );
    if (!snapshot) continue;
    if (snapshot.teamId === BLUE_TEAM) bluePlayers.push(snapshot);
    else if (snapshot.teamId === RED_TEAM) redPlayers.push(snapshot);
  }

  const eventsToNow = input.events.filter((event) => event.timestamp <= input.frame.timestamp);
  const kda = accumulateKda(eventsToNow);
  const roles = Object.fromEntries(
    ROLE_ORDER.map((role) => [
      role,
      roleDiffFor(
        bluePlayers.find((player) => player.role === role),
        redPlayers.find((player) => player.role === role),
        kda,
      ),
    ]),
  ) as Record<RoleName, RoleDiff>;

  const combat = combatDiff(bluePlayers, redPlayers);
  const richCombat = richCombatDiff(bluePlayers, redPlayers);
  const gold = goldConcentration(bluePlayers, redPlayers);
  const spatial = spatialFeatures(bluePlayers, redPlayers, input.pitRadius, input.baseRadius);
  const objectives = objectiveState(eventsToNow, input.frame.timestamp, input.teamByParticipant);
  const { atakhanBlue, atakhanRed, atakhanDiff, ...v5Objectives } = objectives;
  const wardCounts = extractWardTypeCounts(
    eventsToNow,
    input.frame.timestamp,
    input.wardWindowMs,
    input.teamByParticipant,
  );
  const wards = {
    wardPlacedDiff: totalWardsPlaced(wardCounts.blue) - totalWardsPlaced(wardCounts.red),
    wardKilledDiff: totalWardsKilled(wardCounts.blue) - totalWardsKilled(wardCounts.red),
  };
  const laneStructures = extractPerLaneStructures(eventsToNow, input.frame.timestamp);
  const teamTotal = (players: PlayerSnapshot[], key: "totalGold" | "xp") => players.reduce((sum, player) => sum + num(player[key]), 0);
  const teamGoldDiff = teamTotal(bluePlayers, "totalGold") - teamTotal(redPlayers, "totalGold");
  const teamGoldSum = teamTotal(bluePlayers, "totalGold") + teamTotal(redPlayers, "totalGold");
  const teamXpDiff = teamTotal(bluePlayers, "xp") - teamTotal(redPlayers, "xp");
  const teamXpSum = teamTotal(bluePlayers, "xp") + teamTotal(redPlayers, "xp");

  return {
    matchId: input.matchId,
    minute,
    side: 1,
    y: input.y,
    teamGoldDiff,
    roles,
    ...combat,
    ...gold,
    ...spatial,
    ...v5Objectives,
    ...wards,
    teamXpDiff,
    goldDiffShare: teamGoldSum > 0 ? teamGoldDiff / teamGoldSum : 0,
    xpDiffShare: teamXpSum > 0 ? teamXpDiff / teamXpSum : 0,
    ...liveStateAt(input.live, input.frame.timestamp),
    perPlayer: perPlayerBlock(bluePlayers, redPlayers, kda),
    perTeam: perTeamBlock(objectives, eventsToNow),
    rich: {
      timestampMs: input.frame.timestamp,
      minuteFloat: input.frame.timestamp / MINUTE_MS,
      isFinalSnapshot: input.isFinalSnapshot,
      atakhanBlue,
      atakhanRed,
      atakhanDiff,
      combat: richCombat,
      wards: wardCounts,
      laneStructures,
    },
  };
}

/** Blue then red, each in ROLE_ORDER; a player without a role fills the first empty slot. */
function perPlayerBlock(
  blue: PlayerSnapshot[],
  red: PlayerSnapshot[],
  kda: Map<number, { kills: number; deaths: number; assists: number }>,
): number[] {
  const out: number[] = [];
  for (const team of [blue, red]) {
    const slots = ROLE_ORDER.map((role) => team.find((player) => player.role === role));
    const spare = [...team].filter((player) => !slots.includes(player)).sort((left, right) => left.participantId - right.participantId);
    for (const player of slots.map((slot) => slot ?? spare.shift())) {
      const score = kda.get(player?.participantId ?? -1) ?? { kills: 0, deaths: 0, assists: 0 };
      out.push(num(player?.level), num(player?.totalGold), score.kills, score.deaths, score.assists,
        num(player?.damageDealt), num(player?.damageTaken), num(player?.x), num(player?.y));
    }
  }
  return out;
}

function perTeamBlock(objectives: ReturnType<typeof objectiveState>, events: TimelineV5Event[]): number[] {
  const inhibitors = (owner: number) => events.filter((event) => event.type === "BUILDING_KILL"
    && event.buildingType === "INHIBITOR_BUILDING" && event.teamId === owner).length;
  const turrets = (side: "Blue" | "Red") => objectives[`outerTurrets${side}`] + objectives[`innerTurrets${side}`]
    + objectives[`inhibTurrets${side}`] + objectives[`nexusTurrets${side}`];
  const values: Record<(typeof PER_TEAM_FIELDS)[number], [number, number]> = {
    voidgrubs: [objectives.voidgrubsBlue, objectives.voidgrubsRed],
    dragons: [objectives.dragonKillsBlue + objectives.elderBlue, objectives.dragonKillsRed + objectives.elderRed],
    barons: [objectives.baronBlue, objectives.baronRed],
    turrets: [turrets("Blue"), turrets("Red")],
    inhibitors: [inhibitors(RED_TEAM), inhibitors(BLUE_TEAM)],
  };
  return PER_TEAM_FIELDS.flatMap((field) => values[field]);
}

interface PlayerSnapshot {
  participantId: number;
  teamId: number;
  role: RoleName | undefined;
  totalGold: number;
  currentGold: number;
  itemizedGold: number;
  xp: number;
  level: number;
  cs: number;
  x: number;
  y: number;
  attackDamage: number;
  abilityPower: number;
  armor: number;
  magicResist: number;
  maxHealth: number;
  abilityHaste: number;
  damageDealt: number;
  damageTaken: number;
  physicalDamageToChamps: number;
  magicDamageToChamps: number;
  trueDamageToChamps: number;
  attackSpeed: number;
  crit: number;
  armorPen: number;
  armorPenPercent: number;
  magicPen: number;
  magicPenPercent: number;
  lifesteal: number;
  omnivamp: number;
  movementSpeed: number;
  power: number;
  powerMax: number;
}

function snapshotPlayer(
  participantId: number,
  frame: TimelineV5ParticipantFrame,
  teamByParticipant: Map<number, number>,
  roleByParticipant: Map<number, RoleName>,
): PlayerSnapshot | undefined {
  const id = num(frame.participantId, participantId);
  const teamId = teamByParticipant.get(id);
  if (teamId !== BLUE_TEAM && teamId !== RED_TEAM) return undefined;
  const stats = frame.championStats ?? { healthMax: 0, armor: 0, magicResist: 0 };
  const totalGold = num(frame.totalGold);
  const currentGold = num(frame.currentGold);
  return {
    participantId: id,
    teamId,
    role: roleByParticipant.get(id),
    totalGold,
    currentGold,
    itemizedGold: totalGold - currentGold,
    xp: num(frame.xp),
    level: num(frame.level),
    cs: num(frame.minionsKilled) + num(frame.jungleMinionsKilled),
    x: num(frame.position?.x),
    y: num(frame.position?.y),
    attackDamage: num(stats.attackDamage),
    abilityPower: num(stats.abilityPower),
    armor: num(stats.armor),
    magicResist: num(stats.magicResist),
    maxHealth: num(stats.healthMax),
    abilityHaste: num(stats.abilityHaste, num(stats.cooldownReduction)),
    damageDealt: num(frame.damageStats?.totalDamageDoneToChampions),
    damageTaken: num(frame.damageStats?.totalDamageTaken),
    physicalDamageToChamps: num(frame.damageStats?.physicalDamageDoneToChampions),
    magicDamageToChamps: num(frame.damageStats?.magicDamageDoneToChampions),
    trueDamageToChamps: num(frame.damageStats?.trueDamageDoneToChampions),
    attackSpeed: num(stats.attackSpeed),
    crit: num(stats.crit, num(stats.critChance)),
    armorPen: num(stats.armorPen),
    armorPenPercent: num(stats.armorPenPercent) + num(stats.bonusArmorPenPercent),
    magicPen: num(stats.magicPen),
    magicPenPercent: num(stats.magicPenPercent) + num(stats.bonusMagicPenPercent),
    lifesteal: num(stats.lifesteal),
    omnivamp: num(stats.omnivamp),
    movementSpeed: num(stats.movementSpeed),
    power: num(stats.power),
    powerMax: num(stats.powerMax),
  };
}

function roleDiffFor(
  blue: PlayerSnapshot | undefined,
  red: PlayerSnapshot | undefined,
  kda: Map<number, { kills: number; deaths: number; assists: number }>,
): RoleDiff {
  const blueKda = kda.get(blue?.participantId ?? -1) ?? { kills: 0, deaths: 0, assists: 0 };
  const redKda = kda.get(red?.participantId ?? -1) ?? { kills: 0, deaths: 0, assists: 0 };
  return {
    totalGold: num(blue?.totalGold) - num(red?.totalGold),
    itemizedGold: num(blue?.itemizedGold) - num(red?.itemizedGold),
    currentGold: num(blue?.currentGold) - num(red?.currentGold),
    xp: num(blue?.xp) - num(red?.xp),
    level: num(blue?.level) - num(red?.level),
    cs: num(blue?.cs) - num(red?.cs),
    ultSpike6: spike(blue?.level, 6) - spike(red?.level, 6),
    ultSpike11: spike(blue?.level, 11) - spike(red?.level, 11),
    ultSpike16: spike(blue?.level, 16) - spike(red?.level, 16),
    kills: blueKda.kills - redKda.kills,
    deaths: blueKda.deaths - redKda.deaths,
    assists: blueKda.assists - redKda.assists,
  };
}

function combatDiff(blue: PlayerSnapshot[], red: PlayerSnapshot[]) {
  const sum = (players: PlayerSnapshot[], key: keyof PlayerSnapshot) =>
    players.reduce((total, player) => total + num(player[key] as number), 0);
  return {
    attackDamageDiff: sum(blue, "attackDamage") - sum(red, "attackDamage"),
    abilityPowerDiff: sum(blue, "abilityPower") - sum(red, "abilityPower"),
    armorDiff: sum(blue, "armor") - sum(red, "armor"),
    magicResistDiff: sum(blue, "magicResist") - sum(red, "magicResist"),
    maxHealthDiff: sum(blue, "maxHealth") - sum(red, "maxHealth"),
    abilityHasteDiff: sum(blue, "abilityHaste") - sum(red, "abilityHaste"),
  };
}

function richCombatDiff(blue: PlayerSnapshot[], red: PlayerSnapshot[]): RichCombatDiff {
  const sum = (players: PlayerSnapshot[], key: keyof PlayerSnapshot) =>
    players.reduce((total, player) => total + num(player[key] as number), 0);
  return {
    physicalDamageToChampsDiff: sum(blue, "physicalDamageToChamps") - sum(red, "physicalDamageToChamps"),
    magicDamageToChampsDiff: sum(blue, "magicDamageToChamps") - sum(red, "magicDamageToChamps"),
    trueDamageToChampsDiff: sum(blue, "trueDamageToChamps") - sum(red, "trueDamageToChamps"),
    attackSpeedDiff: sum(blue, "attackSpeed") - sum(red, "attackSpeed"),
    critDiff: sum(blue, "crit") - sum(red, "crit"),
    armorPenDiff: sum(blue, "armorPen") - sum(red, "armorPen"),
    armorPenPercentDiff: sum(blue, "armorPenPercent") - sum(red, "armorPenPercent"),
    magicPenDiff: sum(blue, "magicPen") - sum(red, "magicPen"),
    magicPenPercentDiff: sum(blue, "magicPenPercent") - sum(red, "magicPenPercent"),
    lifestealDiff: sum(blue, "lifesteal") - sum(red, "lifesteal"),
    omnivampDiff: sum(blue, "omnivamp") - sum(red, "omnivamp"),
    movementSpeedDiff: sum(blue, "movementSpeed") - sum(red, "movementSpeed"),
    powerDiff: sum(blue, "power") - sum(red, "power"),
    powerMaxDiff: sum(blue, "powerMax") - sum(red, "powerMax"),
  };
}

function goldConcentration(blue: PlayerSnapshot[], red: PlayerSnapshot[]) {
  return {
    top1CarryGoldShareDiff: topShare(blue, 1) - topShare(red, 1),
    top2CarryGoldShareDiff: topShare(blue, 2) - topShare(red, 2),
    carryVsSupportGoldLeadDiff:
      carrySupportLead(blue) - carrySupportLead(red),
  };
}

function spatialFeatures(
  blue: PlayerSnapshot[],
  red: PlayerSnapshot[],
  pitRadius: number,
  baseRadius: number,
) {
  const near = (
    players: PlayerSnapshot[],
    landmark: { x: number; y: number },
    radius: number,
  ) => players.filter((player) => hypot(player.x, player.y, landmark.x, landmark.y) <= radius).length;
  const meanDist = (players: PlayerSnapshot[], landmark: { x: number; y: number }) => {
    if (players.length === 0) return 0;
    return (
      players.reduce((sum, player) => sum + hypot(player.x, player.y, landmark.x, landmark.y), 0) /
      players.length
    );
  };
  const centroid = (players: PlayerSnapshot[]) => {
    if (players.length === 0) return { x: 0, y: 0 };
    return {
      x: Math.round(players.reduce((sum, player) => sum + player.x, 0) / players.length),
      y: Math.round(players.reduce((sum, player) => sum + player.y, 0) / players.length),
    };
  };
  const blueMean = centroid(blue);
  const redMean = centroid(red);
  return {
    dragonPitBlueCount: near(blue, SR_LANDMARKS.dragonPit, pitRadius),
    dragonPitRedCount: near(red, SR_LANDMARKS.dragonPit, pitRadius),
    baronPitBlueCount: near(blue, SR_LANDMARKS.baronPit, pitRadius),
    baronPitRedCount: near(red, SR_LANDMARKS.baronPit, pitRadius),
    inBaseBlueCount: near(blue, SR_LANDMARKS.blueNexus, baseRadius),
    inBaseRedCount: near(red, SR_LANDMARKS.redNexus, baseRadius),
    meanDistanceToEnemyNexusDiff:
      meanDist(blue, SR_LANDMARKS.redNexus) - meanDist(red, SR_LANDMARKS.blueNexus),
    blueMeanX: blueMean.x,
    blueMeanY: blueMean.y,
    redMeanX: redMean.x,
    redMeanY: redMean.y,
  };
}

const TURRET_KINDS: Record<string, ObjectiveKind> = {
  OUTER_TURRET: "outer_turret",
  INNER_TURRET: "inner_turret",
  BASE_TURRET: "base_turret",
  NEXUS_TURRET: "nexus_turret",
};

/**
 * The objective an event takes, credited to the taking team. Elite monsters prefer
 * Riot's killerTeamId because killerId is 0 when a minion or pet lands the last hit.
 */
export function classifyObjectiveEvent(
  event: TimelineV5Event,
  teamByParticipant: ReadonlyMap<number, number>,
): ObjectiveEvent | null {
  if (event.type === "BUILDING_KILL") {
    const team = event.teamId === RED_TEAM ? BLUE_TEAM : event.teamId === BLUE_TEAM ? RED_TEAM : undefined;
    const kind = event.buildingType === "INHIBITOR_BUILDING"
      ? "inhibitor"
      : event.buildingType === "TOWER_BUILDING" ? TURRET_KINDS[event.towerType ?? ""] : undefined;
    return team && kind ? { timestampMs: event.timestamp, kind, team } : null;
  }
  if (event.type !== "ELITE_MONSTER_KILL") return null;
  const team = event.killerTeamId === BLUE_TEAM || event.killerTeamId === RED_TEAM
    ? event.killerTeamId
    : teamOf(event.killerId, teamByParticipant);
  if (team !== BLUE_TEAM && team !== RED_TEAM) return null;
  const monster = event.monsterType ?? "";
  const kind: ObjectiveKind | undefined =
    monster === "ELDER_DRAGON" || event.monsterSubType === "ELDER_DRAGON" ? "elder"
    : monster === "DRAGON" ? "dragon"
    : monster === "HORDE" || monster === "VOIDGRUB" ? "voidgrub"
    : monster === "RIFTHERALD" ? "herald"
    : monster === "BARON_NASHOR" ? "baron"
    : monster === "ATAKHAN" || event.monsterSubType === "ATAKHAN" ? "atakhan"
    : undefined;
  return kind ? { timestampMs: event.timestamp, kind, team } : null;
}

/** Every objective taken before the final timeline frame, in timestamp order. */
export function extractObjectiveEvents(match: MatchV5, timeline: TimelineV5 | RiotTimeline): ObjectiveEvent[] {
  const teamByParticipant = new Map(match.info.participants.map((row) => [row.participantId, row.teamId]));
  const events: ObjectiveEvent[] = [];
  for (const frame of timeline.info?.frames ?? []) {
    for (const event of frame.events ?? []) {
      const objective = classifyObjectiveEvent(event as TimelineV5Event, teamByParticipant);
      if (objective) events.push(objective);
    }
  }
  return events.sort((left, right) => left.timestampMs - right.timestampMs);
}

function objectiveState(
  events: TimelineV5Event[],
  timestamp: number,
  teamByParticipant: Map<number, number>,
) {
  let platesBlue = 0;
  let platesRed = 0;
  const taken = new Map<string, number>();
  const inhibKills: Array<{ teamId: number; lane: string; timestamp: number }> = [];

  for (const event of events) {
    if (event.type === "TURRET_PLATE_DESTROYED") {
      if (event.teamId === BLUE_TEAM) platesRed += 1;
      else if (event.teamId === RED_TEAM) platesBlue += 1;
      continue;
    }
    const objective = classifyObjectiveEvent(event, teamByParticipant);
    if (!objective) continue;
    if (objective.kind === "inhibitor") {
      inhibKills.push({
        teamId: objective.team === BLUE_TEAM ? RED_TEAM : BLUE_TEAM,
        lane: event.laneType ?? "UNKNOWN",
        timestamp: event.timestamp,
      });
      continue;
    }
    const key = `${objective.kind}:${objective.team}`;
    taken.set(key, (taken.get(key) ?? 0) + 1);
  }
  const count = (kind: ObjectiveKind, team: number) => taken.get(`${kind}:${team}`) ?? 0;
  const pair = (kind: ObjectiveKind) => {
    const blue = count(kind, BLUE_TEAM);
    const red = count(kind, RED_TEAM);
    return { blue, red, diff: blue - red };
  };
  const outer = pair("outer_turret");
  const inner = pair("inner_turret");
  const base = pair("base_turret");
  const nexus = pair("nexus_turret");
  const dragon = pair("dragon");
  const voidgrub = pair("voidgrub");
  const herald = pair("herald");
  const baron = pair("baron");
  const elder = pair("elder");
  const atakhan = pair("atakhan");

  const inhibsDownBlue = activeInhibsDown(inhibKills, BLUE_TEAM, timestamp);
  const inhibsDownRed = activeInhibsDown(inhibKills, RED_TEAM, timestamp);
  const soulPointsBlue = Math.min(4, dragon.blue);
  const soulPointsRed = Math.min(4, dragon.red);
  const soulOwner: -1 | 0 | 1 = dragon.blue >= 4 ? 1 : dragon.red >= 4 ? -1 : 0;

  return {
    platesTakenBlue: platesBlue,
    platesTakenRed: platesRed,
    platesTakenDiff: platesBlue - platesRed,
    outerTurretsBlue: outer.blue,
    outerTurretsRed: outer.red,
    outerTurretsDiff: outer.diff,
    innerTurretsBlue: inner.blue,
    innerTurretsRed: inner.red,
    innerTurretsDiff: inner.diff,
    inhibTurretsBlue: base.blue,
    inhibTurretsRed: base.red,
    inhibTurretsDiff: base.diff,
    nexusTurretsBlue: nexus.blue,
    nexusTurretsRed: nexus.red,
    nexusTurretsDiff: nexus.diff,
    inhibsDownBlue,
    inhibsDownRed,
    inhibsDownDiff: inhibsDownBlue - inhibsDownRed,
    dragonKillsBlue: dragon.blue,
    dragonKillsRed: dragon.red,
    dragonKillsDiff: dragon.diff,
    soulPointsBlue,
    soulPointsRed,
    soulPointsDiff: soulPointsBlue - soulPointsRed,
    soulOwner,
    voidgrubsBlue: voidgrub.blue,
    voidgrubsRed: voidgrub.red,
    voidgrubsDiff: voidgrub.diff,
    heraldBlue: herald.blue,
    heraldRed: herald.red,
    heraldDiff: herald.diff,
    baronBlue: baron.blue,
    baronRed: baron.red,
    baronDiff: baron.diff,
    elderBlue: elder.blue,
    elderRed: elder.red,
    elderDiff: elder.diff,
    atakhanBlue: atakhan.blue,
    atakhanRed: atakhan.red,
    atakhanDiff: atakhan.diff,
  };
}

function emptyWardCounts(): WardTypeCounts {
  return {
    controlPlaced: 0,
    controlKilled: 0,
    stealthPlaced: 0,
    stealthKilled: 0,
    yellowTrinketPlaced: 0,
    yellowTrinketKilled: 0,
    blueTrinketPlaced: 0,
    blueTrinketKilled: 0,
    otherPlaced: 0,
    otherKilled: 0,
  };
}

function totalWardsPlaced(counts: WardTypeCounts): number {
  return (
    counts.controlPlaced
    + counts.stealthPlaced
    + counts.yellowTrinketPlaced
    + counts.blueTrinketPlaced
    + counts.otherPlaced
  );
}

function totalWardsKilled(counts: WardTypeCounts): number {
  return (
    counts.controlKilled
    + counts.stealthKilled
    + counts.yellowTrinketKilled
    + counts.blueTrinketKilled
    + counts.otherKilled
  );
}

export function extractWardTypeCounts(
  events: readonly TimelineV5Event[],
  timestamp: number,
  windowMs: number,
  teamByParticipant: ReadonlyMap<number, number>,
): { blue: WardTypeCounts; red: WardTypeCounts } {
  const start = timestamp - windowMs;
  const blue = emptyWardCounts();
  const red = emptyWardCounts();
  for (const event of events) {
    if (event.timestamp <= start || event.timestamp > timestamp) continue;
    const category = classifyWardType(event.wardType);
    if (event.type === "WARD_PLACED") {
      const team = teamOf(event.creatorId ?? event.participantId, teamByParticipant);
      const target = team === BLUE_TEAM ? blue : team === RED_TEAM ? red : undefined;
      if (!target) continue;
      if (category === "control") target.controlPlaced += 1;
      else if (category === "stealth") target.stealthPlaced += 1;
      else if (category === "yellow_trinket") target.yellowTrinketPlaced += 1;
      else if (category === "blue_trinket") target.blueTrinketPlaced += 1;
      else target.otherPlaced += 1;
    } else if (event.type === "WARD_KILL") {
      const team = teamOf(event.killerId ?? event.participantId, teamByParticipant);
      const target = team === BLUE_TEAM ? blue : team === RED_TEAM ? red : undefined;
      if (!target) continue;
      if (category === "control") target.controlKilled += 1;
      else if (category === "stealth") target.stealthKilled += 1;
      else if (category === "yellow_trinket") target.yellowTrinketKilled += 1;
      else if (category === "blue_trinket") target.blueTrinketKilled += 1;
      else target.otherKilled += 1;
    }
  }
  return { blue, red };
}

function emptyLaneStructure(): LaneStructureState {
  return { outerTurretDown: 0, innerTurretDown: 0, baseTurretDown: 0, inhibitorDown: 0, inhibitorRespawnMs: 0 };
}

function emptyPerLaneStructures(): PerLaneStructures {
  return {
    top: emptyLaneStructure(),
    mid: emptyLaneStructure(),
    bot: emptyLaneStructure(),
    nexusTurretsDown: 0,
  };
}

/**
 * Per-lane turret & inhibitor state destroyed BY each side (blue = enemy structures taken by blue,
 * red = enemy structures taken by red), keeping TOP/MID/BOT separate rather than collapsed counts.
 */
export function extractPerLaneStructures(
  events: readonly TimelineV5Event[],
  timestamp: number,
): { blue: PerLaneStructures; red: PerLaneStructures } {
  const blue = emptyPerLaneStructures();
  const red = emptyPerLaneStructures();
  const latestInhib = new Map<string, number>();

  const laneKey = (laneType: string | undefined): "top" | "mid" | "bot" | undefined => {
    if (laneType === "TOP_LANE") return "top";
    if (laneType === "MID_LANE") return "mid";
    if (laneType === "BOT_LANE") return "bot";
    return undefined;
  };

  for (const event of events) {
    if (event.timestamp > timestamp || event.type !== "BUILDING_KILL") continue;
    // event.teamId is the owner of the destroyed structure; taker is the opposing side.
    const taker = event.teamId === RED_TEAM ? blue : event.teamId === BLUE_TEAM ? red : undefined;
    const takerKey = event.teamId === RED_TEAM ? "blue" : event.teamId === BLUE_TEAM ? "red" : undefined;
    if (!taker || !takerKey) continue;
    if (event.buildingType === "TOWER_BUILDING") {
      if (event.towerType === "NEXUS_TURRET") {
        taker.nexusTurretsDown += 1;
        continue;
      }
      const lane = laneKey(event.laneType);
      if (!lane) continue;
      if (event.towerType === "OUTER_TURRET") taker[lane].outerTurretDown = 1;
      else if (event.towerType === "INNER_TURRET") taker[lane].innerTurretDown = 1;
      else if (event.towerType === "BASE_TURRET") taker[lane].baseTurretDown = 1;
    } else if (event.buildingType === "INHIBITOR_BUILDING") {
      const lane = laneKey(event.laneType);
      if (!lane) continue;
      const mapKey = `${takerKey}:${lane}`;
      const prev = latestInhib.get(mapKey) ?? -Infinity;
      if (event.timestamp > prev) latestInhib.set(mapKey, event.timestamp);
    }
  }

  for (const [sideKey, sideObj] of [["blue", blue], ["red", red]] as const) {
    for (const lane of ["top", "mid", "bot"] as const) {
      const killedAt = latestInhib.get(`${sideKey}:${lane}`);
      if (killedAt !== undefined) {
        const remaining = INHIBITOR_RESPAWN_MS - (timestamp - killedAt);
        if (remaining > 0) {
          sideObj[lane].inhibitorDown = 1;
          sideObj[lane].inhibitorRespawnMs = remaining;
        }
      }
    }
  }
  return { blue, red };
}

function accumulateKda(events: TimelineV5Event[]) {
  const kda = new Map<number, { kills: number; deaths: number; assists: number }>();
  const bump = (id: number | undefined, field: "kills" | "deaths" | "assists") => {
    if (!id) return;
    const row = kda.get(id) ?? { kills: 0, deaths: 0, assists: 0 };
    row[field] += 1;
    kda.set(id, row);
  };
  for (const event of events) {
    if (event.type !== "CHAMPION_KILL") continue;
    bump(event.killerId, "kills");
    bump(event.victimId, "deaths");
    for (const assistant of event.assistingParticipantIds ?? []) bump(assistant, "assists");
  }
  return kda;
}

function activeInhibsDown(
  kills: Array<{ teamId: number; lane: string; timestamp: number }>,
  teamId: number,
  timestamp: number,
) {
  const latest = new Map<string, number>();
  for (const kill of kills) {
    if (kill.teamId !== teamId) continue;
    const previous = latest.get(kill.lane) ?? -Infinity;
    if (kill.timestamp > previous) latest.set(kill.lane, kill.timestamp);
  }
  let down = 0;
  for (const killedAt of latest.values()) {
    if (timestamp - killedAt < INHIBITOR_RESPAWN_MS) down += 1;
  }
  return down;
}

function isEligibleMatch(match: MatchV5): boolean {
  const info = match.info;
  if (!info) return false;
  if (info.queueId !== 420) return false;
  if (info.mapId !== 11) return false;
  if (info.gameEndedInEarlySurrender === true) return false;
  if (info.participants.some((participant) => participant.gameEndedInEarlySurrender === true)) {
    return false;
  }
  if ((info.teams ?? []).some((team) => team.earlySurrender === true)) return false;
  return true;
}

export function blueWon(match: MatchV5): number {
  const team = match.info.teams?.find((entry) => entry.teamId === BLUE_TEAM);
  if (team && team.win !== undefined) return team.win === true || team.win === "Win" ? 1 : 0;
  return match.info.participants.find((participant) => participant.teamId === BLUE_TEAM)?.win ? 1 : 0;
}

export function normalizeRole(value: string | undefined): RoleName | undefined {
  const role = (value ?? "").toUpperCase();
  if (role === "TOP") return "TOP";
  if (role === "JUNGLE") return "JUNGLE";
  if (role === "MIDDLE" || role === "MID") return "MIDDLE";
  if (role === "BOTTOM" || role === "BOT" || role === "CARRY") return "BOTTOM";
  if (role === "UTILITY" || role === "SUPPORT") return "UTILITY";
  return undefined;
}

function negateRole(role: RoleDiff): RoleDiff {
  return {
    totalGold: -role.totalGold,
    itemizedGold: -role.itemizedGold,
    currentGold: -role.currentGold,
    xp: -role.xp,
    level: -role.level,
    cs: -role.cs,
    ultSpike6: -role.ultSpike6,
    ultSpike11: -role.ultSpike11,
    ultSpike16: -role.ultSpike16,
    kills: -role.kills,
    deaths: -role.deaths,
    assists: -role.assists,
  };
}

function topShare(players: PlayerSnapshot[], count: number): number {
  const total = players.reduce((sum, player) => sum + player.totalGold, 0);
  if (total <= 0) return 0;
  const ranked = [...players].sort((left, right) => right.totalGold - left.totalGold);
  return ranked.slice(0, count).reduce((sum, player) => sum + player.totalGold, 0) / total;
}

function carrySupportLead(players: PlayerSnapshot[]): number {
  const carry = players.find((player) => player.role === "BOTTOM");
  const support = players.find((player) => player.role === "UTILITY");
  return num(carry?.totalGold) - num(support?.totalGold);
}

function teamOf(participantId: number | undefined, teamByParticipant: ReadonlyMap<number, number>) {
  if (!participantId) return undefined;
  return teamByParticipant.get(participantId);
}

function mirrorPoint(x: number, y: number) {
  if (x === 0 && y === 0) return { x: 0, y: 0 };
  return mirrorSrCoordinate(x, y);
}

function spike(level: number | undefined, threshold: number): number {
  return num(level) >= threshold ? 1 : 0;
}

function hypot(x1: number, y1: number, x2: number, y2: number): number {
  return Math.hypot(x1 - x2, y1 - y2);
}

function num(value: unknown, fallback = 0): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function clipProb(p: number): number {
  return Math.min(1 - PROB_EPS, Math.max(PROB_EPS, p));
}

function sigmoid(z: number): number {
  if (z >= 30) return 1 - PROB_EPS;
  if (z <= -30) return PROB_EPS;
  return 1 / (1 + Math.exp(-z));
}

function logit(p: number): number {
  const q = clipProb(p);
  return Math.log(q / (1 - q));
}

function minuteBasis(minute: number, degree: number, shift: number, scale: number): number[] {
  const t = (minute - shift) / scale;
  const terms = [1];
  for (let power = 1; power <= degree; power++) terms.push(t ** power);
  return terms;
}

/** Slope terms: the polynomial minute basis plus max(0, minute - knot) / scale per knot (state_frames.slope_basis). */
function slopeBasis(minute: number, degree: number, knots: readonly number[], shift: number, scale: number): number[] {
  return [...minuteBasis(minute, degree, shift, scale), ...knots.map((knot) => Math.max(0, (minute - knot) / scale))];
}

function minuteBucket(minute: number): string {
  if (minute < 10) return "0-10";
  if (minute < 15) return "10-15";
  if (minute < 20) return "15-20";
  if (minute < 25) return "20-25";
  return "25+";
}

function goldDiffBucket(goldDiff: number): string {
  if (goldDiff < -3000) return "behind-hard";
  if (goldDiff < 0) return "behind";
  if (goldDiff < 3000) return "ahead";
  return "ahead-hard";
}

function summarizeMetrics(rows: CalibrationRow[]): MetricSummary {
  if (rows.length === 0) return { logLoss: 0, brier: 0, ece: 0, n: 0 };
  let weightSum = 0;
  let logLoss = 0;
  let brier = 0;
  const bins = Array.from({ length: 10 }, () => ({ weight: 0, p: 0, y: 0 }));
  for (const row of rows) {
    const weight = row.weight ?? 1;
    const p = clipProb(row.p);
    const y = row.y;
    weightSum += weight;
    logLoss += -weight * (y * Math.log(p) + (1 - y) * Math.log(1 - p));
    brier += weight * (p - y) ** 2;
    const bin = Math.min(9, Math.floor(p * 10));
    bins[bin]!.weight += weight;
    bins[bin]!.p += weight * p;
    bins[bin]!.y += weight * y;
  }
  let ece = 0;
  for (const bin of bins) {
    if (bin.weight <= 0) continue;
    ece += (bin.weight / weightSum) * Math.abs(bin.y / bin.weight - bin.p / bin.weight);
  }
  return {
    logLoss: logLoss / weightSum,
    brier: brier / weightSum,
    ece,
    n: rows.length,
  };
}

function fitLogistic(
  X: number[][],
  y: number[],
  sampleWeights: number[],
  lambda: number,
): number[] | undefined {
  const n = X.length;
  const p = X[0]?.length ?? 0;
  if (n === 0 || p === 0) return undefined;
  let weights = new Array(p).fill(0);
  let loss = logisticLoss(X, y, sampleWeights, weights, lambda);
  for (let iter = 0; iter < 40; iter++) {
    const grad = new Array(p).fill(0);
    const hessian = zeros(p);
    for (let i = 0; i < n; i++) {
      const row = X[i]!;
      const pi = sigmoid(dot(row, weights));
      const residual = sampleWeights[i]! * (pi - y[i]!);
      const curvature = sampleWeights[i]! * Math.max(pi * (1 - pi), 1e-8);
      for (let j = 0; j < p; j++) {
        grad[j] += row[j]! * residual;
        for (let k = 0; k <= j; k++) hessian[j]![k]! += row[j]! * row[k]! * curvature;
      }
    }
    for (let j = 1; j < p; j++) {
      grad[j] += lambda * weights[j]!;
      hessian[j]![j]! += lambda;
    }
    for (let j = 0; j < p; j++) {
      for (let k = j + 1; k < p; k++) hessian[j]![k] = hessian[k]![j]!;
    }
    hessian[0]![0]! += 1e-6;
    const step = solveLinearSystem(hessian, grad);
    if (!step) break;
    let scale = 1;
    let next = weights.map((value, j) => value - step[j]!);
    let nextLoss = logisticLoss(X, y, sampleWeights, next, lambda);
    while (nextLoss > loss && scale > 1 / 1024) {
      scale /= 2;
      next = weights.map((value, j) => value - scale * step[j]!);
      nextLoss = logisticLoss(X, y, sampleWeights, next, lambda);
    }
    if (nextLoss > loss) break;
    weights = next;
    loss = nextLoss;
    if (Math.max(...step.map((value) => Math.abs(scale * value))) < 1e-8) break;
  }
  return weights;
}

function logisticLoss(
  X: number[][],
  y: number[],
  sampleWeights: number[],
  weights: number[],
  lambda: number,
): number {
  let loss = 0;
  for (let i = 0; i < X.length; i++) {
    const z = dot(X[i]!, weights);
    loss += sampleWeights[i]! * (Math.max(z, 0) + Math.log1p(Math.exp(-Math.abs(z))) - y[i]! * z);
  }
  for (let j = 1; j < weights.length; j++) loss += 0.5 * lambda * weights[j]! ** 2;
  return loss;
}

function zeros(p: number): number[][] {
  return Array.from({ length: p }, () => new Array(p).fill(0));
}

function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | undefined {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return undefined;
    if (pivot !== col) {
      const swap = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = swap;
    }
    const divisor = a[col]![col]!;
    for (let j = col; j <= n; j++) a[col]![j]! /= divisor;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) a[row]![j]! -= factor * a[col]![j]!;
    }
  }
  return a.map((row) => row[n]!);
}
