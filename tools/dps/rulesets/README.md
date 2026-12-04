# Offline retained-source tools

Use a trusted local snapshot and a `PinnedSourceSet` manifest. Keep the manifests and raw artifact bytes. These tools verify retained bytes and source identities; they do not fetch or publish catalogs. Their reports do not establish historical patch/hotfix assignments, mode legality, mechanics or combat completeness. Concurrent hostile replacement of parent directories falls outside their filesystem confinement guarantee.

Run from the repository root. Artifact arguments are IDs in the manifest:

```sh
pnpm exec tsx tools/dps/rulesets/verify-retained.ts source-set.json retained-directory
pnpm exec tsx tools/dps/rulesets/discover-retained.ts source-set.json retained-directory champion-index item-index
pnpm exec tsx tools/dps/rulesets/compile-retained-ddragon.ts source-set.json retained-directory champion-index champion-detail item-index
pnpm exec tsx tools/dps/rulesets/compile-retained-ddragon-auxiliary.ts source-set.json retained-directory runes-id summoner-id map-id
pnpm exec tsx tools/dps/rulesets/compile-retained-ddragon-item-structure.ts source-set.json retained-directory item-index-id
pnpm exec tsx tools/dps/rulesets/discover-retained-cdragon.ts source-set.json retained-directory cdragon-character-id
pnpm exec tsx tools/dps/rulesets/compile-retained-cdragon-roster.ts source-set.json retained-directory champion-index-id character-directory-id
pnpm exec tsx tools/dps/rulesets/verify-source-mapping.ts source-set.json retained-directory source-mapping.json
```

Data Dragon ability inventories cover primary slots only. Raw mode tags are source strings, and a CommunityDragon directory link cannot prove that a corresponding character file exists or that the browser renders the listing. A source mapping binds patch, provider versions, region and mode assignments to retained evidence. Construct it with `buildSourceMapping` after `assertPinnedSourceSet`. Verify it again before using it.

No accepted CommunityDragon and mode/hotfix evidence bundle for patch 26.18 and Data Dragon 16.18.1 has been published in this repo.
