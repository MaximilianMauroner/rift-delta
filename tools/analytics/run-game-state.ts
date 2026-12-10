/**
 * One command from a local match archive to the /scaling page data:
 *   1. stream-extract minute frames and match context (extract-dataset.ts),
 *   2. train and compare state models on time-forward splits (train_state_models.py),
 *   3. score every model and the reimplemented published baselines on the test split with paired
 *      match-clustered intervals (benchmark_state_models.py, written to <work>/models/benchmark),
 *   4. cross-fit V and publish champion, gold and objective products (game_state_products.py)
 *      to <publish>/<platform>-<patch>/ (default public/data/game-state).
 *
 * pnpm analytics:game-state --archives <matches dir> --platform EUW1 --population "<who the matches describe>"
 *   [--rank-polls <dir>] [--samples <dir>] [--exclude-regime retrospective_stratified] [--patch 16.23] [--work <dir>]
 *   [--publish <dir>] [--python <python with requirements-ml.txt>]
 *   [--reuse-dataset] [--reuse-models] [--threads 3] [--workers 3]
 * Cross-fitted V arrays are cached in <work>/values, so a products-only rerun reuses them.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { formatSamplingMix, parseExcludedRegimes } from "../collect/sample-labels.ts";
import type { DatasetManifest } from "./dataset-schema.ts";
import { runExtractDatasetCli } from "./extract-dataset.ts";

const DEFAULT_PUBLISH_ROOT = "public/data/game-state";

export async function runGameState(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      archives: { type: "string" },
      platform: { type: "string" },
      population: { type: "string" },
      "rank-polls": { type: "string" },
      samples: { type: "string" },
      "exclude-regime": { type: "string", multiple: true },
      patch: { type: "string" },
      work: { type: "string" },
      publish: { type: "string", default: DEFAULT_PUBLISH_ROOT },
      python: { type: "string" },
      threads: { type: "string", default: "3" },
      workers: { type: "string", default: "3" },
      "reuse-dataset": { type: "boolean", default: false },
      "reuse-models": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.archives || !values.platform || !values.population) {
    throw new Error("Usage: pnpm analytics:game-state --archives <dir> --platform EUW1 --population <label> [--rank-polls <dir>] [--samples <dir>] [--exclude-regime retrospective_stratified] [--patch 16.23] [--work <dir>] [--publish <dir>] [--python <path>] [--reuse-dataset] [--reuse-models]");
  }
  const work = resolve(values.work ?? join(tmpdir(), "rift-delta-game-state", values.platform.toLowerCase()));
  const dataset = join(work, "dataset");
  const models = join(work, "models");
  const python = values.python ?? process.env.RIFT_DELTA_PYTHON ?? "python3";
  const script = (name: string) => resolve("tools/analytics", name);

  const excludeRegimes = [...parseExcludedRegimes(values["exclude-regime"])].sort();
  if (values["reuse-dataset"] && existsSync(join(dataset, "dataset-manifest.json"))) {
    const reused = await readManifest(dataset);
    if (reused.sampling?.excludedRegimes.join(",") !== excludeRegimes.join(",")) {
      throw new Error(`Dataset ${dataset} excluded [${reused.sampling?.excludedRegimes ?? "?"}], not [${excludeRegimes}]; rerun without --reuse-dataset`);
    }
    console.error(`[game-state] reusing dataset ${dataset}`);
  } else {
    await runExtractDatasetCli([
      "--archives", values.archives,
      "--out", dataset,
      ...(values["rank-polls"] ? ["--rank-polls", values["rank-polls"]] : []),
      ...(values.samples ? ["--samples", values.samples] : []),
      ...(excludeRegimes.length > 0 ? ["--exclude-regime", excludeRegimes.join(",")] : []),
      ...(values.patch ? ["--patch", values.patch] : []),
      "--workers", values.workers,
    ]);
  }
  const manifest = await readManifest(dataset);
  console.error(`[game-state] sampling ${formatSamplingMix(manifest.sampling)}${excludeRegimes.length ? ` (excluded ${excludeRegimes.join(", ")})` : ""}`);
  if (values["reuse-models"] && existsSync(join(models, "model-card.json"))) {
    console.error(`[game-state] reusing models ${models}`);
  } else {
    await run(python, [script("train_state_models.py"), "--dataset", dataset, "--out", models,
      "--platform", values.platform, "--population", values.population, "--threads", values.threads,
      "--benchmark", "lightgbm-round2,thesis-mlp,gold-table"]);
  }
  const benchmark = join(models, "benchmark");
  if (values["reuse-models"] && existsSync(join(benchmark, "benchmark.json"))) {
    console.error(`[game-state] reusing benchmark ${benchmark}`);
  } else {
    await run(python, [script("benchmark_state_models.py"), "--dataset", dataset, "--models", models, "--out", benchmark]);
  }
  await run(python, [script("game_state_products.py"), "--dataset", dataset, "--models", models,
    "--publish", resolve(values.publish), "--values", join(work, "values"), "--threads", values.threads,
    "--benchmark", join(benchmark, "benchmark.json")]);
  const card = JSON.parse(await readFile(join(models, "model-card.json"), "utf8")) as { patch: string };
  const published = join(resolve(values.publish), `${values.platform.toLowerCase()}-${card.patch}`);
  console.log(JSON.stringify({ work, published, sampling: manifest.sampling, files: await readdir(published) }, null, 2));
}

async function readManifest(dataset: string): Promise<DatasetManifest> {
  return JSON.parse(await readFile(join(dataset, "dataset-manifest.json"), "utf8")) as DatasetManifest;
}

function run(command: string, args: string[]): Promise<void> {
  console.error(`[game-state] ${command} ${args.join(" ")}`);
  return new Promise((done, fail) => {
    // Spinning OpenMP workers stall LightGBM by 10x or more when other jobs share the CPUs.
    const env = { ...process.env, OMP_WAIT_POLICY: process.env.OMP_WAIT_POLICY ?? "PASSIVE" };
    const child = spawn(command, args, { stdio: "inherit", env });
    child.once("error", fail);
    child.once("exit", (code) => (code === 0 ? done() : fail(new Error(`${args[0]} exited with ${code}`))));
  });
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  runGameState(process.argv.slice(2).filter((token) => token !== "--")).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
