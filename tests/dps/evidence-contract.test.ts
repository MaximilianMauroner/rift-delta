import { describe, expect, test } from "vitest";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  createAwaitingEvidenceState,
  DEFAULT_NON_CAUSAL_DISCLAIMER,
  parseBuildEvidenceArtifact,
  REQUIRED_FALSIFICATION_GATES,
  resolveConfidenceTier,
  type BuildEvidenceArtifact,
} from "../../src/domains/dps/evidence-contract.ts";

function validArtifact(): BuildEvidenceArtifact {
  return {
    schemaVersion: BUILD_EVIDENCE_SCHEMA_VERSION,
    status: "published",
    fork: {
      forkId: "yunara-bot-ie-vs-ldr",
      championId: 804,
      role: "BOTTOM",
      slot: 3,
      defaultCoreItemId: 3031,
      defaultCoreName: "Infinity Edge",
      candidateItemId: 3036,
      candidateName: "Lord Dominik's Regards",
      frozenFromPatch: "26.18",
    },
    estimate: {
      deltaWinProb: 0.024,
      ci95: [0.006, 0.042],
      se: 0.009,
      uncertaintyAvailable: true,
      rawDiff: 0.031,
    },
    methodBadge: "overlap-weighted-ato",
    hindsight: false,
    targetPopulation: {
      description: "Yunara BOTTOM second-item forks on patch 26.18.",
      dominantContext: "even-gold mid game, dragon live",
      nRaw: 1800,
      nEligible: 640,
      nEffTreated: 210.4,
      nEffControl: 198.1,
      maxAbsWeightedSmd: 0.08,
      balancePassed: true,
      exclusionCounts: { "pre-fork death": 120, "unequal gold": 80 },
    },
    falsification: REQUIRED_FALSIFICATION_GATES.map((name) => ({
      name,
      status: "passed" as const,
      detail: `${name} passed`,
    })),
    trustFlags: [
      {
        code: "overlap-thin-tail",
        severity: "warning",
        message: "Overlap is thin in the losing-gold tail.",
        metricValue: 0.12,
        threshold: 0.1,
      },
    ],
    nonCausalDisclaimer: DEFAULT_NON_CAUSAL_DISCLAIMER,
    survivalScaling: {
      survivalContextualized: true,
      parityGoldBand: 500,
      points: [
        {
          minute: 15,
          parityWinProb: 0.53,
          ci95: [0.49, 0.57],
          gamesReachingMinute: 400,
          gamesInParityBand: 180,
          empiricalEndHazard: 0.04,
        },
      ],
    },
    provenance: {
      patch: "26.18",
      samplingRegime: "retained-match-v5",
      modelConfigHash: "cfg-ato-1",
      extractorVersion: "ledger-2",
      datasetSchemaVersion: "observations-v1",
      evaluatedAt: "2026-12-05T00:00:00Z",
    },
    patchShockReceipt: null,
  };
}

function parseMutated(mutate: (value: BuildEvidenceArtifact) => void) {
  const value = validArtifact();
  mutate(value);
  return parseBuildEvidenceArtifact(value);
}

