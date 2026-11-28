# Chungus — independent plan review

**Reviewed:** `PLAN.md` (version 0) and `RESEARCH.md` (version 1), November 28, 2026.  
**Method:** Three independent reviewers read the complete plan and investigated primary Pi sources, research papers and benchmark documentation relevant to their specialization. No implementation files or plan requirements were changed, and no paid inference was performed.

## Executive assessment

**Conditional approval.** The reviewers independently agree that the overall architecture is viable as a Pi extension without a fork, and that the separation of orchestration, context, decision models, shared state, runtime, and verification should be retained. They also agree that the plan should be revised before a broad implementation effort. The principal problem is that the plan risks building all 17 research interventions before collecting the empirical evidence needed to choose among them.

### Highest-priority changes to the plan

| Priority | Change | Rationale |
|---|---|---|
| P0 | Use Pi's native classifier API as a first-class decision provider. | Pi 1.7.0 already supports purpose-built decision models and typed boolean, choice and score questions. This more directly tests the proposed architecture than a chat model forced to emit JSON. |
| P0 | Add an early, explicitly authorized M2.5 pilot. | A working plugin and matched Pi control should produce real capability/cost evidence before the context and adaptive-execution backlog is built. |
| P0 | Attribute costs before choosing efficiency interventions. | In GVS5H's historical DeepSeek raw-code-generation arm, only about 2.9% of estimated cost is input; reducing input alone cannot explain large savings in that domain. Repository sessions may behave differently. |
| P0 | Make budget, cancellation, workspace isolation and candidate lifecycle enforceable contracts. | Hooks, worktrees and model proposals are not sufficient to enforce resource ceilings, isolate execution or prevent a later worker from overwriting a better candidate. |
| P1 | Add stronger capability controls and a genuinely matched Pi baseline. | Compare against competent single-agent repair/continuation at the same declared budget, and distinguish fresh-role benefits from simply spending more inference. |
| P1 | Treat deterministic masking, cache preservation and bounded retrieval as real competitors. | Compression can induce more turns or lose cheap prefix-cache hits; a decision model must demonstrate a **net** gain after its overhead. |
| P1 | Freeze the statistical protocol and benchmark variants. | An exploratory pilot is not a confirmatory result; prevent leakage, treatment-dependent selection and threshold tuning on the evaluation set. |

The rest of this document preserves the reviewers' separate analyses and recommendations. The executive synthesis is a proposed change list, not a silently modified `PLAN.md`.

---

## Reviewer 1 — Pi architecture and implementation feasibility

**Verdict:** Feasible as a standalone extension. No current research question requires a Pi fork. The implementation should, however, use several already-existing Pi capabilities and tighten the integration acceptance gates.

### 1. P0 — Native decision models should be a distinct implementation

Pi 1.7.0 exposes a native `classifier` model type and typed decision requests. Extensions can call `ctx.modelRegistry.classify()` directly without enabling codemode; the model runtime exposes the equivalent classification capability. The source includes a working Jev router example. Pi supports models such as Jev, Clef and GPT-6 Luna Decisions depending on provider/account availability.

**Amendment:** Implement `NativeClassifierDecisionProvider` as a first-class alternative to deterministic heuristics and a bounded chat-JSON adapter. Keep classification request/response schemas, candidate IDs and evidence bounded and versioned. Resolve available models and real prices at runtime rather than hardcoding availability. A catalog showing zero cost does not establish that an external decision service is free. Include a native-classifier fixture; the chat-focused `fauxProvider` alone does not prove classifier integration.

