# Rift Delta product specification

The web app has two sections. Pro covers professional competition. Coach is the private home of Ranked. This specification sets product boundaries and release checks. The [Pro goals](pro/model-goals.md) and [Ranked goals](soloq/model-goals.md) describe what the models should eventually answer. Treat a goal as available only when the relevant data, interface and validation are present.

## Pro

| Where to start | What belongs there |
| --- | --- |
| Rankings | One estimate of current team strength, history, results and roster evidence. Open a team to compare playing styles, inspect player statistics and follow source games. |
| Players | An alphabetical directory with role, league, season and name filters. Open a profile to inspect observed statistics, compare styles and read an individual scouting report. |
| Regions | Show the strength of leading teams separately from the depth of the league. Identify the international games connecting the leagues. |
| Matches | Results opens the historical series ledger. Upcoming opens the competition schedule, with live status, upcoming opponents and published forecasts where available. |
| Tournaments | Choose a tournament or split. Keep brackets, team reports and links to the schedule together. Offer a Swiss simulation only for an edition with supported rules and a verified field. |

Team strength describes the lineup at a given date. Keep the official table, historical results and simulated qualification scenarios distinct. A hypothetical score can change advancement paths in a scenario. It cannot change a team's published Power or its recorded history.

Until a player ranking passes validation, show observed measures and sample sizes only. A player's position on one measure describes that measure alone. Never rank the directory by a rating, combine the measures into a score or substitute a team result for individual performance. Retain the ability to read older snapshots and preserve the inputs used by the team model.

Reports group observed games by tournament edition or by league, year and identifiable split. Preserve team stints, role changes, missing statistics and source coverage. Do not silently substitute another competition if the schedule and report catalog cannot be joined. A retrospective can include games without a forecast. An archived forecast requires evidence of publication before play.

Game, series and tournament forecasts, draft grades, qualification paths, match importance and public forecast accuracy are goals. Publish each only where the data and competition rules support it. Record the model, cutoff, publication time and coverage for each forecast. Compare with simple baselines and prior model versions on later games.

## Ranked

