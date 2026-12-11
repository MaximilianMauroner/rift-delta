# League of Legends intelligence platform specification

Product foundation v0.2, 17 October 2026, for product owner Maximilian Mauroner. The [product purpose](product.md) explains the relationship between esports intelligence and scouting, build optimization, personal analytics, and a Windows and macOS companion.

## Status and scope

U requirements record confirmed owner intent. E, B, P, C, V, D and X define proposed capabilities and acceptance. Gated features need verified data, methods, permissions, platform support and activation approval. Historical observations apply at their stated date. Delivery order, stack, deadlines, staffing, formulas, prices and quotas remain open. Implementation status requires separate evidence.

Scope includes shared accounts, saved work, historical analysis, scouting, monetization and replay/video. Client integrations, account authorization, overlay, capture, imports, match detection and game-phase features need separate review and measurement. Manual workflows work independently. Bound initial champion, mechanics, league, format, region, queue and history coverage. Full live-game intelligence, automatic video analysis and unrestricted private scrim access are outside the minimum. Target Windows and macOS and label single-platform betas. Linux and mobile are excluded.

DPM.lol, Coachless, Porofessor and the supplied screenshot establish experience references only. Feature availability, performance, rights and comparison baselines require evidence.

### Confirmed intent

| ID | Owner intent |
| --- | --- |
| U-01 | A cohesive system of connected tools. |
| U-02 | Esports tracking and team and player statistics. |
| U-03 | Team and player rankings, graphs, strengths and weaknesses. |
| U-04 | Evaluate and rank drafting performance. |
| U-05 | Player and team history influences calculations and scouting. |
| U-06 | Automatic tracking and updates wherever feasible. |
| U-07 | Effective builds for a champion, rotation, and combat duration. |
| U-08 | Build development from levels 1 to 18 and situational power spikes, including a level-14 fight. |
| U-09 | Personal performance and skill-related review inspired by DPM.lol and Coachless. |
| U-10 | Connect professional competition, ranked players, scouting, itemization, leveling, pathing, and video. |
| U-11 | Useful free access, with paid depth, usage, or service tiers. |
| U-12 | Installable, resource-efficient Porofessor-style alternative on Windows and macOS connected to the platform. |
| U-13 | Incorporate the existing `lol-esports-ranking` project. |

## Existing foundation and lasting constraints

The 17 October 2026 selected-file assessment recorded team/player ratings, league context, history, descriptive metrics, competition tracking, automated processing, provenance, gated forecasts, unsupported tournament calculations and schedule-derived status. It established no production availability, accuracy or completed extensions. Current tests and release evidence establish implementation behavior.

Preserve source/snapshot meaning, dated identity and traceability. Scoring-input changes require explicit validation. Neutral draft context establishes no grade. Production refresh, collection, publication, configuration, deployment and cleanup require authorization. Forecast activation requires complete identities, inputs, publication evidence and verified rules. Schedule status establishes no live telemetry.

## Esports intelligence, competition tracking, and scouting

The [Pro model goals](pro/model-goals.md) define the current ranking and competition scope. The [Ranked model goals](soloq/model-goals.md) govern solo queue. The standalone damage simulator and its web API are retired. Combat calculations below describe possible offline analysis.

### E-01: team profiles and overview reports

U-02, U-03, U-05, U-13. A team profile identifies competition and region, selected window, observed lineup, record, strength, trend, and freshness. Offer organization, season, and lineup scopes without implicit pooling. Include domestic and international results, opponent strength, history, recent form, champion tendencies, side/pick order, and supported gameplay metrics. Preserve dated lineup changes.

Report areas include a header with identity, scope, strength and separate validated draft grade, summary cards for record, international record, early-game metric, rank and freshness, and an evidence-linked summary. The player table provides role, champion history, ratings, context, games, metrics and strengths and weaknesses. Show draft trends and signatures by window, side and pick order, series game position, sample and results, defined unusual picks and outcomes. Link matches, players, comparisons, methodology and video. Grade/percentile scales, thresholds and formulas remain open. Missing coverage is unavailable.

**Acceptance.** Open a team, select context and actual sample, inspect players and trajectory, and trace material assessments to definitions and records.

### E-02: professional player profiles

U-02, U-03, U-05, U-13. Evaluate players across time, role, champion, organization and competition. Preserve canonical identity, aliases, dated teams/roles, observed appearances and verified accounts. Filter by season, event, team, role and champion. Champion history includes frequency, recent use, samples, role, opponent context, results and distributions. Distinguish historical breadth from currently demonstrated competitive pool. Keep observed stats, adjusted estimates and reviewer notes distinct. Comparisons state current role, career, latest team or selected window. Verified ranked links open personal analysis, separate from professional outcomes.

**Acceptance.** Follow a transfer or role change without duplicate identity or misattribution, compare within stated scope, and inspect evidence.

### E-03: ratings, rankings, and uncertainty

U-03, U-05, U-13. Maintain separate meanings for team strength under reference conditions, individual contextual performance, recent deviation from baseline, game/series outcome probability, draft advantage relative to alternatives and player context, and metric percentile within a reference population. An overall rating identifies version, scope, uncertainty, samples and components. Rank displays identify eligible population and ties or practically indistinguishable estimates.

Distinguish filtering a global scale from recalculating on event-only evidence. Distinguish historical reconstruction from demonstrable pre-play publication. Keep new, inactive, weakly connected, low-volume teams and sparse player samples visible with appropriate precision and eligibility. Apply feature-specific policy review to all skill-like measures, including scouting ratings.

**Acceptance.** Explain rating meaning, distinguish forecast probability, and inspect ranked, provisional and unavailable cases.

### E-04: strengths, weaknesses, graphs, and comparisons

