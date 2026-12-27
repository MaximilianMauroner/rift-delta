# rift-delta

An independent League of Legends app with team and league rankings, match history, observed player statistics, tournament forecasts, and ranked champion and game-state analysis. See the [product purpose](docs/product.md) and [product specification](docs/product-specification.md) for plans beyond the features available today.

[Live site](https://rift-delta.lab4code.com/) · [Source](https://github.com/MaximilianMauroner/rift-delta)

Rankings are independent of Riot. Tie each ranking claim to the source manifest, model config hash, schema version and coverage window. A fixed reference snapshot is historical evidence. Fixtures and no-data responses contain no current official results.

## Run locally

Use the Node and pnpm versions in `package.json`. Native service builds use `worker/rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright-core install chromium
pnpm data:pull
pnpm dev
```

`data:pull` restores the fixed reference snapshot in `public/data/` from a verified, immutable cache. It does not refresh providers or write to the bucket.

```sh
pnpm verify
pnpm test
pnpm build
pnpm ranking:baseline
```

`pnpm verify`, `pnpm test`, `pnpm build` and `pnpm test:worker` first run `tools/dev/prerequisites.mjs`. If a prerequisite is missing, it stops in seconds and prints one line for each missing prerequisite with the command that fixes it. `pnpm test:worker` checks formatting, lints and tests the Rust workspace. It needs the toolchain in `worker/rust-toolchain.toml`.

Use `pnpm verify --fresh` to bypass the verification cache. Run heavy checks one at a time on a shared coding VM.

**Use private Google Colab for all model training and heavy ML work.** This includes smoke fits, resumes, training input preparation, ML builds, benchmarks and parity replays. The full `pnpm test:worker` includes the ML crates, so run it there too. If Colab is unavailable, stop and report the blocker. See the [Colab setup and verification guide](docs/soloq/pipeline-fit.md) for retained inputs and offline checks.

After approval for provider collection, use:

```sh
pnpm data:download
pnpm data:crunch
```

Review the resulting changes to `data/raw/manifest.json` for source provenance. Set `VITE_RANKING_DATA_URL` to use an external browser manifest. With no input arguments, `pnpm data:build` generates an explicit no-data payload.

## Explore Pro

Open a team or player for style comparisons. Player profiles also contain scouting reports. Players are listed alphabetically until a ranking model passes validation. Matches combines Results and Upcoming. Tournaments includes competition reports and format-specific simulations.

## Open the private Coach pages

Set fresh local `PROTOTYPE_ACCESS_PASSWORD` and `PROTOTYPE_SESSION_SECRET` values in the server environment. Start the app with `pnpm dev` and open `/coach/champions`. Choose Scaling for game-state estimates or `/coach/methodology` for model evaluation. After login, the app returns to the requested page.

See the [setup guide](scripts/dps/README.md) for private archives and reverse proxy settings. Run `pnpm test:dps` to check the ranked analytics and access controls.

For retained match reviews, the [Coach refresh guide](docs/soloq/pipeline-refresh.md) covers the optional local collector, incremental updates, rollback and a startup index for fixed releases. It includes offline timings through the displayed review. The [training guide](docs/soloq/pipeline-fit.md) measures fresh Pro and Coach fits separately, from retained inputs to an authenticated result in Chromium.

## Look up a champion pool

Open **My pool** in Coach (`/coach/pool`). Enter a Riot ID (`gameName#tagLine`). Load games detects the League region and asks for it if Riot cannot resolve it. The browser retains the draft and latest game history locally. Open Switch to clear saved games.

For `pnpm dev`, set `RIOT_API_KEY` in `.env` or `.env.local`. In production, set it in the server environment and optionally set `POOL_CACHE_DIR` to choose the cache directory. Both servers handle `/api/pool/lookup`. The Railway server requires a Coach session for this route.

The lookup reads the account's last 100 or fewer ranked solo-queue games from match-v5 and does not verify ownership. It stays inside the development-key limits (20 requests per second and 100 per two minutes per routing value). It adopts the counts Riot reports for other users of the key and waits for `Retry-After`. If another tool uses the same key on that routing value, a first lookup can take several minutes. Responses are cached in `.cache/pool/`. The cache stores the entered account's PUUID and a reduced copy of each game that keeps only team, champion, role and result for the other nine players.

The report joins the account's games with the published aggregate in `public/data/champions/` (`pnpm champions:build`). Personal rates come from `analysis.player`, and population coverage comes from the matchup cells through `poolOpponentEvidence`. A matchup with no published games is unknown, not zero.

## Railway services

Build, start and schedule settings live on the Railway services themselves, not in this repository. Do not add a `railway.toml` or `railway.json`: Railway stops reading them on 2027-01-01, and until then a file in the root overrides the settings of every service connected to this repository.

| Service | Build | Start | Other |
| --- | --- | --- | --- |
| `web` | `worker/Dockerfile.web` | `node scripts/start-serving.mjs` | health check `/api/live` (300 s), restart on failure up to 10 times |
| `ranking-refresh` | Railpack, build command `pnpm run typecheck` | `node scripts/refresh-once.mjs` | cron `0 * * * *`, never restart |
| `pro-train` | `Dockerfile.pro-train` | image default | cron `40 0 * * *`, never restart |

The web image contains the native model sidecar and a pinned ONNX Runtime and sets `MODEL_INFERENCE_MODE=lazy`, so local inference needs no extra service variable. Set the service variable `ML_RUNTIME_IMAGE` to a prebuilt `worker/Dockerfile.ml-runtime` image pinned by `@sha256` digest to skip compiling it.

To check the web service image locally:

```sh
docker build -f worker/Dockerfile.web -t rift-delta-web .
docker run --rm -e PORT=8080 -p 127.0.0.1:4173:8080 rift-delta-web
```

Expect a successful `/api/live` and `X-Ranking-Runtime: rust` on `/data/ranking-summary.json`.

The bucket uses `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, and `ENDPOINT`. Optional `RANKING_BUCKET_PREFIX` defaults to `rankings`. Use `RANKING_BUCKET_REQUIRED=true` to reject a refresh without configured credentials. For an approved local refresh with no uploads, pass `--skip-bucket-upload`. Set `RANKING_REFRESH_MODE` to `gated` or `shadow`. Set the provider collection window with `RANKING_REFRESH_LOOKBACK_DAYS` and `RANKING_REFRESH_BOOTSTRAP_START`.

Production cadence, activation, provider collection, bucket changes, deployment and deletion require separate authorization. Merging to `main` can deploy to Railway. Retain Node refresh through native shadow/parity, cutover and a 30-day rollback period. Recovery begins with the previous complete generation. Forced replay from verified raw inputs requires separate recovery authorization. Retire a stored-format reader only after active, rollback, audit and recovery references to that format expire. A code-only rollback needs a compatible complete generation.

### Choose the model behind the Pro pages

The refresh builds the Pro pages with the Transparent Power Index unless `RANKING_PRO_MODEL_SHA256` names a trained P1 file in the ranking bucket (a lowercase 64-character SHA-256 digest) or `auto` to follow `pro-models/current.json`. Each step below changes production and needs its own authorization.

**Switch on, or replace a pinned file**

1. Upload the file with `railway run -s ranking-refresh -- pnpm exec tsx scripts/pro-model-release.ts upload <pro.json>`, which supplies the bucket credentials. The command stores the file under its SHA-256 digest and prints the variable to set. Nothing uses the file yet.
2. Set `RANKING_PRO_MODEL_SHA256` on the refresh service to the printed digest.
3. Do a forced run.

**Scheduled P1 retraining (every 3 days)**

A separate Railway cron service (`pro-train`, built from `Dockerfile.pro-train`) retrains only the P1 Pro model from the retained raw match files in the live bucket generation (no provider downloads):

- The cron fires daily at 00:40 UTC and reads only `pro-models/current.json`. If fewer than 71 hours have passed since `trainedAt`, it exits immediately with `"result":"unchanged"`. A rejected or failed run retries the next day. The daily rebuild keeps its hour from day to day unless a run fails, so check that hour with `railway cron list -s ranking-refresh` and move the cron if training no longer comes shortly before it.
- If the live generation's raw match files match those of the last trained file, it exits without training.
- Before selecting a new file, `scripts/pro-train.ts` checks publication integrity, value ranges, matching results, lost games and teams, the end date, shared-game pre-game prediction stability, and shared-game log loss and accuracy against the current file. The first run has no pointer and compares with the P1 file behind the live pages. Any failure exits non-zero and leaves `pro-models/current.json` unchanged.
- On pass, it uploads the file under `pro-models/<sha256>.json` first, then conditionally updates `pro-models/current.json` (`If-Match` / `If-None-Match`).
- Turn on: deploy the `pro-train` cron service with the settings in the table above and the ranking bucket variables (`BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, `ENDPOINT`, optional `RANKING_BUCKET_PREFIX`), let one run publish `pro-models/current.json`, then set `RANKING_PRO_MODEL_SHA256=auto` on `ranking-refresh` and redeploy. With `auto`, a newly trained pointer waits for the next daily rebuild (hourly runs stay cheap and do not read the pointer).
- Turn off: set `RANKING_PRO_MODEL_SHA256` on `ranking-refresh` back to a pinned SHA-256 digest (to freeze the current model) or remove `RANKING_PRO_MODEL_SHA256` (to return to the Transparent Power Index), then redeploy or do a forced run. Pause or remove the `pro-train` cron service to stop retraining.
- See the last result: inspect `railway logs -s pro-train` for the single-line `PRO_TRAIN_METRIC` JSON summary (`result`, `seconds`, `peakMemoryBytes`, `games`, `throughMs`, `digest`, `reason`), or read `pro-models/current.json` in the ranking bucket.

