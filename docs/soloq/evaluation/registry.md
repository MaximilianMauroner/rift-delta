# SoloQ evaluation registry

This file pins every pre-registration and every frozen model that a SoloQ evaluation depends on. A pre-registration or model that is not listed here with its sha256 cannot be used for a scorecard claim. Add rows; do not edit or remove them. Correct a row by adding a new row that names the row it replaces.

The registered documents live in `.agents/artifacts/`, which Git ignores. This tracked file is their outside timestamp.

## Pre-registrations

| Registered | Document | sha256 | Status |
|---|---|---|---|
| 2026-12-09 | `.agents/artifacts/game-state-model-v4/preregistration.md`: 40+ minute calibration of V on new EUW matches | `3da4a88f70eae6ab138dc80c31a9e4a8938af0ab5ef94d0f9ba26eece60ce494` | Open. Moved to 16.24 by its fallback rule; see the next row. |
| 2026-12-09 | `.agents/artifacts/game-state-model-v4/preregistration-addendum-16.24.md`: cross-patch run on 16.24, adds a minute 20–32 slope diagnostic, changes no rule | `08e49fb87b1fd01b756a10404f6bdb329fb095d0b6ee083299bbde330cafc22e` | Open. Runs once at 700 late EUW 16.24 matches. |
| 2026-12-10 | `.agents/artifacts/soloq-nn-tier1/preregistration-test.md`: Tier 1 timeline Transformer (champion-aware, run 2, `acb14fabb`) against v5 on the v5 test split, scored once | `067959b1cfd6ace3f609b71e07a9ff9459739164f3e9ad0e2e2d3881b1ed844b` | Open. Runs once after this row is pushed. |
| 2026-12-10 | `.agents/artifacts/soloq-nn-tier1/tier1-test-20261210/test-primary-p.json`: result of the Tier 1 test-split row above, scored once at `4e6eb1c6a` | `c1c3aedf14f0e4dea13273aa423f2096604ea9f52313db3985feb5cef8a5640e` | Closed. Better at margin 0.002: calibrated test log loss 0.51042 against v5 0.51424, seed-mean difference -0.00382 (95% interval -0.00680 to -0.00115). The gain is at minute 12 and later; minutes 4–8 are worse (+0.00403, interval +0.00079 to +0.00695). |
| 2026-12-11 | `.agents/artifacts/soloq-nn-tier1/preregistration-test-2.md`, without its later `## Result` section: Tier 1 with 30 player-history inputs (`histdetailb-1/2/3`, `6ad6d8d7a`) against v5 on the v5 test split, scored once | `446f4c48cd45df04ada86e9cbc3b728dc6404e4f4fca00d463dd644733719b8b` | Closed. This row was added after the scoring run, not before it as the 2026-12-10 row was. The document was drafted, shown in the thread and approved there before any test prediction of this model existed. |
| 2026-12-11 | `.agents/artifacts/soloq-nn-tier1/tier1-exam-20261211/test-primary-p.json`: result of the row above, scored once at 13:25 UTC | `c512fd4efaded18cc6b98d9978907947b79ab083a28136e229b4c58a8d2c07e4` | Closed. Better at margin 0.002: calibrated test log loss 0.49163 against v5 0.51424, seed-mean difference -0.02261 (95% interval -0.02577 to -0.01949). Every 4-minute bucket is better. Against the 2026-12-10 run 2: -0.01879 (-0.02095 to -0.01626). One deviation: the refitted calibrators differ from the screen run in the last digits, by at most 4.3e-15 in probability. |

## Frozen models

| Frozen | Model | File | sha256 |
|---|---|---|---|
| 2026-12-09 | game-state v5 (`fix/game-state-v4-review`, 9cca94080) | `state-model.json` | `4cd2b5161203caa040cb7d7ed9bc74b553155e40451e09892c5d4c2593d8d955` |
| 2026-12-09 | game-state v5 | `state-model.lgb.txt` (trees, shared with v4) | `d609e8a5891a19e8cf60ba7ab90e53498fcc51970bc4de47685aecaf93c10ab2` |
| 2026-12-09 | game-state v5 | `state-model.logistic.json` | `cc0ab58e5cf64ebb51fefd8f689553c97f46a6296aa27f201017b9f53e960c4c` |
| 2026-12-09 | game-state v4 calibrator | v4 `state-model.json` | `18a417772310da3f6af42d3bc31b9258b21703f5aacbc8ae1c7c1e9031f6f761` |

Working copies of the v5 files are in `data/derived/soloq/frozen/game-state-v5/` of the main checkout. Check them with `sha256sum` before any scoring run.

## Training sets

A scored match counts as unseen only if its ID is absent from the training list of the scored model. A `gameCreation` cutoff does not prove this, because the collectors archive older games late.

| Model | Match-ID list (sorted, one per line) | Matches | sha256 |
|---|---|---|---|
| game-state v5 dataset (all splits, including `out_of_patch`) | `data/derived/soloq/frozen/game-state-v5/dataset-match-ids.txt` | 62,319 | `4db629519ef5da06cbce78fcc98c990dde205771db7c5dd170c4cf90f7f04468` |

## Embargoes

| Since | Scope | Ends |
|---|---|---|
| 2026-12-09 | No game-state model or calibrator is fit on EUW1 16.24 matches. No v5 metric at minute 40 or later is computed on EUW1 16.24. Champions builds are exempt. | When the pre-registered check runs, recorded as a row above. |

## Late-match counter

`tools/soloq/count-late-matches.ts` counts EUW1 16.24 matches after `gameCreation` 1796787705339 that have a minute frame at 40 or later. It reads headers and frame timestamps only. Its log is `data/derived/soloq/prereg-counter/late-matches.jsonl` in the main checkout.