U-03, U-05, U-13. Reveal patterns in laning, resources, damage/resource balance, vision, champion familiarity, objectives and variation. Define and independently validate advanced lead-conversion, fight-execution and effective-vision measures. Candidate visuals include rating/rank histories, distributions, paired charts, champion/patch heatmaps, matchup matrices, draft frequencies, and resources/output plots. Radar summaries retain inspectable values.

Every metric display states units, interpretation direction, population, patch/window, samples, coverage, and raw or adjusted status. Contextual role assignments and champion styles affect interpretation. Compare matching scopes or warn when comparing unlike roles, patches, queue types or competition levels.

**Acceptance.** Compare entities using consistent definitions and reach the observations supporting graphs and labels.

### E-05: draft intelligence and preparation

U-04, U-05. Evaluate decisions relative to players, patch, opponent, and legal alternatives. Draft history retains picks, bans, order, known roles, side, game/series position and verified format restrictions, including applicable cross-game champion restrictions. Preparation shows proficiency, team tendencies, contested and flexible picks, unusual picks and opponent-specific patterns, with raw counts/results beside adjustments.

A point-in-time draft model uses known participants, prior champion histories, patch, available champions, composition and legal constraints. Future results are excluded. Distinguish composition tradeoffs (damage, range, engage, scaling and target access), player feasibility (familiarity, roles, uncertainty), and model assessment relative to alternatives. A possible draft-contribution measure compares pre-draft with draft-conditioned probability under fixed player/team baseline. It requires a defined target and validation. The difference establishes no causal pick value. Compare season and recent draft trends, sides, pick order and signatures. Define the population and threshold for off-meta. Disclose sparse samples.

**Acceptance.** Replay a draft state, inspect relevant histories, compare legal alternatives and explain the assessment independent of match outcome.

### E-06: scouting workspace

U-02, U-05, U-10. Candidate search, shortlist, compare, saved filters, notes and shareable reports support role, competition, champion, window, activity and available metrics. Candidate reports separate observations, adjusted estimates, supporting matches/clips, reviewer interpretation and unresolved questions. Fit requires a stated role or team need. Ranked evidence adds champion/practice context without automatic priority over organized competition. Verify alternate accounts. Private organization notes, uploads and lists are candidate paid-workspace features and stay out of public profiles and shared training datasets by default.

**Acceptance.** Create a reproducible candidate comparison and report with verified identity, authorized evidence, defined scope and separate private commentary.

### E-07: competition tracking and forecasting

U-02, U-06, U-13. Competition views include schedules, results, brackets, standings, historical events, participating entities, source freshness and unresolved results. Distinguish schedule-based estimates from confirmed status. Forecasts identify outcome unit, cutoff, rating basis, roster assumption, format, side treatment and source state. Verified rules govern draws and tiebreakers. Unsupported cases have specific reasons. Series-score conditioning describes completed game wins, not full game-state prediction. A hypothetical result stays out of actual history. Scenario workspaces can fix outcomes with frozen inputs and reproducible runs. Visually separate observations, probabilities and assumptions.

**Acceptance.** Follow an event, inspect its teams, and reproduce available forecasts with unsupported cases explicitly marked.

### E-08: automatic reports and updates

U-02, U-06, U-13. A report identifies last source check, latest covered match and analysis generation separately. Automatic summaries reference their snapshot and regenerate or invalidate after corrections. Narrative generation is optional. Deterministic summaries suffice for core reports. Generated text needs evidence and must not invent missing statistics or causal explanations.

**Acceptance.** New matches and corrections update versioned reports auditably through source records. Failures preserve the last valid dataset and display the new health warning. Existing refresh and publication guarantees are enforced by implementation contracts and tests.

## Build tracking and gameplay optimization

### B-01: scenario definition

U-07. Compare item and ability choices for a defined champion and situation. A named, editable rotation or behavior profile defines default execution. Define the scenario through these input groups.

- Champion, role, map/mode, patch and mechanics version.
- Player level, ability ranks, inventory, budget, health/resources, relevant stacks/cooldowns, runes/spells/buffs and supported modifiers.
- Target champion or synthetic target, level, health, defenses, shields and effects.
- Duration, attacks/abilities, uptime, hit assumptions, movement and switching.
- Current items, permitted sales, inventory slots, candidate items and future gold assumptions.
- Burst, sustained damage, time to kill or other implemented objective.

Bound the first release to supported inputs. Unsupported mechanics must block affected results or show a visible limitation. Defaults provide a usable starting point and advanced controls expose all effective assumptions.

### B-02: combat simulation

U-07. Model supported attacks, abilities, item effects, cooldowns, resources, mitigation and event order over the actual duration. Outputs include damage by source/type/over time, executed attacks/casts, resources, total and time to kill when the target dies. Disclose DPS denominator and inactivity. State stochastic treatment (expected value, sampled distribution or deterministic). Sampled runs need reproducible seeds. Expected damage does not guarantee a kill. Claims about survival, utility, heal, crowd control, target access or team value need explicit input/behavior models, with defensive stats or limitations otherwise.

**Acceptance.** Reproduce scenarios and inspect event breakdown. Independent mechanics fixtures establish arithmetic and timing within documented tolerances. Separate arithmetic accuracy from forecast confidence.

### B-03: feasible purchase-path optimization

U-07, U-08. A path is ordered legal inventory transitions carrying owned items, component upgrades, budget, capacity, purchase restrictions and sale return forward. Checkpoint optimization compares feasible buys for one fight. Path optimization compares sequences across several checkpoints under declared future income and timing. Expose early versus late weighting or non-dominated alternatives. Record search method, coverage, stop condition and duration. Claim only the best result found under constraints unless global optimality is proven.

