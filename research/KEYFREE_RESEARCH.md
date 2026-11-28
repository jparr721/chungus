# Initial research results — Luna / Terra

**28 November 2026 · Exploratory, key-free proxy experiments**

The implementation passed its pre-research gate at commit `c0ff990`:
[GitHub Actions](https://github.com/jparr721/chungus/actions/runs/46111384408)
installed pinned dependencies, typechecked, built, passed **72/72 tests including
real Pi 1.7.0 integration (zero skips)**, and ran the CLI smoke. The real Pi
integration test uses a faux provider; it is not a live DeepSeek evaluation.

We then used real Codex Luna and Terra model sessions to test separable
hypotheses without provider credentials. The context projections and scripted
scheduler experiments use the actual Chungus functions. Model responses were
collected through separate Codex sessions, not through a live native Pi
provider. All scoring is independent of the generating model.

## Main findings

| Intervention | Observed result | Interpretation |
|---|---|---|
| Luna planner → worker | 8/12 vs 5/12 one-shot; 7/12 same-role review | Promising small capability signal; two-role vs review only differs by one case at equal call count. |
| Entry classifier | 6/12 vs 8/12 always orchestrate | Do not default to this gate yet; it missed two of four beneficial routes and admitted a regression. |
| Continuation classifier | 7/12, unchanged vs always-review; 6 review calls avoided | Promising conditional optimization; a gate on every task adds 12 calls, so it must be much cheaper than a review. |
| Luna management | 20/20 optimal across simple numeric and semantic states, same as Terra | Lightweight model appears adequate here; deterministic priority alone got 13/20. No price or broader capability proof. |
| Model scores → deterministic scheduling | 20/20 optimal and legal, same as direct models | Code can enforce eligibility. Ranking did not improve quality over direct models in this pilot and produced more visible output. |
| Recover excluded context | 12/12 vs 7/12 full current context; +818 solver chars | Strong first efficiency/retention result for lexical archive retrieval. |
| Blind observation masking | 3/12 vs 7/12; 55.5% less solver input | Removes necessary evidence in deliberately difficult traces. Savings are not useful if quality fails. |
| Decision selection + retention + retrieval | 12/12, 66.1% less solver input vs full + retrieval | Auxiliary ranker pushes total visible input **up 28.5%**. Active context savings are not automatically end-to-end savings. |
| Conventional summary vs decision retention | 11/12 each under matched selection/retrieval | Summary uses less total visible input but more output; decision compaction has not beaten summarization. |
| Short generated handoffs | 12/12 both; 75.8% smaller note text, 35.2% less downstream input | Controls output and later input; 6.5% less total visible payload after source-reading overhead. |

Two matched studies recorded 27 actual batched model sessions (17 context,
10 orchestration/management/effort), 156 exact context answers, 36 exact
code-reasoning answers and 60 model management decisions, plus their raw
auxiliary outputs. They are intentionally small pilots; because batches share
one session per condition, neither sample count nor logical call count should
be mistaken for independent model invocations.

## Research-question ledger

**Pilot:** measured direct or proxy evidence, including null/negative findings.
**Partial:** a narrower test or implementation feasibility check.
**Open:** requires the planned live provider/repository evaluation.

| Question | Status | Initial answer |
|---|---|---|
| RQ1.1 Capability vs single agent | Pilot | Luna planner → worker 8/12 vs 5/12 one-shot (four improved, one regressed); not a DeepSeek result. |
| RQ1.2 Repository engineering vs Pi | Open | Real Pi integration passes. A semantic, independently graded repository modification benchmark with actual model-driven Pi sessions is not yet run. |
| RQ1.3 Equivalent inference budgets | Pilot | 8/12 vs 7/12 at the same 24 logical role calls. Neither hidden compute nor provider tokens were matched; equal-call evidence only. |
| RQ1.4 Which orchestration changes help | Partial | Separate planning + execution vs same-role review produced one additional exact success. Original GVS5H, alternative sequencing, verification and state require their own ablations. |
| RQ2.1 Role-specific context selection | Pilot | Lexical selection saved 24.3% solver input but missed a semantically relevant record; decision scoring restored that case with overhead. |
| RQ2.2 Intra-agent dynamic selection | Pilot | Blind old-observation masks lost four correct responses; selective retention recovered important old evidence. A multi-turn trace is still needed. |
| RQ2.3 Decision compaction vs summarization | Pilot | Same 11/12 performance; summary had lower visible total input, higher visible output. No superiority shown. |
| RQ2.4 Retrieval of excluded context | Pilot | Full + retrieval recovered all five archive-dependent cases. Lexical/masked + retrieval recovered four; the fifth also needed old implementation details. |
| RQ2.5 Selection + compaction | Pilot | Both decision stages reduced active input by 66.1% at identical 12/12 quality; total input increased when classifier overhead counted. |
| RQ2.6 Context generation | Pilot | 75.8% shorter handoffs, 35.2% less downstream input, same 12/12; total visible payload saved 6.5%. |
| RQ3.1 Orchestration entry gate | Pilot | Weak at threshold 0.5; 6/12 vs 8/12 always-orchestrate. |
| RQ3.2 Avoid unnecessary agent calls | Pilot | Actual scripted scheduler reduces fixed illustrative call counts; continuation policy avoided six review calls while retaining observed success, but adds gate calls. |
| RQ3.3 When reasoning stops helping | Pilot | Continuation found both observed review improvements, skipped 6/12 reviews; still selected four cases whose review did not improve. |
| RQ3.4 Cheaper management | Pilot | Luna matches Terra on 20 legal/optimal choices. No measured relative inference cost. |
| RQ3.5 Dynamic reasoning effort | Partial | Actual configurable supported-level/ranking/fallback path; Luna assigned diverse role levels but strongly favored high. No intervention at changed provider effort or measured saving. |
| RQ3.6 Decision model → deterministic logic | Pilot | Hybrid and both direct models 20/20; actual scheduler ignored unavailable action ID. Explicit constraints matter, but no model-performance gain demonstrated. |
| RQ4.1 Combined efficiency | Partial | Context-only combination preserves accuracy and reduces active worker input, not total visible input; concise handoffs/continuation promising individually. No full combined capability + billed-cost trial yet. |
| RQ4.2 Cost–performance vs standard Pi | Open | No real token/cost or repository task baseline; cannot establish the frontier yet. |

**Coverage:** 13 questions have measured pilot evidence, three have partial
evidence, and two remain open. DeepSeek-specific and actual cost claims remain
unproven even where the proxy evidence is positive.

## What to keep and what to test next

1. Keep native Pi architecture, configurable per-role models, raw recoverable
   context, explicit candidate eligibility, and comparable one-shot/same-role
   controls. Keep classifier features opt-in.
2. Prioritize low-overhead lexical retrieval and concise generated handoffs.
   Evaluate a model ranker only when a heuristic is uncertain or a cached
   decision can be reused. Compare summary and selective retention at matched
   context budgets and trace quality.
3. Prioritize continuation/repair gates over orchestration entry routing.
   Calibrate threshold on a separate development split and compare cheap-model
   gating with deterministic public-check stopping; charge every gate call.
4. Use DeepSeek with pinned model identity and matched task/seeds, public
   verification opportunities, total token/compute and tool budgets: standard
   Pi, same-role review, original GVS5H and task-driven Chungus. Use an
   independent semantic grader, repeated runs and paired uncertainty.
5. Apply the strongest individual context/decision interventions in a
   factorial or incremental ablation, measuring input, output, reasoning,
   cache hits, failed calls, latency and actual provider cost per success.
   This is the experiment that can establish a combined cost-quality frontier.

## Artifacts

- [Context pilot methodology and full results](context-pilot.md)
- [Context fixture generator and independent scorer](context-pilot.ts)
- [Context raw outputs and per-case scores](context-pilot/)
- [Orchestration, management and routing methodology and results](orchestration-pilot.md)
- [Orchestration fixture generator and scorer](orchestration-pilot.mjs)
- [Orchestration per-case results](orchestration-results.json)

All payload measurements are character counts, not actual billed tokens.
Model pricing and latency cannot be inferred from batch counts or character
counts. These exploratory studies identify promising directions and failure
modes; they are not a claim that Chungus already improves DeepSeek or reduces
real cost.
