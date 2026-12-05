# DPS commands and setup

Run commands from the repository root. Status and audit are available through `pnpm dps:storage:status` and `pnpm dps:storage:audit`. Use `pnpm dps:db:migrate` for database migration, `pnpm dps:data:sync` for static collection, `pnpm dps:ingest:euw` for ingestion, and `dps:archive:*` for reconciliation and recovery. Writes, recovery and provider collection require operator authorization. Retain the existing `lol_dps` schema and archive keys, format versions and provenance across product renames.

See [env.example](env.example) for environment names. To enable observed timeline progression, the web service needs `DATABASE_URL` and all five private archive settings:

- `DPS_ARCHIVE_BUCKET`
- `DPS_ARCHIVE_ENDPOINT`
- `DPS_ARCHIVE_REGION`
- `DPS_ARCHIVE_ACCESS_KEY_ID`
- `DPS_ARCHIVE_SECRET_ACCESS_KEY`

Use the existing private bucket with these explicit settings. Without them, the progression API uses a labeled legal fallback. Applying private settings to a live service needs approval.

The lab requires server-side `PROTOTYPE_ACCESS_PASSWORD` and `PROTOTYPE_SESSION_SECRET`. Leave `DATABASE_URL` unset to use fixtures, which contain no live Riot observations. Keep private credentials out of browser variables.

Set `DPS_TRUST_PROXY=true` only after verifying that a trusted proxy overwrites or appends the client IP in `X-Forwarded-For` and blocking direct public server access. The login limiter uses the nearest forwarded IP. Keep this setting off for direct public connections. Without verified forwarded identities, users behind one proxy share a login lockout. Local tests cannot verify production ingress.

Run offline ruleset commands with `pnpm exec tsx tools/dps/rulesets/<command>.ts`. See the [ruleset reference](../../tools/dps/rulesets/README.md) and [source attribution](../../docs/dps-source.md).
