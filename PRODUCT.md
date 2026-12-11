# Product

<!-- impeccable:product-schema 1 -->

This record is derived from `README.md`, `docs/product.md` and `docs/product-specification.md`. A line marked "inferred" comes from the code or the redesign brief and has no owner confirmation yet. `docs/product.md` stays the authority for product purpose.

## Platform

web

## Users

- Esports followers read rankings, trends, schedules, results, brackets and forecasts.
- Coaches and competitive players prepare for an opponent with lineups, recent form, champion history and source matches.
- Scouts compare candidates inside their role and competition.
- Ranked players look up builds, champion behaviour and their own patterns.

No first commercial audience is selected.

Usage scene, inferred from the redesign brief. People use the app for draft preparation, scouting and self-review. It often sits on a second monitor during or between games. People also open it on a phone for a quick lookup.

## Product purpose

Rift Delta helps people decide things about League of Legends from connected evidence. It publishes team and league rankings, match history, observed player profiles, tournament forecasts, and ranked champion and game-state evidence.

A page succeeds when the reader can find the answer fast and can see what the number means: its scope, sample, version, uncertainty and source.

## Positioning

Every published number carries its definition, scope, sample and uncertainty, and links to the source evidence. The app states what the data cannot support. It does not claim a universal best build, a hidden matchmaking rating, a true rank or a cause that the data does not establish.

Rankings are independent of Riot. Each ranking claim ties to the source manifest, model configuration hash, schema version and coverage window.

## Operating context

- Esports views: Rankings, Players, Regions, Matches, Tournaments, a league filter and a team search.
- Coach includes Champions with Scaling, Methodology and the local Profile with its champion pool.
- Pro profiles include style comparisons. Players also have scouting reports. Matches includes Results and Upcoming. Tournaments holds competition reports and supported simulations.
- Scope controls select a season, a split checkpoint or a tournament. SoloQ views select a dataset, which is one platform, population and patch.
- The address holds the view, scope and filters, so a reload or a shared link restores the same view.
- Data sources: Leaguepedia and Oracle's Elixir for esports, sampled SoloQ matches for build and game-state evidence, and Data Dragon assets.

## Capabilities and constraints

- Preserve published data compatibility, uncertainty labels and the Riot legal notice. Show observed player stats only until a ranking passes validation.
- Team strength, individual performance, recent form, draft assessment, percentile and probability measure different things. Keep them apart.
- Separate popularity from adjusted estimates of outcomes.
- Report missing observations, low samples, stale data, unsupported calculations and failures. Missing is not zero.
- Separate observations, probabilities and assumptions. A hypothetical result never enters match history.
- A historical reconstruction is not a pregame forecast.
- Put a limitation next to the result it affects.
- Every chart has readable axes, scope and sample, a distinction that does not rely on colour, and a table alternative.
- The app distinguishes loading, empty, stale, partial, unsupported, private and failed states.
- The whole main workflow works by keyboard. Motion respects the reduced-motion setting.
- Local work uses retained or fixture data. Provider collection, production activation, bucket changes, deployment and deletion need explicit authorization.
- Stack: React 19, Vite, Tailwind 4, Base UI and Recharts. The startup bundle has a size limit, and charts load after startup.

See the delivery boundaries in `docs/product-specification.md` for future integrations and the dogfooding requirement before monetization.

## Brand commitments

- The name is rift-delta. The wordmark reads `riftΔdelta`.
- The Riot notice appears on every public view: the project is not endorsed by Riot Games.
- Inferred: the app must not copy Riot's trade dress, because the notice denies endorsement.
- No palette, typeface or visual identity is binding. The redesign brief names the current look, generic dark cards with soft gradients, as an anti-reference.

## Evidence on hand

- Reference esports snapshot in `public/data/`, restored by `pnpm data:pull`. Coverage runs from 12 Jan 2025 to 6 Oct 2026 and holds 5,333 matches.
- Game-state products for EUW1, Master+ SoloQ, patch 16.23, with 36,436 matches, in `public/data/game-state/` on a development machine.
- Team logos and league colours in `src/data/teamBranding.generated.ts`.
- No testimonials, customer names, prices or benchmarks against other products exist. Do not invent them.

## Product principles

1. The answer comes first, and its scope, sample and uncertainty sit beside it.
2. One name and one colour meaning per concept across every view.
3. Dense pages are fine when rows align and scan. The app does not hide evidence to look simple.
4. The app says what it does not know.
5. Each view works alone, and views link to each other with their scope kept.

## Accessibility and inclusion

The specification requires keyboard navigation, visible focus, readable scaling, reduced motion, distinctions that do not depend on colour, and a text or table alternative for each important graphic. No conformance level is chosen.
