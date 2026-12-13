import { describe, expect, test } from "vitest";
import type { OfflineArchiveRecord } from "../../tools/analytics/extract-dataset.ts";
import {
  classifyObjectiveEvent,
  classifyWardType,
  DEFAULT_WARD_WINDOW_MS,
  extractMinuteStateFrames,
  extractRichMatchState,
  swapTeamPerspective,
  type MatchV5,
  type TimelineV5,
} from "../../tools/analytics/state-features.ts";
import { MINUTE_STATE_FEATURE_NAMES, vectorizeMinuteStateFrame } from "../../tools/analytics/train-state-model.ts";
import {
  buildMatchRecord,
  RICH_PLAYER_FIELDS,
  WARD_WINDOW_MS,
} from "../../tools/soloq/nn/export-matches.ts";

const ROLES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] as const;

function buildRichFixture(): { match: MatchV5; timeline: TimelineV5; archive: OfflineArchiveRecord } {
  const participants = Array.from({ length: 10 }, (_, idx) => {
    const id = idx + 1;
    const blue = idx < 5;
    return {
      participantId: id,
      puuid: `puuid-${id}`,
      teamId: blue ? 100 : 200,
      championId: 100 + idx,
      teamPosition: ROLES[idx % 5],
      summoner1Id: 4,
      summoner2Id: blue ? 14 : 12,
      perks: {
        statPerks: { offense: 5008, flex: 5008, defense: 5001 },
        styles: [
          {
            description: "primaryStyle",
            style: 8000,
            selections: [
              { perk: 8005 + idx },
              { perk: 9111 },
              { perk: 9104 },
              { perk: 8014 },
            ],
          },
          {
            description: "subStyle",
            style: 8200,
            selections: [{ perk: 8226 }, { perk: 8236 }],
          },
        ],
      },
      win: blue,
      gameEndedInEarlySurrender: false,
    };
  });

  const match: MatchV5 = {
    metadata: { matchId: "EUW1_9001" },
    info: {
      queueId: 420,
      mapId: 11,
      gameDuration: 335,
      gameEndedInEarlySurrender: false,
      participants,
      teams: [
        {
          teamId: 100,
          win: true,
          earlySurrender: false,
          bans: [11, 12, 13, 14, 15].map((championId, i) => ({ championId, pickTurn: i + 1 })),
        },
        {
          teamId: 200,
          win: false,
          earlySurrender: false,
          bans: [21, 22, 23, 24, 25].map((championId, i) => ({ championId, pickTurn: i + 6 })),
        },
      ],
    },
  };

  const makeParticipantFrames = (timestamp: number) =>
    Object.fromEntries(
      Array.from({ length: 10 }, (_, idx) => {
        const id = idx + 1;
        const blue = idx < 5;
        return [
          String(id),
          {
            participantId: id,
            level: 6 + Math.floor(timestamp / 60_000),
            xp: 2000 + timestamp / 100,
            totalGold: 1500 + timestamp / 40 + (blue ? 200 : 0),
            currentGold: 250,
            minionsKilled: 30,
            jungleMinionsKilled: idx % 5 === 1 ? 20 : 0,
            timeEnemySpentControlled: 100,
            position: { x: blue ? 3000 : 11000, y: blue ? 3000 : 11000 },
            damageStats: {
              totalDamageDoneToChampions: blue ? 4500 : 3000,
              physicalDamageDoneToChampions: blue ? 2500 : 1500,
              magicDamageDoneToChampions: blue ? 1500 : 1200,
              trueDamageDoneToChampions: blue ? 500 : 300,
              totalDamageTaken: 3500,
            },
            championStats: {
              health: 1100,
              healthMax: 1200,
              attackDamage: blue ? 110 : 95,
              abilityPower: blue ? 60 : 40,
              armor: 60,
              magicResist: 42,
              abilityHaste: 15,
              attackSpeed: blue ? 145 : 120,
              crit: blue ? 25 : 0,
              armorPen: blue ? 18 : 0,
              armorPenPercent: blue ? 30 : 0,
              magicPen: blue ? 15 : 0,
              magicPenPercent: blue ? 40 : 0,
              lifesteal: blue ? 12 : 0,
              omnivamp: blue ? 8 : 0,
              movementSpeed: blue ? 395 : 375,
              power: blue ? 700 : 500,
              powerMax: blue ? 900 : 750,
            },
          },
        ];
      }),
    );

  const events = [
    { type: "WARD_PLACED", timestamp: 110_000, creatorId: 5, wardType: "CONTROL_WARD" },
    { type: "WARD_PLACED", timestamp: 115_000, creatorId: 10, wardType: "SIGHT_WARD" },
    { type: "WARD_PLACED", timestamp: 170_000, creatorId: 4, wardType: "BLUE_TRINKET" },
    { type: "WARD_KILL", timestamp: 175_000, killerId: 5, wardType: "SIGHT_WARD" },
    {
      type: "ELITE_MONSTER_KILL",
      timestamp: 160_000,
      killerId: 2,
      killerTeamId: 100,
      monsterType: "ATAKHAN",
    },
    {
      type: "BUILDING_KILL",
      timestamp: 165_000,
      teamId: 200,
      killerId: 1,
      buildingType: "TOWER_BUILDING",
      towerType: "OUTER_TURRET",
      laneType: "TOP_LANE",
    },
    {
      type: "BUILDING_KILL",
      timestamp: 325_000,
      teamId: 200,
      killerId: 3,
      buildingType: "INHIBITOR_BUILDING",
      laneType: "MID_LANE",
    },
    { type: "GAME_END", timestamp: 335_000, winningTeam: 100 },
  ];

  const timestamps = [0, 60_000, 120_000, 180_000, 240_000, 300_000, 335_000];
  const timeline: TimelineV5 = {
    metadata: { matchId: "EUW1_9001" },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp, index) => ({
        timestamp,
        participantFrames: makeParticipantFrames(timestamp),
        events: events.filter(
          (event) => event.timestamp <= timestamp && event.timestamp > (timestamps[index - 1] ?? -1),
        ),
      })),
    },
  };

  const archive = {
    match: {
      ...match,
      info: {
        ...match.info,
        gameCreation: Date.UTC(2026, 10, 30, 12),
        gameVersion: "16.23.1.1",
        platformId: "EUW1",
      },
    },
    timeline,
  } as unknown as OfflineArchiveRecord;

  return { match, timeline, archive };
}

