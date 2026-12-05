import { expect, test, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("../../../src/components/ui/panel.tsx", () => ({
  Panel: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("section", props, children),
}));

import { EpistemicEvidencePanel } from "../../../src/components/dps/epistemic-evidence.tsx";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  createAwaitingEvidenceState,
  DEFAULT_NON_CAUSAL_DISCLAIMER,
  parseBuildEvidenceArtifact,
  REQUIRED_FALSIFICATION_GATES,
  type BuildEvidenceArtifact,
} from "../../../src/domains/dps/evidence-contract.ts";

function publishedArtifact(overrides: Partial<BuildEvidenceArtifact> = {}): BuildEvidenceArtifact {
  return parseBuildEvidenceArtifact({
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
    ...overrides,
  });
}

function markup(artifact: BuildEvidenceArtifact | null, awaiting = createAwaitingEvidenceState({
  patch: "26.18",
  candidateName: "Lord Dominik's Regards",
  baselineName: "Infinity Edge",
  reason: "awaiting-data",
})) {
  return renderToStaticMarkup(
    createElement(EpistemicEvidencePanel, { artifact, awaiting }),
  );
}

test("awaiting-data state separates simulated DPS from match win rate", () => {
  const html = markup(null);
  expect(html).toContain("Awaiting retained match data &amp; offline training");
  expect(html).toContain("No published statistical outcome artifact exists yet");
  expect(html).toContain("live Mechanistic Simulation above");
  expect(html).toContain("State-Adjusted Outcome Evidence");
  expect(html).toContain("A simulated damage advantage does not establish a match win-rate increase.");
  expect(html).toContain(DEFAULT_NON_CAUSAL_DISCLAIMER);
  expect(html.match(/Lord Dominik&#x27;s Regards versus Infinity Edge on patch 26\.18\./g)).toHaveLength(1);
  expect(html).not.toContain("+2.4%");
  expect(html).not.toContain("95% CI");
  expect(html).not.toContain("Too close to call");
  expect(html).not.toContain("n_raw");
});

test("published ATO artifact renders the 95% band, method, population, trust, survival, and provenance", () => {
  const html = markup(publishedArtifact());
  expect(html).toContain("Overlap-Weighted ATO");
  expect(html).toContain("+2.4%");
  expect(html).toContain("95% CI [+0.6%, +4.2%]");
  expect(html).toContain('role="img"');
  expect(html).toContain("centered at 0%");
  expect(html).toContain("n_raw");
  expect(html).toContain("1800");
  expect(html).toContain("n_eligible");
  expect(html).toContain("640");
  expect(html).toContain("n_eff treated");
  expect(html).toContain("210.4");
  expect(html).toContain("max |SMD|");
  expect(html).toContain("0.080");
  expect(html).toContain("even-gold mid game, dragon live");
  expect(html).toContain("pre-fork death");
  expect(html).toContain("Overlap is thin in the losing-gold tail.");
  expect(html).toContain("Metric 0.12");
  expect(html).toContain("vs threshold 0.1");
  expect(html).toContain("Absence of alerts does not prove causality");
  expect(html).toContain("Survival-contextualized (conditioned on games reaching minute t)");
  expect(html).toContain("53.0%");
  expect(html).toContain("49.0% to 57.0%");
  expect(html).toContain("400");
  expect(html).toContain("Games in parity band");
  expect(html).toContain("180");
  expect(html).toContain("0.040");
  expect(html).toContain("Patch 26.18");
  expect(html).toContain("Sampling regime retained-match-v5");
  expect(html).toContain("Model config cfg-ato-1");
  expect(html).toContain("Extractor ledger-2");
  expect(html).toContain("Dataset schema observations-v1");
  expect(html).toContain("labelPermutation: passed");
  expect(html).not.toContain(">Hindsight<");
});

test("failed falsification with unavailable uncertainty states the gap", () => {
  const html = markup(
    publishedArtifact({
      status: "failed-falsification",
      estimate: {
        deltaWinProb: null,
        ci95: null,
        se: null,
        uncertaintyAvailable: false,
        rawDiff: null,
      },
      falsification: [
        {
          name: "labelPermutation",
          status: "failed",
          detail: "effect vanished under permutation",
        },
      ],
    }),
  );
  expect(html).toContain("Failed falsification");
  expect(html).toContain("Uncertainty unavailable");
  expect(html).toContain("labelPermutation: failed");
  expect(html).toContain("Absence of alerts does not prove causality");
  expect(html).not.toContain("95% CI [");
});

test("hindsight artifacts render an explicit Hindsight pill", () => {
  const html = markup(publishedArtifact({ hindsight: true }));
  expect(html).toContain(">Hindsight<");
  expect(html).toContain("Overlap-Weighted ATO");
});
