/**
 * What is active at a timeline timestamp, derived only from events at or before it: who is dead
 * and for how long, Baron and Elder buffs, the Herald eye, inhibitor respawn timers, the dragon
 * soul type and comeback objective bounties. Also the raw per-player block that the per-player
 * benchmark baseline reads (it is not a V feature).
 *
 * Timer constants are game rules, not fits. The respawn timer was checked against the timeline
 * (tools/analytics/validate-respawn-model.ts): a dead champion's frame position stays on its death
 * spot until it respawns. On 7,901 EUW patch 16.23 matches, 99.3% of 851,841 frame checks agree;
 * the share still on the death spot falls from 94% one second before the predicted respawn to
 * 0.03% at it, and only 2 checks found a champion dead after its predicted respawn.
 */

const BLUE_TEAM = 100;
const RED_TEAM = 200;

/** Base respawn wait in seconds by champion level 1-18. */
export const BASE_RESPAWN_SECONDS = [10, 10, 12, 12, 14, 16, 20, 25, 28, 32.5, 35, 37.5, 40, 42.5, 45, 47.5, 50, 52.5] as const;
export const BARON_BUFF_MS = 180_000;
export const ELDER_BUFF_MS = 150_000;
export const HERALD_EYE_MS = 300_000;
/** A Herald eye gone this long before its expiry was used, not timed out. */
const HERALD_EXPIRY_SLACK_MS = 5_000;
/** The summoned Herald charges a lane for about this long after the eye is used. */
export const HERALD_SUMMON_WINDOW_MS = 60_000;
export const INHIBITOR_RESPAWN_MS = 300_000;
const HERALD_EYE_ITEM_ID = 3513;

export const SOUL_NAMES = ["Infernal", "Ocean", "Mountain", "Cloud", "Hextech", "Chemtech"] as const;
export type SoulName = (typeof SOUL_NAMES)[number];

export interface LiveStateFeatures {
  deadBlue: number;
  deadRed: number;
  respawnSecondsBlue: number;
  respawnSecondsRed: number;
  baronBuffPlayersBlue: number;
  baronBuffPlayersRed: number;
  baronBuffSecondsBlue: number;
  baronBuffSecondsRed: number;
  elderBuffPlayersBlue: number;
  elderBuffPlayersRed: number;
  elderBuffSecondsBlue: number;
  elderBuffSecondsRed: number;
  heraldEyeBlue: number;
  heraldEyeRed: number;
  heraldSummonedBlue: number;
  heraldSummonedRed: number;
  inhibRespawnSecondsBlue: number;
  inhibRespawnSecondsRed: number;
  /** +1 when blue holds this soul, -1 when red does, else 0. */
  soulInfernal: number;
  soulOcean: number;
  soulMountain: number;
  soulCloud: number;
  soulHextech: number;
  soulChemtech: number;
  /** 1 while the team that is behind can claim objective bounties. */
  objectiveBountyBlue: number;
  objectiveBountyRed: number;
}

/** Live-state names that swap blue and red under the team swap; the soul fields change sign. */
export const LIVE_STATE_SWAPPED_PAIRS = [
  ["deadBlue", "deadRed"],
  ["respawnSecondsBlue", "respawnSecondsRed"],
  ["baronBuffPlayersBlue", "baronBuffPlayersRed"],
  ["baronBuffSecondsBlue", "baronBuffSecondsRed"],
  ["elderBuffPlayersBlue", "elderBuffPlayersRed"],
  ["elderBuffSecondsBlue", "elderBuffSecondsRed"],
  ["heraldEyeBlue", "heraldEyeRed"],
  ["heraldSummonedBlue", "heraldSummonedRed"],
  ["inhibRespawnSecondsBlue", "inhibRespawnSecondsRed"],
  ["objectiveBountyBlue", "objectiveBountyRed"],
] as const satisfies ReadonlyArray<readonly [keyof LiveStateFeatures, keyof LiveStateFeatures]>;
export const LIVE_STATE_NEGATED = [
  "soulInfernal", "soulOcean", "soulMountain", "soulCloud", "soulHextech", "soulChemtech",
] as const satisfies ReadonlyArray<keyof LiveStateFeatures>;
export const LIVE_STATE_FIELDS = [
  ...LIVE_STATE_SWAPPED_PAIRS.flat(),
  ...LIVE_STATE_NEGATED,
] as const;