**Acceptance.** Each recommended inventory is reachable from its predecessor, spends reconcile, and users inspect both immediate consequences and later checkpoints after a deviation.

### B-04: levels 1 through 18 and power curves

U-07, U-08. Compare progression by level, gold and time. Time requires observed history or a declared trajectory. Candidate views are purchase timeline, output vs gold, level/checkpoint, damage over combat time, and crossovers between paths. Include intermediate components, ability-rank changes and actual item completion checkpoints. Align axes and conditions or label different budgets/defenses.

**Acceptance.** Inspect a complete level-1-to-18 scenario with visible gold/time assumptions and identify where purchases or leveling change the advantage.

### B-05: situational fight windows

U-07, U-08. The illustrative required workflow uses a supported ADC at level 14, current inventory and gold supplied or observed, eight-second fight against a defined frontline or lower-defense target or both, with an existing path toward a completed item. Compare that path with the strongest affordable immediate alternative found and supported defensive/target-specific alternatives. Report cost, gold remaining, output, supported defense, and later completion delay under stated income assumptions. Check sensitivity to duration, uptime, target defenses and budget. This example sets no fixed numeric result or default.

### B-06: observed build tracking

U-01, U-05, U-07, U-10. Show observed components/items and sequences, available purchase times, skill order, runes, samples and results with patch/champion/role/queue/competition scope. Keep ranked, professional and other samples separately selectable. Link original matches and import available states into scenarios. Distinguish purchase popularity, observed association and simulation. Observational comparisons need relevant game-state controls and must account for survival/income selection in completed-item statistics. Win-rate association establishes no causal value.

**Acceptance.** Inspect a real build sequence, its timing/sample limits, and create a simulation from it.

### B-07: personalization from player history

U-01, U-05, U-07, U-10. Use history to choose gold/level trajectories, recurring purchases, familiarity and relevant situations. Infer uptime or skillshot performance only from suitable evidence, otherwise editable input. Identical combat and inventory inputs produce identical mechanics across accounts. Present reference and player-informed scenarios, explain the observed input difference and allow overrides, including behavior the player wants to change.

**Acceptance.** Reproduce both scenarios and trace changed assumptions to supporting history.

### B-08: saved scenarios and cross-product use

U-01, U-05, U-07, U-10. Store champion, patch, full inputs, versions, search configuration, output and evidence links with original permissions. Mark old patches historical until rerun or regenerated. Match purchase imports use available fields. Label comparisons using later enemy information as hindsight. Distinguish point-in-time analysis.

**Acceptance.** Reopen from any relevant module, reproduce the original version or rerun a new patch without overwriting history.

## Personal performance analytics

### P-01: player identity, accounts, and history

U-05, U-09. One persistent person profile can link authorized, verified game accounts with source identifiers, aliases, region/shard and separated competition contexts. Offer account or combined views. Account discovery alone does not establish ownership. Consistently apply queue/mode, role, champion, patch, season and date filters to summaries and matches. Rank history uses observed official records. Display actual coverage, last successful update and gaps.

**Acceptance.** Connect an eligible account and inspect covered/missing history without duplicate or misattributed matches.

### P-02: match-history and match-detail review

U-05, U-09. Move from aggregate patterns to games. Match list includes outcome, champion, role, stats, items, runes and time. Details add teammates/opponents, purchase/skill-order timeline and sourced event/position data. Keep result and personal performance distinct. Timestamped events identify observed, reconstructed, manual or video-detected evidence. Missing precision stays missing.

**Acceptance.** Open a match from a graph, inspect evidence and send a purchase or event to its analysis tool.

### P-03: descriptive and contextual performance analysis

U-05, U-09. Show raw metrics, distributions, within-player trends and cohort comparisons. Candidate metrics include farm, early advantage, resources, damage context, participation, death timing, vision, familiarity and supported objective behavior. State comparison factors such as role, champion, patch, queue, rank band and sample window, including omitted factors.

Separate descriptive observations, relative cohort standing, longitudinal change, adjusted difference from stated expectation, and predictions based on prior information. Overall performance summaries expose dimensions and uncertainty. Claims about hidden MMR or true rank are outside scope. Review numerical skill-like assessments for policy and method before release.

**Acceptance.** Distinguish observations from adjustments and inspect comparison population and evidence.

### P-04: recurring strengths, weaknesses, and change

U-05, U-09. Patterns identify window, evidence both supporting and contrary, definition and confidence. Investigate changes in champion mix, role, patch, opponent or context before inferring ability change. Phrase plausible explanations as hypotheses when causal evidence is absent. Gameplay records establish no personality, motivation or intent.

**Acceptance.** Each strength/weakness links to games, meaningful sample and separated observation/interpretation.

### P-05: improvement workflow

U-05, U-09. Choose a small number of active focuses with observable measures, save example matches/clips and inspect later comparable samples. For example, establish a purchase-timing baseline, inspect games, test another path and review later games in similar context. Show real metric and sample. Observed improvement establishes no causal effect of the product.

**Acceptance.** Record a focus, attach evidence and review the next sample with unchanged definition and scope.

### P-06: champion, build, and scouting connections

U-05, U-09, U-10. Champion history connects to observed builds and saved simulations. Match review opens actual inventory scenarios. Verified professional identities link to esports profiles with separate competition types. Reuse definitions and evidence in scouting while respecting permissions and sharing choices. Private notes/video stay private by default.

**Acceptance.** Authorized matches and people preserve identifiers, calculations and permissions across personal review, esports, builds and reports.

## Lightweight Windows and macOS desktop companion

### C-01: installed application and product role

