# Ranked game models: goals

This page states what the owner wants from the ranked solo-queue models and how a change to them is judged. Follow it for every model decision. If another document or instruction conflicts with this page, ask the owner before you act.

## Who it is for

The first user is the owner, on the private pages behind the access password. Build it so any player can use it later: nothing may depend on one account. The owner's accounts are listed outside the repository, in `.agents/artifacts/ranked-goals/owner-accounts.json` of the main checkout, because the repository is public.

## What the models must do

The goals can be met by several models, specialist models, or one shared model with several heads. All five are wanted; none waits for another.

1. **Runes.** Recommend the best rune page for a champion, overall and for a specific matchup.
2. **Champion select.** The user enters the side, the pick order, their own pick slot, the champions picked so far on both teams, and their champion pool. The model recommends the champion from the pool that works best with the user's team and against the enemy team. It accounts for the enemy picks that can still follow.
3. **Item value.** Estimate how much an item changes the chance to win: on average for a champion, and for a specific matchup. The estimate must separate the item's effect from the fact that players who are already ahead buy different items.
4. **Win probability.** Give the chance to win at three levels:
	- from the ten champions alone;
	- from the champions and the ten players' history, from Riot API data of the kind that op.gg and dpm.lol show;
	- live, at every minute of a game.
5. **Post-game rating.** Rate every player at the end of a game. Show a score and a breakdown by characteristic, so the user can see the main reasons a player scored high or low.

Extras the owner wants:

- **What-if replays.** Change an item or champion in a past game and show how the win-probability curve changes.
- **Decisive moments.** The three moments that decided a game, with the reason for each.
- **Pool gaps and bans.** The enemy compositions the user's pool cannot answer, and the bans that help this user most.
- **Patch report.** For each new patch, the champions, items and runes that got stronger or weaker, by measured effect.

## Decisions

- **Interface:** a private web page. The user enters a draft and gets picks, runes, items and win probability.
- **Champion pool:** read from the user's ranked history through the Riot API (games, results and recency per champion). The user can edit it.
- **Data source:** the Riot API only. Do not scrape op.gg, dpm.lol or other sites.
- **Rank:** train on every tier and region, and weight answers toward games near the user's rank.
- **Data:** train on every game that the rules on this page allow, from every region the collectors cover.

## Riot policy limits

Check each feature against Riot's developer policies before it reaches anyone but the owner. In particular:

- No stats of other players in ranked solo/duo champion select. The user's own history and champion-level statistics are allowed.
- No alternative to the official ranking, such as an MMR or Elo calculator. Player history describes earlier observed games; never present it as skill, hidden matchmaking rating or rank.
- No in-game advice that dictates a decision. Post-game analysis is allowed.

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
