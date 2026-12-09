import { describe, expect, test } from "vitest";
import {
  buildLiveTimeline,
  LIVE_STATE_FIELDS,
  liveStateAt,
  respawnSeconds,
  timeImpactFactor,
  type LiveEvent,
} from "../../tools/analytics/live-state.ts";
import { swapTeamPerspective, type MinuteStateFrame } from "../../tools/analytics/state-features.ts";
import { MINUTE_STATE_FEATURE_NAMES } from "../../tools/analytics/train-state-model.ts";

const TEAMS = new Map([1, 2, 3, 4, 5].map((id) => [id, 100] as [number, number]).concat([6, 7, 8, 9, 10].map((id) => [id, 200] as [number, number])));
const MIN = 60_000;

function timeline(events: LiveEvent[]) {
  return buildLiveTimeline([...events].sort((left, right) => left.timestamp - right.timestamp), TEAMS);
}

function kill(victimId: number, timestamp: number): LiveEvent {
  return { type: "CHAMPION_KILL", victimId, killerId: victimId <= 5 ? 6 : 1, timestamp };
}

describe("respawn timer", () => {
  test("uses the base wait by level before minute 15", () => {
    expect(respawnSeconds(1, 3)).toBe(10);
    expect(respawnSeconds(6, 10)).toBe(16);
    expect(respawnSeconds(9, 14.9)).toBe(28);
    expect(respawnSeconds(18, 14)).toBe(52.5);
  });

  test("grows with the time-impact factor in 30-second steps and caps at 50%", () => {
    expect(timeImpactFactor(15)).toBe(0);
    expect(timeImpactFactor(15.2)).toBeCloseTo(0.00425, 12);
    expect(timeImpactFactor(30)).toBeCloseTo(0.1275, 12);
    expect(timeImpactFactor(45)).toBeCloseTo(0.2175, 12);
    expect(timeImpactFactor(70)).toBe(0.5);
    expect(respawnSeconds(18, 40)).toBeCloseTo(52.5 * (1 + 0.1275 + 20 * 0.003), 9);
  });
});