U-01, U-06, U-12. Provide an installed interface to shared profiles, histories, metric definitions, simulations, reports, accounts and permissions. Identical web and desktop analysis agrees on version, inputs and result. Preparation and post-game review are core. Client awareness, capture and game-phase integrations remain optional. Other launchers, advertising or unrelated background services and copying every competitor feature are outside scope.

Define supported OS versions, architectures and feature differences before release. A normal window, user-controlled background mode, optional tray/menu-bar entry and explicit quit have distinct lifecycle behavior. Autostart is opt-in. Quit stops helpers.

**Acceptance.** Installations on both supported platforms open the shared profile, saved build and match review. Exercise lifecycle behavior independently on each. Disclose unsupported native features.

### C-02: account access, authorization, and local security

U-01, U-06, U-12. Share platform account, entitlements, workspace roles and verified player links with the web product. Detected game identity is an observation without ownership, private access or automatic identity-switch authority. Reviewed authentication uses platform-protected credential storage, short-lived access, revocation, account switching and sign-out. No Riot password collection or embedded provider secrets. Protect tokens, client credentials, local authorization files and private responses across logs, diagnostics, sharing and sync. Use narrowly scoped local access, authenticated bridges and local-only endpoints by default.

Account-link consent is independent of notifications, client access, capture, microphone and uploads. Declined optional permissions leave manual workflow usable. Switch accounts only with previous private caches cleared or isolated.

**Acceptance.** Same authorized identity across interfaces, tested logout/revocation/cache isolation, usable manual fallback and secret-free diagnostics.

### C-03: permitted client integration and match lifecycle

U-01, U-06, U-12. Use small platform adapters for the exact states and fields needed. Prefer bounded event-driven updates. Where polling is required, define cadence, backoff, cancellation and work ceiling. Idle mode requires no repeated unrelated process/file scans. Use permitted interfaces, read-only by default. Protected game-memory inspection, code injection, anti-cheat evasion, hidden identity disclosure and gameplay automation are outside scope. Feature-specific review establishes permission.

| State | Behavior and fallback |
| --- | --- |
| Client/game absent | Dormant integrations, manual profiles and saved work. No high-frequency discovery. |
| Account unresolved | Offer authorized resolution or manual selection. Name alone never verifies ownership. |
| Lobby/preparation | Profile, champion history and saved plan with supported fields and permitted features. |
| Champion select, if supported | Reviewed informational features only. No hidden-player identification. |
| Game starting/active | Enter quiet mode. Suppress heavy optional work. Separate gate for live assistance. |
| Game ended, data pending | Explicit pending state, bounded retries. Wait for complete source record. |
| Match data available | Validate person/match identity, link canonical review, avoid duplicate imports or charges. |
| Disconnected/broken | Manual navigation, explicit capability failure. Discard stale current context. |

Document adapter fields and support per OS. Isolate adapter failures and support independent disablement after game/client changes.

**Acceptance.** Per-platform state transitions, disconnects, account changes, retries and stale events pass integration tests. Manual workflow remains complete without integration. Inferences stay within observed evidence.

### C-04: preparation, saved builds, and profile access

U-01, U-07, U-09, U-10, U-12. Show active profile, relevant recent performance, selected champion history, saved builds/leveling plans and permitted research. Esports/scouting remain reachable without loading complete tournament data at startup. Plans carry patch, scenario, date, mechanics support and observed/simulated/manual origin. Old plans remain labeled historical. Compare a small set, inspect assumptions, pin and open complete web analysis.

Item-set or rune import is gated by permitted interfaces and platform support. Preview, require explicit action, report outcome, preserve unrelated configurations. No automatic buys, spell selection or gameplay execution.

**Acceptance.** Reopen web-saved profile/build with original scope, compare alternatives, preserve across sessions. Unsupported import remains unavailable.

### C-05: quiet in-game mode and optional display features

U-01, U-07, U-09, U-10, U-12. Game entry keeps optional overlay, recording, live advice, focus changes and repeated alerts off by default. Suppress heavy jobs and offer manual quiet mode where detection is unavailable. Each overlay needs explicit permission, measured compatibility/cost, defined content and timing, dismiss and off switch. User-pinned preparation references are candidates for review. Live purchases, pathing, champion-select assessment and current-session information require individual review. Keep hidden and previously unknown information private.

Test display modes, monitor changes, scaling, resolution, focus and approved hotkeys per supported OS. Hotkeys are narrow and opt-in, excluding general keystroke recording. Failures cannot disrupt gameplay or quitting.

**Acceptance.** Quiet mode meets game-impact and process budgets with optional features off. Enabled overlay has independent review, platform evidence and reliable off switch.

### C-06: post-game review and processing handoff

U-01, U-07, U-09, U-10, U-12. Confirm a match and data readiness before opening the canonical web-equivalent review. Include outcome, personal metrics, sourced purchases/leveling, recurring patterns and evidence. Missing fields stay missing. Import available purchase state into the shared simulator, save findings to an improvement focus or authorized report. Submit heavy history, video and search work through shared bounded jobs with progress, cancellation, quota impact and failure states.

Offer one optional review-ready notification. Persist a pending review pointer across restarts and reconcile jobs after outages before resubmitting uploads or paid work.

**Acceptance.** Completed game becomes review, saved purchase scenario and optionally improvement note. Duplicate client events, pending data, canceled jobs, restarts and network outages cause no duplicate matches or charges.

### C-07: shared work, synchronization, and bounded offline access

U-01, U-12. Synchronize saved builds/comparisons/notes/reports and relevant preferences through versioned records with retained permissions. Device-local paths, display placement and grants stay local. Secrets and OS grants are never synced. Cache bounded recently opened public or deliberately selected personal material with source date, patch, version and offline/stale labels. No promise of fresh or complete history or all server calculations offline.

