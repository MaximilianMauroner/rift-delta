# Repository instructions

Use retained or fixture data only. Keep development and lightweight checks local. **Run all ML training and heavy ML compute on Google Colab only, never on a local machine or the coding VM.** This includes small fits, resumes, preprocessing and packing for training, full parity replays and ML benchmarks. Use a private Colab runtime and only authorized inputs. If Colab is unavailable, stop and tell Max the specific blocker. Never fall back to local compute. The sole owner-approved exception is the scheduled Railway cron job that trains the P1 Pro model with the Pro publisher (`scripts/pro-train.ts` via `rift_ml.pro.scheduled`); local and coding-VM execution remain forbidden.

Provider collection, production activation, bucket changes, deployment and deletion require explicit authorization.

Use Node 24. If `node -v` shows another version, prefix commands with `npx -y -p node@24 --` and leave the global version alone.

Run `pnpm run verify` before you finish a change. The command runs `typecheck` and `lint` in parallel, then the layout and model-ledger checks and the offline unit tests (`pnpm test:unit`). It reuses the last pass from `.cache/verify` when the source, installed packages and Node and pnpm versions are unchanged. Run `pnpm verify --fresh` to bypass the cache and rerun every check. Run single test files with `pnpm test:file <paths…>`, which sets the app tsconfig paths that `@/` imports need.

For any ranked solo-queue model work, follow [the model goals](docs/soloq/model-goals.md).

Before model work, read docs/model-program.md and record each new request or promise there.
