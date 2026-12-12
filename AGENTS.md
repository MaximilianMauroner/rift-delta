# Repository instructions

Work locally with retained or fixture data. Provider collection, production activation, bucket changes, deployment and deletion require explicit authorization.

Run `pnpm run verify` before you finish a change. The command runs `typecheck` and `lint` in parallel, then `node tools/dev/check-layout.mjs`. A clean checkout reuses the last pass from `.cache/verify`. Run `pnpm verify --fresh` to bypass the cache and rerun every check.

For any ranked solo-queue model work, follow [the model goals](docs/soloq/model-goals.md).

Before model work, read docs/model-program.md and record each new request or promise there.
