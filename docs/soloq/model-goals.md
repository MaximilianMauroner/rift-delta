# Ranked game models: goals

This page states what the owner wants from the ranked solo-queue models and how a change to them is judged. Follow it for every model decision. If another document or instruction conflicts with this page, ask the owner before you act.

## Who it is for

The first user is the owner, on the private pages behind the access password. Build it so any player can use it later: nothing may depend on one account. The owner's accounts are listed outside the repository, in `.agents/artifacts/ranked-goals/owner-accounts.json` of the main checkout, because the repository is public.

## What the models must do

Develop all five capabilities in parallel. They can use separate specialists or share a model.

### Champion select

Help the user choose their own champion. Update the advice after every draft change.

- Accept the user's role, side, pick slot, pick order, bans, and both teams' picks. Use the editable champion pool from the user's profile. Suggest it from ranked games, results, and recency on each champion.
- Accept optional teammate names, hovers, and positions. Infer missing roles, allow manual overrides, and treat hovers and flex picks as uncertain.
- Show the best overall ban and the best lane ban. Weigh how likely the enemy is to pick each champion and how much the pick threatens the team at this rank and patch.
- Rank available champions for the user's role by how well they work with allies and against enemies. Account for likely later picks and whether trading pick order would help.
- Show the strongest overall pick with a short reason. Highlight the best pick from the user's pool, personalized by their experience and results. Let the user expand the full ranking.
- Highlight the best pick outside the pool only when it ranks first overall or the user has too little history for a personalized pick. Explain when history is sparse.

The adviser must work without names. Where Riot permits teammate history, change the pick only when the evidence favors a different choice. Explain why, such as a shift in which lane the recommended jungler can best support. The ranked solo/duo restriction below applies even when the user enters a name.

### Runes

Recommend a full rune page for each champion overall and for a specific matchup. After the user locks in, show the page and a suggested item build for the draft. Explain which rune choices change with the lane opponent or the rest of the enemy team.

### Item value

Estimate each item's value for a champion overall and in specific matchups. Compare realistic alternatives at the same purchase opportunity. Include components, purchase order, and waiting when the timeline supports those comparisons. Adjust for gold, inventory, and each player's lead or deficit before the purchase. Avoid crediting the item for an advantage the buyer already had.

Outside a match, let users compare both items and runes. Name the alternative and show the adjusted difference in win probability in percentage points, with uncertainty. Say when there are too few comparable games to distinguish the choices.

### Win probability

Show odds for an actual match only in postgame review. Keep three estimates separate.

1. Estimate the chance to win from the ten champions alone.
2. Add the players' history available before the match. Support all ten players or a partial lineup, including just the user's teammates. Identify missing histories.
3. Reconstruct the chance to win at each minute using only information available by that minute.

### Player ratings

Give all ten players two scores for the match.

- **Performance** compares each player with others near that player's rank on the same champion and role. Account for the matchup and resources available to the player.
- **Impact** estimates how much the player contributed to the team's chances of winning. Keep credit shared when the timeline cannot separate individual contributions.

Break down each score by characteristic, such as laning, resource use, vision, and objective participation. Explain the largest positive and negative contributions with match evidence.

## Champion research

### Builds

In Champions, keep scaling alongside matchup and build research. Searching for a champion such as Shen should immediately show two answers for the current patch. Show the most common builds by pick rate and the builds with the best adjusted results against the field. Weight opponents by how often they appear in the selected role, rank, and region.

Start with defaults for runes, starting items, boots, and purchase order. Update the defaults as the user selects a lane opponent, fills in the enemy team, or adds allies. Keep explicit choices fixed and explain which recommendations changed and why.

Compare build paths from the first decision where they differ. Include games that end before players finish the build. When an exact lineup is rare, distinguish estimates based on similar compositions from results observed against that lineup.

### Patch tier lists

Let the user filter by role, rank, and region. Show separate tiers for each question and explain what puts a champion in that tier.

