# Prototype post-game rating

This prototype rates one game's performance. It uses saved predictions for the tuning and check sets. It cannot score a new match or the final exam set. The rating is an attribution heuristic, not a causal estimate or a player ranking.

Build a local reference file from the three seed runs. The input archives and reference file contain player identifiers. Keep the reference file outside the repository.

```sh
python tools/soloq/nn/coach_rating.py --build \
  --runs RUN1 RUN2 RUN3 --archives ARCHIVES --frozen FROZEN --reference REFERENCE.json
```

Run the same command with `--match MATCH_ID` in place of `--build` to write JSON to standard output and a player table to standard error. Run `python tools/soloq/nn/validate_coach_rating.py REFERENCE.json --out VALIDATION.json` to check later games. Wrap heavy runs in `flock /tmp/agent-scratch/rift-delta/heavy.lock nice`.

The code averages the three uncalibrated minute probabilities. It divides half of each minute's change equally across recognized events and their named participants. If no recognized event occurs, it assigns the whole change to economy. It shares the rest on each team by the change in each player's gold, XP, and CS lead over their role opponent. It assigns early economy to laning and later economy to farming. This allocation is a convention, not a measurement of each player's contribution. The first prediction and the period after the last prediction are excluded. The code uses uncalibrated probabilities because the saved calibrators were fit on check-set outcomes.

The score is the percentile of the summed allocation in the tuning set for the player's role. A role and champion group replaces the role group when it contains at least 100 players. The breakdown distributes the percentile of a zero allocation equally across categories, then scales each category's raw allocation so the categories sum to the score. Category values can be negative. Percentile scaling and the shared baseline make those values unsuitable for comparisons across different reference groups.

The three decisive moments are the minute intervals with the largest absolute probability changes. Their event lists can be empty, and a listed event did not necessarily cause the change. The method misses unrecorded actions such as positioning, healing, and pressure. It can undervalue supports and players whose contribution does not appear in events or economy. It also assigns team-wide probability changes to individuals, including changes driven by teammates.