describe("parseBuildEvidenceArtifact", () => {
  test("parses a published overlap-weighted ATO artifact", () => {
    const artifact = validArtifact();
    expect(parseBuildEvidenceArtifact(artifact)).toEqual(artifact);
    expect(parseBuildEvidenceArtifact(JSON.parse(JSON.stringify(artifact)))).toEqual(artifact);
  });

  test("rejects non-finite numbers including NaN and Infinity", () => {
    expect(() => parseMutated((value) => { value.estimate.deltaWinProb = Number.NaN; })).toThrow(
      /non-finite number at estimate\.deltaWinProb/,
    );
    expect(() => parseMutated((value) => { value.estimate.se = Number.POSITIVE_INFINITY; })).toThrow(
      /non-finite number at estimate\.se/,
    );
    expect(() =>
      parseMutated((value) => {
        value.survivalScaling!.points[0]!.empiricalEndHazard = Number.NEGATIVE_INFINITY;
      }),
    ).toThrow(/non-finite number/);
  });

  test("rejects inverted confidence intervals", () => {
    expect(() => parseMutated((value) => { value.estimate.ci95 = [0.04, 0.01]; })).toThrow(
      /inverted ci95 at estimate\.ci95/,
    );
  });

  test("rejects negative sample counts", () => {
    expect(() => parseMutated((value) => { value.targetPopulation.nRaw = -1; })).toThrow(
      /negative sample count at targetPopulation\.nRaw/,
    );
    expect(() =>
      parseMutated((value) => {
        value.survivalScaling!.points[0]!.gamesReachingMinute = -4;
      }),
    ).toThrow(/negative sample count/);
  });

  test("rejects missing provenance strings", () => {
    expect(() => parseMutated((value) => { value.provenance.patch = ""; })).toThrow(
      /missing provenance string at provenance\.patch/,
    );
    expect(() => parseMutated((value) => { value.provenance.modelConfigHash = "   "; })).toThrow(
      /missing provenance string at provenance\.modelConfigHash/,
    );
    const raw = validArtifact() as unknown as Record<string, unknown>;
    raw.provenance = { ...validArtifact().provenance, samplingRegime: undefined };
    expect(() => parseBuildEvidenceArtifact(raw)).toThrow(/missing provenance string at provenance\.samplingRegime/);
  });

  test("rejects patch-shock-validated without a validated receipt", () => {
    expect(() =>
      parseMutated((value) => {
        value.methodBadge = "patch-shock-validated";
        value.patchShockReceipt = null;
      }),
    ).toThrow(/patch-shock-validated requires a validated patchShockReceipt/);
    expect(() =>
      parseMutated((value) => {
        value.methodBadge = "patch-shock-validated";
        value.patchShockReceipt = { validated: false, sourcePatches: ["26.17"] };
      }),
    ).toThrow(/patch-shock-validated requires a validated patchShockReceipt/);
  });

  test("accepts patch-shock-validated when the receipt is validated", () => {
    const parsed = parseMutated((value) => {
      value.methodBadge = "patch-shock-validated";
      value.patchShockReceipt = { validated: true, sourcePatches: ["26.17", "26.18"] };
    });
    expect(parsed.methodBadge).toBe("patch-shock-validated");
    expect(parsed.patchShockReceipt).toEqual({ validated: true, sourcePatches: ["26.17", "26.18"] });
  });

  test("classifies tiered confidence metadata without an all-or-nothing 6-gate throw deadlock", () => {
    const full = parseBuildEvidenceArtifact(validArtifact());
    expect(resolveConfidenceTier(full)).toBe("strong");

    const partialLean = parseMutated((value) => {
      value.targetPopulation.nEffTreated = 70;
      value.targetPopulation.nEffControl = 65;
      value.falsification = [
        { name: "futureTruncation", status: "passed", detail: "passed" },
        { name: "nextMatchNco", status: "unavailable", detail: "insufficient paired next-match observations" },
      ];
    });
    expect(partialLean.status).toBe("published");
    expect(resolveConfidenceTier(partialLean)).toBe("lean");

    const emptyFalsification = parseMutated((value) => {
      value.falsification = [];
    });
    expect(resolveConfidenceTier(emptyFalsification)).toBe("descriptive");

    const transferred = parseMutated((value) => {
      value.confidenceTier = "transferred";
      value.transferAnalogs = ["Jinx", "Caitlyn", "Ashe"];
      value.falsification = [];
    });
    expect(transferred.confidenceTier).toBe("transferred");
    expect(transferred.transferAnalogs).toEqual(["Jinx", "Caitlyn", "Ashe"]);
    expect(resolveConfidenceTier(transferred)).toBe("transferred");

    expect(() =>
      parseMutated((value) => {
        value.confidenceTier = "strong";
        value.falsification = [];
      }),
    ).toThrow(/strong confidenceTier requires at least one passed falsification gate/);
  });

  test("rejects published artifacts when the target population fails balance", () => {
    expect(() => parseMutated((value) => { value.targetPopulation.balancePassed = false; })).toThrow(
      /balance/,
    );
  });

  test.each([
    { uncertaintyAvailable: false },
    { ci95: null },
    { deltaWinProb: null },
  ])("rejects a published artifact with %j", (override) => {
    expect(() => parseMutated((value) => { Object.assign(value.estimate, override); })).toThrow(
      /Invalid build evidence artifact/,
    );
  });

  test("rejects empty gold-parity cells that emit a finite 0% win probability", () => {
    expect(() =>
      parseMutated((value) => {
        value.survivalScaling!.points.push({
          minute: 20,
          parityWinProb: 0,
          ci95: [0, 0],
          gamesReachingMinute: 1,
          gamesInParityBand: 0,
          empiricalEndHazard: 0,
        });
      }),
    ).toThrow(/empty parity cells must emit null win probability and ci95/);
  });

  test("parses empty gold-parity cells when win probability and ci95 are null", () => {
    const parsed = parseMutated((value) => {
      value.survivalScaling!.points.push({
        minute: 20,
        parityWinProb: null,
        ci95: null,
        gamesReachingMinute: 1,
        gamesInParityBand: 0,
        empiricalEndHazard: 0,
      });
    });
    const empty = parsed.survivalScaling!.points.find((point) => point.minute === 20);
    expect(empty?.gamesInParityBand).toBe(0);
    expect(empty?.parityWinProb).toBeNull();
    expect(empty?.ci95).toBeNull();
  });

  test("rejects published artifacts that carry blocker flags or failed gates", () => {
    expect(() =>
      parseMutated((value) => {
        value.trustFlags.push({
          code: "positivity-fail",
          severity: "blocker",
          message: "Effective overlap collapsed.",
        });
      }),
    ).toThrow(/published artifacts cannot carry blocker trust flags/);
    expect(() =>
      parseMutated((value) => {
        value.falsification[0]!.status = "failed";
        value.falsification[0]!.detail = "effect vanished under permutation";
      }),
    ).toThrow(/published artifacts cannot carry failed falsification gates/);
  });

  test("allows blocker flags and failed gates on non-published statuses", () => {
    const insufficient = parseMutated((value) => {
      value.status = "insufficient-evidence";
      value.trustFlags.push({
        code: "positivity-fail",
        severity: "blocker",
        message: "Effective overlap collapsed.",
      });
    });
    expect(insufficient.status).toBe("insufficient-evidence");
    const failed = parseMutated((value) => {
      value.status = "failed-falsification";
      value.estimate.uncertaintyAvailable = false;
      value.estimate.ci95 = null;
      value.estimate.se = null;
      value.falsification[0]!.status = "failed";
      value.falsification[0]!.detail = "effect vanished under permutation";
    });
    expect(failed.status).toBe("failed-falsification");
  });
});