Develop champion select, runes, item comparisons, postgame win probability and individual match ratings in parallel. Use Riot API records, timelines and user input. Do not require video or fill gaps with inferred intent. See the [Ranked evaluation rules](soloq/model-goals.md#how-a-change-is-judged) before changing a model.

- **Champions** holds champion research and scaling. Show patch, role, population and sample coverage. The build goal is to compare common and adjusted choices for a champion, starting against the field and adapting to the selected matchup and lineups.
- **Profile** holds the player's ranked history and champion pool. The lookup works on the development server. Keep personal results distinct from population evidence. The draft adviser should take its editable pool from this profile.
- **Draft** should update as the user enters picks, bans, positions and optional hovers. After lock, show a rune page and suggested build. Follow the limits on teammate information in the Ranked goals.
- **Review** should reconstruct match odds after the game and explain each player's performance and impact separately. Pro player rankings have a separate validation requirement.
- **Methodology** holds model evaluation, including the game-state model's held-out results, calibration, coverage and limitations. Keep short caveats beside the estimates they affect.

Compare rune pages and purchases outside a match in adjusted percentage points with uncertainty. Use information available at the decision, compare affordable alternatives and account for pre-existing advantages. Show what remains uncertain when groups differ or evidence is sparse. An observed association alone cannot establish cause.

## Delivery boundaries

The current product is web only. A Windows and macOS companion, overlays and automatic match detection, recording and video uploads, and automatic video analysis are future ideas. Each needs its own permissions, privacy review and evidence before development. Keep preparation and review usable without them.

Consider monetization, billing and usage quotas only after the owner has used the web workflows in real games and reviewed the results. Keep evidence, limitations and privacy controls accessible. No price or quota has been set.

## Shared data and analysis foundation

### D-01: logical entities

Proposed contracts, independent of database and service layout.

| Entity | Responsibilities and boundaries |
| --- | --- |
| Person/player and game account | Stable identity, aliases and verified links. Account source/platform ID, display history, ownership and access. |
| Organization/team and lineup | Organization aliases. Player/team/role membership and effective dates. Observed versus officially confirmed status. |
| Competition, series, game | Season/region/rules/structure/schedule/bracket, separate outcomes and participant/timestamp/format/source context. |
| Player-game observation | Champion, role, items, metrics, timeline availability and field coverage. |
| Draft state/action | Picks/bans/order, participants, legal restrictions and cutoff. |
| Patch | Versioned champions, items, runes and source coverage. |
| Metric definition | Formula, unit, aggregation, eligibility, population and limits. |
| Analysis snapshot | Model and data versions, scope, provenance, outputs, generation and coverage timestamps. |
| Purchase opportunity | Gold, inventory and alternatives known at the decision. |

### D-02: source contracts and coverage

Provider contracts cover fields, history, updates, identity, errors, rights, rates and retention. Existing integrations grant no further commercial rights. Map field coverage to features. Final inventories establish no timing, and incomplete drafts establish no exact order. Data Dragon provides versioned assets with possible patch lag (17 October 2026 source check [P2]).

### D-03: identity and temporal correctness

Use stable source identifiers and reviewed canonical mapping with aliases, conflicts and reversible corrections. Record event and observation timestamps. Keep historical reconstruction distinct from evidence available at an earlier cutoff. Authentic historical forecasts require demonstrable pre-play publication.

### D-04: metric contracts

Define each published metric's formula, unit, aggregation, sample eligibility, missing-value semantics, comparison population, patch/window, interpretation direction and observation versus model adjustment. Missing is distinct from zero. A per-game ratio average differs from a pooled ratio. Per-metric source coverage matters. Diagnostic and model feature semantics remain distinct. Explicit validation precedes composite-score changes to avoid duplicated correlated evidence.

### D-05: processing and publication

Publish compatible versions from retained sources. Validate identities and coverage. Show freshness, source health and content changes separately. Preserve pinned historical evidence and the last valid result. Corrections, backfills and retries must reconcile without counting a game twice. Verify that incremental results match a full rebuild.

Use retained or fixture data locally. Provider collection, production activation, bucket changes, deployment and deletion require explicit authorization. A schedule establishes match status only. Check inputs, identities, publication evidence and competition rules before activating forecasts.

### D-06: privacy and lifecycle

Separate public observations from account-authorized data in retrieval, exports, caches, logs and jobs. Decide retention, deletion, unlinking and correction policies before storing private profiles. Public links must never expose private histories or credentials. Verify account ownership where access depends on it. Protect private pages and their data on the server.

## Interface and engineering principles

Keep the selected role, season, patch and competition across related views where supported. Explain scope changes. Put the answer and its limits first. Let readers inspect definitions and sources without a chat interface.

Support keyboard navigation, visible focus, reduced motion and narrow screens. Charts need readable axes, units, scope, sample size, distinctions beyond color and a text or table alternative. Distinguish loading, empty, stale, partial, unsupported, private and failed states.

Keep ingestion, analysis, publication and display separate. Run expensive analysis offline. Avoid loading every profile or historical game to answer one question. Test new routes against the startup bundle budget.

## Evidence, permissions, and release quality

### Historical policy checkpoints

The source specification recorded a limited primary-source check dated 17 October 2026. These dated observations grant no current approval. Recheck the policies and source rights for each dependent release.

- [P2] Recorded restrictions on official skill-ladder replacement, MMR/Elo calculators, deliberate hidden-identity disclosure, decision-dictating apps and unknown game-session information. Public custom-match history required specific opt-in, otherwise access limited to the player through Riot Sign On (RSO). RSO required production-level API access.
- [P1] Recorded product registration/review, Approved or Acknowledged status for monetization, useful free tier, paid added value and no betting/gambling.

Ratings, live assistance, private-match sharing and paid access require feature-specific policy review. Separately review third-party datasets, video, logos and redistribution rights with provider or qualified adviser. Product approval, data rights, agreements, and account authorization are separate gates. A name change, research label or existing implementation grants no permission.

### Methodology validation

| Area | Release evidence |
| --- | --- |
| Descriptive metrics | Independent fixtures, units, missing/zero, aggregation and coverage. |
| Rankings | Defined target, stated baselines, sensitivity, historical scope, uncertainty and eligibility. |
| Forecast | Chronological evaluation, prior-information checks, calibration, Brier/log loss and contextual breakdown. |
| Draft | Legal state reconstruction, cutoff, sparse samples and team/draft separation. |
| Items and runes | Comparable decision points, pre-decision covariates, overlap, uncertainty and checks on later games. |
| Personal improvement | Matched opportunities before and after a change, with source games. |
| Access | Private routes, data requests, session expiry, cache isolation and redaction. |

Independently review consequential scoring and simulation changes. Record the baseline, evaluation window, limitations and rollback path. A gain in predictive accuracy alone cannot validate a recommendation.

## Primary sources and observation dates

Historical sources checked 17 October 2026. Recheck before dependent release.

- [P1] Riot general developer policies for registration, monetization, free access, added value and gambling restrictions.
- [P2] Riot League of Legends documentation and policies for game-integrity and rating restrictions, custom-match access, RSO and Data Dragon versioning.

[P1]: https://developer.riotgames.com/policies/general
[P2]: https://developer.riotgames.com/docs/lol
