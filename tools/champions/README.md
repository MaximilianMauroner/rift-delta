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

`pnpm champions:build` converts a local DPS archive and writes the static files that the `/coach/champions` page reads. Run it from the repository root:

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

The output holds shares and raw wins per champion and role, and no player identifiers. It is **Descriptive**. A max order needs two skills at rank five, so it leaves out short games. The level-by-level order also leaves out games where a point came before its level, mostly the Triple Tonic rune's extra point at level 9, because later points no longer line up with levels. Aphelios's R ranks up by itself and is not counted. Kha'Zix's evolutions are counted apart from skill points, each among games that made the same evolutions before it. Kai'Sa and Viktor evolve too, but not by level, so theirs are left out. Zeri's first Q is automatic and missing from the timeline, so the counter adds it. Roles below `--min-games` (default 20) are dropped. The command refuses EUW1 16.24, which the [registry](../../docs/soloq/evaluation/registry.md) reserves for a model check.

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

The model uses only games created up to 1797070329045 (December 12, 2026, 10:12:09 UTC), even when the lake holds later ones. It also leaves out EUW1 16.24, and games from other regions created or started on December 12 UTC. Run it on Colab from the lake tables:

```sh
python -m rift_ml.choices.skills --lake lake --ddragon ddragon/16.23.1 --output out
```

**First result, December 23, 2026.** 108,381 games gave 467 comparisons, of which 137 met rules 1 and 2. None of those was a clear difference: 22 were about even and 115 stayed open. The other 330 had no fair comparison: 303 had too few effective players, often because a few regulars play much of the total, and the rest had too little overlap, uneven groups or an order that rank 3 does not predict well. The checks point to thin data:

- Ten runs with shuffled orders gave no false finds.
- In simulated results with a 3-point gap everywhere, estimates were right on average, but only 27 of 467 were found.
- A typical comparison is uncertain by about 5.6 points either way. An even chance of finding a 2-point gap in one would take roughly 30 times as many games (`times_the_games_for_2_points` in the report).
- Rank was known for 1.5% of players, so past results stand in for skill.

`report.json` holds every comparison and check. `skill-values.json` is the file the page reads, without players or diagnostics.

## Build the rolling statistics

Run `pnpm exec tsx tools/champions/windows.ts config.json` with a fresh output directory.

```json
{
  "minGames": 1000,
  "playerKeySecretPath": "data/secrets/champions-player-key",
  "cacheDir": "data/derived/champions/games-v2",
  "outputDir": ".agents/artifacts/champion-windows",
  "inputs": [{
    "platform": "NA1",
    "archives": [{ "dir": "data/raw/riot-archive-na1", "remote": "tower:/mnt/disk3/rift-delta/riot-archive-na1" }]
  }]
}
```

`dir` is a collector's output directory, with its `state.json`, `samples/`, `static/` and any matches still staged there. `remote` is where that collector offloads finished matches. The tool needs `ssh` and `rsync` access to it, and copies only files it has not read, in batches that it deletes afterwards. Group all archives for one platform in one input so the tool counts each match once, with the collector that is still running first.

**Each game is read once.** `cacheDir` keeps one compact file per platform, with opaque player keys instead of account IDs and each player's gold and XP at 14 minutes. Later runs add only new games, including older ones that were collected late. An interrupted run continues where it stopped. Files that cannot be read are counted and tried again next time. A different player key secret needs a new `cacheDir`.

The tool writes `inventory.json`, one version 6 index and detail directory per available set, and `SHA256SUMS`. Mount the output at `/data/champions`. The 1,000-game threshold is provisional.

Each detail directory also holds `blind-picks.json`, with every role's blind-pick rates in one file. For sets published without it, the production server builds the same summary from the detail files, keeps it in memory and rebuilds it when `index.json` changes. If the page cannot get the summary, it reads the detail files itself.

`asOf` defaults to the time of the run. Rolling windows include starts from 7, 14 or 30 days before `asOf` up to but excluding `asOf`. A patch row counts every eligible game on that patch before `asOf`. The inventory reports the first and last starts.

**These statistics hold nothing out.** Model tests stay fair because models and model decisions must not read them. Keep them out of training inputs. The model tools apply their own cutoffs.

When a period combines archives that chose games differently, such as the older Master+ EUW archive and the all-ranks collector, its label says "Mixed sample" and its description gives the count for each.

### Rank weighting

The stratified collectors sample every rank stratum roughly equally, so small high-rank tiers are heavily oversampled relative to the real ranked ladder (and EUW1 30-day windows also include the older Master+-seeded archive). By default (`"rankWeighting": true`), `windows.ts` post-stratifies every period to each region's estimated ranked solo-queue **game volume** across **26 unified strata** (`IRON` pooling Iron IV–I, 24 divisions Bronze IV through Diamond I, and `APEX` pooling Master, Grandmaster, Challenger, plus unlabelled Master+ archive games), using only retained archive data:

- **Finished-seed play rates (players vs. games):** Active account counts $N_s$ come from the collector's converged `pageBound` in `state.json` ($\text{pageLo} \times 205$ entries per division, where archived pages hold 205 entries and 0% inactivity) and the latest archived `rank-polls/` snapshots (local or on `remote`) for Master, Grandmaster, and Challenger. Because higher-rank players play far more games per window than lower-rank players, each stratum's play rate $\hat{r}_s$ is estimated strictly over **finished seeds**: forward-window appearances (`archive + alsoDiscoveredBy + rediscovery`) exclude seeds still active in `state.json` (`seeds`), so numerator and denominator (`seedsPolled`) match over the exact same finished seeds. A game counts once per seed, even when a later check finds it again. Seed-stratum target shares are $T_{\text{seed}}(s) = (N_s \cdot \hat{r}_s) / \sum_k (N_k \cdot \hat{r}_k)$.
- **Consistent L / S split (`T_median` vs. `T_seed`):** Each period's games are partitioned into **L** (games with ≥ 6 ranked players in `lobby-ranks/*.jsonl`, classified by lobby median mapped to the 26 strata) and **S** (games with only a seed stratum in `samples/*.jsonl`, plus unlabelled `apex-ladder-seeded` games as `APEX`). L is post-stratified to the consistent lobby-median target $T_{\text{median}}(m) = \sum_s T_{\text{seed}}(s) \cdot P(\text{median}=m \mid \text{forward seed in } s)$ estimated strictly from finished-seed `forward_stratified` appearances that have both labels (refusing L if any seed stratum has fewer than 50 transition observations). S is post-stratified to $T_{\text{seed}}$. Pooling Iron IV–I into `IRON` and Master/GM/Challenger into `APEX` eliminates empty boundary lobby-median cells across all regions and periods.
- **Outcome-independent Kish combination and subset disclosure:** When both L and S have ≥ 10 games in all 26 strata, they are combined with fixed shares proportional to their Kish effective sample sizes ($n_{\text{eff},L}, n_{\text{eff},S}$), never using outcomes, then normalized to mean weight 1. When only L or only S has full support (for example, `SG2/7d` where S is thin in one division), only the supported subset enters the weighted rates and `meta.weighting` discloses `rawPeriodGames`, `gamesUsed`, and `excludedGames`. When neither subset covers all 26 strata (such as EUW1 `16.22` and `16.23`), weighting is refused and the period is published explicitly as **Unweighted**. Both `retrospective_stratified` and `history_backfill` games are retained and post-stratified by stratum; repeated players from backfills are accounted for by player-clustered variance.
- **Time-coverage gap and API limits:** `meta.weighting.allRanksSince` records the earliest UTC timestamp from which non-apex ranks reach active daily volume (≥ 5% of typical daily non-apex games, floor 10). Riot's `masterleagues` endpoint caps at 10,000 entries (top LP); SG2 is complete (`minLP = 0`), while EUW1, NA1, and KR omit lower-LP Master accounts from the poll; this limit is disclosed in `meta.weighting.limits`.
- **Published figures, uncertainty, and ALL-regions merge:** Raw distinct game counts (`distinctGames`, `wins`) are preserved unchanged. Win rates, pick shares, pick/ban/presence rates, matchup baselines and shrunken associations, blind-pick spreads and reply estimates, duration contrasts, damage shares, and validation checks all use the post-stratification weights. Effective sample size combines unequal match weights (Kish design effect) and repeated-player clustering (weighted CR1 cluster variance). In the browser (`src/browser/champions/mergeIndexes.ts`), `ALL` regions combines weighted regional indexes by `ladderGameVolume` and propagates combined effective sample sizes, raw/used counts, and `allRanksSince`. A champion that a region banned but never picked has no tier row there, so its rates are in `presenceOnly` and still count. Older deployed pages ignore the weights and cannot read the nightly copies, see "Publish every night".

- **Finished patches keep their target:** the ladder estimate moves whenever the collectors run. Once a later patch has `minGames` games, the build saves the finished patch's target in `<cacheDir>/ladder-final-<platform>-<patch>.json` and reuses it, so its rates change only when games are added. Delete the file to take a new target.
- **Missing estimates:** the collectors lose a division's size for some minutes whenever it grows past its last known page, until the search has found the new last page. A build in that time uses the last estimate (`ladder-latest-<platform>.json`) for up to seven days instead of dropping the region's weights.

### Lane and experience lists

`questions.ts` measures two ranking tabs from the same games and adds the results to each index after the build, so finished patches stay reusable. Lane leads go on the tier rows. Experience results are a separate `experience` list.