**Go back to the Transparent Power Index**

1. Remove `RANKING_PRO_MODEL_SHA256` from the refresh service.
2. Do a forced run.

**Forced run**

1. Set `RANKING_FORCE_REFRESH=true` on the refresh service and wait for the new deployment.
2. Start a run with `railway cron run --service ranking-refresh --yes`. The command returns at once. Follow the run with `railway logs -s ranking-refresh` until it prints `REFRESH_RUN_METRIC` with `"result":"completed"`.
3. Remove `RANKING_FORCE_REFRESH`, then redeploy with `railway redeploy -s ranking-refresh --yes`. Removing a variable does not deploy by itself.

Without a forced run, redeploy the service after changing the variable. The switch then waits until new matches or the daily audit cause a rebuild, up to about a day.

The site can show the previous pages for a few minutes after a run, until its cache expires.

A missing or damaged pointer or file stops a rebuild before it downloads any match data, never falls back to the Transparent Power Index, and keeps the current pages live. With P1, scheduled refreshes rebuild at most once a day; new games wait in the pending queue for the next daily rebuild unless a forced run, pinned model change, or publication repair triggers an immediate rebuild, and a failed daily rebuild retries the next hour. New games appear in the match list after that rebuild, and they update team Power on the next daily rebuild after P1 is retrained. Pre-match win chances for confirmed best-of-3 and best-of-5 series read the optional `seriesPredictions` field in `pro.json`, so they appear only after the next P1 retraining; older files continue to show best-of-1 chances only.

## Run the native local data service

With a populated local data directory:

```sh
cargo +1.98.0 build --manifest-path worker/Cargo.toml --package league-platform --bin platform-api --locked
worker/target/debug/platform-api --data-root public/data --listen 127.0.0.1:4174
```

Run the local proof with the already-built binary and retained reference input:

```sh
RANKING_NATIVE_HTTP_BINARY=worker/target/debug/platform-api \
RANKING_NATIVE_HTTP_RETAINED_DATA_DIR=data/reference/8adbc0a4239fd0dfba2094b3e70f60b513560de4/public/data \
pnpm exec tsx --tsconfig tsconfig.app.json --test tests/nativeRankingHttp.integration.ts
```

Production uses the serving supervisor with the native service's `--ranking-origin` option.

## Legal

See [LICENSE](LICENSE) and the [third-party notices](worker/THIRD_PARTY_NOTICES.md).

This project is not endorsed by Riot Games and does not reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