/** Per-player block for the per-player baseline: blue TOP..UTILITY, then red TOP..UTILITY. */
export const PER_PLAYER_FIELDS = ["level", "totalGold", "kills", "deaths", "assists", "damageDealt", "damageTaken", "x", "y"] as const;
/** Cumulative team counts for the per-player baseline, blue then red for each. */
export const PER_TEAM_FIELDS = ["voidgrubs", "dragons", "barons", "turrets", "inhibitors"] as const;

export interface LiveEvent {
  type: string;
  timestamp: number;
  participantId?: number;
  killerId?: number;
  victimId?: number;
  killerTeamId?: number;
  teamId?: number;
  level?: number;
  itemId?: number;
  name?: string;
  actualStartTime?: number;
  laneType?: string;
  buildingType?: string;
  monsterType?: string;
  monsterSubType?: string;
}

interface Death {
  participantId: number;
  team: number;
  at: number;
  until: number;
}

interface TeamTake {
  team: number;
  at: number;
}

/** Per-match index of the events live state needs, built once and queried per frame. */
export interface LiveTimeline {
  teamByParticipant: ReadonlyMap<number, number>;
  deaths: Death[];
  barons: TeamTake[];
  elders: TeamTake[];
  heralds: Array<TeamTake & { eyeGoneAt: number; summonedAt: number | null }>;
  inhibitors: Array<{ owner: number; lane: string; at: number }>;
  souls: Array<TeamTake & { name: string }>;
  bountyStarts: Array<TeamTake & { start: number }>;
  bountyEnds: TeamTake[];
}

/** Respawn timer: base wait by level times the time-impact factor of the minute of death. */
export function respawnSeconds(level: number, minute: number): number {
  const index = Math.min(18, Math.max(1, Math.round(level))) - 1;
  return BASE_RESPAWN_SECONDS[index]! * (1 + timeImpactFactor(minute));
}

/**
 * Grows in 30-second steps: 0.425% per step from 15 to 30 minutes, 0.3% from 30 to 45 and
 * 1.45% from 45 to 55, capped at 50%.
 */
export function timeImpactFactor(minute: number): number {
  const steps = (from: number, to: number) => Math.ceil(Math.max(0, Math.min(minute, to) - from) * 2);
  return Math.min(0.5, steps(15, 30) * 0.00425 + steps(30, 45) * 0.003 + steps(45, 55) * 0.0145);
}

