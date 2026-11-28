# Chungus research tracker

Updated 28 November 2026. This is the living status of all 18 questions in
[RESEARCH.md](../RESEARCH.md). The completed pilot measurements and raw responses
remain in [KEYFREE_RESEARCH.md](KEYFREE_RESEARCH.md),
[context-pilot.md](context-pilot.md) and [orchestration-pilot.md](orchestration-pilot.md).
Keep this tracker and experiments on the research branch, separate from the
implementation pull request.

## Evidence levels

| Level | Meaning | Current count |
|---|---|---:|
| Open | No experiment directly addresses the question | 2 |
| Partial | A constituent mechanism or prerequisite has been tested, not the complete comparison | 3 |
| Pilot | A measured positive, negative, mixed or null answer within stated proxy conditions | 13 |
| Replicated | Held-out tasks and independent repeated runs support a result with quantified uncertainty | 0 |
| Confirmed | The original question's endpoint is measured under its intended model, budget and deployment conditions | 0 |

A pilot is an answer about the tested conditions, **not** necessarily an answer
about DeepSeek, a token-matched comparison, or monetary cost. A negative finding
can be replicated and confirmed just as a positive one can. The original
questions stay fixed; update the level as evidence accumulates.

## Question ledger

### RQ1 — Capability improvement

| ID | Question | Evidence level and current result | What is still unanswered / next validation |
|---|---|---|---|
| RQ1.1 | Can a GVS5H-inspired orchestration architecture make DeepSeek demonstrably better at coding than a single-agent baseline? | Pilot, positive signal: Luna planner → worker 8/12 vs one-shot 5/12. | Test the actual redesigned architecture with DeepSeek on held-out coding tasks, repeated runs and independent semantic grading. |
| RQ1.2 | Can the redesigned orchestration improve DeepSeek's repository-level engineering performance relative to standard Pi? | Open: integration tests pass, but no live model-driven repository benchmark was run. | Compare standard Pi and Chungus on the same real repository tasks and hidden tests, model, permissions and budgets. |
| RQ1.3 | Does the improvement persist under equivalent inference budgets? | Pilot, inconclusive: 8/12 vs 7/12 at equal logical call counts. Tokens and compute were not matched. | Compare orchestration and same-agent repair/review across matched total input, output/reasoning and tool budgets. |
| RQ1.4 | Which changes to orchestration design improve performance relative to original GVS5H? | Partial: role decomposition/handoff and scripted conditional scheduling tested, not original GVS5H head-to-head. | Freeze the original GVS5H control; separate role decomposition, sequencing, handoff, shared state, prompt and verification ablations. |

### RQ2 — Context management

| ID | Question | Evidence level and current result | What is still unanswered / next validation |
|---|---|---|---|
| RQ2.1 | Can role-specific context selection reduce information passed between agents? | Pilot, mixed: lexical selection cut worker input 24.3% but lost one answer; decision ranking restored one answer versus a matched lexical arm and added 13,066 input chars. | Compare full, lexical, embedding/ranking and cheap decision-model selection on actual handoffs, measuring all model input/output and downstream success. |
| RQ2.2 | Can dynamic context selection reduce context consumption within an individual agent's execution? | Pilot, mixed: blind observation masking reduced solver input 55.5% but dropped 7/12 to 3/12; decision retention recovered old facts on matched fixtures. | Measure real multi-turn trajectories, not one request snapshot; track cumulative consumed tokens, retained evidence, errors, retrieval requests, and success. |
| RQ2.3 | Can decision-model-assisted compaction outperform traditional LLM summarization? | Pilot, no superiority: both 11/12, summary input/output 43,932/2,088; decision retention 55,531/1,041 chars. | Compare query-aware summaries with selective retention and smaller rankers on longer traces using measured pricing, hidden reasoning, and quality. |
| RQ2.4 | Can selectively retrieving previously excluded context improve performance and information retention? | Pilot, positive: 7/12 → 12/12 with +818 solver chars using lexical retrieval. | Evaluate retrieval of genuinely pruned history (not merely synthetic known archive facts), false negatives, repeated retrieval overhead and end-task success. |
| RQ2.5 | What efficiency and performance improvements are achievable by combining context selection and compaction? | Pilot, mixed: 12/12 both arms; active worker input −66.1%, total input +28.5%, with ranking overhead. | Measure actual ranker and worker cost, output/reasoning, caching and reuse across multi-turn traces; establish break-even against full context + retrieval. |
| RQ2.6 | Can controlling what and how much information agents generate for subsequent context reduce total inference cost while preserving task performance? | Pilot, positive: 12/12 both arms; handoff text −75.8%, downstream input −35.2%, total visible output −60.1%, combined visible payload −6.5%. | Replicate on multihop handoffs; vary content and length constraints and check whether necessary information is omitted. Meter source-reading, generation and reuse. |

### RQ3 — Inference optimization

