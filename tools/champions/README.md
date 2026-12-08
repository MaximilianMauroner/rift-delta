# Local champion analysis

Analyze one normalized cohort offline. The command writes aggregate `analysis.json` and an HTML report. It neither collects provider data nor uses an API key, ranking model or combat engine.

Use a fresh output directory. Run from the repository root:

```sh
pnpm exec tsx tools/champions/analyze.ts --input tests/fixtures/champions/example.json --output /tmp/champions-example
pnpm exec tsx tools/champions/analyze.ts --demo --output /tmp/champions-demo
```

The demo is invented data. For file shapes and accepted parameters, see `src/domains/champions/types.ts`, its validator and the [normalized fixture](../../tests/fixtures/champions/example.json).

Import a modern local Riot MatchV5 export using the same cohort header and analysis options with MatchV5 responses in `matches`:

```sh
pnpm exec tsx tools/champions/analyze.ts --riot-input /path/to/local-riot-export.json --output /tmp/riot-champion-analysis
```

See `tests/fixtures/champions/riot.ts` for an example. The adapter does not convert patch labels between Data Dragon and the DPS engine. Record early-surrender exclusions and all sampling choices in `source.selectionDescription` before retrying with selected records. Normalized input includes all supplied matches.

For an explicit local private player review, map authorized source accounts to opaque keys outside this tool and use `analysis.player`. Keep PUUID and RiotID fields out of the normalized input. Keep reports containing player chronology private. This command cannot verify account ownership. Keep direct identifiers and raw records out of source metadata.

## Build the published aggregate

`pnpm champions:build --archive <dir> --platform NA1 --patch 16.23 --rank-label "All ranks"` converts an archive and writes `public/data/champions/`. For a stratified collector archive, it reads the per-match sampling labels in `<archive>/samples/` and prints and publishes the regime and tier mix. Add `--exclude-regime retrospective_stratified` to drop games whose result can affect the seed's snapshot rank. See [the collector README](../collect/README.md).

## Interpret results

Use one exact cohort scope per invocation. The source declaration and historical rank snapshot label are caller claims. The tool cannot detect false provenance, identity mappings, role misassignment or incomplete collection. For records extracted from authorized DPS archives, disclose Yunara enrichment and ladder-seed selection. A valid import does not establish representativeness.

- Rates count distinct games. Wilson intervals assume independent Bernoulli games and cannot account for repeated players, shared cells or selection effects.
- Each direction's ally/enemy association subtracts a generic odds baseline using the same sample's Jeffreys-smoothed marginals. These fitted baselines do not establish calibrated predictions or causal effects. Raw cells are unshrunk; no adjusted confidence interval models fitted marginal uncertainty or covariance.
- Raw spread and downside RMS describe supported sample cells. Downside RMS is not a confidence bound. The within-role approximation uses disjoint cells and subtracts a plug-in variance estimate with fixed observed weights. Repeated players remain unmodeled. An excess estimate of zero indicates insufficient evidence to resolve excess spread. True rates may vary. Combined cross-role cells share games and cannot receive that correction. Role interaction union counts are not the denominator of weighted associations.
- Similarity describes observed association profiles, not player interchangeability. Pool coverage measures evidence for requested champions, not favorable counters. Concentration describes sample picks, not optimal personal pool size. Hypothetical counter availability assumes equal, independent opportunities and omits bans, draft order and proficiency.
- Final observed damage shares do not measure DPS, build effects or scaling. Completed duration is outcome-dependent. Missing observations remain unavailable.

The report labels units and method versions. Its HTML previews are bounded, so use the complete `analysis.json` for large cohorts.

## Further evidence required

Timeline and scaling analysis need timed complete ten-player/game-state snapshots with a sampling policy. Objective effects additionally need pre-event states, treatment definitions, confounders and an identification plan. Comparable gold alone does not establish causation. Historical rank needs contemporaneous queue, platform, tier, division, LP, timestamp and linkage evidence. A current rank is insufficient.

Build simulation adapters need patch rules, levels, skill ranks, inventories, runes, target state and a scenario for the existing DPS engine. Player chronology does not infer missing games, skill or mastery. Improve estimates with explicit representative cohorts, retained selection details, role checks and held-out baseline validation. Model shared games, repeated players and fitted marginals before claiming adjusted uncertainty.

## Refresh research evidence

The channel index requires `yt-dlp` and the project's Node runtime:

```sh
python3 tools/research/index-machineloling.py --output .agents/artifacts/rift-delta-champion-research/channel-capture-next
```

It captures public video, shorts and stream metadata and available English captions. Inventory gaps remain visible in the manifest; the creator's website data and scoring files are outside its scope.

Run focused tests with `pnpm exec tsx --test tests/champions*.test.ts` and the repository's normal verification commands.
