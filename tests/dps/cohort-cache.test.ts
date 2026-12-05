import { describe, expect, test } from "vitest";
import { cohortRequestKey, type CohortRequestKeyInput } from "../../src/domains/dps/cohort-cache.ts";

const cohort = (): CohortRequestKeyInput => ({
  targetMode: "realistic",
  region: "EUW1",
  rank: "ALL",
  phase: "yunara-level",
  role: "ALL",
  targetChampion: "",
  level: 13,
  manual: { health: 2200, armor: 100, magicResist: 60, bonusHealth: 500, level: 13 },
});

describe("optimizer cohort request reuse", () => {
  test("target filters change the cohort identity", () => {
    const base = cohort();
    for (const change of [{ level: 16 }, { role: "TOP" }, { targetChampion: "Ornn" }]) {
      expect(cohortRequestKey({ ...base, ...change })).not.toBe(cohortRequestKey(base));
    }
  });

  test("manual target values are part of the cohort identity", () => {
    const base = { ...cohort(), targetMode: "manual" as const };
    expect(cohortRequestKey(base)).not.toBe(
      cohortRequestKey({
        ...base,
        manual: { ...base.manual, armor: 200 },
      }),
    );
  });
});