| ID | Question | Evidence level and current result | What is still unanswered / next validation |
|---|---|---|---|
| RQ3.1 | Can a decision model determine when orchestration is necessary? | Pilot, negative: entry routing 6/12 vs always-orchestrate 8/12, caught 2/4 beneficial cases. | Calibrate on a development split, freeze threshold, then test fresh adaptive runs on held-out tasks against always/never-orchestrate and simple heuristics. Include gate overhead. |
| RQ3.2 | Can a decision model reduce unnecessary agent invocations? | Pilot, positive conditional: six review calls avoided with unchanged 7/12; 12 gate calls added. Scripted scheduler skips conditional roles. | Compare actual adaptive scheduling against always-running roles, including decision calls, recovery, and final success; show net rather than merely worker-call savings. |
| RQ3.3 | Can a decision model identify when additional reasoning is unlikely to improve the solution? | Pilot, promising: captured both observed review improvements, skipped six reviews, preserved 7/12. | Test fresh continuation runs, repeated independent review outcomes, calibration and deterministic public-check stopping on held-out tasks. |
| RQ3.4 | Can we replace or assist expensive management decisions using substantially cheaper models? | Pilot, quality parity: Luna and Terra both 20/20, numeric-only rules 13/20. | Compare genuinely cheaper models on harder realistic management states and meter per-decision latency, validity, resulting task success and price. |
| RQ3.5 | Can reasoning effort be allocated dynamically across different roles and tasks? | Partial: decision model chose high on 29/36 role decisions; actual effort settings were not changed. | Run actual low/medium/high variants for identical tasks; develop a policy from the observed tradeoffs and compare it to fixed effort on held-out cases. |
| RQ3.6 | Can model-guided deterministic decision logic outperform decisions made entirely by an LLM? | Pilot, structural benefit/no observed quality gain: hybrid and both direct models 20/20; scheduler enforces eligibility. | Compare against direct decisions with equivalent hard safeguards and numeric heuristics on ambiguous schedules, including invalid choices, retries, final success and cost. |

### RQ4 — Combined system

| ID | Question | Evidence level and current result | What is still unanswered / next validation |
|---|---|---|---|
| RQ4.1 | Can we combine these optimizations to substantially reduce total inference cost while retaining the original capability improvement? | Partial: separate optimizations and the combined context arm measured, no full combined inference-cost trial. | Select validated interventions and run baseline, unoptimized orchestration and optimized orchestration with a shared model and actual usage, so the capability gain and cost reduction are both evaluated. |
| RQ4.2 | Can Chungus achieve a better cost–performance frontier than standard Pi? | Open: no live standard Pi model baseline or measured real costs. | Compare standard Pi and Chungus across several predeclared budgets. Report success, cost per success and uncertainty rather than a single point. |

## RQ2.5: cost interpretation

The pilot measured visible character counts, not billed tokens:

| Payload | Full + retrieval | Decision selection + retention + retrieval |
|---|---:|---:|
| Worker input | 53,566 | 18,136 |
| Worker output | 352 | 352 |
| Decision model input | 0 | 50,709 |
| Decision model output | 0 | 1,520 |
| Correct | 12/12 | 12/12 |

In an illustrative common-tokenization character-price model, let
`w_i, w_o` be worker input/output prices and `d_i, d_o` decision-model
input/output prices. The optimized arm is cheaper exactly when

```
50,709 × d_i + 1,520 × d_o < 35,430 × w_i
```

Ignoring classifier output, its effective input price must be less than
69.9% of the worker's. If both classifier prices are the same fraction
of respective worker prices and output costs four times input, the
break-even fraction is about 62.4%. These are sensitivity calculations,
not measured API costs; account for actual tokens, hidden reasoning,
cached input and repeated use when testing.

[GVS5H Table 2](https://arxiv.org/html/2608.26480v2#S3.SS2) reports the
DeepSeek-V4.1-Flash manager arm consuming 1.4993M input tokens at $0.30/M
and 12.4873M output tokens at $1.20/M. Input therefore accounts for about
2.9% of its $15.43 spend per 100-problem pass. This is the fraction of
total spend attributable to input, not the relative price of a decision
model. At that mix, increasing *input spend* by 28.5% while holding
output fixed would increase total spend by only about 0.83%; a free
ranker cutting input spend 66.1% would directly save about 1.93% overall.
Neither extrapolation forecasts Chungus costs: a large reduction of active
context may improve long-context quality, reduce reasoning/output or
enable cheaper models, but those effects must be measured separately.

## Confidence and next research round

All current experiments are single-run, small proxy pilots; none is
replicated or confirmed. Record the following with **every** new trial:

- Exact model/provider/version and configured effort, immutable task split,
  condition/configuration IDs, repeat IDs, and independent grading criteria.
- Paired per-task success, baseline and intervention results, failures
  and paired uncertainty intervals; do not interpret a small null result as
  equivalence. Predeclare a practically meaningful difference or quality
  noninferiority margin and select the sample size for the desired precision.
- Actual input, cache read/write, output and reasoning usage where reported,
  all auxiliary calls and failed/retried requests, latency and actual or
  clearly estimated priced cost per successful task.
- Explicit distinction between scripted scheduler traces, model decisions
  replayed against paired observed outcomes, and actual end-to-end adaptive
  runs. Batch sessions are not independent per-task model invocations.

Suggested sequence (not yet executed):

1. Establish the real model-driven baseline and matched orchestration controls
   (RQ1.1–1.4). Start with the paper's 100-problem, five-repeat design as a
   reference, add independently graded repository tasks for RQ1.2, and adjust
   sample size to expected effects and uncertainty.
2. Replicate context ablations on held-out multi-turn traces, including cheap
   ranking, no-ranker baselines and concise evidence handoffs (RQ2.1–2.6).
   Separate input, output and total costs; test retrieval and rank reuse.
3. Measure calibrated decision policies against simple deterministic policies
   on held-out states and actual fresh runs (RQ3.1–3.6). Prioritize
   continuation and cheaper management; investigate entry routing and effort
   without promoting them on the current evidence.
4. Combine only the interventions supported by those experiments and compare
   cost–quality at several budgets against standard Pi (RQ4.1–4.2).

**Update rule:** add the new trial artifact and result to its question,
record whether the evidence was replicated or contradicted, and update the
evidence level only if the relevant comparison was actually measured. Keep
the initial pilot reports intact as historical records.
