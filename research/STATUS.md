# Research tracker

Updated December 1, 2026. This page starts with our test on real bugs, followed by 18 questions from the wider research project. The earlier studies used the Luna and Terra models. The DeepSeek questions remain open.

## Repository benchmark

**Can we help a coding AI fix more bugs by telling it where to look?** We gave six setups the same 24 bug reports. Luna wrote the code in all six. Harbor tested each proposed fix. Here is how to read the names before comparing the scores.

- **Standalone Pi** is Luna working in one conversation with Pi’s usual coding tools. **Standard** is the same model in one conversation using Chungus’s instructions and tools.
- **Task-driven** means one session plans the fix and fresh sessions work through the steps. This tests whether breaking up the job helps.
- **+ map** means Luna first builds a guide describing project files. Jev, a second AI, uses the bug report to suggest files to read. **+ handoff** also lets Jev choose relevant discoveries from earlier steps to give the next session.

The December 1 scores combine **134 grades from the original run and nine from retries on the corrected code**. Those retries contributed four solves and five misses. One retry was still pending. [What each setup tests and how the retries count](round2/benchmark/snapshots/2026-12-01/README.md)

| Setups being compared | Bugs graded in both | Bugs solved | Gained / lost | AI cost for those bugs | Average minutes per bug |
|---|---:|---:|---:|---:|---:|
| Standalone Pi → Chungus Standard | 24 | 10 → 7 | 2 / 5 | $0.33 → $0.47 | 5.3 → 14.3 |
| Standard → Standard + map | 24 | 7 → 10 | 3 / 0 | $0.47 → ≥$41.22 | 14.3 → 100.1 |
| Standard → Task-driven | 24 | 7 → 9 | 4 / 2 | $0.47 → $0.87 | 14.3 → 23.0 |
| Task-driven → Task-driven + map | 23 | 8 → 8 | 3 / 3 | $0.76 → ≥$31.13 | 12.7 → 83.0 |
| Task-driven + map → add ranked handoff | 23 | 8 → 8 | 1 / 1 | ≥$31.13 → $30.49 | 83.0 → 91.7 |

Read each arrow from left to right. For example, Standard solved seven bugs. Standard + map solved those same seven and three others, so its row shows **3 gained, 0 lost**. The two 23-bug comparisons leave out the pending TypeScript result on both sides. Time includes map building. **≥** means “at least” because some call prices are missing.

Standard + map and standalone Pi both solved ten. They shared eight solves. The mapped configuration gained `marimo-9766` and `typescript-go-4062` relative to Pi and lost `fallow-913` and `gleam-5797`. Building the maps alone accounted for $39.84 of Standard + map's recorded spend. [Cost plot, configuration definitions and per-task grades](round2/benchmark/snapshots/2026-12-01/README.md)

**Proposed next iteration.** Change which files Luna maps by selecting candidates from the issue text and repository search. Keep Standard, the builder model, Jev and the verifier fixed. Start with `arcadedb-4411` and `oxc-22623` (gains from the full map), `marimo-9766` (both Standard variants solved it) and `fallow-913` (only standalone Pi solved it). Compare the new run with saved grades, costs and times for those four bugs. They were selected using the known outcomes, so a promising result still needs a broader comparison.

For future iterations, append one row for each change, name its comparator and link the dated task results. Use the same graded bugs on both sides. Keep prior snapshots available when a pending grade arrives.

The original questions and the earlier pilot measurements are available in the [research questions](../RESEARCH.md) and [key-free pilot results](KEYFREE_RESEARCH.md).

## 1. Capability improvement

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **1.1** Can orchestration make DeepSeek better at coding? | Planner and worker solved 8/12; single agent solved 5/12. | Initial — promising | Repeat with DeepSeek and more tasks. |
| **1.2** Can we outperform standalone Pi on real repositories? | With Luna, Standard + map tied Pi at 10/24 with eight shared solves. | Initial result on Luna | Try task-selected maps on matched bugs. |
| **1.3** Does orchestration help with the same inference budget? | 8/12 vs 7/12 with the same number of calls. | Initial — inconclusive | Match the actual token budgets. |
| **1.4** Which orchestration changes improve on GVS5H? | Separating planning and execution helped slightly. | Partial | Test each change against original GVS5H. |

## 2. Context management

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **2.1** Can we select which context each agent needs? | Keyword selection reduced worker input by 24% but lost one answer. Decision ranking recovered that answer, adding overhead. | Initial — mixed | Test a cheaper decision model. |
| **2.2** Can we select context within an agent's own conversation? | Shortening older tool outputs cut input by 56% but lost four correct answers. Selectively keeping information recovered facts. | Initial — mixed | Test over long agent conversations. |
| **2.3** Can decision-assisted compaction beat normal summarization? | Equal accuracy (11/12). Summarization used less input; decision compaction used less output. | Initial — no clear win | Compare actual costs on longer contexts. |
| **2.4** Can we retrieve information we previously removed? | Accuracy rose from 7/12 to 12/12 with little extra input. | Initial — positive | Test on information removed during real agent runs. |
| **2.5** Can combining selection and compaction reduce costs? | 66% less worker input, 28% more total input. Accuracy unchanged. | Initial — mixed | Measure effect on output, quality and total cost. |
| **2.6** Can agents generate less unnecessary context? | 76% shorter handoffs, 35% less downstream input, 60% less total output. Accuracy unchanged. | Initial — positive | Repeat with multiple agents and longer tasks. |

## 3. Decision models

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **3.1** Can a decision model determine when orchestration is necessary? | 6/12 vs 8/12 when always orchestrating. | Initial — negative | Test better ways to identify when orchestration helps. |
| **3.2** Can we avoid unnecessary agent invocations? | Half the review calls avoided, but additional decision-model calls were required. | Initial — promising | Measure total cost with a cheaper decision model. |
| **3.3** Can we tell when more reasoning won't help? | Skipping half the reviews preserved accuracy. | Initial — promising | Repeat with more tasks and actual runs. |
| **3.4** Can cheaper models handle management decisions? | Luna and Terra both made 20/20 correct decisions. | Initial — promising | Test smaller models on harder decisions. |
| **3.5** Can we dynamically choose reasoning effort? | The decision model selected high effort 29/36 times. | Partial | Run tasks at different effort levels and compare. |
| **3.6** Can a model rank options while code makes the decision? | Equal accuracy, but code guarantees that only permitted actions are taken. | Initial — useful guarantees | Test more complex management decisions. |

## 4. Overall system

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **4.1** Can we preserve improved capability while significantly reducing total cost? | Individual optimizations tested; not the full combination. | Partial | Combine the best approaches and measure cost and quality. |
| **4.2** Can Chungus achieve better performance for the same or lower cost than Pi? | The best observed solve count tied Pi. Standard + map spent at least $41.22 against Pi's $0.33 on the same 24 bugs. | Initial result on Luna | Measure whether a smaller map retains solves at lower cost. |

## How we track confidence

Not tested → Partial → Initial result → Repeated → Confirmed.

An initial result is useful evidence, not a definitive answer. Repeat the
experiments across more tasks and independent runs, then measure actual
input and output tokens, model costs and task success. Update each question
with its result and remaining uncertainty. Negative results count too.

The early context pilots measured characters. The SWE-rebench dollar figures use per-call inference receipts and price estimates as described in the dated report.
