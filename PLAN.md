# Chungus — implementation and research execution plan

**Branch:** `TJ/init` | **Implementation base:** [main at 3751137](https://github.com/jparr721/chungus/commit/375113783615da7108181fe998aa6539a0bca528) | **Status:** implementation in progress.

> **Note (2026-12-02).** This plan is historical; [docs/usage.md](docs/usage.md) describes Chungus as it is. Chungus now has four modes: `pi-standard`, `chungus-gorilla` (named `pi-gvs5h` until 2026-12-02), `pi-task-driven` and `pi-single-budgeted`. The `single`, `gvs5h-v2`, `task-driven-raw` and `single-budgeted` modes were removed. `single` is `pi-standard` with `configs/lcb-single.json`, `gvs5h-v2` is `chungus-gorilla` with `configs/lcb-chungus-gorilla.json`, and `task-driven-raw` is `pi-task-driven` with `configs/lcb-task-driven-raw.json`. `single-budgeted` has no counterpart: `pi-single-budgeted` uses its own repair wording, not that mode's. The paper port in `src/reference/` moved to `src/gvs5h/`, now `src/gorilla/`, which `chungus-gorilla` runs. Checks run as local processes in the project folder, with no container of their own.

Build on the native Pi plugin already implemented on main. The objective is the same: investigate whether improved orchestration makes DeepSeek demonstrably better, then whether decision-model-assisted orchestration and context management improve the total cost–performance frontier. [RESEARCH.md](RESEARCH.md) contains all 18 research questions. [SPEC.md](SPEC.md) defines the original GVS5H reference requirements. The [earlier architectural plan](https://github.com/jparr721/chungus/blob/89dccd34220653357b6d2775203640405b47be26/PLAN.md) and [review findings](PLAN_REVIEW.md) retain the detailed research background; this plan supersedes the earlier greenfield implementation instructions.

## 0. Engineering constraints

- Extend the existing code, do not rebuild it. Match its strict TypeScript, ESM, native Pi peer dependencies, compact functions and explicit boundaries. Prefer built-in Node/Pi functionality. Add dependencies, files, interfaces or abstraction layers only when an experiment or correctness requirement needs them. Do not implement a generic framework ahead of demonstrated use.
- Preserve `single`, `gvs5h-v2`, `pi-standard` and `pi-gvs5h` as named controls. Fix correctness bugs deliberately, document the impact on condition IDs and rerun affected controls. Do not claim GVS5H parity until checked against the pinned upstream fixtures.
- Keep the plugin native and the low-level public Pi `Agent` runner where sufficient; prove the smallest public API necessary for each experiment. Use a Pi session adapter only if native session behavior is required and cannot be obtained through the existing runtime. No fork or private imports without a documented blocker and approval.
- Existing lightweight decision models only; no custom training. Models provide structured signals over eligible IDs; code determines legal actions, budgets, capability boundaries and termination. No unrestricted executable paths or model-controlled permissions.
- Keep new interventions independent, opt-in and measured. No speculative Rust, vector database, extra process, framework, or duplicate runtime. Profile before introducing optimization complexity.
- Keep the parent repository immutable during runs. Existing scoped tools and OCI checks must remain isolated. No hidden grader feedback, accidental private-data transfer or paid inference. Live runs require explicit consent and budget. Offline tests are required. Keep the implementation honest about unsupported APIs, unavailable dependencies, tests not run and empirical results not measured.

## 1. What main already provides

The following is a source-level assessment of the pinned implementation, not a claim that its tests or parity have already passed.

| Existing component | Reuse and remaining work |
|---|---|
| `extensions/index.ts`, `src/application.ts`, `src/config.ts`, `package.json` | Native commands, package and validated configuration already exist. Add only the configuration/command capabilities needed for research. Continue to use Pi 1.7.0 and Node >=22.19. |
| `src/pi/session.ts` | Fresh low-level public Pi `Agent` loops, sequential scoped tools, host-selected model/effort, streamed dispatch and usage receipts. Extend this adapter, rather than introduce an independent coding loop. |
| `src/pi/repository.ts` | Fixed planner/brainstormer/manager/worker/finalizer sequence, one-agent control, checks, revision snapshots and patch export. Preserve `pi-gvs5h` as the reference-shaped repository control. Extract the minimum reusable scheduling seam when adding the new strategy. |
| `src/reference/`, `src/run-reference.ts` | Tool-free `single` and `gvs5h-v2` reference ports and prompt/parser implementation. Preserve these. Validate parity for claims; later add an independently named adapted raw-code strategy, sharing only appropriate logic. |
| `src/pi/workspace.ts`, `src/pi/tools.ts`, `src/verification/` | Bounded checkout-relative read/edit/search/write/check tools, immutable source snapshot, patch creation, OCI checks. Reuse and test; no unrestricted shell or host execution fallback. |
| `src/run.ts`, `src/storage/runs.ts` | Shared inference-call cap, timeout/cancellation, SQLite events, dispatch receipts, atomic ledger snapshots and outcome. Extend accounting for strict token/cost ceilings and immutable context/candidate lineage. Current ledger writes can replace notes and retained hashes alone cannot reconstruct previous contents. |
| `README.md`, `configs/repo-v2.json` | Existing install/run instructions and policy format. Extend incrementally and document control and experimental configurations. |

What is missing is the distinctive research work: deterministic task-driven scheduling and optional decision signals, source-preserving context selection/compaction/retrieval, explicit checkpoint recovery, complete inference accounting, and paired evaluation. There is no committed offline test suite or benchmark runner at the pinned main commit. Do not duplicate the existing workspace, tools, verification, extension UI, reference runner, or storage.

## 2. Target architecture (incremental)

```mermaid
flowchart TD
    P["Existing Pi extension"] --> O["Repository strategies"]
    O --> R["Existing Pi Agent runner"]
    O <--> S["Run ledger and artifacts"]
    O <--> D["Advisory decision service"]
    S <--> C["Context policies"]
    D <--> C
    C --> R
    R --> V["Existing workspace and checks"]
    V --> S
```

Telemetry and budgets remain cross-cutting through the existing run dispatch and event store; a benchmark driver calls the same application/runtime. Keep the pure scheduling, context and decision policies independently testable. The diagram describes responsibilities, not a required directory layout, separate services or classes. Add new modules only when they simplify the actual changed code.

### 2.1 Scheduling and candidate state

Use the existing run/task/check boundaries. Begin with `pi-task-driven`, an independently named repository condition. The planner proposes a bounded structured task graph (stable IDs, descriptions, dependency IDs); code rejects malformed, duplicate, cyclic or unknown dependencies. Pick a ready task deterministically, invoke one worker, capture actual patch/check evidence, then repeat. Invoke a manager only for blocked work requiring bounded assistance, and a finalizer only for unresolved integration/failed checks, rather than after every worker. A model's reported completion is a task proposal, not proof of successful repository acceptance. Explicitly distinguish incomplete/no candidate/unverified outcomes from passed public checks and external task success. Keep the original fixed loop unchanged.

Then add immutable candidate checkpoints: actual patch hash and parent revision, candidate-bound checks, last public-valid candidate, task completion evidence. Await all tool operations before freezing and checking. Public-valid promotion requires configured checks to pass; no checks means unverified. Preserve earlier valid snapshots when later changes regress; permit bounded intermediate repair. A deterministic restore in the isolated workspace can reinstate a last-good public checkpoint, reopen affected tasks and reverify it. No hidden outcome may select the candidate. Preserve rejected revisions for analysis. Never overwrite the parent checkout.

Use the existing repository runner and store. Prefer a small pure scheduler plus existing role/tool/check callbacks. Introduce a reusable strategy registry only once multiple strategy implementations actually benefit from it.

### 2.2 Context engine

The existing fresh-role handoff is the initial bounded full-ledger control, not a deliberately inflated transcript. Preserve exact raw task, findings, role output and relevant tool observations separately from model-visible projections in the existing run artifacts; use stable source IDs, hash, task/role/invocation/revision provenance and explicit staleness. A retained summary must point to originals. Record included/excluded IDs and estimated/actual prompt sizes. Preserve tasks, instructions, acceptance conditions, active assignments and required tool interactions before considering optional chunks; reject impossible budgets explicitly.

- **Inter-agent:** build a role-specific view at each invocation. Start with deterministic metadata/lexical filtering and stable ordering, then rank a bounded shortlist with a decision model. Enforce required dependencies and token budgets in code. Do not make arbitrary raw history available to every agent.
- **Intra-agent:** project a valid conversation at an inference boundary. Maintain tool-call/result groups, exact code where required, the active user task, constraints and the original history. Begin with observation masking as a serious baseline.
- **Compaction:** compare native Pi summarization with selective retain/mask/summarize/retrieve policies. Persist summaries as separate source-linked artifacts; run at safe boundaries and test repeated compaction with later need for omitted evidence. Keep selection and compaction independently configurable.
- **Retrieval:** start with exact-ID and bounded lexical lookup over retained artifacts; make omitted evidence recoverable with its provenance. No vector database is required.
- **Context generation:** RQ2.6 is a research comparison of role output/handoff styles, not a separate required architecture. Measure output cost of producing context, later input cost of reusing it, decision/summary overhead and task outcome.

The current `Agent` runner does not automatically expose `AgentSession`'s `context_edit` and `session_before_compact` behavior. At M0 prove public agent-core context transformation/scheduling hooks and capture actual next requests. Prefer using the existing adapter's public per-request boundary when it can perform a valid projection. If persistent Pi-native compaction needs an `AgentSession` adapter, isolate it as a named runtime condition; do not simulate persistent history by mutating private/internal state or silently change the baseline.

### 2.3 Advisory decision layer

Prefer Pi's native typed classifier, called through `ctx.modelRegistry.classify()` in extensions or `ModelRuntime.classify()` headlessly. Resolve real model availability, supported boolean/choice/score request types, billing and capabilities. Use a separate bounded chat-JSON comparator/fallback only when explicitly configured. No separate decision calls in the original controls; deterministic heuristic mode remains usable.

Supply a bounded view and eligible stable IDs. Validate score ranges, unknown/duplicate/missing IDs, enums, revision and response size; deterministic fallback on failure. Cache only exact meaningful input/policy/model/revision. Gate calls on a meaningful decision opportunity and account for all calls. Code maps scores or eligible choices to legal actions, enforces protected context/dependencies, budgets, verification and cancellation. Do not assume scores are calibrated probabilities.

Initial decision opportunities: context relevance/representation, entry routing (including one-agent execution), next task and conditional role invocation, continuation/stop, supported reasoning effort and manager assistance/substitution. Compare heuristic, model scoring + code policy and model choosing from the same allowed actions, with identical hard rules. Avoid making a classifier a mandatory critical-path hop.

### 2.4 Inference accounting

Extend `RunContext.dispatch` and receipts, not a parallel budget engine. Every actual dispatch (role, classifier, summary, retry, warming, background) must be accounted and gated before outbound execution. Initially disable provider retries/warming where applicable and prove effective settings; enabling them later is a recorded condition. Do not claim guaranteed cost/token caps without enforceable pre-dispatch reservation/reconciliation including failed/cancelled work. Unknown usage is unknown, not zero. No new inference after cancellation.

Track provider-reported versus estimated cost, input/cache read/cache write/output/reasoning without double-counting, request IDs, finish reason, latency, model/provider/effort and fallbacks. Freeze pricing schedules for normalized comparisons; report actual billed or estimated spend separately. Count output-generated context and its later input reuse across requests. Retain the SQLite trace and the existing JSONL export; enrich events with stable run/role/task/revision/projection/policy IDs as needed for attribution, without storing credentials or making debug or hidden grading data model-visible.

## 3. Pi integration evidence to preserve

- [Pinned Pi release and source](https://github.com/earendil-works/pi/tree/v1.7.0), [native agent-core](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/README.md), [SDK](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/sdk.md), [extensions](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md).
- [Native classifier documentation](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/models.md#use-decision-models), [Jev example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/jev-router.ts), [structured-output example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/structured-output.ts). Prefer typed terminating tools when proven appropriate; immediate termination requires all tool results in a batch to terminate.
- [Compaction](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/compaction.md), [session format](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/session-format.md), [faux provider](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/providers/faux.ts). Request-only context projection differs from persistent session edits; manual compaction aborts an active operation. Test actual lifecycle, not just handler return values. Faux chat does not test native classification; use a separate scripted classifier fixture through the public interface.
- [Model runtime](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/model-runtime.ts), [settings](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/settings-manager.ts), [packages](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/packages.md). Preserve host-supplied peer dependencies and lockfile-pinned development versions. Verify provider/checkpoint/pricing at execution time, including DeepSeek's actual supported reasoning/caps. Verify serialized transport when provider routing matters.
- Existing scoped tools are the capability boundary, not merely the working directory. Preserve OCI check isolation, separate public and hidden grading artifacts, and validate cancellation and immutable parent checkout.

## 4. Milestones (extend main, in order)

Each milestone has independently runnable acceptance checks. Do not claim completion of a gate from a source inspection alone. Existing functionality can satisfy checks once tested; do not implement it again. Begin with the smallest runnable increment and carry unresolved checks explicitly.

**Implementation status:** Main is merged. Configurable repository and tool-free strategies (including same-budget single-role repair controls), per-role model selection, advisory native classifier/chat-JSON/heuristic providers, protected context projection and recall, selective observation masking, immutable candidate rollback, shared usage receipts and paired headless evaluation structure are implemented. Fixed reference/standard strategies remain available; repository retry and timeout defaults are explicitly matched for accounting. Dependency-free fixtures include actual Git workspace restoration, scripted classifier/context/strategy tests and paired benchmark resume. Real Pi integration is still a required gate: npm registry connectivity and the incomplete offline cache prevent installing the pinned dependencies here. Cost/token limits are settlement gates, not guaranteed pre-reserved spending caps; native/generated persisted compaction summaries and external dataset grading remain research follow-ups. No paid measurements had been performed when this status was written. Paid SWE-rebench runs followed from November 29 to December 1, 2026; their results are superseded (see [research/STATUS.md](research/STATUS.md)).

Stabilization review: missing usage is unknown, context relevance excludes metadata and uses request-local focus, decision fallback matches its baseline, and Pi tools await accounting settlement. Budget-stopped candidates use a common declared submission contract. Budgeted single-role arms include optional self-review and missing-candidate recovery. Strict public verification is available without altering the default reference behavior. Keep the remaining low-value metadata improvements deferred until an experiment needs them; no new runtime or framework.

### M0 — Validate existing baseline and Pi integration

- [x] Merge main into `TJ/init` preserving docs and baseline modes. Record base SHA, pinned dependencies and licenses.
- [ ] Run `npm ci --ignore-scripts`, `npm run typecheck`, `npm run build`, package/extension smoke with no paid calls.
- [ ] Establish Node built-in test runner, pure unit tests and real Pi offline fixtures. Verify fresh session isolation, tool boundaries, existing run/cancel/storage/check semantics, original reference parity, model requests and call accounting. Confirm native classifier and context/compaction integration points as above. No mocks of the entire Pi runtime as sole evidence.
- [ ] If network/dependencies are unavailable, run dependency-free tests and report the blocked Pi gates; resume full integration tests before declaring the runtime validated.

### M1 — Minimal state and deterministic orchestration

- [x] Add `pi-task-driven` using the existing runner, workspace, config, role calls, ledger and verification. Validate bounded acyclic task graph, deterministic ready-task choice, bounded blocked-task intervention, conditional finalization, correct outcomes, cancellation and finite budgets in scripted tests. Keep old modes unchanged; real Pi integration verification remains M2 work.
- [x] Test scripted planner, dependency ordering, success without manager, blocked retry, exhausted rounds, regression and no-candidate paths without provider credentials. Immutable candidate lineage/promotion/rollback and task reopening are implemented and tested in scheduler and actual Git workspace fixtures. Preserve original patches and notes, and use the existing event store.
- [ ] Retain explicit failure/retry behavior, typed output where appropriate, stable IDs, and sufficient artifacts for reproducible tests. No large generic reducer or event bus unless a concrete need appears.

### M2 — Real Pi-powered orchestration and matched standard control

- [ ] Run `pi-task-driven` and original modes against the same offline fixture with real Pi/faux provider and existing workspace/check adapter. Cover single-file and dependent multi-file changes, impossible checks, cancellation, snapshot/restore, no parent modifications. Verify tool operations settle before candidate checks.
- [ ] Freeze `pi-standard` as the matched SDK/agent-core comparator (name the condition `pi-standard-matched` if changed). Match model, resources, tools, public checks, prompt/resource policy and settings, except for the intervention. Existing native agent loop is the useful control, not a claim of equivalence to arbitrary user-default Pi configuration.
- [x] Shared dispatch and settled usage gates, diagnostic receipts and `usage.json`, tested in dependency-free fixtures. Headless driver calls the same application core and Pi model registry. Actual provider transport and strict pre-dispatch spending reservation are still open.

### M3 — Context selection and recoverable context

- [x] Add immutable content-addressed artifacts/provenance to existing storage and implement full/heuristic projections, role-specific handoffs, intra-agent masking, character-budget constraints, stable source IDs and bounded retrieval. Test protected context and recovery of omitted evidence in offline fixtures.
- [ ] Verify actual next Pi provider inputs and tool result grouping. Keep policies off for fixed baseline arms. Implement allocation separately from ranking where experiments need it.

### M4 — Native decision service and compaction

- [x] Native classifier, heuristic, disabled and named chat-JSON comparison/fallback. Validate decision responses, input/revision-aware cache, cancellation, caps and all-dispatch receipts through scripted native classifier/chat fixtures. Real Pi dispatch smoke remains open.
- [ ] Integrate ranking and representation decisions into inter/intra selection and selective compaction. Use safe boundaries and source-linked summaries. Verify repeated compactions and delayed recall on task-driven fixtures.
- [ ] Native/full, selection only, compaction only and combined modes must be separately selectable. Measure prompt tokens, output, summary and decision call costs and provenance. No claim of quality from scripted fixtures alone.

### M5 — Adaptive orchestration and reasoning experiments

- [x] Add opt-in repository entry routing, ready-action ranking, conditional manager assistance/retries, stop estimates, per-role model/effort configuration and supported-effort choice. Keep hard bounds and fixed controls intact. Direct-choice versus model-score policy ablation and live comparisons remain research work.
- [ ] Test invalid/stale model proposals, failed checks, low budget, repeated assignments, cancellation and lack of progress. Demonstrate an avoided unnecessary scripted role call, not an empirical performance claim.

### M6 — Reproducible evaluation

- [x] Headless runner using the same application core with frozen task/condition manifests, sequential paired attempts, resume without duplicated attempts, frozen candidates, independent grader, usage results and comparisons. Parallelism and external dataset-specific graders can be added once needed.
- [x] Named modes: one-shot `single`, reference `gvs5h-v2`, matched `pi-standard`, `pi-gvs5h`, `pi-task-driven`, `pi-single-budgeted`, `task-driven-raw`, and `single-budgeted`. New raw modes use tool-free artifacts and public-sample-only repair; benchmark manifests keep raw and repository conditions separate. Validate reference parity and matched actual provider settings before measurements ([reference source](https://github.com/slee-persis/GVS5H)). No best-of-N by hidden labels.
- [ ] Freeze dataset/grader revision, tasks, execution image, provider/model, prompt versions, policy, budget, checks and effective settings. Use [LiveCodeBench](https://github.com/LiveCodeBench/LiveCodeBench) for paper-domain tasks; evaluate [SWE-bench Pro](https://labs.scale.com/leaderboard/swe_bench_pro_public_v2) or [SWE-bench-Live](https://swe-bench-live.github.io/) for repository work. Use a persistent context benchmark or dependent long-horizon fixtures where compaction actually occurs ([CompactionBench](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf)).
- [ ] Offline fixture evaluation first. Before any paid run, obtain explicit consent and budget, verify exact provider/model limits, then a fixed paired 10–20 task development pilot for diagnosis. Select confirmatory sample size based on variance, paired discordance and available budget; never claim a pilot is conclusive. See the matrix below.

### M7 — Release and handoff

- [ ] Preserve installation/plugin commands, add research configs/docs, reproducible offline examples and headless evaluation, cancellation/recovery coverage. Run npm clean install, typecheck, build, unit, integration, real Pi faux, package smoke and benchmark fixture tests. Verify supported platforms as available; report anything not run.
- [ ] Maintain the current code style, remove any unused scaffolding, document exact condition IDs and limitations. No training or live costs by default. Do not report empirical gains until measured.

## 5. Research traceability (all 18 questions)

All comparisons change one intervention while holding tasks, baseline source, model/provider, tools, environment, public verification and grading policy fixed. Use independent attempts and predeclared development/held-out splits. Measure success, total cost per successful task, latency, actual input/output/cache/decision/summary/retry usage, quality at comparable budgets and confidence intervals with denominators and paired effects. Same per-call output cap does not imply same total compute. Report realized spend under declared total budgets. Separate actual billed versus estimated cost and frozen-rate normalized comparisons. Cost per success is undefined if there are no successes. No hidden-grader repair, selection, or tuning.

| RQ | Initial comparison | Outcome |
|---|---|---|
| 1.1 | Same DeepSeek single-agent vs new orchestration; domain-matched reference | Paired coding success |
| 1.2 | Matched `pi-standard` vs `pi-gvs5h` and `pi-task-driven` | Repository success |
| 1.3 | Same-total-budget single-agent continuation/repair vs orchestration; raw iterative revision equivalent | Quality at budget and realized spend |
| 1.4 | Reference-shaped vs new strategy; sequencing, scheduling, prompts, handoff/state/check ablations | Contribution of orchestration |
| 2.1 | Full handoff vs heuristic vs model-ranked role context | Success, input, total cost |
| 2.2 | Full in-role history vs observation masking vs role-aware selection | Success, request size, cost |
| 2.3 | Native summary vs heuristic/model selective compaction | Repeated-compaction performance, retention |
| 2.4 | Selection with/without bounded retrieval | Required evidence recovery and outcome |
| 2.5 | 2 × 2: neither custom policy, selection, compaction, both; scopes separated | Interaction, cost, quality |
| 2.6 | Existing vs concise/structured handoff generation with other policies fixed | Output and downstream input costs, success |
| 3.1 | Fixed full strategy vs heuristic/model route including standard Pi | Cost/quality by difficulty |
| 3.2 | Fixed scheduling vs conditional agent invocation | Calls avoided, success, cost |
| 3.3 | Fixed continuation vs estimated marginal value/early stop | Unnecessary inference, regressions |
| 3.4 | Strong manager vs assisted/cheaper manager | Management cost, quality |
| 3.5 | Fixed effort vs role/task-dependent effort | Tokens, latency, success |
| 3.6 | Heuristic vs model choice of eligible actions vs scoring + deterministic code | Validity, total cost/quality |
| 4.1 | Individually validated policies combined vs unoptimized Chungus | Cost savings retaining capability |
| 4.2 | Matched standard Pi vs Chungus across declared budgets | Cost–performance Pareto frontier |

Predeclare meaningful cost reduction and acceptable accuracy-loss margin for RQ4 before confirmatory evaluation. Grade intermediate candidates offline only for diagnostics; never expose hidden outcomes to roles, decision models or candidate selection.

Research anchors: [GVS5H v2](https://arxiv.org/html/2608.26480v2), [The Complexity Trap](https://arxiv.org/abs/2508.21433) (observation masking), [Context as a Tool](https://arxiv.org/abs/2512.22087), [ACON](https://www.microsoft.com/en-us/research/publication/acon-optimizing-context-compression-for-long-horizon-llm-agents/), [Scaling Inference-Time Compute with Teams of Coding Agents](https://arxiv.org/abs/2610.17471), [Conductor](https://arxiv.org/abs/2512.04388). These motivate hypotheses, not proven Chungus gains.

**Execution rule:** Start from main's native implementation. Validate existing behavior and then add the minimum code needed to answer the next research question. Every addition must be testable and retain a meaningful control.
