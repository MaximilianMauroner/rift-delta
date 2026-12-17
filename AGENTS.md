# Repository instructions

Work locally with retained or fixture data. Provider collection, production activation, bucket changes, deployment and deletion require explicit authorization.

Run `pnpm run verify` before you finish a change. The command runs `typecheck` and `lint` in parallel, then the layout and model-ledger checks and the offline unit tests (`pnpm test:unit`). It reuses the last pass from `.cache/verify` when the source, installed packages and Node and pnpm versions are unchanged. Run `pnpm verify --fresh` to bypass the cache and rerun every check. Run single test files with `pnpm test:file <paths…>`, which sets the app tsconfig paths that `@/` imports need.

For any ranked solo-queue model work, follow [the model goals](docs/soloq/model-goals.md).

Before model work, read docs/model-program.md and record each new request or promise there.