Sources: [Pi decision-model docs](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/models.md#use-decision-models), [Jev router example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/jev-router.ts), [ModelRuntime source](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/model-runtime.ts).

### 2. P0 — Budget enforcement needs an actual dispatch boundary

Pi may make paid cache-warming, automatic retry and compaction requests outside the ordinary role-turn accounting path. Some extension handlers catch errors rather than making them hard dispatch blockers. Counting normal role completions alone cannot prove a strict cumulative budget.

**Amendment:** Introduce an invariant covering every actual provider dispatch, including decisions, summaries, retries, deferred requests and warming. Initially disable cache warming and automatic agent/provider retries where the pinned settings support it; if later enabled, account for all of them. Prove the gate refuses a request immediately at a hard cap and on cancellation. Test HTTP-level provider serialization separately when it matters: the faux provider exposes a normalized conversation rather than the final OpenRouter request body. Do not label a post-hoc usage check as a guaranteed budget ceiling.

Sources: [SDK inference construction](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/sdk.ts), [cache warmer](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/cache-warmer.ts), [settings manager](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/settings-manager.ts).

### 3. P0 — Choose and prove one concrete execution backend

An isolated Git checkout is not an operating-system isolation boundary. A single writer role also does not guarantee that multiple sibling tool calls cannot overlap. Candidate verification requires the tool operations to have settled and the candidate revision to be frozen for that check.

**Amendment:** Select a concrete supported isolation backend for M2, rather than leave an arbitrary provider of isolation as the first implementation. Start with a minimal scoped backend for ordinary coding and deterministic checks. Do not fall back to unrestricted host execution. Require workspace, process, network, credential and cancellation invariants; explicitly await tracked operations and validate candidate identity before verification. Use the same execution semantics in matched control arms.

Sources: [Pi containment guidance](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/containerization.md), [Gondolin tool backend example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/gondolin/index.ts).

### 4. P1 — Use structured terminating tools for role results

Pi ships a `structured-output` example demonstrating a typed tool result with `terminate: true`, which can avoid another follow-up model call. A structured metadata contract is more reliable than parsing arbitrary final prose. The pinned turn semantics require all finalized tool results in a batch to be terminating for immediate termination.

**Amendment:** Use a scoped `complete_role` tool with role-specific result schema. Validate proposed tasks, findings, completion claims and assignment IDs before applying them to canonical state. Test malformed results, duplicate completion, tool failure and mixed tool batches; make completion metadata a proposal, not proof of overall correctness.

Source: [Pi structured-output example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/structured-output.ts).

### 5. P1 — Explicit, durable context provenance

Pi's request-time `context` hook receives cloned messages, not a stable identity-bearing object reference. Contents may repeat, and an in-memory child session disappears on disposal. Text equality or object identity is insufficient to associate raw artifacts with future retrieval.

**Amendment:** Define a mapping from each active projection item to its source session-entry or artifact ID. Preserve authorized source content and necessary provenance before session disposal, and validate mappings after compaction. Test repeated identical messages, source revision changes, restored raw evidence and old entries that have left the active Pi projection.

Sources: [session projection](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/session-manager.ts), [extension context runner](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/extensions/runner.ts).

### 6. P1 — Name and freeze the actual comparator

Pi's SDK and CLI resource discovery are not identical. SDK sessions do not automatically load the CLI's built-in codemode, tool search or MCP extensions. Comparing a tailored Chungus session to an uncontrolled user's Pi installation would confound tool and resource availability.

**Amendment:** Define and name `pi-standard-matched`. Freeze the exact prompt/resource/tool/settings configuration used by all relevant arms. Describe which subset of native Pi capabilities it represents; keep a separately named user-default Pi condition only when suitable.

Source: [Pi SDK configuration and built-in extensions](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/sdk.md).

### 7. P1 — The plugin command needs an owned run lifecycle

The parent `ctx.signal` may be absent in an idle extension command. Slash-command handling can also block the interface, so a second `/chungus-cancel` command is not guaranteed to be responsive during a long handler.

**Amendment:** Use an explicit current-run controller and cancellation signal. Prove status/cancel responsiveness in the real pinned host, session-shutdown disposal and rejection of overlapping invocations. Separate the terminal UI from the core so the headless contract remains testable.

**Reviewer recommendation:** Narrow M0 to these concrete compatibility proofs. Reach a minimal planner → worker → verifier implementation and matched Pi comparator rapidly. Build basic instrumentation and the first benchmark fixture runner with the vertical slice rather than after all other features.

---

## Reviewer 2 — Orchestration and context-management research

**Verdict:** Conditional approval. M0–M2 are a sensible foundation, but there are major empirical and algorithmic gaps to resolve before broad optimization.

### 1. P0 — The raw benchmark's cost profile changes the efficiency hypothesis

GVS5H Table 2 reports these DeepSeek manager-arm quantities per 100-problem pass:

| Cost component | Tokens | Paper list rate per million | Estimated cost |
|---|---:|---:|---:|
| Input | 1.4993M | $0.30 | $0.45 |
| Output | 12.4873M | $1.20 | $14.98 |
| Total | | | $15.43 |

Removing every input token, holding output fixed, could save at most roughly **2.9%** of the paper's cost before considering the decision model's own expenditure. Halving input alone saves roughly 1.46% gross. These are historical list-rate estimates, not a prediction of Chungus's repository-level workload or today's billing.

**Amendment:** Separate raw code-generation savings (avoid unnecessary reasoning/output and role calls) from long repository-session context savings. Measure marginal **net** cost reduction by role and mechanism, including additional turns, retrieval, summarization, decision calls and cache effects. Do not choose context compression merely because the active context count is smaller.

Source: [GVS5H v2, §3.2 and Table 2](https://arxiv.org/html/2608.26480v2).

### 2. P0 — Move the first empirical gate to M2.5

The current plan defers substantive live results to M6, after seven substantial context/decision/orchestration mechanisms. Scripted responses prove implementation plumbing, not useful orchestration, factual retention or decision quality.

**Amendment:** After M2 (and only with explicit budget and permission), run a fixed small paired development pilot of matched Pi, serial-control and task-driven-v0 on 10–20 repository tasks. That sample is diagnostic, not conclusive. Record per-role cost/latency, tool volume, actual context, output generation, candidate revisions and checks. Choose one or two interventions based on the observed bottleneck. If approval/data is unavailable, mark empirical research blocked rather than invent results.

### 3. P1 — Better diagnostic control arms

GVS5H v2 already uses fresh roles, dynamically managed tasks, capped and rewritten notes and public verification. It is not equivalent to sending the entire unbounded raw transcript to every agent. The original paper deliberately compares unequal total inference compute. Related coding-agent research suggests that planning-only delegation can sometimes be much more economical than delegation through every stage, though the effect is workload-dependent.

**Amendment:** Make the full handoff control a bounded eligible ledger (not an artificial giant archive). Compare planning-only delegation, one persistent implementer and fresh versus reused contexts under matched task assignments. Ensure entry-routing actually includes a permitted native/solo strategy, not two variants of full orchestration. Test alternatives at matched total budgets.

Sources: [GVS5H v2, §2](https://arxiv.org/html/2608.26480v2), [Scaling Inference-Time Compute with Teams of Coding Agents](https://arxiv.org/html/2610.17471v1).

### 4. P0 — Define candidate promotion, rollback and task reopening

Valid dependency graphs do not guarantee correct decomposition. Workers can introduce regressions, falsely report completion or overwrite a previously useful candidate. GVS5H's discussion explicitly identifies later erroneous solutions displacing correct intermediate candidates.

**Amendment:** Associate each task with completion predicates or unresolved evidence; define task reopening, bounded replanning and no-progress rules. Maintain candidate lineage and last-known public-valid revision. Define candidate promotion, rollback and final selection using predeclared public evidence only, allowing incomplete intermediary work. Include an offline regression fixture where a later worker replaces a candidate that previously passed checks. Hidden grades must never select the submitted result.

Source: [GVS5H v2, discussion](https://arxiv.org/html/2608.26480v2).

### 5. P1 — Preserve useful workflow state and prefix-cache reuse

Research on observation masking and summarization has demonstrated that simple masking can compete with expensive summarization, and that summarization may extend trajectories. CompactionBench reports that compaction was uncommon in production sessions but concentrated a large portion of token consumption, with a marked reduction in cache reuse around compaction.

**Amendment:** Implement fixed observation masking as the initial serious baseline. Preserve failed approaches and stop/no-progress signals, not just positive findings. Add stable-prefix and incremental-summary conditions before repeatedly rewriting old messages. Measure compaction cost, cache write/read, duplicate action rate, rereads, additional turns and retrieval overhead.

Sources: [The Complexity Trap, §§4.4–5.2](https://arxiv.org/html/2508.21433v2), [CompactionBench, §§2–5](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf).

### 6. P1 — Separate representation quality from end-to-end policy effects

Matched thresholds do not guarantee the same compaction opportunities when different context policies change a trajectory. Replaying selection on a fixed trace can diagnose omissions, but cannot establish what a model would subsequently do. Standard short coding tasks may rarely compact.

**Amendment:** Run both end-to-end experiments and development-only paired continuations from the same recorded candidate/context boundary. Use fixed triggers to isolate representation effects and natural triggers to estimate total policy effects. Design persistent, dependent multi-turn tasks where prior facts, regressions and failed approaches matter, rather than merely padding prompts. Report actual compaction incidence, source-linked recall, behavioral outcomes and cache impact. ACON motivates evaluating compression decisions but is not proof that an arbitrary off-the-shelf scorer improves coding.

Sources: [CompactionBench, §3](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf), [ACON](https://arxiv.org/abs/2510.00615).

### 7. P1 — Make rank-and-retrieve policies operational

A model cannot meaningfully rank content it never sees, but scoring every raw chunk may consume as much or more computation than the context saved. Irrelevant content and stale revisions also complicate ranking.

**Amendment:** Start with cheap metadata/lexical candidate discovery, bounded short representations and an index of stable artifact IDs; invoke model ranking on a shortlist only. Define relevance utility under a budget, required dependencies, deterministic tie-breaks and fallback. Keep omissions discoverable so the worker can recover a critical old fact. Test recall of delayed required information and failed approaches among irrelevant distractors. Distinguish ranking calibration, retrieval recall and actual solved-task improvement.

Source: [Context as a Tool](https://arxiv.org/abs/2512.22087). Its trained context-aware method motivates structured memory, but does not establish that an untrained provider works in Chungus.

### 8. P1 — Decide what decision success and research novelty mean

Fresh sessions, dynamic orchestration, context compression and learned controllers all have precedents. Chungus's contribution should be evidence about their particular arrangement and efficiency rather than claiming any individual feature is unprecedented.

**Amendment:** Predefine eligible actions, policy selection and tie-break criteria. For example, evaluate expected incremental benefit versus marginal inference cost, with hard verification and budget requirements. For stop/continue research, compare development-only frozen-state continuation versus stopping using independent grading; ordinary completed traces alone cannot establish counterfactual value. Log wrong-stop, needless-continue, uncertainty, fallback rate and resulting cost. Compare a heuristic, a bounded direct-model decision and model-guided deterministic policy using the same admissible evidence and choices.

**Reviewer recommendation:** Build the initial architecture, collect the causal and cost evidence early, and then invest in the most promising one or two optimization mechanisms. The novel claim is conditional: can an off-the-shelf advisory model, deterministic scheduling and recoverable context management improve the cost–performance frontier of a real coding agent?

---

## Reviewer 3 — Experimental methodology and inference economics

**Verdict:** Approve the engineering direction; revise the evaluation protocol before live research. The plan's reproducibility, independent evaluation, isolation and accounting requirements are strong. Empirical feasibility and the alternative use of inference compute should be assessed earlier.

### 1. P0 — Establish a measurable baseline before building the backlog

The 17 research questions form a valuable research program, not 17 equally urgent initial implementation requirements. First measure whether the redesigned orchestration is useful and how much it costs. Add the authorized, bounded M2.5 development pilot and basic benchmark runner directly after the M2 vertical slice. Make M3–M5 priorities conditional on the observed trajectory and cost breakdown.

### 2. P0 — Distinguish context-window reduction from actual cost reduction

The reviewer independently reproduced the small input-cost share in the DeepSeek GVS5H arm (2.9%, approximately $0.45 of $15.43). Prioritize avoided role/output calls and repeated work when output dominates. Larger context/reference-heavy repository workflows may exhibit a different profile, which must be measured rather than inferred from competitive coding tasks.

Source: [GVS5H v2, Tables 1–2](https://arxiv.org/html/2608.26480v2).

### 3. P1 — Add a strong same-compute single-agent comparator

The reference paper's standalone and manager conditions differ in total inference and verification opportunities. A better result may be attributable to additional compute rather than the architecture of fresh-role decomposition.

**Amendment:** Compare a standard Pi agent allowed deliberate continuation/repair and the same public-check opportunities under the same declared budget. For raw tasks, use a prespecified public-test-based candidate-selection control if evaluating additional independent generations. Hidden-test oracle selection is not admissible. Publish distinct claims for improvement over ordinary Pi, reference-shaped orchestration and alternative uses of an equivalent budget.

Sources: [GVS5H methodology](https://arxiv.org/html/2608.26480v2), [Scaling LLM Test-Time Compute Optimally](https://arxiv.org/abs/2408.03314), [Scaling Inference-Time Compute with Teams of Coding Agents](https://arxiv.org/abs/2610.17471).

### 4. P1 — Operationalize statistical success criteria

On 20 tasks one success changes the measured solve rate by five percentage points. The historical DeepSeek GVS5H uplift was 3.6 percentage points and used 100 problems across five passes. A small pilot cannot make a reliable confirmatory claim of that size.

**Amendment:** Preregister the primary comparison, minimum meaningful capability improvement, acceptable capability-loss margin, and required savings. Size the confirmatory study from pilot paired discordance/variance and available budget. Cluster repeated attempts by task and use paired task-level analysis; do not count individual tests or repeated generations as independent tasks. Separate exploratory ablations from confirmatory comparisons and address multiplicity. Require both capability/noninferiority criteria and cost-reduction criteria for efficiency claims. Report uncertainty in cost and success; calculate cost per success from aggregate expenditure over **all** attempts divided by successful attempts.

Source: [GVS5H v2 experimental protocol](https://arxiv.org/html/2608.26480v2).

### 5. P1 — Freeze benchmark variants, isolate grading and acknowledge limitations

The paper's LiveCodeBench historical `release_v6` ends in April 2025, before the selected 2026 DeepSeek checkpoint. This set is suitable for matched historical reference comparison, not demonstrably uncontaminated contemporary evaluation. GVS5H includes grader corrections and executable public stdin verification for only 73 of its 100 problems.

SWE-bench Pro V2 is promising for repository work. Its September 2026 update has 642 tasks across 11 repositories and includes improved task validity and grading gates. It is not automatically contamination-free or flawless.

**Amendment:** Freeze dataset revision, exact task IDs, environment image digests, grader revisions, public-test availability and split. Prefer a predeclared repository-disjoint development/confirmatory split where feasible and newer tasks when suitable. Grade frozen patches independently in pristine evaluation environments and follow the benchmark's network/data-access rules. Do not expose hidden outcomes to the workflow or use them to pick final candidates.

Sources: [LiveCodeBench](https://github.com/LiveCodeBench/LiveCodeBench), [GVS5H Appendix B](https://arxiv.org/html/2608.26480v2), [SWE-bench Pro V2](https://labs.scale.com/leaderboard/swe_bench_pro_public_v2), [SWE-bench-Live](https://swe-bench-live.github.io/).

### 6. P1 — Account for pricing and prefix cache as experimental variables

Current documented first-party DeepSeek Flash cache-hit input prices are 50 times lower than cache-miss input prices at a given tariff period; off-peak rates are also lower. An intervention that edits the prefix to save nominal input tokens may lose reuse and increase expenditure. List-rate arithmetic in the published paper is not the same as current provider billing.

**Amendment:** Record actual provider-reported cache usage and spend plus a second calculation under a common frozen pricing schedule. Counterbalance/randomize arm execution within task and time blocks, including provider availability and cache confounds. Record actual cache separation capabilities; do not claim an artificially cold cache. Define spending caps before runs and avoid retrospective matching by actual spend.

Sources: [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/), [DeepSeek context caching](https://api-docs.deepseek.com/guides/kv_cache/).

### 7. P1 — Causal context and decision ablations

Different context policies change the future actions of a model; fixed-trace replay cannot establish real downstream quality and cost. CompactionBench's persistent workloads are release transitions and dependent requirements, not hundreds of independent tasks. Evaluating only runs where compaction happened introduces post-treatment selection.

**Amendment:** Use a predeclared trajectory-independent multi-turn task schedule and test end-to-end by condition. Report compaction incidence for the entire assigned workload. Use deterministic masking before comparing learned/model-guided selection. At each compared decision opportunity, match evidence, action vocabulary, hard constraints and total budget. Keep intermediate hidden-grade diagnostics out of policy selection and confirmatory evaluation.

Sources: [The Complexity Trap](https://arxiv.org/abs/2508.21433), [CompactionBench Appendix A](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf), [Context as a Tool](https://arxiv.org/abs/2512.22087).

### Suggested lean experiment matrix

| Stage | Conditions | What it establishes |
|---|---|---|
| Plumbing | Real Pi faux/provider fixtures and deterministic synthetic tasks | Correctness, valid traces, accounting; no model performance claims |
| Development pilot | Matched Pi, serial-control, task-driven-v0 | Baseline capability and marginal cost by mechanism |
| Compute control | Single-agent repair/continuation vs strongest orchestration | Whether organization adds value beyond more compute |
| Efficiency pilot | Unoptimized orchestration, deterministic masking, one model-assisted variant | Whether a specific intervention provides net cost benefit |
| Long-horizon study | Native compaction, observation masking, selective compaction, combined policies | Information retention, trajectory and cache effects |
| Confirmatory study | Matched Pi, frozen unoptimized workflow, frozen optimized Chungus | Independent held-out cost–performance comparison |

---

## Recommended revised sequencing

The original M0–M7 structure can remain. The three reviewers recommend a change in emphasis and acceptance gates:

1. **M0:** Prove the pinned integration surfaces, including native classification, typed terminating tools, source identity and a strict all-request budget boundary. Choose one execution backend. Do not fork Pi.
2. **M1–M2:** Implement the minimal architecture, initial deterministic strategies, genuinely matched Pi control, candidate promotion/rollback and basic benchmark/usage reporting. Verify via scripted fixtures.
3. **M2.5 (new proposed gate):** With explicit authorization, run a small fixed paired development pilot. Attribute output generation, input/cache costs, roles, repeated tools, and failed/retried work. Include a same-budget single-agent repair control. No statistical superiority claim is expected at this stage.
4. **M3–M5:** Preserve their research questions, but advance the mechanisms with the best observed opportunity first. For raw coding, it may be output/role avoidance; for repository workloads, it may be selection, stable-prefix compaction or a hybrid. Compare against inexpensive deterministic methods before spending model inference on a more complex controller.
5. **M6:** Freeze confirmatory conditions and sample sizes; run paired held-out comparison and independent evaluation. Use appropriate separate long-horizon workloads to study compaction. Report actual spend and price-normalized spend.
6. **M7:** Deliver the installable plugin and reproducible research controls alongside documentation, real test evidence and clearly labeled unresolved research questions. Research failure is a valid result, not a software-quality failure.

**Bottom line:** proceed with the extension architecture, but revise `PLAN.md` before assigning its full scope to an implementation agent. The first milestone should produce a working, measurable system; the later research priorities should be driven by the observed cost and capability evidence.
