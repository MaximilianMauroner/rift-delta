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

## Publish the web aggregate

`pnpm champions:build` converts a local DPS archive and writes the static files that the `/champions` page reads. Run it from the repository root:

```sh
pnpm champions:build --archive /path/to/archive --platform EUW1 --patch 16.23 --output public/data/champions
```

For a stratified collector archive, the converter reads the per-match sampling labels in `<archive>/samples/`. It prints the regime and tier mix and publishes it in `archiveStats.sampling`. To read labels from another directory, add `--samples <dir>`. To drop games whose result can affect the seed's snapshot rank, add `--exclude-regime retrospective_stratified`. See [the collector README](../collect/README.md).

To rebuild from an existing normalized dataset without a new archive scan, replace `--archive` with `--normalized-input data/derived/champions/euw1-16.23.ndjson`. Omit `--min-cell-games` on a rebuild. The stream header supplies both the minimum cell count and the concentration threshold. Personal pool reports also use the published threshold by default.

The converter groups repeated players with an opaque key: an HMAC-SHA256 of the provider account ID. The secret is in `data/secrets/champions-player-key`. The converter creates it on the first run, and Git ignores it. The key stays in the normalized dataset. The published files contain no key, hash or account ID. Keep the same secret between runs, because a new secret changes every key. To use another secret file, add `--player-key-secret <path>`. To skip player keys, add `--no-player-keys true`. Without keys, every game counts as a different player.

Each build also runs the validation in `src/domains/champions/validation.ts` and writes the result to `meta.validation` in `index.json`. The page shows it under **Method check**. `--permutations` sets the number of permuted-outcome runs (default 99). A lane or cross-role spread pair at p ≤ 0.05 after those runs gets more runs, up to 399 in total, before the spread-signal rule decides it. `--rank-label` adds a rank label to the scope. Set it only when the collector recorded the rank at game time. The headline comes from the sampling frame in the archive metadata, not from the platform.

## Count skill orders

`tools/champions/skill-orders.ts` counts how players leveled their skills and writes the one file that the draft adviser reads. It uses the same match exclusions as the converter.

```sh
pnpm exec tsx tools/champions/skill-orders.ts --archive /path/to/archive --platform EUW1 --patch 16.23 \
  --champion-data data/raw/ddragon/16.23.1/championFull.json --output public/data/champions/setup/skills.json
```

`--champion-data` adds ability names and icons. Without `--archive` it adds them to an existing output and keeps its counts.

The output holds shares and raw wins per champion and role, and no player identifiers. It is **Descriptive**. A max order needs two skills at rank five, so it leaves out short games. The level-by-level order also leaves out games where a point came before its level, mostly the Triple Tonic rune's extra point at level 9, because later points no longer line up with levels. Aphelios's R ranks up by itself and is not counted. Kha'Zix's evolutions are counted apart from skill points, each among games that made the same evolutions before it. Kai'Sa and Viktor evolve too, but not by level, so theirs are left out. Zeri's first Q is automatic and missing from the timeline, so the counter adds it. Roles below `--min-games` (default 20) are dropped. The command refuses EUW1 16.24, which the hold-out rules below reserve.

## Estimate skill order differences

`tools/ml/rift_ml/choices/skills.py` estimates how much one skill order wins over another among similar games. It compares orders from the moment they split and keeps games that end later:

- **First three levels.** Adjusts for what was known before the game: champion experience, past and recent results, rank where known, keystone, lane opponent, both teams, region and patch.
- **First skill to max.** The skill that reaches rank 3 first. Also adjusts for the game just before the fourth point: gold, experience, kills, stats and time.
- **Second skill to max.** The next skill that reaches rank 3, measured from the first point that raises it or its rival again, usually level 8.
- **Kha'Zix's evolutions.** Each one given the evolutions before it.

Rank 3 stands in for the finished order because finished orders exist only in long games. Differences are pooled across roles and across skills that gain similar things from a rank. Pooling with similar skills is used only if it predicts hidden champions better.

These rules were set before any result was computed. A difference gets a number only if all of them hold:

1. Both orders have at least 200 games and 5% of games, 150 effective players, overlap of at least 0.35 and covariate gaps of at most 0.10 SD.
2. At least 80% of games long enough to finish an order finish the one that rank 3 pointed to. A game that finishes a different skill first counts against it. Early endings differ by at most 3 points between the two.
3. It survives a 5% false discovery limit over every comparison tried, in all champions, roles and decisions.
4. Its range, widened for that selection, excludes zero.
5. Two halves of the players, estimated apart, point the same way.

"About even" needs a 90% interval within 3 points of zero before pooling. A comparison that misses rule 1 or 2, or was never made, is "no fair comparison yet". Everything else is "no clear difference". The estimate cannot see why a player chose an order, so some bias may remain.

The model uses games created up to the December 12 cutoff only, under the hold-out rules below, even when the lake holds later ones. Run it on Colab from the lake tables:

```sh
python -m rift_ml.choices.skills --lake lake --ddragon ddragon/16.23.1 --output out
```

**First result, December 23, 2026.** 108,381 games gave 467 comparisons, of which 137 met rules 1 and 2. None of those was a clear difference: 22 were about even and 115 stayed open. The other 330 had no fair comparison: 303 had too few effective players, often because a few regulars play much of the total, and the rest had too little overlap, uneven groups or an order that rank 3 does not predict well. The checks point to thin data:

- Ten runs with shuffled orders gave no false finds.
- In simulated results with a 3-point gap everywhere, estimates were right on average, but only 27 of 467 were found.
- A typical comparison is uncertain by about 5.6 points either way. An even chance of finding a 2-point gap in one would take roughly 30 times as many games (`times_the_games_for_2_points` in the report).
- Rank was known for 1.5% of players, so past results stand in for skill.

`report.json` holds every comparison and check. `skill-values.json` is the file the page reads, without players or diagnostics.

## Build the December 12 Coach snapshot

Run `pnpm exec tsx tools/champions/windows.ts config.json` with a fresh output directory and offline archive copies. Each archive needs a `matches/` directory. Group all copies for one platform in one input so the tool counts each match ID once. Add inputs for EUW1, KR, and SG2 as needed.

```json
{
  "asOf": "2026-12-12T10:12:09Z",
  "minGames": 1000,
  "playerKeySecretPath": "data/secrets/champions-player-key",
  "outputDir": ".agents/artifacts/champion-windows",
  "inputs": [{ "platform": "NA1", "archives": ["/path/to/na1"] }]
}
```

Each detail directory also holds `blind-picks.json`, with every role's blind-pick rates in one file. For sets published without it, the production server builds the same summary from the detail files, keeps it in memory and rebuilds it when `index.json` changes. If the page cannot get the summary, it reads the detail files itself.

The tool writes `inventory.json`, one version 6 index and detail directory per available set, and `SHA256SUMS`. Mount the output at `/data/champions`. The 1,000-game threshold is provisional.

Rolling windows include starts from 7, 14 or 30 days before `asOf` up to but excluding `asOf`. The inventory reports the first and last eligible starts. A patch row counts all held games on that patch. A rolling row counts only held games whose starts fall inside the window.

The December 12 hold-out rules stay fixed if you change `asOf`. Each otherwise eligible game gets the first applicable reason in this order.

1. EUW1 patch 16.24.
2. Missing or invalid creation time.
3. Creation after 1797070329045 milliseconds since the Unix epoch.
4. Creation or start on December 12, 2026 UTC for NA1, KR, or SG2.
5. Start at or after `asOf`.

## Interpret results

Use one exact cohort scope per invocation. The source declaration and historical rank snapshot label are caller claims. The tool cannot detect false provenance, identity mappings, role misassignment or incomplete collection. For records extracted from authorized DPS archives, disclose Yunara enrichment and ladder-seed selection. A valid import does not establish representativeness.

- Rates count distinct games. Wilson intervals use the effective sample size: games divided by a design effect for repeated players. Intervals do not cover selection effects.
- An ally or enemy association is the observed rate minus an odds baseline from the same sample's Jeffreys-smoothed marginal rates. The baseline is not a calibrated prediction, and the association is not a causal effect. Each unordered champion pair counts once.
- Rank and list pairs by the shrunken association, not the raw one. A hierarchical normal model per relation and role pair shrinks each cell toward the baseline. A pair is "clear" only when its 95% posterior interval excludes zero. Cells that share games are still treated as independent.
- Blind-pick risk is the spread of true lane-matchup associations over the opponents that the champion faced. Sort by its 95% upper bound. A row is unresolved when fewer than 3 opponents have enough games or when they cover less than 50% of lane games.
- Similarity compares enemy-matchup profiles and ranks champions by the 95% upper bound of the noise-corrected distance. It does not show that players can swap champions. Check the similarity line in `meta.validation.summary` before you trust the order. Pool coverage measures evidence for requested champions, not favorable counters. Concentration describes sample picks, not optimal personal pool size. Hypothetical counter availability assumes equal, independent opportunities and omits bans, draft order and proficiency.
- Final observed damage shares do not measure DPS, build effects or scaling. Completed duration is outcome-dependent. Missing observations remain unavailable.

The report labels units and method versions. Its HTML previews are bounded, so use the complete `analysis.json` for large cohorts.

## Further evidence required

Timeline and scaling analysis need timed complete ten-player/game-state snapshots with a sampling policy. Objective effects additionally need pre-event states, treatment definitions, confounders and an identification plan. Comparable gold alone does not establish causation. Historical rank needs contemporaneous queue, platform, tier, division, LP, timestamp and linkage evidence. A current rank is insufficient.

Build simulation adapters need patch rules, levels, skill ranks, inventories, runes, target state and a scenario for the existing DPS engine. Player chronology does not infer missing games, skill or mastery. Improve estimates with explicit representative cohorts, retained selection details, role checks and held-out baseline validation. Model the correlation between cells that share games before claiming joint uncertainty across cells.

## Refresh research evidence

The channel index requires `yt-dlp` and the project's Node runtime:

```sh
python3 tools/research/index-machineloling.py --output .agents/artifacts/rift-delta-champion-research/channel-capture-next
```

It captures public video, shorts and stream metadata and available English captions. Inventory gaps remain visible in the manifest; the creator's website data and scoring files are outside its scope.

Run focused tests with `pnpm exec tsx --test tests/champions*.test.ts` and the repository's normal verification commands.
