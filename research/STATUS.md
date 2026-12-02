# Research tracker

Updated December 2, 2026. This page starts with our test on real bugs, followed by 18 questions from the wider research project. No result on this page used DeepSeek, which the research questions name. The repository benchmark used Luna. The earlier pilots used Luna and Terra on small hand-authored task sets. See [Open questions](#open-questions).

## Repository benchmark (superseded)

> **These results are superseded.** They came from a benchmark path that ran a different Chungus from the one a user runs, and the run had other limits:
>
> - The benchmark entry point used benchmark-only settings and skipped the normal `/chungus` path.
> - No setup ran checks or compaction, and Chungus's context-selection setting was `full` (nothing excluded) in every setup. Standard and Task-driven also ran without the decision model.
> - Each setup made one attempt per bug.
> - SWE-rebench's 3,000-second agent time limit was lifted.
> - The same 24 bugs were also used to debug and tune Chungus.
>
> Details are in the [audit](../docs/audit/2026-12-02-what-went-wrong.md).

**Can we help a coding AI fix more bugs by telling it where to look?** We gave six setups the same 24 bug reports. Luna wrote the code in all six. Harbor tested each proposed fix. Here is how to read the names before comparing the scores.

- **Standalone Pi** is Luna working in one conversation with Pi’s usual coding tools. **Standard** is the same model in one conversation using Chungus’s instructions and tools.
- **Task-driven** means one session plans the fix and fresh sessions work through the steps. This tests whether breaking up the job helps.
- **+ map** means Luna first builds a guide describing project files. Jev, a second AI, uses the bug report to suggest files to read. **+ handoff** also lets Jev choose relevant discoveries from earlier steps to give the next session.

The scores below are Harbor's grades for all 144 runs of the published run, one per setup per bug. Ten Chungus runs ended in an error: three in Standard + map, three in Task-driven + map and four in the handoff setup. Harbor graded each of them 0, and they count as unsolved. No retry is counted. [What each setup tests and how the runs are counted](round2/benchmark/snapshots/2026-12-01/README.md)

| Setups being compared | Bugs graded in both | Bugs solved | Gained / lost | AI cost for those bugs | Average minutes per bug |
|---|---:|---:|---:|---:|---:|
| Standalone Pi → Chungus Standard | 24 | 10 → 7 | 2 / 5 | $0.33 → $0.47 | 5.3 → 14.3 |
| Standard → Standard + map | 24 | 7 → 9 | 2 / 0 | $0.47 → ≥$41.08 | 14.3 → 95.4 |
| Standard → Task-driven | 24 | 7 → 9 | 4 / 2 | $0.47 → $0.87 | 14.3 → 23.0 |
| Task-driven → Task-driven + map | 24 | 9 → 7 | 3 / 5 | $0.87 → ≥$30.78 | 23.0 → 73.3 |
| Task-driven + map → add ranked handoff | 24 | 7 → 7 | 2 / 2 | ≥$30.78 → ≥$42.75 | 73.3 → 120.7 |

Read each arrow from left to right. For example, Standard solved seven bugs. Standard + map solved those same seven and two others, so its row shows **2 gained, 0 lost**. Time includes map building. Costs and times include the runs that ended in an error. **≥** means “at least” because some call prices are missing.

Standalone Pi solved ten bugs. No Chungus setup solved more: Standard + map and Task-driven solved nine each. Standard + map and standalone Pi shared seven solves. The map setup gained `marimo-9766` and `typescript-go-4062` relative to Pi and lost `arcadedb-4411`, `fallow-913` and `gleam-5797`; it ended in an error on `arcadedb-4411` and `fallow-913`. Building the maps accounted for $39.86 of Standard + map's recorded spend. Each setup had one attempt per bug, and outcomes vary between runs: standalone Pi changed outcome on 4 of the 24 bugs between this run and the earlier interrupted one. [Configuration definitions, per-task grades and the superseded cost plot](round2/benchmark/snapshots/2026-12-01/README.md)

**Proposed next iteration (written before this correction).** The December 1 version proposed changing which files Luna maps by selecting candidates from the issue text and repository search, keeping Standard, the builder model, Jev and the verifier fixed. It would start with `arcadedb-4411` and `oxc-22623` (described as gains from the full map), `marimo-9766` (both Standard variants solved it) and `fallow-913` (only standalone Pi solved it). In the published run's own grades, `arcadedb-4411` is not a gain from the map: Standard + map ended in an error on it, and only a retry on changed code solved it. The four bugs were also chosen using known outcomes on these same 24 bugs. Whether to run this proposal is open.

For future iterations, append one row for each change, name its comparator and link the dated task results. Use the same graded bugs on both sides. Count every run as Harbor graded it, without substituting retries. Keep prior snapshots available.

The original questions and the earlier pilot measurements are available in the [research questions](../RESEARCH.md) and [key-free pilot results](KEYFREE_RESEARCH.md).

Sections 1–3 summarise the November 28 key-free pilots: Luna and Terra on small hand-authored task sets (12 reasoning tasks, 12 synthetic context tasks and 20 management decisions), not DeepSeek and not real repositories. A **Pilot** verdict describes that pilot only. Rows 1.2 and 4.2 cite the superseded repository benchmark.

## 1. Capability improvement

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **1.1** Can orchestration make DeepSeek better at coding? | Luna pilot, not DeepSeek: planner and worker solved 8/12; single agent solved 5/12. | Pilot — promising; not tested on DeepSeek | Repeat with DeepSeek and more tasks. |
| **1.2** Can we outperform standalone Pi on real repositories? | Superseded Luna benchmark: standalone Pi solved 10/24; the best Chungus setups solved 9/24, with one attempt each. | Superseded; not tested on DeepSeek | Open; see [Open questions](#open-questions). |
| **1.3** Does orchestration help with the same inference budget? | Luna pilot: 8/12 vs 7/12 with the same number of logical calls. Token budgets were not matched. | Pilot — inconclusive | Match the actual token budgets. |
| **1.4** Which orchestration changes improve on GVS5H? | Luna pilot: planner and worker solved one more of 12 than same-role review. | Partial | Test each change against original GVS5H. |

## 2. Context management

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **2.1** Can we select which context each agent needs? | Keyword selection reduced worker input by 24% but lost one answer. Decision ranking recovered that answer, adding overhead. | Pilot — mixed | Test a cheaper decision model. |
| **2.2** Can we select context within an agent's own conversation? | Shortening older tool outputs cut input by 56% but lost four correct answers. Selectively keeping information recovered facts. | Pilot — mixed | Test over long agent conversations. |
| **2.3** Can decision-assisted compaction beat normal summarization? | Equal accuracy (11/12). Summarization used less input; decision compaction used less output. | Pilot — no clear win | Compare actual costs on longer contexts. |
| **2.4** Can we retrieve information we previously removed? | Accuracy rose from 7/12 to 12/12 with little extra input. | Pilot — positive | Test on information removed during real agent runs. |
| **2.5** Can combining selection and compaction reduce costs? | 66% less worker input, 28% more total input. Accuracy unchanged. | Pilot — mixed | Measure effect on output, quality and total cost. |
| **2.6** Can agents generate less unnecessary context? | 76% shorter handoffs, 35% less downstream input, 60% less total output. Accuracy unchanged. | Pilot — positive | Repeat with multiple agents and longer tasks. |

## 3. Decision models

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **3.1** Can a decision model determine when orchestration is necessary? | 6/12 vs 8/12 when always orchestrating. | Pilot — negative | Test better ways to identify when orchestration helps. |
| **3.2** Can we avoid unnecessary agent invocations? | Half the review calls avoided, but additional decision-model calls were required. | Pilot — promising | Measure total cost with a cheaper decision model. |
| **3.3** Can we tell when more reasoning won't help? | Skipping half the reviews preserved accuracy. | Pilot — promising | Repeat with more tasks and actual runs. |
| **3.4** Can cheaper models handle management decisions? | Luna and Terra both made 20/20 correct decisions. | Pilot — promising | Test smaller models on harder decisions. |
| **3.5** Can we dynamically choose reasoning effort? | The decision model selected high effort 29/36 times. | Partial | Run tasks at different effort levels and compare. |
| **3.6** Can a model rank options while code makes the decision? | Equal accuracy, but code guarantees that only permitted actions are taken. | Pilot — useful guarantees | Test more complex management decisions. |

## 4. Overall system

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **4.1** Can we preserve improved capability while significantly reducing total cost? | Individual optimizations tested in the pilots; not the full combination. | Partial | Combine the best approaches and measure cost and quality. |
| **4.2** Can Chungus achieve better performance for the same or lower cost than Pi? | Superseded Luna benchmark: no Chungus setup solved more than Pi's 10/24. Standard + map solved 9/24 and spent at least $41.08, against Pi's $0.33 on the same 24 bugs. | Superseded; not tested on DeepSeek | Open; see [Open questions](#open-questions). |

## How we track confidence

Not tested → Initial result → Repeated → Confirmed.

**Pilot** and **Partial** mark the November 28 key-free work, following the [key-free pilot results](KEYFREE_RESEARCH.md), which define them as measured direct or proxy evidence, including null or negative findings. Here a Pilot is a small measurement with Luna and Terra on hand-authored tasks or fixtures. A Partial is a narrower test or a feasibility check. Neither is a result on DeepSeek or on real repositories. **Superseded** marks results from the repository benchmark described above.

An initial result is useful evidence, not a definitive answer. Repeat the
experiments across more tasks and independent runs, then measure actual
input and output tokens, model costs and task success. Update each question
with its result and remaining uncertainty. Negative results count too.

The early context pilots measured characters. The SWE-rebench dollar figures use per-call inference receipts and price estimates as described in the dated report.

## Open questions

- **Which model is under test?** The research questions in [RESEARCH.md](../RESEARCH.md) name DeepSeek. Every measurement on this page used Luna, Terra or both. Whether to change the model under test or the questions has not been decided.
- **How does Chungus as a user runs it compare with standalone Pi?** No benchmark has run Chungus through the normal `/chungus` path with its checks, compaction, context selection and decision model.
- **Which bugs to evaluate on.** The 24 SWE-rebench bugs were also used to debug and tune Chungus. The cohort file describes them as control validation only, not a confirmatory evaluation cohort.
- **Whether to run the proposed cheaper map**, and on which bugs. Its four starting bugs were chosen from known outcomes on the same 24 bugs.
