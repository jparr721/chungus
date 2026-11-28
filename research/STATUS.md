# Research tracker

**18 questions · 13 initial results · 3 partially tested · 2 not tested**

Last updated: 28 November 2026. None of the results have been independently
repeated yet. The first tests used Luna and Terra, not DeepSeek.

- [Original research questions](../RESEARCH.md)
- [Detailed experiments and results](KEYFREE_RESEARCH.md)

## 1. Capability improvement

| Question | What we found | Verdict | Next test |
|---|---|---|---|
| **1.1** Can orchestration make DeepSeek better at coding? | Planner and worker solved 8/12; single agent solved 5/12. | Initial — promising | Repeat with DeepSeek and more tasks. |
| **1.2** Can we outperform standard Pi on real repositories? | No experiment yet. | Not tested | Compare both harnesses on real repositories. |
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
| **4.2** Can Chungus achieve better performance for the same or lower cost than Pi? | No experiment yet. | Not tested | Compare both systems across several budgets. |

## How we track confidence

Not tested → Partial → Initial result → Repeated → Confirmed.

An initial result is useful evidence, not a definitive answer. Repeat the
experiments across more tasks and independent runs, then measure actual
input and output tokens, model costs and task success. Update each question
with its result and remaining uncertainty. Negative results count too.

The context measurements above are character counts, not billed tokens or
measured cost savings.