describe("createAwaitingEvidenceState", () => {
  test("returns a non-numeric awaiting-data state for a named pair", () => {
    const state = createAwaitingEvidenceState({
      patch: "26.18",
      candidateName: "Lord Dominik's Regards",
      baselineName: "Infinity Edge",
      reason: "awaiting-data",
    });
    expect(state).toEqual({
      kind: "awaiting",
      reason: "awaiting-data",
      patch: "26.18",
      candidateName: "Lord Dominik's Regards",
      baselineName: "Infinity Edge",
      headline: "Awaiting retained match data & offline training",
      summary:
        "No published statistical outcome artifact exists yet for Lord Dominik's Regards versus Infinity Edge on patch 26.18.",
    });
    expect(JSON.stringify(state)).not.toMatch(/deltaWinProb|winProb|grade|0\.0%/);
  });

  test("distinguishes awaiting-training from missing retained data", () => {
    const state = createAwaitingEvidenceState({
      patch: "26.18",
      candidateName: "Lord Dominik's Regards",
      baselineName: "Infinity Edge",
      reason: "awaiting-training",
    });
    expect(state.reason).toBe("awaiting-training");
    expect(state.summary).toContain("has not been trained into a published statistical outcome artifact");
    expect(state.headline).toBe("Awaiting retained match data & offline training");
  });
});
