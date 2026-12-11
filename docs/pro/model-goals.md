# Pro model goals

Pro answers two questions. How strong is each team today, and what does that mean for the competition it is playing in? These goals cover professional play. [Ranked model goals](../soloq/model-goals.md) cover solo queue.

## Current strength and history

- **Teams.** Rank the current lineups on one global scale. Let readers compare any two teams under the same conditions. Account for opponent strength, schedule, recent results, and lineup changes. Explain the biggest reasons for a difference or a move in rank.
- **History.** Chart strength and rank across the year. Let readers select a split, event, or date and see the evidence available then. Mark roster changes and keep earlier results with the lineup that played. A split or year selects a window on the chart. First place always means strongest at the selected date.
- **Players.** Show observed statistics only until a replacement ranking passes validation. List players alphabetically. Keep individual scouting and same-role style comparisons in the profile. Do not fall back to a legacy score. The longer-term goal is one validated ranking of players overall and within each role. Explain how each player performed given their opponents, teammates, champions, and resources. Show strengths and weaknesses with supporting games. Track players across transfers and role changes.
- **Regions.** Rank the strength of the leading teams and the depth of the full league separately. Show which teams and international results connect the regions. Flag comparisons that depend on a few series or an old roster.

### Team identity and matchups

- **Playstyle.** Describe how each team builds and uses leads. Show evidence for early pressure, teamfighting, objective control, and scaling. Identify teams with similar styles and explain which patterns they share.
- **Style matchups.** Find styles a team consistently struggles against. Check whether the matchup adds predictive value after accounting for team strength, side, and patch.
- **Side dependency.** Compare a team's performance on blue and red against similar opponents. Account for side selection where the competition records who chose the side.
- **Historical peaks.** Find each lineup's highest sustained strength and show when it occurred. Compare peaks across seasons only where the rating scale is comparable.

### Player scouting

- Show how often each player performs near their best. Compare typical performance, peaks, and variation with players in the same role.
- Identify players who excel on weaker teams. Account for teammate and opponent strength, and link to games that support the assessment.
- Show which champions each player has demonstrated in competition recently. Estimate which targeted bans leave the fewest credible alternatives for that player.

### Roster changes and player dependency

- **Transfers.** Estimate how much stronger or weaker the team became after a roster change. Compare the old and new lineups against the same opponents under comparable conditions. Flag simultaneous changes that make one player's contribution hard to isolate.
- **Player dependency.** Identify teams that rely heavily on one player. Estimate how much the team's chances change with a plausible replacement in the same role. Name the replacement assumption and show uncertainty. Leave the comparison open when the players almost always appear together and the evidence cannot separate them.

## Tournaments, splits, and schedule

Use one competition viewer for tournaments and splits. Show the participating teams, current standings or bracket, completed results, and the next step for each team. Keep official standings separate from model strength.

Name the next milestone and show each team's probability of reaching it. For example, a league team may be playing for a playoff berth, a Swiss team for a quarterfinal place, and a finalist for the title. Mark teams that have already qualified or been eliminated. Update the probabilities as results come in.

Matches combines Results and Upcoming. Upcoming lists upcoming matches for the selected tournament or split when the schedule is available. Link each fixture to its competition and show the teams, start time, stage, series format, and forecast where known. Mark undecided opponents and times. Do not list a simulated pairing as a scheduled match.

### Schedule difficulty and competition reviews

- Compare the difficulty of each team's completed and remaining schedule. Use the same reference team across schedules so stronger teams do not automatically appear to have easier draws.
- Compare actual wins with the sum of each team's pre-match win probabilities. Show who exceeded expectations and which series explain the difference.
- Include Swiss scenarios only for supported formats. Give each tournament and split a retrospective covering standout teams and players, disappointments, comebacks, and decisive games. Link findings to the results and forecasts behind them.
- Track whether teams and regions repeatedly exceed or fall short of expectations at international events. Set expectations from domestic evidence available before each event and account for the opponents faced.
- Show the professional champion meta by patch, league, and role. Compare pick and ban rates, draft priority, and performance. Distinguish frequent selection from evidence of strength.

### Qualification scenarios and match importance

- Show which results guarantee advancement, which keep a team in contention, and when it needs another team to lose. Let readers set hypothetical results and recalculate the remaining paths under the competition's tiebreakers.
- Rank upcoming matches by how much they can change the selected team's chance of advancing. Include matches between other teams. Show the probability under each possible result and the difference in percentage points, accounting for the remaining schedule.

## Forecasts and draft grades

- Estimate the chance of winning a game, a series, and the tournament. Use the actual format, remaining fixtures, draw restrictions, qualification rules, and tiebreakers. Explain when missing inputs or unverified rules prevent a forecast.
- Distinguish winning the next match from advancing. For example, a team can lose its next series and still make playoffs through other results.
- Highlight potential upsets before play. Compare the lower-ranked team's matchup forecast with its chance based on team strength alone. Explain what makes this opponent unusually favorable and how much evidence supports that difference.
- Grade drafts independently of the final score. Compare picks and bans with legal alternatives available at that turn. Account for side, patch, player champion history, composition, and any restrictions carried over from earlier games in the series.
- Show the teams' chances before and after draft with the same lineup assumptions. Explain which decisions changed the estimate most. A change in the forecast alone cannot prove a pick caused the result.

## How to judge the model

Before publishing a player ranking, define what it predicts. Test it on later games against simple role baselines, including players who change teams. Check whether it adds evidence beyond team strength and whether comparisons hold across roles, regions and sample sizes. Publish the limitations and withhold unsupported comparisons.

Publish a forecast history on the model accuracy page. Keep each prediction as it appeared before play, with its publication time, model version, and eventual result. Show accuracy, log loss, calibration, and sample size by competition and period. Count and explain missing forecasts so readers can judge coverage.

Test forecasts on later games using only evidence available at each prediction time. Compare log loss and calibration with the current model and a simple baseline. Check results by region, event, format, and roster stability. Evaluate draft grades against a forecast that already knows both lineups.

Show the data cutoff, sample size, uncertainty, and source matches. Distinguish a reconstructed historical forecast from one published before play. Keep hypothetical outcomes out of results and rating history. The [product specification](../product-specification.md) defines the evidence and publication requirements.