describe("live state", () => {
  test("counts a player dead until the respawn timer runs out", () => {
    const live = timeline([{ type: "LEVEL_UP", participantId: 2, level: 6, timestamp: 5 * MIN }, kill(2, 10 * MIN)]);
    expect(liveStateAt(live, 10 * MIN + 15_000)).toMatchObject({ deadBlue: 1, respawnSecondsBlue: 1, deadRed: 0 });
    expect(liveStateAt(live, 10 * MIN + 16_000)).toMatchObject({ deadBlue: 0, respawnSecondsBlue: 0 });
    expect(liveStateAt(live, 10 * MIN - 1)).toMatchObject({ deadBlue: 0 });
  });

  test("gives Baron to every living member and takes it from a member who dies", () => {
    const live = timeline([
      kill(3, 24 * MIN + 50_000),
      { type: "ELITE_MONSTER_KILL", monsterType: "BARON_NASHOR", killerTeamId: 100, killerId: 1, timestamp: 25 * MIN },
      kill(4, 26 * MIN),
    ]);
    expect(liveStateAt(live, 25 * MIN + 30_000)).toMatchObject({ baronBuffPlayersBlue: 4, baronBuffSecondsBlue: 150, baronBuffPlayersRed: 0 });
    expect(liveStateAt(live, 26 * MIN + 30_000)).toMatchObject({ baronBuffPlayersBlue: 3, baronBuffSecondsBlue: 90 });
    expect(liveStateAt(live, 28 * MIN)).toMatchObject({ baronBuffPlayersBlue: 0, baronBuffSecondsBlue: 0 });
  });

  test("runs Elder for 150 seconds for the taking team", () => {
    const live = timeline([{ type: "ELITE_MONSTER_KILL", monsterType: "DRAGON", monsterSubType: "ELDER_DRAGON", killerTeamId: 200, timestamp: 35 * MIN }]);
    expect(liveStateAt(live, 36 * MIN)).toMatchObject({ elderBuffPlayersRed: 5, elderBuffSecondsRed: 90, elderBuffPlayersBlue: 0 });
    expect(liveStateAt(live, 37 * MIN + 30_000)).toMatchObject({ elderBuffPlayersRed: 0, elderBuffSecondsRed: 0 });
  });

  test("tells a used Herald eye from one that ran out", () => {
    const used = timeline([
      { type: "ELITE_MONSTER_KILL", monsterType: "RIFTHERALD", killerTeamId: 100, timestamp: 15 * MIN },
      { type: "ITEM_DESTROYED", itemId: 3513, participantId: 2, timestamp: 16 * MIN },
    ]);
    expect(liveStateAt(used, 15 * MIN + 30_000)).toMatchObject({ heraldEyeBlue: 1, heraldSummonedBlue: 0 });
    expect(liveStateAt(used, 16 * MIN + 30_000)).toMatchObject({ heraldEyeBlue: 0, heraldSummonedBlue: 1 });
    expect(liveStateAt(used, 17 * MIN + 30_000)).toMatchObject({ heraldEyeBlue: 0, heraldSummonedBlue: 0 });
    const expired = timeline([
      { type: "ELITE_MONSTER_KILL", monsterType: "RIFTHERALD", killerTeamId: 200, timestamp: 15 * MIN },
      { type: "ITEM_DESTROYED", itemId: 3513, participantId: 7, timestamp: 20 * MIN + 1_000 },
    ]);
    expect(liveStateAt(expired, 19 * MIN)).toMatchObject({ heraldEyeRed: 1 });
    expect(liveStateAt(expired, 20 * MIN + 2_000)).toMatchObject({ heraldEyeRed: 0, heraldSummonedRed: 0 });
  });

  test("adds the respawn seconds of each down inhibitor and signs the soul by team", () => {
    const live = timeline([
      { type: "BUILDING_KILL", buildingType: "INHIBITOR_BUILDING", teamId: 200, laneType: "MID_LANE", timestamp: 30 * MIN },
      { type: "BUILDING_KILL", buildingType: "INHIBITOR_BUILDING", teamId: 200, laneType: "TOP_LANE", timestamp: 31 * MIN },
      { type: "DRAGON_SOUL_GIVEN", name: "Hextech", teamId: 200, timestamp: 29 * MIN },
    ]);
    expect(liveStateAt(live, 32 * MIN)).toMatchObject({ inhibRespawnSecondsRed: 180 + 240, inhibRespawnSecondsBlue: 0, soulHextech: -1, soulOcean: 0 });
    expect(liveStateAt(live, 28 * MIN)).toMatchObject({ soulHextech: 0 });
  });

  test("keeps an objective bounty from its start until it finishes", () => {
    const live = timeline([
      { type: "OBJECTIVE_BOUNTY_PRESTART", teamId: 100, actualStartTime: 15 * MIN, timestamp: 14 * MIN + 45_000 },
      { type: "OBJECTIVE_BOUNTY_FINISH", teamId: 100, timestamp: 18 * MIN },
    ]);
    expect(liveStateAt(live, 14 * MIN + 50_000).objectiveBountyBlue).toBe(0);
    expect(liveStateAt(live, 16 * MIN).objectiveBountyBlue).toBe(1);
    expect(liveStateAt(live, 18 * MIN).objectiveBountyBlue).toBe(0);
  });

  test("reads only events at or before the timestamp", () => {
    const events = [kill(7, 20 * MIN), { type: "ELITE_MONSTER_KILL", monsterType: "BARON_NASHOR", killerTeamId: 200, timestamp: 21 * MIN }];
    const full = liveStateAt(timeline(events), 20 * MIN + 30_000);
    const cut = liveStateAt(timeline(events.filter((event) => event.timestamp <= 20 * MIN + 30_000)), 20 * MIN + 30_000);
    expect(full).toEqual(cut);
  });
});

describe("feature layout", () => {
  test("every live-state field is a model feature and the team swap is an involution", () => {
    for (const field of LIVE_STATE_FIELDS) expect(MINUTE_STATE_FEATURE_NAMES).toContain(field);
    const frame = {
      ...Object.fromEntries(LIVE_STATE_FIELDS.map((field, index) => [field, index + 1])),
      soulCloud: -1,
      perPlayer: Array.from({ length: 90 }, (_, index) => (index % 9 >= 7 ? 1000 + index : index)),
      perTeam: Array.from({ length: 10 }, (_, index) => index),
    } as unknown as MinuteStateFrame;
    const swapped = swapTeamPerspective({ ...emptyFrame(), ...frame });
    expect(swapped.deadBlue).toBe(frame.deadRed);
    expect(swapped.soulCloud).toBe(1);
    expect(swapped.perTeam.slice(0, 2)).toEqual([1, 0]);
    expect(swapped.perPlayer.slice(0, 7)).toEqual(frame.perPlayer.slice(45, 52));
    expect(swapTeamPerspective(swapped)).toEqual({ ...emptyFrame(), ...frame });
  });
});

function emptyFrame(): MinuteStateFrame {
  const zeroRole = { totalGold: 0, itemizedGold: 0, currentGold: 0, xp: 0, level: 0, cs: 0, ultSpike6: 0, ultSpike11: 0, ultSpike16: 0, kills: 0, deaths: 0, assists: 0 };
  const numeric = Object.fromEntries(MINUTE_STATE_FEATURE_NAMES.filter((name) => !name.startsWith("roles.")).map((name) => [name, 0]));
  return {
    ...numeric,
    matchId: "M",
    side: 1,
    y: 1,
    soulOwner: 0,
    roles: { TOP: zeroRole, JUNGLE: zeroRole, MIDDLE: zeroRole, BOTTOM: zeroRole, UTILITY: zeroRole },
    perPlayer: [],
    perTeam: [],
  } as unknown as MinuteStateFrame;
}