- **Lane bullies:** the weighted average gold and XP lead over the lane opponent in the timeline's 14-minute frame, per region and period. Supports are measured by the bot pair's lead. Games that ended earlier do not count.
- **First-time or main?:** win rates of players with no game on the champion in at least 20 earlier games we hold, and of players with at least 20 earlier games on it. Both pool every region over the last 60 days, because one region or a short period rarely has enough of these players. They show the same champions, numbers and tiers for every selection, also for a champion the selection has no games of. Games count equally: ladder weights would leave a few people deciding each rate, because most long histories come from the Master+ archive. The page says the lists lean toward high ranks.
- **What gets listed:** at least 50 games, and at least 15 players after discounting uneven weights and repeats. Averages are shrunk toward the role's center by their player-clustered uncertainty. A role stays empty when its champions differ no more than chance would make them (1% heterogeneity test).
- **Worth the grind stays empty.** Comparing players with their own earlier games gave the same negative "practice effect", and the same false differences between champions, on simulated players who never improve. Players drop a champion after losses, and weighting for that did not remove the bias.

### Early or late?

This tab reads one file, `/data/champions/early-or-late.json`, behind the same sign-in as the other champion data. It is not part of the nightly job.

- **What a curve is:** a win-chance model that never sees the champions gives each minute an expected change. The rest is fitted to all ten champions of a game together, by role and minute, then compared with the role average.
- **Which champions get a group:** players are split into two halves 24 times. The shape must agree between halves (fifth percentile of the full-sample reliability at least 0.70), the difference between early (1–10), mid (11–22) and late (23–34) must be at least 0.25 points a minute, and at least 80% of the half fits must give the same group. All others are listed as having no clear pattern.
- **Limits:** every region and rank is pooled, several patches count together, and EUW1 16.24 games are left out because they are reserved for model tests. The size of a pattern is less certain than its shape, and the curves do not separate a champion from its mains.
- **Refresh once per patch:** fit on Colab, never locally. Then export the file and publish it with `railway run -s web -- tsx tools/champions/upload-early-or-late.ts <file>`. `--dry-run` only checks. The replaced file is saved next to the new one as `<file>.previous`.

### Fast rebuilds and reuse cache

`windows.ts` caches every completed period under `<cacheDir>/sets/<reuseKey>` alongside a SHA-256 manifest (`<reuseKey>.manifest.json`). The reuse key covers the hashed build-pipeline source files, method/published versions, sorted game IDs/designs/patches/starts, weighting fingerprint and published weighting summary, settings, champion catalog, and player-key fingerprint. Finished patch periods use their latest game timestamp rather than `asOf` so subsequent daily rebuilds skip unchanged patches automatically. Cached files are verified byte-for-byte against their SHA-256 manifest before reuse; partial or corrupted cache entries are never reused. Outputs (`inventory.json`, `SHA256SUMS`, and period directories) are written atomically via temporary staging paths.

Run periods in parallel with `--workers N` (or `"workers": N` in the config); when omitted, `windows.ts` chooses a safe default from free cores and available RAM (~1.5 GiB per worker) and schedules the largest periods first. Cached periods that no run used for three days are deleted. Set `"reuseCache": false` or `"rankWeighting": false` in the config to disable caching or weighting.

## Publish every night

`ops/champions/nightly.sh` runs `windows.ts` with `ops/champions/nightly.json`, then `upload.ts`. `rift-delta-champion-stats.timer` starts it at 03:30 Vienna time from its own checkout, which `checkout-deployed.sh` first moves to the commit that the live site runs, so the data always fits the live page. A lock stops two runs from overlapping, so use the script for manual runs too. `--no-build` uploads the last build.

The bucket holds two copies of the statistics, `a/` and `b/`. `upload.ts` fills the copy that is not live, compares every stored file with the build and points `inventory.json` at that copy last. It publishes nothing if a file differs, the build is not newer, a period loses its rank weights, or a region's 30-day games fell by more than a quarter. `--force` skips all of these except the file comparison, and `--dry-run` only reports. It deletes nothing and leaves `setup/` and the older `index.json` alone. A tab left open for two nights can load champion details that are newer than its table until it is reloaded.

- **Undo a publication:** upload `data/derived/champions/live/previous-inventory.json` as `inventory.json`. That works until the next run. The first publication has no earlier one to go back to.
- **Roll the page back past the commit that added this section:** remove `inventory.json` from the bucket first and stop the timer. Older pages cannot read the two copies and fall back to `index.json`.

```sh
git worktree add --detach /home/codex/worktrees/rift-delta-champion-stats origin/main
cp ops/systemd/rift-delta-champion-stats.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now rift-delta-champion-stats.timer
journalctl --user -u rift-delta-champion-stats   # what the last run did
```

## Interpret results

Use one exact cohort scope per invocation. The source declaration and historical rank snapshot label are caller claims. The tool cannot detect false provenance, identity mappings, role misassignment or incomplete collection. For records extracted from authorized DPS archives, disclose Yunara enrichment and ladder-seed selection. A valid import does not establish representativeness.

- Game counts (`distinctGames`, `wins`) always show raw distinct games. When `meta.weighting.weighted` is true, win, pick, ban, presence, matchup, blind-pick, duration, and damage rates are weighted to the region's estimated ranked ladder game mix; otherwise rates are unweighted. Wilson intervals use the effective sample size accounting for both unequal match weights and repeated players. Intervals do not cover unmeasured selection effects.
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
