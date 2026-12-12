# Model commitments

Each key tracks one request, hypothesis, or promise. Keep the key when you close the row. The date records when the requester raised the issue or the team recorded it here. The [ranked goals](soloq/model-goals.md) define the five Coach capabilities. [Pro](pro/model-goals.md) has separate goals.

An open row still needs work. Active means work has started. Blocked rows name missing inputs. Verified and rejected apply only to the stated test. A result on reused games cannot confirm a replacement.

Evidence names identify retained reports by study and SHA-256. The reviewer must check the report and rescore predictions where applicable. `pnpm run verify` checks the table and detects missing keys in available first-parent history. It cannot verify private evidence or detect a request nobody recorded.

| Key | Capability | Request | Asked by | Date | Status | Refutation | Author | Reviewer | Evidence | SHA-256 |
|---|---|---|---|---|---|---|---|---|---|---|
| draft | Champion select | Rank picks and bans for the draft and personal pool. | Owner | 2026-12-11 | open | Rankings fail without names or assume future enemy picks. | | | | |
| blind | Champion select | Estimate blind pick risk and the value of trading pick order. | Owner | 2026-12-11 | open | A rare counter dominates through sampling noise. | | | | |
| runes | Runes | Recommend a full page and explain matchup changes. | Owner | 2026-12-11 | open | The page is illegal or the matchup change lacks support. | | | | |
| items | Item value | Compare buying components, finishing an item and waiting at the same opportunity. | Owner | 2026-12-11 | open | The buyer's prior lead explains the gain. | | | | |
| inventory | Item value | Measure the contribution of completed items at each minute. | Research team | 2026-12-12 | active | Removing inventory preserves held-out accuracy. | | | | |
| builds | Item value | Compare paths from their first differing purchase. | Owner | 2026-12-11 | open | The comparison excludes games that end before completion. | | | | |
| draft-odds | Win probability | Separate champion-only odds from estimates using partial or full player history. | Owner | 2026-12-11 | open | The baseline uses player identity or fills missing history as observed. | | | | |
| mastery | Win probability | Distinguish experienced players from first observed picks. | Research team | 2026-12-12 | blocked | Missing earlier games make a first observed pick look like a confirmed first attempt. | | | | |
| shared | Win probability | Pretrain on events and minute states to improve Coach log loss by 0.005. | Program lead | 2026-12-12 | active | The shared model misses the target or fails on later games. | | | | |
| language-models | Win probability | Compare attention, masking and expert models against simpler forecasts. | Owner | 2026-12-12 | open | Gains disappear after controlling for the search across architectures. | | | | |
| events | Win probability | Measure what individual event timestamps add beyond minute frames. | Owner | 2026-12-12 | active | Removing event sequences preserves paired accuracy. | | | | |
| capacity | Win probability | Test width, depth and context length across training sizes. | Program lead | 2026-12-12 | active | Two successive increases fail to improve paired loss beyond seed variation. | | | | |
| distill | Win probability | Compress the Coach ensemble into one network. | Program lead | 2026-12-12 | active | Distillation worsens loss beyond seed variation or uses tuning labels. | | | | |
| coverage | Win probability | Measure loss with 25%, 50% and 100% of eligible games across regions and patches. | Program lead | 2026-12-12 | active | The sets are not nested or the study omits eligible games without an explanation. | | | | |
| strength | Win probability | Compare a champion swap with the role mean in fixed even states from minute one. | Owner | 2026-12-12 | active | A swap changes another slot or fails to beat additive curves and shuffled picks. | | | | |
| stability | Win probability | Reproduce champion curves on disjoint player groups and recover simulated effects. | Program lead | 2026-12-12 | active | Players overlap, curves disagree or the model invents effects under the null. | | | | |
| scaling | Win probability | Estimate eventual win chance by role and minute in an even game. | Design team | 2026-12-12 | open | The state control includes champion identity or the curve ignores games that ended early. | | | | |
| shapes | Win probability | Check Quinn's early pressure and Caitlyn's midgame trough against MachineLoLing. | Owner | 2026-12-12 | open | The patterns disappear across samples or depend on fitting these examples. | | | | |
| strata | Win probability | Compare each pick from behind, even and ahead. | Research team | 2026-12-12 | open | Comparisons use different state distributions within a band. | | | | |
| preview | Win probability | Supply a single versioned Strength file to the design preview. | Owner | 2026-12-12 | active | A consumer needs a version-specific path or receives unlabelled estimates. | | | | |
| risk | Win probability | Predict competing next events and average the resulting state changes. | Research team | 2026-12-12 | active | Event loss or movement error fails to improve over the direct model. | | | | |
| paths | Win probability | Three-step simulations beat direct forecasts on tuning games. | Research team | 2026-12-12 | rejected | Win log loss rose by 0.012803 across three seeds. | rd-s3-paths | review_paths | s3-paths README | 518aa7afeb1c456eb3a5f3d182e16c3ef785f0bcd0bf04be11cd04ac4f66e902 |
| later | Win probability | Confirm locked Coach and Strength finalists on unseen later games. | Program lead | 2026-12-12 | blocked | Too few eligible games for the first planned comparison, overlap or an inconclusive paired interval. | | | | |
| registry | Win probability | Preserve weights, recipes and predictions for every model family. | Owner | 2026-12-12 | active | A clean restore cannot reproduce the saved forecasts. | | | | |
| features | Win probability | Map product features to models, prototypes, data and gaps. | Owner | 2026-12-12 | active | The inventory omits a requested feature or treats inputs as validated advice. | | | | |
| progress | Win probability | Plot each iteration with baseline variation and rejected trials. | Owner | 2026-12-12 | active | The chart mixes populations or hides failed trials. | | | | |
| lane | Player ratings | Predict lane gold and experience changes separately. | Research team | 2026-12-12 | active | Opposing resource changes cancel or missing minutes count as wins. | | | | |
| performance | Player ratings | Compare all ten players against peers by rank, champion, role and matchup. | Owner | 2026-12-11 | open | A resource advantage alone drives the rating. | | | | |
| history | Player ratings | Track recurring mistakes, practice effects, consistency and duo outcomes. | Owner | 2026-12-11 | open | Differences vanish after adjusting for opportunity and opponents. | | | | |
| impact | Player ratings | Explain individual impact and keep inseparable credit shared. | Owner | 2026-12-11 | open | Teammates each receive full credit for the same play. | | | | |
| credit | Player ratings | Predict chances created and conceded separately. | Research team | 2026-12-12 | active | Objective forecasts fail to beat additive and direct controls. | | | | |
| review | Player ratings | Explain decisive swings, cross-map trades and duo conversions. | Owner | 2026-12-11 | open | The explanation attributes actions the timeline cannot show. | | | | |
| instruments | Win probability | Measure baseline spread and test the scorer against shuffled labels and leaked outcomes. | Program lead | 2026-12-12 | active | The scorer accepts a corrupted fixture or the gain falls within baseline spread. | | | | |
| breadth | Pro | Earlier opponent breadth beats the hybrid. | Research team | 2026-12-12 | rejected | The joint 2025 interval included zero. | rd-s3-pro-info | rd-s3-hill-check-r1 | s3-continuity report | 22697a8a654560c997e403c913e0ac794f3c68ba0fc5ea5b087f47acc752c388 |
| overlap | Pro | Earlier role overlap beats the hybrid. | Research team | 2026-12-12 | rejected | The joint interval included zero and replay loss rose. | rd-s3-pro-info | rd-s3-hill-check-r1 | s3-continuity report | 22697a8a654560c997e403c913e0ac794f3c68ba0fc5ea5b087f47acc752c388 |
| load | Pro | Recent series workload beats the hybrid. | Research team | 2026-12-12 | rejected | The joint 2025 interval included zero. | rd-s3-pro-info | rd-s3-hill-check-r1 | s3-continuity report | 22697a8a654560c997e403c913e0ac794f3c68ba0fc5ea5b087f47acc752c388 |
| continuity | Pro | Prior roster continuity beats the hybrid. | Program lead | 2026-12-12 | rejected | Loss rose in development and exploratory replay. | rd-s3-continuity | rd-s3-hill-check-r1 | s3-continuity report | 22697a8a654560c997e403c913e0ac794f3c68ba0fc5ea5b087f47acc752c388 |
| starters | Pro | Test confirmed starters and formats available before play. | Research team | 2026-12-12 | blocked | The archive lacks publication times for those inputs. | | | | |
| pro-limit | Pro | Estimate how much more history could improve forecasts. | Program lead | 2026-12-12 | open | Learning curves cannot distinguish gains from event variation. | | | | |
