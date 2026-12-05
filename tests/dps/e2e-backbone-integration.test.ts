import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { EpistemicEvidencePanel } from "../../src/components/dps/epistemic-evidence.tsx";
import {
  METHOD_BADGES,
  parseBuildEvidenceArtifact,
} from "../../src/domains/dps/evidence-contract.ts";
import { DATASET_SCHEMA_VERSION } from "../../tools/analytics/dataset-schema.ts";
import { extractOfflineDataset } from "../../tools/analytics/extract-dataset.ts";
import {
  evaluateFromExtractedDataset,
  toPublishedBuildEvidenceArtifact,
} from "../../tools/analytics/evaluate-builds.ts";
import {
  PIPELINE_EVALUATE_OPTIONS,
  generateSyntheticOfflinePipeline,
} from "../../tools/analytics/run-pipeline-smoke.ts";
import { swapTeamPerspective } from "../../tools/analytics/state-features.ts";
import { scoreStateModel, trainStateModel } from "../../tools/analytics/train-state-model.ts";

vi.mock("../../src/components/ui/panel.tsx", () => ({
  Panel: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("section", props, children),
}));

describe("statistical backbone end-to-end", () => {
  test("extracts, trains, evaluates, parses, and renders a published contract artifact", async () => {
    const pipeline = generateSyntheticOfflinePipeline({ inPatch: 20, outOfPatch: 4 });
    const dataset = await extractOfflineDataset(
      {
        archives: pipeline.archives,
        items: pipeline.items,
        forks: pipeline.forks,
        rankSnapshotsByPuuid: pipeline.rankSnapshotsByPuuid,
      },
      {
        targetPatch: pipeline.patch,
        patch: pipeline.patch,
        createdAt: "2026-12-05T00:00:00.000Z",
      },
    );

    expect(dataset.manifest.truncationInvariancePassed).toBe(true);
    expect(dataset.manifest.truncationFailures).toEqual([]);
    expect(dataset.manifest.schemaVersion).toBe(DATASET_SCHEMA_VERSION);
    expect(dataset.frames.length).toBeGreaterThan(0);
    expect(dataset.checkpoints.length).toBeGreaterThan(0);
    expect(dataset.checkpoints.some((row) => row.laggedStateTimestampMs !== null)).toBe(true);
    expect(dataset.checkpoints.some((row) => row.nextMatchWin === 0 || row.nextMatchWin === 1)).toBe(true);

    const model = trainStateModel(dataset.frames, { trainedPatch: pipeline.patch });
    expect(model.evaluation.maxAntisymmetryError).toBeLessThan(1e-12);
    const frame = dataset.frames.find((row) => row.split === "test") ?? dataset.frames[0]!;
    const p = scoreStateModel(model, frame);
    const pSwap = scoreStateModel(model, swapTeamPerspective(frame));
    expect(Math.abs(p + pSwap - 1)).toBeLessThan(1e-12);

    const bundle = await evaluateFromExtractedDataset(dataset, model, pipeline.forks, PIPELINE_EVALUATE_OPTIONS);
    expect(bundle.published).toHaveLength(bundle.artifacts.length);
    const evaluated = bundle.artifacts[0];
    expect(evaluated).toBeDefined();
    expect(evaluated!.falsification.futureTruncation.status).toBe("passed");
    expect(evaluated!.falsification.laggedAdjustmentNco.detail).not.toMatch(/empty lagged-adjustment input/);
    expect(evaluated!.falsification.nextMatchNco.detail).not.toMatch(/insufficient paired next-match/);
    expect(evaluated!.provenance.patch).toBe(dataset.manifest.patch);
    expect(evaluated!.provenance.extractorVersion).toBe(dataset.manifest.extractorVersion);
    expect(evaluated!.provenance.datasetSchemaVersion).toBe(dataset.manifest.schemaVersion);
    expect(evaluated!.provenance.modelConfigHash).toBe(model.modelConfigHash);

    const published = parseBuildEvidenceArtifact(bundle.published[0]);
    expect(parseBuildEvidenceArtifact(JSON.parse(JSON.stringify(published)))).toEqual(published);
    expect(toPublishedBuildEvidenceArtifact(evaluated!)).toEqual(published);
    expect(METHOD_BADGES).toContain(published.methodBadge);
    expect(published.targetPopulation.description.length).toBeGreaterThan(0);
    expect(published.provenance.patch).toBe(dataset.manifest.patch);
    expect(published.provenance.extractorVersion).toBe(dataset.manifest.extractorVersion);
    expect(published.provenance.datasetSchemaVersion).toBe(dataset.manifest.schemaVersion);
    expect(published.provenance.modelConfigHash).toBe(model.modelConfigHash);
    if (published.estimate.uncertaintyAvailable) {
      expect(published.estimate.ci95).toHaveLength(2);
    } else {
      expect(published.estimate.uncertaintyAvailable).toBe(false);
    }

    const html = renderToStaticMarkup(createElement(EpistemicEvidencePanel, { artifact: published }));
    expect(html).toContain("State-adjusted outcome evidence");
    expect(html).toMatch(/Observed Association|Overlap-Weighted ATO|Patch-Shock Validated|Mechanistic Simulation/);
    expect(html).toMatch(/95% CI|Uncertainty unavailable/);
    expect(html).toContain("n_raw");
    expect(html).toContain(published.targetPopulation.description);
    expect(html).toContain(`Patch ${published.provenance.patch}`);
    expect(html).toContain(`Extractor ${published.provenance.extractorVersion}`);
    expect(html).toContain(`Dataset schema ${published.provenance.datasetSchemaVersion}`);
    expect(html).toContain(published.fork.candidateName);
    expect(html).toContain(published.fork.defaultCoreName);
  }, 120_000);
});