Offline edits retain a base revision, surface conflicts and reauthorize queued operations on reconnect. Revocation prevents future server access. A disconnected copy cannot be remotely erased instantly. Default to no offline private-team reports or recordings until reviewed retention/cache policy exists. Bound cache size and age, allow clearing and safe unlinking. Document legitimate paid-data expiry and prohibit new paid jobs after entitlement expiration. User-owned notes follow explicit ownership/export policy.

**Acceptance.** Web/desktop round trip preserves versions and access. Concurrent edits, stale/offline state, sign-out and access changes are tested across caches and queued work.

### C-08: resource efficiency and performance budgets

U-01, U-12. Benchmark the full process tree, including shell, renderer, helpers, updater, capture and analysis workers. Measure network and server cost separately. Use lazy load, bounded caches and polling, cancelable jobs, dormant optional modules and subscription cleanup on close. Large local search, bulk sync, video decoding and recording stay off during play by default.

| Test mode | Required measures and acceptance |
| --- | --- |
| Cold start | Useful-UI latency, peak RAM, CPU, disk/network work with representative account. Approved startup ceiling. |
| Idle/background | Stable RAM, CPU wakeups, disk/network and helper count. No continuous expensive unrelated work or unbounded growth. |
| Preparation | Profile/build latency, peak RAM, canceled-request cleanup. No unrelated history load. |
| In game, optional features off | Whole-process RAM/CPU/GPU, frame-time, network/disk. Quiet-mode and game-impact thresholds. |
| Optional overlay | Incremental RAM/GPU/CPU, focus/input, game frame-time. Independently measured, complete disablement. |
| Optional recording | Added resources, quality, disk growth, upload backlog. Opt-in budget, storage limits and interruption behavior. |
| Post-game | Time to usable results after source available, peak use and progress. Bounded local work and responsive UI during remote jobs. |
| Repeated sessions | Repeated games, sleep/wake, reconnects and window reopens. No monotonic leak, duplicate workers or orphan jobs. |
| Exit/uninstall | Remaining processes, tasks, credentials and caches. Quit ends work, uninstall honors chosen retention. |

Record build, OS, hardware, enabled features, representative dataset, duration, measurement definitions, distributions and peaks. Define OS memory counters explicitly. Compare repeatable game sessions with and without companion and report variability, frame-time, low-frame-rate measures and average FPS. Sustain sessions before concluding no leak.

**Open budgets (Q-10).** MB, CPU, GPU/frame-time, startup, disk, network and battery targets must be chosen from representative workflows/devices before release tests. Lightweight, zero FPS impact and competitor superiority claims require equivalent reproducible evidence.

**Acceptance.** Approved numerical budgets pass in all shipped modes across both supported platform matrices. Keep sustained-session evidence. Measure expensive optional features separately and verify off switches.

### C-09: replay, recording, and video connections

U-10, U-12. Baseline opens linked recordings, external timestamps and authorized clips without capture. Later permitted local recording/bookmarks connect to canonical match and game clock. Missing recordings leave notes. Recording, replay buffers, screen/mic/game audio capture and uploads have separate controls. Capture is opt-in with active indicator and immediate stop. Match review alone grants no desktop or mic capture permission.

Define quota, retention, local save path, low-storage behavior, upload limit, interruption recovery and ownership. Defer encoding/indexing/uploads during play unless a separately benchmarked user-enabled mode exists. No private footage upload or training reuse by default. Reuse web evidence service and job accounting. Capture support differs by OS independently of ordinary statistics and manual clip links.

**Acceptance.** Open authorized evidence at reviewed time, inspect/control capture/storage/upload, capture-off workload dormant and core companion usable without recording.

### C-10: settings, notifications, accessibility, and diagnostics

U-10, U-12. Provide controls for startup/window/quit/background/quiet/refresh/notifications/shortcuts/overlay/recording/upload timing/cache/account/workspace/diagnostics. Defaults favor quiet, low-resource use. Keyboard navigation, readable scaling, visible focus, textual/table chart alternatives, reduced motion and adaptive window layout support varied screen sizes.

Local status shows integration health, freshness, active jobs, enabled modules and resource evidence if available. Errors identify affected feature and recovery without disabling security. User-initiated diagnostic bundles are reviewable and redacted, with versions/error codes and no tokens, private reports, footage or unrelated process information. Keep diagnostics independent of recording and usage telemetry.

**Acceptance.** Disable every optional background feature, understand unavailable integrations, export safe diagnostic report and complete main workflow by keyboard.

### C-11: packaging, updates, and maintenance

U-12. Versioned installers have OS/architecture/integration support matrix, known limits and platform signing/distribution checks. Signing keys and provider secrets stay in controlled release infrastructure. Authenticity/integrity-checked updates preserve compatible user settings, with documented recovery. No automatic install/restart in game or implicit new permission grant. Where detection is unavailable use explicit defer/install choice.

Version service contracts and local schemas, define supported versions and degradation for incompatible/security-sensitive versions. Rollbacks cannot revive revoked access or misuse newer saved data. Disable broken adapters independently. Failed updates restore usable supported app or a specific recovery screen. Uninstall removes helpers/startup entries, offers local data choice and preserves account/cloud reports absent explicit separate deletion.

**Acceptance.** Installation, upgrade, interruption, unsupported version, logout and uninstall pass per supported platform. Keep signed artifact and recovery evidence, including no unsolicited in-game restart.

### C-12: minimum desktop release and acceptance matrix

U-01, U-12. The minimum complete companion installs on Windows and macOS, shares platform sign-in, manually selects an authorized profile, opens a saved build, enters explicit quiet mode, reviews a completed match, synchronizes a note/scenario and quits cleanly. Automatic client detection can join after its gate. Overlay, recording, automatic video, local models, item/rune import and live recommendations are optional, separately gated.