describe("rich state-features & export-matches mechanics", () => {
  test("unifies ward rolling window at 60s and distinguishes ward types", () => {
    expect(DEFAULT_WARD_WINDOW_MS).toBe(60_000);
    expect(WARD_WINDOW_MS).toBe(DEFAULT_WARD_WINDOW_MS);
    expect(classifyWardType("CONTROL_WARD")).toBe("control");
    expect(classifyWardType("SIGHT_WARD")).toBe("stealth");
    expect(classifyWardType("YELLOW_TRINKET")).toBe("yellow_trinket");
    expect(classifyWardType("BLUE_TRINKET")).toBe("blue_trinket");

    const { match, timeline } = buildRichFixture();
    const frames = extractMinuteStateFrames(match, timeline);
    expect(frames.map((frame) => frame.minute)).toEqual([2, 3, 4, 5]);
    // At minute 2 (120s): blue control ward at 110s, red sight ward at 115s.
    expect(frames[0]!.rich?.wards.blue.controlPlaced).toBe(1);
    expect(frames[0]!.rich?.wards.red.stealthPlaced).toBe(1);
    // At minute 3 (180s): 110s/115s wards fell outside the unified 60s window!
    expect(frames[1]!.rich?.wards.blue.controlPlaced).toBe(0);
    expect(frames[1]!.rich?.wards.red.stealthPlaced).toBe(0);
    expect(frames[1]!.rich?.wards.blue.blueTrinketPlaced).toBe(1);
    expect(frames[1]!.rich?.wards.blue.stealthKilled).toBe(1);
  });

  test("classifies ATAKHAN objectives and preserves per-lane structures + final partial-minute snapshot", () => {
    const teams = new Map<number, number>([[2, 100], [7, 200]]);
    expect(
      classifyObjectiveEvent(
        { type: "ELITE_MONSTER_KILL", timestamp: 160_000, killerId: 2, monsterType: "ATAKHAN" },
        teams,
      ),
    ).toEqual({ timestampMs: 160_000, kind: "atakhan", team: 100 });

    const { match, timeline } = buildRichFixture();
    const richMatch = extractRichMatchState(match, timeline);

    // Draft: all 10 bans, both spells, 6 runes + 3 stat shards.
    expect(richMatch.draft.bans.blue).toEqual([11, 12, 13, 14, 15]);
    expect(richMatch.draft.bans.red).toEqual([21, 22, 23, 24, 25]);
    expect(richMatch.draft.participants[0]!.spells).toEqual([4, 14]);
    expect(richMatch.draft.participants[0]!.runes).toEqual({
      primaryStyle: 8000,
      subStyle: 8200,
      primaryRunes: [8005, 9111, 9104, 8014],
      secondaryRunes: [8226, 8236],
      statShards: [5008, 5008, 5001],
    });

    // Minute 3 frame has Atakhan and TOP outer turret down, MID inhib still up.
    const m3 = richMatch.frames[1]!;
    expect(m3.rich?.atakhanBlue).toBe(1);
    expect(m3.rich?.atakhanDiff).toBe(1);
    expect(m3.rich?.laneStructures.blue.top.outerTurretDown).toBe(1);
    expect(m3.rich?.laneStructures.blue.mid.outerTurretDown).toBe(0);
    expect(m3.rich?.laneStructures.blue.mid.inhibitorDown).toBe(0);
    // Rich damage split & combat stats.
    expect(m3.rich?.combat.physicalDamageToChampsDiff).toBe(5000);
    expect(m3.rich?.combat.magicDamageToChampsDiff).toBe(1500);
    expect(m3.rich?.combat.trueDamageToChampsDiff).toBe(1000);
    expect(m3.rich?.combat.attackSpeedDiff).toBe(125);
    expect(m3.rich?.combat.critDiff).toBe(125);
    expect(m3.rich?.combat.armorPenDiff).toBe(90);
    expect(m3.rich?.combat.armorPenPercentDiff).toBe(150);
    expect(m3.rich?.combat.magicPenDiff).toBe(75);
    expect(m3.rich?.combat.magicPenPercentDiff).toBe(200);
    expect(m3.rich?.combat.lifestealDiff).toBe(60);
    expect(m3.rich?.combat.omnivampDiff).toBe(40);
    expect(m3.rich?.combat.movementSpeedDiff).toBe(100);
    expect(m3.rich?.combat.powerDiff).toBe(1000);
    expect(m3.rich?.combat.powerMaxDiff).toBe(750);

    // Final partial-minute snapshot at 335s captures the MID inhibitor taken at 325s!
    expect(richMatch.finalSnapshot).not.toBeNull();
    expect(richMatch.finalSnapshot!.rich?.isFinalSnapshot).toBe(true);
    expect(richMatch.finalSnapshot!.rich?.timestampMs).toBe(335_000);
    expect(richMatch.finalSnapshot!.rich?.laneStructures.blue.mid.inhibitorDown).toBe(1);
    expect(richMatch.finalSnapshot!.rich?.laneStructures.blue.mid.inhibitorRespawnMs).toBe(290_000);

    // Exact swap involution + v5 column count compatibility.
    const swapped = swapTeamPerspective(m3);
    expect(swapped.rich?.atakhanDiff).toBe(-1);
    expect(swapped.rich?.laneStructures.red.top.outerTurretDown).toBe(1);
    expect(swapTeamPerspective(swapped)).toEqual(m3);
    expect(vectorizeMinuteStateFrame(m3)).toHaveLength(MINUTE_STATE_FEATURE_NAMES.length);
  });

  test("export-matches emits additive richDraft and richFrames while preserving v5 record layout", () => {
    const { archive } = buildRichFixture();
    const record = buildMatchRecord(archive, { platform: "EUW1", patch: "16.23" }, new Map());
    expect("skipped" in record).toBe(false);
    if ("skipped" in record) return;
    expect(record.frames.v5[0]).toHaveLength(MINUTE_STATE_FEATURE_NAMES.length);
    expect(record.richDraft?.bans.blue).toEqual([11, 12, 13, 14, 15]);
    expect(record.richDraft?.bans.red).toEqual([21, 22, 23, 24, 25]);
    expect(record.richDraft?.slots[0]?.runes.primaryRunes).toEqual([8005, 9111, 9104, 8014]);
    expect(record.richDraft?.slots[0]?.runes.statShards).toEqual([5008, 5008, 5001]);
    expect(record.richFrames?.playerFields).toEqual(RICH_PLAYER_FIELDS);
    expect(record.richFrames?.players[1]?.[0]?.[RICH_PLAYER_FIELDS.indexOf("trueDamageToChamps")]).toBe(500);
    expect(record.richFrames?.atakhan[1]).toEqual([1, 0]);
    expect(record.richFrames?.finalSnapshot?.timestampMs).toBe(335_000);
    expect(record.richFrames?.finalSnapshot?.laneStructures.blue.mid.inhibitorDown).toBe(1);
  });
});