/** Index a match's events. `events` must be sorted by timestamp. */
export function buildLiveTimeline(events: readonly LiveEvent[], teamByParticipant: ReadonlyMap<number, number>): LiveTimeline {
  const levels = new Map<number, number>();
  const deaths: Death[] = [];
  const barons: TeamTake[] = [];
  const elders: TeamTake[] = [];
  const heraldKills: TeamTake[] = [];
  const eyeDestroys: TeamTake[] = [];
  const inhibitors: LiveTimeline["inhibitors"] = [];
  const souls: LiveTimeline["souls"] = [];
  const bountyStarts: LiveTimeline["bountyStarts"] = [];
  const bountyEnds: TeamTake[] = [];
  for (const event of events) {
    switch (event.type) {
      case "LEVEL_UP":
        if (event.participantId) levels.set(event.participantId, Math.max(levels.get(event.participantId) ?? 1, event.level ?? 1));
        break;
      case "CHAMPION_KILL": {
        const team = event.victimId ? teamByParticipant.get(event.victimId) : undefined;
        if (!event.victimId || (team !== BLUE_TEAM && team !== RED_TEAM)) break;
        const seconds = respawnSeconds(levels.get(event.victimId) ?? 1, event.timestamp / 60_000);
        deaths.push({ participantId: event.victimId, team, at: event.timestamp, until: event.timestamp + seconds * 1000 });
        break;
      }
      case "ELITE_MONSTER_KILL": {
        const team = event.killerTeamId === BLUE_TEAM || event.killerTeamId === RED_TEAM
          ? event.killerTeamId
          : event.killerId ? teamByParticipant.get(event.killerId) : undefined;
        if (team !== BLUE_TEAM && team !== RED_TEAM) break;
        const take = { team, at: event.timestamp };
        if (event.monsterType === "BARON_NASHOR") barons.push(take);
        else if (event.monsterType === "RIFTHERALD") heraldKills.push(take);
        else if (event.monsterSubType === "ELDER_DRAGON" || event.monsterType === "ELDER_DRAGON") elders.push(take);
        break;
      }
      case "ITEM_DESTROYED": {
        const team = event.participantId ? teamByParticipant.get(event.participantId) : undefined;
        if (event.itemId === HERALD_EYE_ITEM_ID && team) eyeDestroys.push({ team, at: event.timestamp });
        break;
      }
      case "BUILDING_KILL":
        if (event.buildingType === "INHIBITOR_BUILDING" && (event.teamId === BLUE_TEAM || event.teamId === RED_TEAM)) {
          inhibitors.push({ owner: event.teamId, lane: event.laneType ?? "UNKNOWN", at: event.timestamp });
        }
        break;
      case "DRAGON_SOUL_GIVEN":
        if ((event.teamId === BLUE_TEAM || event.teamId === RED_TEAM) && event.name) {
          souls.push({ team: event.teamId, at: event.timestamp, name: event.name });
        }
        break;
      case "OBJECTIVE_BOUNTY_PRESTART":
        if (event.teamId === BLUE_TEAM || event.teamId === RED_TEAM) {
          bountyStarts.push({ team: event.teamId, at: event.timestamp, start: event.actualStartTime ?? event.timestamp });
        }
        break;
      case "OBJECTIVE_BOUNTY_FINISH":
        if (event.teamId === BLUE_TEAM || event.teamId === RED_TEAM) bountyEnds.push({ team: event.teamId, at: event.timestamp });
        break;
      default:
        break;
    }
  }
  const heralds = heraldKills.map((kill) => {
    const destroy = eyeDestroys.find((row) => row.team === kill.team && row.at >= kill.at && row.at < kill.at + HERALD_EYE_MS + HERALD_EXPIRY_SLACK_MS);
    const expires = kill.at + HERALD_EYE_MS;
    const used = destroy !== undefined && destroy.at < expires - HERALD_EXPIRY_SLACK_MS;
    return { ...kill, eyeGoneAt: used ? destroy.at : Math.min(expires, destroy?.at ?? expires), summonedAt: used ? destroy.at : null };
  });
  return { teamByParticipant, deaths, barons, elders, heralds, inhibitors, souls, bountyStarts, bountyEnds };
}