Release evidence covers each OS target's user journey, support matrix, accounts, permissions, freshness, offline behavior, updates, cancellation, metering, accessibility and full-process measurements. Client absent and permission denied are ordinary states. Label single-platform beta until both pass the same core gate.

**Acceptance.** Complete preparation-to-review across advertised platforms with identical shared analysis, measured budgets and manual fallback.

## How the categories work together

### Connected workflows

| From | To | Shared context |
| --- | --- | --- |
| Esports player | Verified ranked profile | Person/account identity, separate competition contexts. |
| Draft history | Champion evidence | Champion, role, patch, participant, pre-draft cutoff. |
| Personal/pro match | Purchase simulation | Observed inventory, available gold/level, time, patch, known opponent state. |
| Saved scenario | Actual match comparison | Constraints, mechanics version, compatible samples. |
| Scouting comparison | Clips and games | Metric, sample, evidence and permissions. |
| Tournament forecast | Team strength basis | Snapshot/model/config, roster, identities, cutoff. |
| Improvement focus | Later games | Stable definition, scope, dated baseline. |
| Web preparation | Companion plan | Authorized account/workspace, person/champion, patch, revision. |
| Desktop completion | Personal match review | Canonical match, readiness, participants, idempotent job reference. |
| Desktop purchase review | Shared build simulation | Observed state, cutoff, version, usage. |
| Optional bookmark/capture | Gameplay moment | Match/video, clock offset, consent, recording availability. |
| Desktop review note | Web/private report | Saved version/evidence, conflict handling, permissions. |

### Distinct entities and common evidence

Organization, lineup, person, account, game, series and event are distinct. An analysis reference records question, entity/context, selected data, version, result, assumptions, limits and source evidence. Reports refer to shared results and can signal a newer version while retaining original evidence. The context boundaries in E-02, B-06, C-02 and C-03 apply to all consumers.

### Integration acceptance test

Follow an esports player to verified account and match, create a valid purchase scenario, save it, reopen on Windows and macOS, add authorized review note and attach evidence to a web report. Preserve person, match, patch, source, calculation version and permissions. A second journey opens a saved plan on companion, prepares, enters quiet mode, observes completed game with pending data, reviews once data arrives and synchronizes a focus. Exercise both OS targets, revoked access, old patch, offline mode, duplicate events and interrupted jobs.

## Replay, video, pathing, and leveling

### V-01: evidence navigation

U-10. Start with external video links, manual timestamps/annotations and available structured events. Companion opens the same references without capture. Gate local recording, uploads and detection separately under C-09. Clip references carry match, source, interval, viewpoint, known patch, access and game/recording-clock offset.

### V-02: pathing and gameplay sequences

U-10. Review jungle routes, observed camps, recalls, lane movement, objective setup, purchases, leveling and fights. Discrete positions establish no continuous path or intention. Broadcast views can omit evidence. Judge decisions with information available to the player at that time. Path comparisons disclose viewpoint, resolution, missing intervals, observed/inferred status and reference context (role/champion/patch/game conditions). Universal optimum claims require evidence beyond a context-specific route.

### V-03: leveling analysis

U-10. Link observed skill order to supported alternative leveling scenarios and defined combat sequences. Apply champion rules and disclose utility/gameplay effects outside model scope.

### V-04: automatic video analysis

U-10. Event detection, clip extraction, route reconstruction and narrative analysis remain gated. Each has source rights, labeled evaluation corpus, measured accuracy and failure behavior. Distinguish detection confidence from gameplay assessment confidence. Allow annotation corrections while preserving original source. Use bounded asynchronous permission-aware jobs with cancellation. Video absence leaves profiles and build comparison usable. Separate authorization required for private-recording training reuse.

**Acceptance for V-01 to V-04.** finding links to relevant evidence and marks missing visibility, inference and unsupported analysis.

## Shared data and analysis foundation

D-01 to D-06 support U-01, U-05, U-06 and U-10.

### D-01: logical entities

Proposed contracts, independent of database and service layout.

| Entity | Responsibilities and boundaries |
| --- | --- |
| Person/player and game account | Stable identity, aliases and verified links. Account source/platform ID, display history, ownership and access. |
| Organization/team and lineup | Organization aliases. Player/team/role membership and effective dates. Observed versus officially confirmed status. |
| Competition, series, game | Season/region/rules/structure/schedule/bracket, separate outcomes and participant/timestamp/format/source context. |
| Player-game observation | Champion, role, items, metrics, timeline availability and field coverage. |
| Draft state/action | Picks/bans/order, participants, legal restrictions and cutoff. |
| Patch/mechanics ruleset | Versioned champions/items/runes/abilities and supported interactions. |
| Metric definition | Formula, unit, aggregation, eligibility, population and limits. |
| Analysis snapshot | Data/config versions, scope, provenance, output, generation and coverage timestamps. |
| Build scenario/result | Inputs, purchase constraints, search, output and reproducibility. |
| Video/annotation | Recording reference, timing/viewpoint, provenance, confidence, permissions. |
| Workspace/report/focus | Saved work, evidence, permissions, revisions. |
| Entitlement/usage | Allowed functions, metering, quota and billing reference. |
| Desktop installation/session | App/OS versions, necessary capability state, user-authorized settings, revocable session. |
| Local integration event | Adapter version, observed state/time, mapping confidence, deduplication key. Separate from full match. |
| Sync revision/pending operation | Saved version, authorized session, conflict state, idempotency key. |
| Capture/bookmark | Match/video and clock mapping, local/uploaded status, consent, retention, missing recording. |
| Capability/release matrix | OS/architecture, integration/mechanics support, service compatibility and validation. |