- **Who wins lane?** Compare early gold and experience leads against the lane opponent at a common time. Define role-specific measures where a direct lane comparison does not apply.
- **Who wins games?** Compare adjusted match outcomes across the same field of opponents and player experience levels.
- **Who is best to pick blind?** Show the best expected result before the opponent reveals their pick and the safest choice against counters. Estimate how much matchups vary after accounting for sampling noise, how costly bad matchups are, and how likely the enemy is to pick one. Include threats from other roles. Use these estimates when evaluating pick swaps. Label simulated replies when pick order is unknown.
- **Who is best for first-timers? Who is best for mains?** Rank both groups separately. Define each group using champion history before the match. When earlier history is incomplete, label the first game as "first observed" and keep unknown experience separate from confirmed first attempts.
- **Who rewards practice most?** Track how the same players' results change with experience on each champion. Account for players who drop the champion early. A high win rate among mains alone cannot establish the benefit of practice.

## Match review

- Identify the three most decisive moments. Explain each swing in win probability, including the cost of deaths and what each team gained in cross-map trades.
- Let the user change a champion or purchase in a completed match. Compare the observed game's win-probability curve with the estimated alternative. Label the alternative as a simulation.
- Show how often the user turns a gold lead into objectives or a larger advantage. Separately, show what the team gains after the user and their duo secure a kill together.
- Show how the value of each purchase changes depending on which enemy was ahead when the user bought the item.
- Estimate how much it matters which champion or role holds a gold lead on each team. Compare scaling, power spikes, and comeback chances across compositions.

## Personal history and patches

- Track recurring mistakes and measure improvement over the next comparable opportunities.
- Identify the user's strongest champions and hardest matchups after adjusting for opponents. Show which enemy compositions the pool struggles against and which bans help most.
- Measure consistency and how performance changes over a long session. Compare duo partners and champion combinations across games.
- Report measured changes in champion, item, and rune strength each patch. Identify uncommon builds that perform well and champions that benefit indirectly from patch changes. Highlight what changed for the user's pool and builds.

## Data and interface

- Use a private web page for draft advice, champion research, and postgame review.
- Use only Riot API data and the user's inputs. Do not scrape op.gg, dpm.lol, or other sites. Base match reviews on match records and timelines. Do not require replay files or infer actions the API cannot show.
- Train on every eligible game across all tiers and regions the collectors cover. Weight recommendations toward games near the user's rank.

## Riot policy limits

Check each feature against Riot's developer policies before it reaches anyone but the owner. In particular:

- No stats of other players in ranked solo/duo champion select. The user's own history and champion-level statistics are allowed.
- No alternative to the official ranking, such as an MMR or Elo calculator. Player history describes earlier observed games; never present it as skill, hidden matchmaking rating or rank.
- No in-game advice that dictates a decision. Post-game analysis is allowed.

## Evidence for comparisons

- Define the population, outcome, and alternative before ranking choices. Compare options under the same conditions using only information available at the decision.
- Account for who chooses each option. Check whether rank, prior champion experience, role, matchup, side, patch, or region explains the apparent advantage.
- Show the number of games and distinct players, data coverage, and uncertainty. Account for repeated games by the same players and for searching many candidates. Check apparent winners on later data.
- Group choices into the same tier when the data cannot reliably separate them. Say when a comparison lacks support. Explain which biases may remain before attributing an outcome to a choice.

## How a change is judged

- Accuracy of a probability is its log loss: lower is better, and a coin flip scores 0.693.
- Pick every setting on the tuning set (`earlyStop`): the mean over at least two seeds, with a paired match-clustered interval. Confirm on the check set (`calibrate`). Keep a change only if it helps on the tuning set and does not hurt on the check set.
- Log every result, including failures, in the experiment log. Report results that do not replicate.
- Score the final exam set (`test`) only once per configuration, after a pre-registration that the owner approves, and record it in [the evaluation registry](evaluation/registry.md).
- Never train on the tuning, check or final exam sets, or on games of the scoring platform from the same days. Respect every embargo in the registry.
- A recommendation or effect estimate needs its own honest check: a later patch held out, a placebo test, or real outcomes of the recommended choice. A high model score alone does not validate it.

## Reporting

- Use plain names in text for the owner: current model (v5), new model, tuning set, check set, final exam set, and score (log loss).
- `python3 tools/soloq/status.py` shows the model size, its games, its scores and the collected games.