/** Live state at `at` (ms) from events at or before `at` only. */
export function liveStateAt(timeline: LiveTimeline, at: number): LiveStateFeatures {
  const deaths = timeline.deaths.filter((death) => death.at <= at);
  const dead = (team: number) => deaths.filter((death) => death.team === team && at < death.until);
  const deadBlue = dead(BLUE_TEAM);
  const deadRed = dead(RED_TEAM);
  const remaining = (rows: Death[]) => rows.reduce((sum, death) => sum + (death.until - at) / 1000, 0);
  const baron = buffState(timeline, deaths, timeline.barons, BARON_BUFF_MS, at);
  const elder = buffState(timeline, deaths, timeline.elders, ELDER_BUFF_MS, at);
  const heralds = timeline.heralds.filter((herald) => herald.at <= at);
  const eye = (team: number) => heralds.some((herald) => herald.team === team && at < herald.eyeGoneAt) ? 1 : 0;
  const summoned = (team: number) => heralds.some((herald) => herald.team === team && herald.summonedAt !== null
    && herald.summonedAt <= at && at < herald.summonedAt + HERALD_SUMMON_WINDOW_MS) ? 1 : 0;
  const soul = (name: SoulName) => {
    const given = timeline.souls.find((row) => row.at <= at && row.name === name);
    return given ? (given.team === BLUE_TEAM ? 1 : -1) : 0;
  };
  return {
    deadBlue: deadBlue.length,
    deadRed: deadRed.length,
    respawnSecondsBlue: remaining(deadBlue),
    respawnSecondsRed: remaining(deadRed),
    baronBuffPlayersBlue: baron.players(BLUE_TEAM),
    baronBuffPlayersRed: baron.players(RED_TEAM),
    baronBuffSecondsBlue: baron.seconds(BLUE_TEAM),
    baronBuffSecondsRed: baron.seconds(RED_TEAM),
    elderBuffPlayersBlue: elder.players(BLUE_TEAM),
    elderBuffPlayersRed: elder.players(RED_TEAM),
    elderBuffSecondsBlue: elder.seconds(BLUE_TEAM),
    elderBuffSecondsRed: elder.seconds(RED_TEAM),
    heraldEyeBlue: eye(BLUE_TEAM),
    heraldEyeRed: eye(RED_TEAM),
    heraldSummonedBlue: summoned(BLUE_TEAM),
    heraldSummonedRed: summoned(RED_TEAM),
    inhibRespawnSecondsBlue: inhibitorSeconds(timeline, BLUE_TEAM, at),
    inhibRespawnSecondsRed: inhibitorSeconds(timeline, RED_TEAM, at),
    soulInfernal: soul("Infernal"),
    soulOcean: soul("Ocean"),
    soulMountain: soul("Mountain"),
    soulCloud: soul("Cloud"),
    soulHextech: soul("Hextech"),
    soulChemtech: soul("Chemtech"),
    objectiveBountyBlue: bountyActive(timeline, BLUE_TEAM, at),
    objectiveBountyRed: bountyActive(timeline, RED_TEAM, at),
  };
}

/**
 * A team buff goes to every member alive when the monster dies and ends early for a member who
 * dies. Players are the members still holding it; seconds run from the latest take.
 */
function buffState(timeline: LiveTimeline, deaths: Death[], takes: TeamTake[], durationMs: number, at: number) {
  const active = takes.filter((take) => take.at <= at && at < take.at + durationMs);
  const holders = (team: number) => {
    const take = active.filter((row) => row.team === team).at(-1);
    if (!take) return { take, count: 0 };
    let count = 0;
    for (const [participantId, member] of timeline.teamByParticipant) {
      if (member !== team) continue;
      const deadAtTake = deaths.some((death) => death.participantId === participantId && death.at <= take.at && take.at < death.until);
      const diedSince = deaths.some((death) => death.participantId === participantId && death.at > take.at);
      if (!deadAtTake && !diedSince) count += 1;
    }
    return { take, count };
  };
  return {
    players: (team: number) => holders(team).count,
    seconds: (team: number) => {
      const { take, count } = holders(team);
      return take && count > 0 ? (take.at + durationMs - at) / 1000 : 0;
    },
  };
}

function inhibitorSeconds(timeline: LiveTimeline, owner: number, at: number): number {
  const latest = new Map<string, number>();
  for (const kill of timeline.inhibitors) {
    if (kill.owner === owner && kill.at <= at) latest.set(kill.lane, Math.max(latest.get(kill.lane) ?? -Infinity, kill.at));
  }
  let seconds = 0;
  for (const killedAt of latest.values()) seconds += Math.max(0, killedAt + INHIBITOR_RESPAWN_MS - at) / 1000;
  return seconds;
}

function bountyActive(timeline: LiveTimeline, team: number, at: number): number {
  for (const start of timeline.bountyStarts) {
    if (start.team !== team || start.start > at) continue;
    const ended = timeline.bountyEnds.some((end) => end.team === team && end.at >= start.at && end.at <= at);
    if (!ended) return 1;
  }
  return 0;
}
