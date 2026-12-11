# Rune effect prototype

These tools estimate pairwise differences in win probability. They are research tools and do not establish that a rune caused a win. The input archives and output table stay local.

## Extract decisions

Use the packed corpus metadata to exclude the frozen platform's tuning, check, and final exam periods before reading archives. The extractor also excludes the entire UTC day containing the end of the fit split and EUW1 patch 16.24. It rebuilds past-only histories from eligible matches. The history file supplies match IDs and participant-order checks, not its performance features. Lobby ranks supply optional filters and are never model inputs.

```sh
flock /tmp/agent-scratch/rift-delta/heavy.lock nice -n 10 python tools/soloq/runes/extract.py \
  --archives /path/to/archives --packed /path/to/packed --history /path/to/history.npz \
  --frozen /path/to/game-state-v5 --ranks '/path/to/riot-archive*/lobby-ranks/*.jsonl' \
  --output /path/to/decisions.pkl
```

The rank files must be trusted local JSONL files. The decision table uses Python pickle and must come from a trusted source.

## Compare pages

```sh
python tools/soloq/runes/estimate.py --data /path/to/decisions.pkl --champion Ahri --role MIDDLE --vs Zed --tier MASTER
python tools/soloq/runes/estimate.py --data /path/to/decisions.pkl --champion Ahri --role MIDDLE --treatment keystone
```

The default page treatment includes the primary tree, its four runes, and the secondary tree and its two runes. It does not include stat shards. The keystone treatment groups all pages by their first primary rune. IDs refer to Riot rune and style IDs. The most common supported choice is the reference. Each other choice is compared with that reference in its own overlap population. Its game counts describe the retained overlap sample. The reference game count describes the untrimmed population for the requested matchup, if any. Pairwise estimates can rank choices over different populations. Choices with fewer than 50 games are counted as `other_games` and are not recommended. Estimates and confidence limits are in win-probability percentage points. The reference has no confidence interval because it is not a contrast with itself. No result means the data did not support a comparison.

The model uses five player-grouped cross-fitting folds, logistic propensity and outcome models, and augmented inverse propensity weighting. It adjusts for side, patch, region, opponent, both team compositions, and the player's eligible past games and performance. It excludes rows with a propensity outside 0.1 to 0.9. Intervals use a player-clustered influence-function approximation. Matchup estimates use a normal prior centered on the same contrast in other matchups. The prior standard deviation is four percentage points. This prior is a modeling assumption, not a learned population variance. Matchup and patch intervals are approximate. Repeated players across matchups and patches can make them too narrow.

## Run diagnostics

Select a champion, role, and two rune IDs before inspecting the checks. The output includes the overall adjusted and raw contrasts, player-separated random halves, a permuted-treatment placebo, and supported patch contrasts with their changes.

```sh
flock /tmp/agent-scratch/rift-delta/heavy.lock nice -n 10 python tools/soloq/runes/checks.py \
  --data /path/to/decisions.pkl --champion 103 --role MIDDLE \
  --treatment keystone --a 8112 --b 8214 --output /path/to/checks.json
```

The raw contrast uses all games in a pair, while the adjusted contrast uses the retained overlap sample. A difference between them can reflect both adjustment and the change in population. The placebo is a diagnostic, not proof of no residual confounding. Patch changes can reflect composition or population changes. Check an independently documented rune change before interpreting the direction. Each patch interval is approximate and does not correct for selecting many comparisons. The archive is sampled from ladder-seeded histories, and missing rank snapshots make tier-filtered results incomplete. This prototype does not adjust for unobserved player preferences or rune choices made in response to information absent from the archives.

For a batch of supported champion and role groups, `survey.py --data /path/to/decisions.pkl --output /path/to/survey.json` writes the adjusted and raw contrasts and a patch-change table. The output uses probability fractions. The patch table does not establish that a patch caused a change.