### D-02: source contracts and coverage

Provider contracts cover fields, history, updates, identity, errors, rights, rates and retention. Existing integrations grant no further commercial rights. Map field coverage to features. Final inventories establish no timing, and incomplete drafts establish no exact order. Data Dragon provides versioned assets with possible patch lag (17 October 2026 source check [P2]). Track mechanics evidence, version, patches and validation separately.

### D-03: identity and temporal correctness

Use stable source identifiers and reviewed canonical mapping with aliases, conflicts and reversible corrections. Record event and observation timestamps. Keep historical reconstruction distinct from evidence available at an earlier cutoff. Authentic historical forecasts require demonstrable pre-play publication.

### D-04: metric contracts

Define each published metric's formula, unit, aggregation, sample eligibility, missing-value semantics, comparison population, patch/window, interpretation direction and observation versus model adjustment. Missing is distinct from zero. A per-game ratio average differs from a pooled ratio. Per-metric source coverage matters. Diagnostic and model feature semantics remain distinct. Explicit validation precedes composite-score changes to avoid duplicated correlated evidence.

### D-05: automatic processing and publication

Publish versioned, compatible analysis from retained sources with validated identities and coverage. Show freshness, health and content change distinctly. Preserve pinned historical evidence and the last valid result. Corrections/backfills and repeated inputs must reconcile idempotently across games, ratings and usage charges. Ranking incremental/full-rebuild parity and publication invariants are implemented and tested.

### D-06: privacy and lifecycle

Separate permission classes for public observations, account-authorized data, private uploads and annotations across retrieval, export, caches, reports and jobs. Decide retention/deletion/unlink/correction policy before storing private profiles or recordings. Recheck online embedded clip access after revocation. Retained/exported copies need explicit retention policy. Device caches/credentials, pending uploads, notes, sessions, diagnostics and updates share the same lifecycle and boundary. C-07 defines offline conflict and authorization requirements.

## Interface and engineering principles

X-01 to X-04 support U-01 and U-12.

### X-01: product navigation

Direct web access to esports rankings, teams, players, matches and tournaments, plus personal analytics, builds and saved work. Companion uses shared labels/IDs, compact preparation/review navigation and full-web links. Preserve selected patch, season/window, role, champion, competition and comparison set. Explain required scope changes. Use progressive detail through overview, evidence definitions and assumptions, and investigation. Core analysis requires no AI conversation.

### X-02: visual and interaction requirements

Compact report hierarchy, bounded readable wide layout, and narrow views preserving labels/units. Charts show readable axes, scope, sample and non-color-only distinctions. Place limitations near affected result. Distinguish loading, empty, stale, partial, unsupported, private and failure. Filters/saved comparisons shareable where authorized. Keyboard navigation and textual or table alternatives for important graphics.

### X-03: shared analysis and application boundaries

Keep numerical models independent of native lifecycle, capture, cache, sync and updates. Retain clear contracts for adapters, identity, metrics, simulation, evidence, accounts, permissions and usage. OS capabilities have separate support boundaries. No technology or service split mandated. Reuse suitable components. Heavy jobs do not block UI. Include data/patch/config/permission context in cache keys and provide progress, cancellation, bounded concurrency and failure handling.

Shared services/jobs perform expensive calculations by default. Local compute needs latency, privacy, resource and cost evidence and identical rule versions. Q-13 requires representative dual-platform prototypes for framework/communication decisions. Validate deep links and local messages, narrowly expose native capabilities and restrict externally loaded content. AI may explain or retrieve cited evidence. Deterministic calculations and permission decisions stand independently, and changing source basis invalidates generated explanations.

### X-04: shared performance and desktop efficiency

Small preparation/review payloads load independently from full history, scouting and tournament workspaces. Measure page payload and first-use/filter/compare latency, browser memory/background CPU, simulation time, ingestion cost, update lag and whole-process desktop resources. Use representative data, cold/warm measurements and server cost/latency when work is remote. C-08 and C-12 govern desktop acceptance with approved budgets from target devices.

## Monetization and access

U-11. Offer useful free access and paid depth, functionality, usage or service tiers. Charging basis, prices and quotas remain open. A user's rank is not an approved charging trigger.

| Candidate tier | Proposed scope |
| --- | --- |
| Free | Core public profiles/competition, personal review, dual-platform companion, methodology/evidence and limited useful simulation allowance. |
| Individual paid | Deeper comparison, saved work, simulation allowance, trends and optional video processing across interfaces. |
| Team/organization paid | Private workspaces, shortlists, shared reports, roles, collaborative review and higher limits. |

Paid capabilities add useful capacity. Truthfulness (source, definitions, freshness, uncertainty, limitations), essential privacy/security and quiet/quit/capture controls remain available. Subscription entitlement works across web/Windows/macOS subject to a chosen session/device policy. Reopening existing results cannot incur duplicate computation charges. Advertising/bundling must respect resource requirements.

Measure cost per successful workflow before selecting quotas, including sources, history/storage/cache misses, simulation, video, generated summaries/reports and private retention. Show expected usage/charge before expensive work, status queued/running/complete/failed/canceled, auditable retry/failure and cancellation policy. Reconcile duplicate completion and reconnect/cross-interface jobs before resubmitting. Explain offline entitlement, queued uploads and any post-cancel work. Ordinary synchronization differs from new computation. Public API, bulk export and raw resale need separate rights and policy review.

## Evidence, permissions, and release quality

### Historical policy checkpoints

The source specification recorded a limited primary-source check dated 17 October 2026. These dated observations grant no current approval. Recheck the policies and source rights for each dependent release.

