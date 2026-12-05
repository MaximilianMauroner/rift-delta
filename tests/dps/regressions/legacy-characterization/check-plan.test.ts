import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import {
  readAuditedBaselineSnapshot,
  runCheckPlan,
  validatePlanDocument,
  type BaselineSnapshot,
} from "../../../../tools/dps/check-plan.ts";

type JsonObject = Record<string, unknown>;

const repoRoot = resolve(import.meta.dirname, "../../../..");

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadPlanDocument(): JsonObject {
  const parsed: unknown = JSON.parse(
    readFileSync(resolve(repoRoot, "tools/dps/plan-contract.json"), "utf8"),
  );
  if (!isRecord(parsed)) throw new Error("plan-contract.json fixture must be an object");
  const clone: unknown = structuredClone(parsed);
  if (!isRecord(clone)) throw new Error("cloned plan-contract.json fixture must be an object");
  return clone;
}

function auditedBaseline(): BaselineSnapshot {
  const structural = validatePlanDocument(loadPlanDocument());
  if (!structural.plan) throw new Error(structural.errors.join("; "));
  return readAuditedBaselineSnapshot(structural.plan, repoRoot);
}

const baselineSnapshot = auditedBaseline();

function validate(document: unknown) {
  return validatePlanDocument(document, { baselineSnapshot, repoRoot });
}

describe("offline ownership contract validator", () => {
  test("does not accept a substituted audited commit or tree in the offline contract", () => {
    const changed = loadPlanDocument();
    changed.baselineCommit = "0".repeat(40);
    changed.baselineTree = "1".repeat(40);
    expect(validate(changed).errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "baselineCommit must remain f2747db43ca89d12338982b0e7ed2f700ee2b591",
        ),
        expect.stringContaining(
          "baselineTree must remain c009c80956c8eb844dbbd8e75f6c820b89530d2b",
        ),
      ]),
    );
  });

  test("runs offline in a real depth-1 checkout and rejects a changed bundled path list", () => {
    const root = mkdtempSync(join(tmpdir(), "plan-contract-shallow-"));
    const source = join(root, "source");
    const shallow = join(root, "shallow");
    try {
      mkdirSync(join(source, "tools/dps"), { recursive: true });
      copyFileSync(
        join(repoRoot, "tools/dps/plan-contract.json"),
        join(source, "tools/dps/plan-contract.json"),
      );
      copyFileSync(
        join(repoRoot, "tools/dps/plan-baseline-files.txt"),
        join(source, "tools/dps/plan-baseline-files.txt"),
      );
      execFileSync("git", ["init", "-q", source]);
      execFileSync("git", ["add", "."], { cwd: source });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-qm",
          "fixture",
        ],
        { cwd: source },
      );
      execFileSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(source).href, shallow]);
      expect(
        execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
          cwd: shallow,
          encoding: "utf8",
        }).trim(),
      ).toBe("true");
      expect(runCheckPlan(shallow)).toBe(0);

      const bundledPath = join(shallow, "tools/dps/plan-baseline-files.txt");
      writeFileSync(
        bundledPath,
        readFileSync(bundledPath, "utf8").replace(/\r\n/g, "\n").replace(/\n/g, "\r\n"),
      );
      const structural = validatePlanDocument(loadPlanDocument());
      if (!structural.plan) throw new Error(structural.errors.join("; "));
      expect(readAuditedBaselineSnapshot(structural.plan, shallow)).toEqual(baselineSnapshot);

      writeFileSync(bundledPath, "changed\n");
      expect(() => readAuditedBaselineSnapshot(structural.plan!, shallow)).toThrow(
        "bundled audited path list has an unexpected SHA-256",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});