- [P2] Recorded restrictions on official skill-ladder replacement, MMR/Elo calculators, deliberate hidden-identity disclosure, decision-dictating apps and unknown game-session information. Public custom-match history required specific opt-in, otherwise access limited to the player through Riot Sign On (RSO). RSO required production-level API access.
- [P1] Recorded product registration/review, Approved or Acknowledged status for monetization, useful free tier, paid added value and no betting/gambling.

Ratings, live assistance, private-match sharing and paid access require feature-specific policy review. Separately review third-party datasets, video, logos and redistribution rights with provider or qualified adviser. Product approval, data rights, agreements, account authorization and workspace permissions are separate gates. A name change, research label or existing implementation grants no permission.

### Methodology validation

| Area | Release evidence |
| --- | --- |
| Descriptive metrics | Independent fixtures, units, missing/zero, aggregation and coverage. |
| Rankings | Defined target, stated baselines, sensitivity, historical scope, uncertainty and eligibility. |
| Forecast | Chronological evaluation, prior-information checks, calibration, Brier/log loss and contextual breakdown. |
| Draft | Legal state reconstruction, cutoff, sparse samples and team/draft separation. |
| Combat | Independent mechanics fixtures, timing/event order, interaction matrix and patch regression. |
| Purchase search | Feasibility and exhaustive small-case comparison. Honest limits. |
| Personal improvement | Matched baseline/follow-up scope and linked evidence. No unsupported causal conclusion. |
| Video/path | Labeled evaluation, viewpoint/clock, detection errors and annotation correction. |
| Access/billing | Cross-workspace isolation, permission-aware caches/exports, idempotent usage/retry/failure. |
| Desktop core | Both supported platforms/architectures, client absent, lifecycle, same web/desktop analysis. |
| Desktop resource | C-08 whole-process, sustained-session, quiet and separate optional feature budgets. |
| Local integration | Permitted-use and support evidence, state/account changes, stale events, least privilege, manual fallback. |
| Sync/privacy | Conflicts, sign-out/switch, pending reauthorization, offline bounds, redaction and workspace isolation. |
| Desktop distribution | Signed installation/update authenticity, compatibility, recovery, clean quit/uninstall and safe timing. |

Independently review consequential scoring/simulation changes. Model accuracy, arithmetic, coverage and approval each require evidence beyond model agreement.

### Cross-product definition of done

Each bounded release has known input coverage and permitted use, complete user workflow, checked edge cases, visible evidence/limitations, measured cost/resource behavior, and recovery/rollback behavior. A feature delivery record identifies owner, requirement IDs, user outcome, existing basis, supported scope/exclusions, inputs/permissions, calculation meaning, missing-state behavior, source cutoff and versions, cross-product IDs, evidence and ongoing owner, job/storage/billing/publication/recovery effects. Desktop adds OS/architecture/integration matrix, application/service compatibility, game-phase behavior, permissions/manual fallback, shared-analysis agreement, approved budgets and per-platform measurements. Separate acceptance records for capture and overlays.

Fixture success establishes synthetic behavior only. Builds establish compilation, and merged changes establish source integration. Provider coverage, numerical validity and production activation need direct evidence.

## Capability dependencies and release boundaries

Deliver complete bounded workflows. Desktop can proceed alongside other categories after shared contracts, dual-platform prototype, permissions and budgets are validated. Video automation follows manual evidence linking. Wider league/queue coverage depends on data quality and rights. Paid access can precede advanced features once a useful workflow is approved and costed. Consequential desktop changes require new process-tree measurements against the accepted budgets.

## Open decisions and principal risks

### Decision register

| ID | Decision still required | Why it matters |
| --- | --- | --- |
| Q-01 | Choose the primary audience among esports followers, players, coaches and scouts. | First workflow and willingness-to-pay. |
| Q-02 | Initial competitions, regions, queues and history. | Coverage, source and operating cost. |
| Q-03 | Permitted rating/performance outputs and definitions. | Model, presentation and approval. |
| Q-04 | Exact draft-grade definition. | Target, alternatives, inputs and validation. |
| Q-05 | Initial simulator champion/mechanic/objective support. | Test scope and best-build claims. |
| Q-06 | Defaults for rotations, uptime and targets. | Utility and result stability. |
| Q-07 | Account and professional identity verification. | Trusted connected profiles. |
| Q-08 | Video sources and processing rights. | Linking, capture, automation and cost. |
| Q-09 | Free functions, paid usage and prices/quotas. | Access, economics and billing. |
| Q-10 | Performance, freshness and resource budgets. | Architecture and release acceptance. |
| Q-11 | Public versus private workspace content. | Sharing, deletion and model-data boundaries. |
| Q-12 | Supported Windows/macOS versions/architectures and staged beta. | Platform test matrix and availability. |
| Q-13 | Desktop framework and integration mechanisms. | Measured resource, security, support and maintenance. |
| Q-14 | Companion functions by preparation, champion select, active game and review. | Feature-specific permitted use. |
| Q-15 | Overlay, imports, capture, audio/upload scope and defaults. | Consent, gates, resources and platform support. |
| Q-16 | Offline limits, duration, revocation and edit conflicts. | Privacy and disconnected usability. |
| Q-17 | Signing, update, recovery and retirement. | Authentic distribution and safe compatibility. |

### Principal risks and required checks

Assign unresolved decisions and risks in feature release records.

## Primary sources and observation dates

Historical sources checked 17 October 2026. Recheck before dependent release.

- [P1] Riot general developer policies for registration, monetization, free access, added value and gambling restrictions.
- [P2] Riot League of Legends documentation and policies for game-integrity and rating restrictions, custom-match access, RSO and Data Dragon versioning.

[P1]: https://developer.riotgames.com/policies/general
[P2]: https://developer.riotgames.com/docs/lol
