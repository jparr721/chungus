# Chungus — implementation and research execution plan

**Status:** Agreed architectural direction; executable engineering plan, not an implementation or a report of experimental results.  
**Starting point:** Chungus branch `TJ/init`, originally containing `SPEC.md` at `0974cbd`.  
**Reference:** `RESEARCH.md` defines the research questions. This plan is self-contained enough to implement and evaluate them.

## 0. Objective and execution contract

Build Chungus as a standalone, installable Pi extension with a reusable, headless orchestration engine. Chungus owns the experimental execution strategy, agent definitions, decision logic, context management, shared state, verification and observability. Pi supplies the existing coding-agent runtime, model integrations, coding tools, session mechanics and terminal interface.

The objective is to develop a potentially better orchestration architecture inspired by GVS5H, demonstrate its effect on DeepSeek, then investigate whether context management and decision-model-assisted execution improve the cost–performance frontier. The original GVS5H DeepSeek result is already published (88.4% to 92.0% pass@1 on the paper's LiveCodeBench set); reproducing that number is not the novelty of Chungus.

### Non-negotiable constraints

- Do not fork or patch Pi's core unless a documented, reproducible compatibility blocker defeats both its public extension API and its public SDK/agent-core interfaces. Obtain approval before expanding to a fork.
- Use TypeScript, strict type checking, ESM, an exact dependency lockfile and Node.js compatible with the pinned Pi release. Do not introduce Rust initially; a profiled context-processing bottleneck may later justify a native implementation behind the same interface.
- Use existing lightweight models as decision providers. No model training, fine-tuning or reinforcement learning is required for the first working system.
- Do not hardcode the original paper's orchestration as the only workflow. Implement a reference-shaped control and a separately identified experimental Chungus strategy. Keep prompts, strategies, roles and experimental policies independently replaceable.
- The decision model supplies evidence, rankings, estimates or proposed action IDs. Validated deterministic code owns transitions, resource limits, permissions and termination. Model text never names an arbitrary executable function, rewrites the controller or grants a permission.
- Build the smallest working vertical slice early. Every milestone must have executable tests and a clear acceptance gate. Do not leave placeholder interfaces in a reported working path.
- Do not spend money, submit private repository contents to a provider, push a branch, commit on the user's behalf, or modify the user's active checkout without explicit authorization. Live research runs are opt-in and budgeted. Offline tests are mandatory.
- Preserve existing `SPEC.md` and user changes. Its exact-reference requirements apply to an arm claiming GVS5H parity; this plan is the agreed product/research architecture and does not require the product strategy to remain algorithmically identical to GVS5H. Record any conflicting acceptance requirement and how it is resolved in `docs/decisions.md`, rather than silently changing either claim.

## 1. Verified Pi integration research

### 1.1 Starting dependency pin

Pi **1.7.0**, released November 27, 2026, is available on npm and has the required APIs in the `v1.7.0` source tag. Begin with this release, not a floating `latest` or an unpinned checkout of `main`.

- [Release 1.7.0](https://pi.dev/changelog/releases/1.7.0)
- [Pinned source](https://github.com/earendil-works/pi/tree/v1.7.0)
- [Published package](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.7.0)
- [SDK](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/sdk.md)
- [Extension API](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md)
- [Package and dependency rules](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/packages.md)

Resolve and record the tag's commit SHA, installed package versions, Node version, npm lockfile hash and source of provider/model configuration in `reference/manifest.json`. These sources have been inspected; runtime compatibility tests have not been executed yet. Milestone M0 proves them on the actual pinned packages.

### 1.2 Integration points and limitations

| Requirement | Verified Pi surface | Implementation consequence |
|---|---|---|
| Plugin entry | `ExtensionAPI.registerCommand`, lifecycle events | Keep normal Pi unchanged until Chungus is invoked. |
| Fresh role sessions | `createAgentSession`, `SessionManager.inMemory`, explicit `cwd` | Each role invocation can have its own conversation, tools, model and settings. |
| Controlled discovery | `ResourceLoader`, `DefaultResourceLoader` and inline extension factories | Explicitly load only approved resources and scoped hooks into child sessions; never recursively load Chungus or unrelated host extensions. |
| Role tools | `tools`, `noTools`, `excludeTools`, `customTools` | Define tool capabilities per role, backed by a real execution boundary. |
| Request-time selection | `context` event | Non-destructively project the conversation for an inference call. Pi restores system prompt and tool declarations after this hook. |
| Persistent selective compaction | `turn_end` or `agent_before_settle` with `context_edit` drafts | Omit or replace the contribution of a prior user/assistant/tool-result/custom-message entry while preserving the original session history. |
| Native summary replacement | `session_before_compact` | Supply custom summary, retained boundary, usage and details, or leave native behavior in place. |
| Proactive compaction | Boundary `compaction` drafts | Persist a summary at a safe turn boundary instead of interrupting an active request. |
| Model/effort control | SDK `model`, `thinkingLevel`; `setModel`, `setThinkingLevel` | Select per-role models and reasoning effort, verifying effective provider values. |
| Additional continuation | `turn_end`, `agent_before_settle` | Can ensure an additional inference request; `continue: false` does **not** cancel naturally required work. |
| Low-level scheduling | Public `Agent` in `pi-agent-core`, `finishTurn`, `prepareRequest`, `prepareNextTurn` | If exact turn-level stopping or request scheduling is needed, use a separate lower-level worker adapter rather than modifying Pi internals. |
| Observability | Session events, `message_end`, provider request/response and compaction events | Track completed model calls, usage, tool events, retry attempts and actual settled lifecycle. |
| Native decision-model inference | `ctx.modelRegistry.classify()` in extensions; `ModelRuntime.classify()` in headless execution | Prefer Pi's native `classifier` models and typed boolean, choice and score requests. No coding session or tools required. |
| Alternative decision-model inference | `ModelRuntime.streamSimple` / `completeSimple` | Separately configured bounded chat-JSON adapter for comparison or explicit fallback. |
| Offline integration tests | `@earendil-works/pi-ai/providers/faux` | Use scripted actual Pi provider responses and inspect captured requests; do not mock away the entire SDK. |

Specific source references for the implementing agent:

- [SDK factory and request context transformation](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/sdk.ts)
- [Extension event and result types](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/extensions/types.ts)
- [Extension runner](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/extensions/runner.ts)
- [Session lifecycle, boundaries and compaction](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/agent-session.ts)
- [Session projection and context-edit behavior](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/session-manager.ts), [session format](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/session-format.md)
- [Compaction API](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/compaction.md), [custom compaction example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/custom-compaction.ts)
- [SDK examples: extensions](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/sdk/06-extensions.ts), [full control](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/sdk/12-full-control.ts), [tools](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/sdk/05-tools.ts)
- [Agent-core scheduling contract](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/README.md), [Agent implementation](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent.ts)
- [Faux provider](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/providers/faux.ts), [SDK stream options test](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/test/sdk-stream-options.test.ts)
- [ModelRuntime and authentication](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/model-runtime.ts), [OpenAI-compatible transport and OpenRouter accounting](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/api/openai-completions.ts)
- [Native decision models](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/models.md#use-decision-models), [Jev router example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/jev-router.ts), [structured output example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/structured-output.ts)
- [Settings and retry controls](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/settings-manager.ts), [cache warmer](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/cache-warmer.ts)
- [Sandboxing guidance](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/containerization.md), [Gondolin tool-backend example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/extensions/gondolin/index.ts)

Important details that must survive implementation:

1. A child session is a fresh session, not a fork of the user's parent conversation. Do not mutate `session.agent.state.messages` to simulate persisted history. Pi's session manager controls its reconstructed context.
2. Use the ordinary `context` hook, not `context_with_system`, for context-selection experiments unless an explicitly identified experiment needs the latter. Never prune system instructions, tool declarations, task requirements or the information required to interpret outstanding tool calls.
3. `context_edit` can target editable entries on the active session branch. The latest applicable edit wins. Original entries remain in history; a later Pi compaction may remove old entries from the active projection. Recover those through Chungus's context store and reintroduce them as explicitly sourced artifacts, not by altering raw history.
4. Manual `session.compact()` aborts the active operation before compacting. Use automatic compaction hooks or safe boundary drafts for proactive compaction within a running role. Do not call manual compaction mid-stream and assume the turn resumes.
5. `agent_end` is not a reliable indication that a role has completed: Pi may perform recovery, compaction or queued work. Await `session.prompt()`/`agent_settled`, capture the final result, unsubscribe and dispose.
6. `setActiveTools` controls exposure, not an OS security boundary. Pi can expose additional tool mechanisms, and a `cwd` is not a filesystem sandbox. Disable unsolicited resources and isolate model-generated code and all tool execution.
7. Host-provided Pi libraries must be declared as `peerDependencies` with `"*"` in the installable extension, not bundled or installed as duplicate runtime copies. Pin their versions for development and benchmark reproducibility in the development lockfile; run integration tests against the exact supported host. Follow the package documentation for local-package module resolution.

## 2. Architectural overview

```mermaid
flowchart TD
    P["Pi extension / headless CLI"] --> O["Orchestrator"]
    O <--> D["Decision provider"]
    O --> C["Context engine"]
    C <--> D
    C <--> S["Shared state and artifact store"]
    C --> R["Pi agent runtime"]
    R --> S
    R --> V["Verification"]
    V --> S
    S --> O
```

Telemetry is cross-cutting: every component emits typed observations to the same run trace. A benchmark driver uses exactly the same runtime and orchestrator as the extension, and grades frozen results independently.

### Component ownership

| Component | Owns | Does not own |
|---|---|---|
| Orchestrator | State transitions, scheduling, budgets, workflow strategy selection | Provider transport, prompt compression or shell access |
| Agent runtime | Pi session creation, role tool registration, inference lifecycle, role output parsing | Cross-role scheduling or deciding overall success |
| Context engine | Inter-role and intra-role context, selection, compaction, retrieval and token budgets | Changing canonical task requirements or destroying raw evidence |
| Decision layer | Producing validated advisory signals using existing models or heuristics | Direct execution, final permission decisions or changing limits |
| Shared state | Task ledger, candidate revisions, artifacts, raw semantic history and recovery | Provider credentials or hidden grading labels |
| Verification/observability | Deterministic checks, candidate-bound evidence, traces, cost accounting and external evaluation | Choosing which code to write or leaking hidden tests |

Dependency direction: pure core/types are independent of Pi, filesystem and providers. Runtime and extension adapters implement interfaces from the core. Context policies and strategy implementations depend on typed contracts, not Pi internals. The CLI and extension are thin composition roots; do not maintain separate implementations of the workflow.

### Suggested repository structure

```text
chungus/
  RESEARCH.md
  PLAN.md
  SPEC.md                     # original reference specification
  package.json
  package-lock.json
  tsconfig.json
  extensions/index.ts         # Pi registration only
  src/
    index.ts                  # public headless API
    cli.ts
    config/{schema,resolve}.ts
    core/{types,state,reducer,orchestrator,policy,budget}.ts
    strategies/{registry,serial-control,task-driven}.ts
    roles/{registry,schema,prompts}.ts
    runtime/{contract,pi-session,agent-core,raw-role,fake}.ts
    inference/{contract,pi-model,recording,replay}.ts
    decision/{contract,heuristic,model,validation}.ts
    context/{types,store,projection,selection,compaction,retrieval,pi-hooks}.ts
    workspace/{contract,git,sandbox,tools}.ts
    verification/{contract,checks}.ts
    telemetry/{events,usage,writer,report}.ts
    benchmark/{manifest,runner,grading,metrics,compare}.ts
  prompts/                    # versioned role and decision prompt packs
  configs/                    # frozen experimental conditions
  reference/{manifest.json,README.md}
  tests/{unit,pi,integration,fixtures,benchmark}/
  docs/{architecture,pi-compatibility,decisions,benchmarking,security}.md
  runs/                       # ignored; not model-visible by default
```

File names may vary; preserve these module boundaries. Do not implement an independent replacement coding agent in Rust or reimplement Pi's provider library.

## 3. Data contracts and execution semantics

The following are illustrative TypeScript contracts. Implement strict, runtime-validated equivalents with stable IDs, explicit versions, narrow discriminated unions and deterministic serialization.

### 3.1 Run state and shared memory

```ts
interface RunState {
  runId: string;
  attemptId: string;
  revision: number;
  task: TaskSpec;
  phase: RunPhase;
  tasks: readonly WorkItem[];
  findings: readonly ArtifactRef[];
  candidate: CandidateRef | null;
  candidateHistory: readonly CandidateRef[];
  lastPublicValidCandidate: CandidateRef | null;
  verification: VerificationEvidence | null;
  roleHistory: readonly InvocationRef[];
  budget: BudgetState;
  termination?: TerminationReason;
}
```

- `TaskSpec` is immutable: problem, acceptance conditions, repository base revision, allowed checks, environment and constraints. Freeze/hash it before inference.
- `WorkItem`: stable ID, description, dependencies, proposed priority, status (`pending`, `ready`, `in_progress`, `blocked`, `done`, `abandoned`), provenance and completion evidence. Validate referential integrity and cycles; never treat a model assertion of completion as acceptance proof.
- `CandidateRef`: immutable revision ID, parent revision ID, base-revision identity, snapshot/patch reference and deterministic hash of the actual resulting tree/patch, including new/deleted files. A Git HEAD alone is insufficient. A candidate modification invalidates older verification for the active candidate, without deleting historical evidence for its original revision.
- `ArtifactRef`: immutable ID, kind, content hash, location, originating invocation/role and repository revision where relevant. The canonical task and raw artifacts are separate from what is sent to models.
- `VerificationEvidence`: gate ID, candidate hash, completion status, elapsed time, exit code and bounded output reference. Distinguish failure, not-applicable, infrastructure error and pass.
- Store append-only events plus snapshots on durable boundaries. A single validated reducer updates the state revision; the context engine never mutates source-of-truth artifacts.
- Allow one writer role at a time per attempt. Independent benchmark attempts may run concurrently with separate state/workspaces.

**Candidate lifecycle:** After all writer tool operations have settled, freeze the actual candidate as an immutable revision before verification. Keep candidate lineage, revision-bound check results and the evidence supporting each work item's completion. Promote a revision to `lastPublicValidCandidate` only when its declared required public checks pass and the deterministic acceptance policy permits promotion; no configured checks means unverified, not public-valid. Retain the earlier checkpoint when a later revision regresses. A failed check on an intentional intermediate change does not automatically require rollback: a bounded repair may continue from it. When a required check that previously passed regresses and repair is exhausted or would exceed budget, the controller may explicitly restore the earlier public-valid snapshot. Record the rollback, restore only the isolated workspace, re-evaluate affected tasks and evidence (reopen dependent tasks when necessary), and verify the restored active candidate before successful sign-off. Retain rejected revisions for analysis. The final candidate is selected by a predeclared policy using public evidence and task requirements only; never by hidden grades, and never report an incomplete checkpoint as fully solved.

Model-visible ledger content should be structured (not one unbounded `notes.md`): tasks, findings, known dead ends, acceptance requirements, candidate metadata, relevant checks and references. Keep original content recoverable in the artifact store. Do not make full provider reasoning or hidden evaluation data model-visible.

### 3.2 Role definitions and runtime

```ts
interface RoleDefinition {
  id: string;
  promptVersion: string;
  tools: readonly ToolCapability[];
  model: ModelPolicy;
  reasoning: ReasoningPolicy;
  contextBudget: ContextBudget;
  limits: RoleLimits;
  resultSchema: RoleResultSchema;
}

interface AgentRuntime {
  invoke(request: RoleInvocation, signal: AbortSignal): Promise<RoleResult>;
}
```

Every invocation references a state snapshot, task ID where applicable and context projection. It has a unique invocation ID and bounded time/calls/tokens/tool operations. A role is a configuration, not a separate model or a permanently running autonomous process. Every generative role uses the same pinned DeepSeek configuration in the capability-control condition. Cheaper models and varying effort are separately named experimental conditions.

Start with a role registry supporting:

| Role | Responsibility | Repository access |
|---|---|---|
| Planner | Propose a bounded strategy and concrete work items | Read-only |
| Brainstormer | Identify alternative approaches, uncertainties and pitfalls | Read-only |
| Manager | Propose task-state updates, next work and integration priorities | Read-only; no repository edits |
| Worker | Execute one assigned scoped task and report findings | Controlled read/write and permitted checks in assigned workspace |
| Finalizer | Resolve outstanding integration or completion work | Worker-equivalent, bounded |
| Verifier | Run configured deterministic checks and report evidence | No inference; no tracked solution edits |

The role pack is an initial vocabulary, not an immutable pipeline. Roles are registered and versioned so new role sequences, omissions and prompt designs can be tested. Planner/manager/worker results must have typed, role-specific metadata: e.g., work items, task completion proposals, findings, evidence references and progress/blocked status. Worker implementation is performed through tools against the isolated candidate, not by trusting a prose assertion that files changed. Strictly parse/validate model output; record malformed output and use a bounded, explicit failure/retry policy.

Prefer Pi's native typed custom tool mechanism for role completion metadata (e.g. `complete_role` with the role's result schema and `terminate: true` after validation). Follow the pinned structured-output example; immediate termination requires all finalized tool results in the batch to be terminating. Test mixed tool batches, malformed proposals and settled lifecycle, rather than assuming a terminating tool alone ends the role.

### 3.3 Orchestration strategy versus execution policy

```ts
type Action =
  | { kind: "invoke"; roleId: string; taskId?: string }
  | { kind: "verify"; candidateRevision: string }
  | { kind: "restore_candidate"; candidateRevision: string }
  | { kind: "request_decision"; request: DecisionRequest }
  | { kind: "finish"; reason: TerminationReason };

interface OrchestrationStrategy {
  readonly id: string;
  next(state: Readonly<RunState>, signals: DecisionSignals): Action;
}
```

The controller performs actions, not the strategy or decision model. Its transition validator checks role policy, task readiness, current candidate identity, allowed tools, invocation/decision budgets, cancellation and verification gates. All legal actions are predefined and versioned. Every action results in an event, then the next state is derived. Ensure no unbounded cycles or invisible retries.

Implement two usable repository orchestration strategies before optimization:

1. **`serial-control-v0`:** GVS5H-inspired comparison workflow: planner, brainstormer, repeated manager → selected worker → verification after candidate changes, finalizer when necessary. Fresh role invocations, full permitted ledger view, deterministic round and repeated-task guards. This is a repository adaptation, not the paper's exact raw-code-generation experiment.
2. **`task-driven-v0`:** First original Chungus strategy: planner generates work items with valid dependencies; an ordinary deterministic scheduler chooses a ready task, runs one worker and associates verification with its actual changes. Invoke brainstorming or manager assistance at explicitly defined boundaries (e.g., unresolved dependencies, failed checks, no progress or configured plan alternatives), instead of requiring an expensive manager call before every worker. Reconsider the plan only using a bounded policy; finalize when requirements and current public checks warrant it or return an explicit incomplete outcome. The model may rank eligible actions, but code determines eligibility and execution.

The second strategy is a concrete initial hypothesis, not a claim that it is superior. Keep both as condition IDs. Start with deterministic policies, then introduce model-guided variants without changing unrelated role prompts, tools or evaluator conditions. Other original orchestration styles can be registered later without replacing the runtime.

### 3.4 Orchestration loop

1. Validate config, explicit permissions and budget; resolve workspace and model/backend. Freeze task and condition manifest.
2. Construct initial run state and select configured strategy (entry-routing experiment may propose a different permitted strategy).
3. Build the eligible action set from state. Optionally request a bounded decision-model signal; validate it and apply deterministic policy.
4. Before invoking a role, construct a role-specific context projection using the configured context policy. Construct a fresh scoped Pi session and apply its in-session context policy.
5. Execute the role, capture usage, tool results, metadata, findings and actual candidate diff; dispose the session. Apply validated proposals to state.
6. For any changed candidate, await all tool operations, freeze the revision and execute configured public checks in isolation; bind results to that revision. Promote, retain for bounded repair or explicitly restore a previously public-valid checkpoint according to the candidate lifecycle. A failed required check prevents successful sign-off. If no checks are configured, record `unverified`, not `passed`.
7. Repeat with a finite budget. Detect repeated assignment without progress, no candidate, impossible prerequisites and terminal errors. Return `incomplete`, `budget_exhausted`, `cancelled`, or `infra_error` explicitly if appropriate.
8. Freeze final candidate and report. External scoring, if applicable, runs afterward in a separate evaluator using the frozen candidate. Never feed hidden results back into any role or decision provider.

An agent's declaration that its task is done, or success on a public check, is not evidence that all hidden requirements pass. An intervening finalizer change must be verified again.

## 4. Decision layer

Implement an advisory decision service with a common interface. This is an independent research variable, not a mandatory dependency for core execution.

```ts
interface DecisionProvider {
  evaluate(request: DecisionRequest, signal: AbortSignal): Promise<DecisionResponse>;
}
```

`DecisionRequest` is a discriminated union. It includes decision ID, type, current state/context revision, task/role, a bounded view of the relevant evidence and a list of eligible IDs. Never pass unnecessary credentials, entire repositories or undisclosed evaluation data. Supported decision types:

| Type | Model supplies | Deterministic code does |
|---|---|---|
| `context_relevance` | Scores/ranking for known chunk IDs | Enforces mandatory chunks, dependency grouping and input budget |
| `context_compaction` | Relative importance or preferred representation of known items | Applies retain/mask/summary/retrieve policy and records source mapping |
| `entry_route` | Estimated benefit of orchestration versus simple execution | Selects a registered strategy subject to the condition and budget |
| `next_action` | Ranks eligible role/task/action IDs | Rejects invalid IDs and chooses among legal actions |
| `continue` | Estimated value of additional work or reasoning | Checks verified candidate state, remaining tasks, no-progress and cost limits |
| `reasoning_effort` | Estimate of difficulty or candidate effort level | Maps to a supported effort enum within declared limits |

Keep model score ranges and semantics explicit; scores are not necessarily calibrated probabilities. Validate typed classifier results or bounded chat JSON, rejecting duplicate/missing/unknown IDs, non-finite/out-of-range scores, invalid enum values, stale response revisions, and oversized responses. A decision provider has no coding tools. It cannot execute commands or select an arbitrary executable path. It may reference only action/chunk IDs supplied by the harness. Use deterministic fallbacks for missing/invalid responses; never interpret a model error as evidence that a task succeeded.

Implement four provider modes:

- `disabled`: no separate decision-model calls; baseline workflow/context behavior remains usable.
- `heuristic`: deterministic rules (role/type, recency, revision validity, task links, budgets and existing verification) with reproducible ordering.
- `native-classifier`: preferred model-backed implementation via Pi's native classifier API. Map required signals to supported typed boolean, choice and score requests; normalize responses into the Chungus decision contract. Resolve the actual available classifier and its supported request types, limits and billing at configuration time; no training required. Do not assume Jev, Clef or other catalog entries are accessible or free.
- `chat-json`: separately named comparison or explicitly configured fallback using a bounded short structured response from an existing inexpensive chat model via Pi's runtime. No silent substitution of model/provider or untracked retry. If the configured model cannot support a required signal, use the declared deterministic fallback or explicit alternate condition.

For both model-backed modes, score a bounded shortlist, batching where the provider supports it; cache results only by complete meaningful input/revision and policy/model hash. Record actual dispatch count, cache hits, provider usage and cost, including any fallback. Native classification is not delegated authority over controller actions.

Do not call a decision model on every inference request unconditionally. Gate it on meaningful changes or declared decision opportunities; charge all decision, summary and failed calls to the same run. Expose a named experiment in which the model directly chooses among eligible action IDs, still bounded by all hard rules, to compare with model-assisted scoring plus deterministic policy (RQ3.6). An additional manager-model substitution is separately configurable for RQ3.4; do not silently replace all manager reasoning with a classifier.

## 5. Context engine

The context engine is responsible for visibility and representation, not canonical storage. Separate **selection** (what is needed), **compaction** (how much detail to retain), **retrieval** (restoring information) and **allocation** (budgeting context by role/request). Selection and custom compaction must turn on/off independently.

### 5.1 Context artifacts and projection

```ts
interface ContextItem {
  id: string;
  source: ArtifactRef;
  kind: ContextKind;
  originRole?: string;
  taskIds: readonly string[];
  revision?: string;
  tokenEstimate: number;
  required: boolean;
  dependsOn: readonly string[];
  representation: "raw" | "summary" | "reference";
}

interface ContextProjection {
  projectionId: string;
  scope: "handoff" | "session_request";
  roleId: string;
  taskId?: string;
  stateRevision: number;
  includedIds: readonly string[];
  representations: readonly RepresentationRef[];
  excludedIds: readonly string[];
  tokenEstimate: number;
  policyId: string;
}
```

Store exact raw bytes once by content hash; store summaries as additional artifacts, never replacements for original evidence. Use stable source IDs for findings, tool results, code excerpts and changes. Record origin, role/task relation, candidate revision and dependencies. Summaries retain references to originals; outdated code/test evidence is marked stale when the candidate changes. Use simple metadata and lexical lookup initially; no vector database or embeddings are required.

The immutable user task, relevant constraints, role instructions, mandatory acceptance conditions, currently selected work and necessary unresolved tool interactions are protected. Include them before allocating optional content. Developer/system policies and tool declarations are never context-selection candidates. Preserve exact code, stack traces or other structured information when fidelity matters. If protected content cannot fit, return an explicit context-budget or provider-capability error rather than silently discarding it.

### 5.2 Inter-agent context selection

At each role handoff, build a projection from shared state rather than pass complete prior conversations. Begin with a full permitted-view baseline, then evaluate deterministic role filters and model ranking. Examples: planner receives task requirements and repository orientation; worker receives its assigned work item, relevant findings, current candidate references and recent applicable failed checks; manager receives task state, progress and verification summaries. These examples are policies to test, not grounds to discard potentially important evidence without recording the selection.

Select optional chunks under a declared estimated-token budget using ranked utility/priority, deterministic tie-breaks and required dependency groups. Preserve stable ordering and relevant provenance. The model ranks supplied IDs; it does not construct the entire worker prompt. Record each candidate's score, disposition, budget, included/excluded IDs, raw versus compact representation, and selection-model overhead.

### 5.3 Intra-agent selection using Pi

Install scoped child-session `context` handlers only in the experiment arms that enable them. Capture the original model-visible conversation and construct a nondestructive filtered view just before a request. Preserve message ordering and tool-call/result validity; never remove a tool result needed by an unresolved call, split related tool blocks arbitrarily or fabricate a tool response. Prefer masking stale tool-result content while retaining necessary metadata, or dropping a complete eligible interaction group. Let Pi preserve its own system/tool state.

Baseline mode returns the native context untouched. Compare fixed recent-observation masking, role/task-aware heuristics and model-assisted selection. Preserve the raw transcript outside the active view. Measure actual provider input usage in addition to estimates; changing an old prefix can reduce cache hits and offset apparent savings.

### 5.4 Compaction

Support independent modes `pi-native`, `selective-heuristic`, and `selective-model`. Do not conflate selection with summarization. Provide a `none`/disabled custom-compaction setting that leaves Pi's own configured behavior intact for fair controls.

- When selecting a representation, choose one of `retain_exact`, `mask`, `summarize`, or `restore`. Only deterministic policy performs edits and changes; a summarizer may generate bounded text using the original referenced source.
- Use `context_edit` boundary drafts to replace or omit eligible individual persisted message contributions, retaining original entries. Verify against raw Pi session history and the next actual provider request.
- Replace native compaction via `session_before_compact` when enabled and applicable. Read the preparation, prior summary, retained-entry boundary and abort signal; generate a bounded, source-linked summary; return a valid result with actual summary usage. Respect provider errors and native fallback. Do not call manual compaction during active streaming.
- For proactive compaction experiments, use a safe boundary draft when the pinned Pi API permits it; otherwise do not pretend an operation succeeded. Keep threshold/trigger separate from representation strategy. Compare matched compaction thresholds and independently test trigger improvements.
- Preserve active requirements, relevant decisions/alternatives, unresolved tasks, currently valid check evidence and source references. A model-generated summary is not proof that a file or test has changed.
- If a compaction is malformed, fails or exceeds budget, use an explicitly logged safe fallback (retain valid data, deterministic masking, native compaction if permitted, or stop). Avoid repeatedly spending inference summarizing the same content.

### 5.5 Retrieval and allocation

Provide a narrow retrieval interface for previously excluded artifacts: exact stable IDs and a bounded role/task-aware lexical search, with source and revision checks. Retrieval may be initiated by deterministic policy or an explicit constrained `get_context` tool. Reintroduce original content as a clearly labeled artifact rather than alter raw Pi history. Enforce the same context budget and permission boundaries. Prevent unlimited repeated retrieval; log requested/retrieved IDs, tokens and repeated reads.

Per-role/request budgets reserve room for tool declarations, task instructions, recent active observations and the configured output cap. Distinguish estimated context size, provider context window, max output tokens and cumulative total tokens/cost. A token allocator should be independent of selection ranking so we can compare allocation strategies at the same budget.

## 6. Pi runtime, workspace and execution isolation

### 6.1 Session factory

Implement `PiSessionRuntime` using the public SDK. Build the session from explicit `cwd`, model runtime, model ID, thinking level, session manager, settings and resources. In-memory settings are supported by the pinned examples. Use the controlled resource-loader example and a scoped inline extension for role-specific context, decision and telemetry hooks. Do not inherit the parent system prompt or conversation; include only declared project resources and task constraints. Record exactly which instructions/tools were loaded. Keep the same declared resource policy for corresponding benchmark arms.

Subscribe before `prompt`, capture actual completed assistant calls and tool results, handle `agent_settled`, propagate abort, collect typed role output, unsubscribe and dispose in `finally`. Include retries/compaction calls in accounting. Child sessions do not register the plugin's top-level commands or invoke Chungus recursively.

For tests, create a `ModelRuntime` with in-memory credentials/models and network catalog refresh disabled, register the documented `fauxProvider().provider`, configure scripted responses (including tool calls, errors and length stops), and supply its model to a real Pi SDK session. Consult the pinned faux source and upstream tests rather than inventing stream events. Run deterministic test fixtures with no external model requests. Test native classification separately with a scripted classifier fixture through the real public classify interface; the chat-focused faux provider alone does not establish classifier compatibility.

Use lower-level `pi-agent-core` only where necessary for strict request/turn control. Its public `prepareRequest` and `finishTurn` paths can control a custom worker's model, effort, context and completion more directly than extension `continue: false`. Keep this an explicit runtime adapter/experiment condition; do not replace Pi's internal session callbacks or claim equivalence if the adapter changes the loop.

### 6.2 Isolation and tool parity

- The parent user's repo is immutable during a run. Use a clean isolated checkout/snapshot at the declared base revision, with a separately stored patch at termination. Refuse ambiguous dirty working state by default. Do not commit, push, merge or auto-apply patches.
- Tool access is role-dependent. Read-only roles cannot write, run arbitrary commands or invoke privileged tools. Worker/finalizer tools are explicitly selected. Do not load global MCP, hidden tool discovery or unrelated skills/extensions into managed children unless an experiment explicitly declares them for every comparable arm.
- Use a real isolation backend for model-generated code and checks, with the assigned workspace, declared dependencies and restricted filesystem/process/network/environment. A worktree or prompt restriction alone is insufficient. A test-only fake backend must never be selected for live tool execution.
- Pi exposes read/write/edit/bash/search operations that can delegate to an isolated backend. Use the public tool factories/operations and the pinned Gondolin example as an integration reference; do not copy its local fallback into a supposedly isolated condition. A Linux container/micro-VM or equivalent configured sandbox is acceptable. The benchmark compares the same tool semantics, environment, permissions and verification for both arms.
- Keep provider credentials in the inference runtime, never pass them into tool commands/test processes. Tool output, repository instructions and model responses are untrusted data: cannot change the policy, run configuration, action registry, hidden tests or access permissions. Restrict tool output and process resources; make setup/dependency network access an explicit separate stage if needed.
- Verifier uses predeclared commands, reads the candidate, and does not edit tracked solution files. Keep evaluator fixtures read-only and outside the agent-visible checkout. Validate that the candidate patch applies cleanly to the base revision and that the original worktree remained unchanged.

Do not label a benchmark safe/isolated merely because its working directory is different. M2 must prove bounds with offline fixtures and M6 must validate the actual evaluator environment before running paid comparisons.

## 7. Inference, budgets and observability

### 7.1 Model conditions

Target a verified DeepSeek V4.1 Flash 1017 configuration. The first-party endpoint currently documents `deepseek-flash`; OpenRouter lists `deepseek/deepseek-v4.1-flash-1017`. Resolve the exact accessible model ID, checkpoint/provider, context limit, output cap and reasoning options at execution time; do not infer support from a name. See [DeepSeek API models/pricing](https://api-docs.deepseek.com/quick_start/pricing/) and [OpenRouter model](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017).

Use the same pinned provider/backend/precision where ascertainable for both arms of a controlled comparison. If OpenRouter is used, configure a single permitted provider and disable fallbacks for research runs; verify the actual serialized request using the pinned Pi provider/compatibility API. Record observed provider/checkpoint when available, unknown otherwise; do not claim exact paper replication for a different serving condition. Fail explicitly when a requested effort or cap is unsupported; identify changed conditions instead of silently clamping them.

### 7.2 Operational accounting

Create a shared budget controller for role calls, decision calls (including native classification), summarization, tool execution, retries, elapsed time and cumulative cost/tokens. Every actual inference dispatch, including provider/agent retries, automatic or proactive summaries, cache warming and background/deferred work, must pass the same accounting and pre-dispatch authorization boundary. Check budget before authorizing work. Reserve a conservative per-call ceiling when strict cost bounds are required; release/reconcile on completion, including failed calls. Cancel all outstanding work on abort; no new inference after a cancellation request. Initially disable cache warming and automatic agent/provider retries using the pinned settings; verify the effective settings and absence of unaccounted outbound requests. Any later enabling is an explicitly recorded configuration with gate coverage, not invisible activity.

For SDK-native loops, prove request-level enforcement at an actual outbound provider boundary, not merely a swallowed event-handler exception or a post-hoc usage check. If the SDK cannot enforce a declared strict ceiling, restrict that arm and report the limitation, or use the public lower-level adapter with an explicit gate. Never present a best-effort cap as guaranteed. For live runs require explicit opt-in and a cost ceiling; default is offline.

Usage tracking must separate input/cache read/cache write/output and reasoning where available, observing Pi's normalization rather than double-counting. Preserve provider-reported billing when present, otherwise label estimates with the pricing snapshot. Report actual billed cost (or clearly marked estimate) separately from costs normalized to a frozen pricing schedule for cross-condition comparisons. Context generation can consume output tokens in one call and input tokens again across later requests; measure both without attributing either twice. Unknown data is `null`/coverage-marked, not zero. Record actual finish reason, IDs, retries, truncation, errors, latency and time spent in decision/compaction/provider/tool/check work. Inspect transport hooks for per-call counts; not all metadata is available from all backends.

### 7.3 Run artifacts

Write an append-only JSONL trace and atomic manifests/outcomes. Minimum layout:

```text
runs/<run-id>/
  manifest.json
  config.resolved.json
  events.jsonl
  attempts/<attempt-id>/
    state/snapshots/
    context/projections.jsonl
    decision/decisions.jsonl
    artifacts/                 # raw and summary content; restricted locally
    candidate/                 # frozen patch or solution and hashes
    verification.jsonl
    outcome.json
    grader.json                # external only
  results.jsonl
  summary.json
  report.md
```

Events include schema version, monotonic sequence, run/attempt/invocation/request/decision IDs, role/strategy/context-policy IDs, revision and timestamps. Emit start/end, plan/task/state changes, raw versus active context IDs and estimates, all model calls, compaction events, tool calls/results, checks, budget, fallback, candidate and termination events. Keep full prompts/transcripts opt-in restricted artifacts and redact secrets. Telemetry must not alter controller or prompt behavior. Hash configuration, sources, prompts and artifacts. Separate true model-visible projections from debug/observability metadata.

Required metrics: task success, cost per attempt and cost per successfully solved task (undefined if no successes), input/output/cache/decision/compaction usage, number of invocations and retries, context size distribution and reduction, latency including p50/p95, repeated retrieval/read costs, check outcomes, coverage/errors, and budget/termination categories. Record both intent-to-run and graded/completed-only denominators. A smaller input window does not automatically imply lower bill or faster execution.

## 8. User-facing and headless interface

All commands below are target interfaces to implement and prove, not currently existing functions.

### Pi package

- `extensions/index.ts` exports a default extension factory. Declare host peer dependencies as documented by Pi and development pins separately; no bundled duplicate of Pi.
- `/chungus <task>` starts an explicitly configured run via the core; no modification to standard Pi behavior while inactive. Default to a safe local fixture/offline configuration until live mode is configured.
- `/chungus-status` exposes current phase, role, tasks, cost/budget coverage and check status.
- `/chungus-inspect` shows shared ledger/projections and artifact paths (redacted by default).
- `/chungus-cancel` and the tested host cancellation mechanism abort cleanly. Verify actual command responsiveness in the pinned host; do not assume slash commands can interrupt a blocking command handler.
- Return a concise final summary, outcome reason and patch/artifact paths to the parent, not all child conversation messages. Dispose sessions and resources on plugin shutdown.

### Headless commands

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:pi
npm run test:integration
npm run test:reference       # only required to claim an exact reference port

# The same core invoked from CLI; no paid calls in fixture/demo mode.
npm run chungus -- doctor
npm run chungus -- run --config configs/fixture.json --repo tests/fixtures/repo --task-file tests/fixtures/task.md
npm run chungus -- bench dry-run --config configs/research.json
npm run chungus -- bench run --config configs/research.json --allow-live --max-cost <approved-amount>
npm run chungus -- bench compare --baseline <id> --candidate <id>
```

Build a validated config schema: strategy, role/prompt pack, main/decision/summary model, provider pin, selection scopes, compaction mode and thresholds, retrieval and reasoning policy, context/role/total budgets, workspace and checker manifest, concurrency, privacy and artifact settings. Reject unknown fields and unsupported combinations before inference. Every non-baseline intervention has its own condition ID and canonical resolved configuration/hash.

Provide a concrete initial offline experimental config: `task-driven-v0`, full permitted handoff context, native Pi compaction, decision provider disabled, fixed role effort, one active writer, a finite 10-worker-round ceiling, a separately bounded total role count, and scripted faux model responses. Freeze and document exact per-role/provider-call/tool/time limits and the fixture context budget in that checked-in config. Enable each experimental intervention in derived configurations rather than change the canonical control. Live configurations must explicitly specify their own effective call/output/cost limits; do not borrow fixture limits or estimate a permissible budget without user approval.

## 9. Implementation milestones (execute in order)

Each milestone ends with a concise progress record in `docs/progress.md`: changed files, exact commands, exit codes, test results, deviations and blockers. Do not forge evidence or mark a milestone complete solely because code exists.

### M0 — Pin and prove the Pi integration

- [ ] Confirm repository, branch, clean/authorized working state, existing `SPEC.md` and `RESEARCH.md`. Resolve conflicts without altering the original specification silently.
- [ ] Acquire Pi `v1.7.0` source for reference, outside the Chungus tracked tree (clone only within allowed workspace). Record tag SHA, package versions and licenses. Install matching pins for development using the lockfile; no Pi core fork.
- [ ] Read pinned `sdk.md`, `extensions.md`, `session-format.md`, decision-model documentation, the classifier and structured-output examples, SDK examples, session and tool factories listed above. Record exact supported API behavior and any version incompatibility in `docs/pi-compatibility.md`.
- [ ] Scaffold strict TypeScript project, npm scripts, ignored run artifacts, minimal extension package and headless entrypoint. Use the pinned SDK and host-supplied peer-dependency rules. Confirm installed Node compatibility (Pi requires at least 22.19).
- [ ] Build real offline Pi SDK test using the pinned faux provider. Two fresh sessions must not inherit each other's prompt, tools or user history. Capture actual provider requests.
- [ ] Prove native typed classifier requests/results through the public classify interface with a separate offline classifier fixture. Prove typed terminating output and mixed-tool-batch behavior. Verify actual provider capabilities before enabling a live decision model.
- [ ] Prove non-destructive `context` filtering, protected context preservation, selective `context_edit` persistence, raw original retention/retrieval and custom `session_before_compact` summary with an intentionally small faux context. Verify actual next request contents.
- [ ] Prove independent role model/effort/tools, settled lifecycle, cancellation, and strict all-dispatch provider gate behavior, including classifier, summary, retry and warming paths. Disable retries/warming initially and test that no unaccounted dispatch occurs. Check what extension boundary continuation can/cannot do; use public `Agent` hooks if needed.
- [ ] Load the minimal extension into a real pinned Pi process (`pi --extension <path>`); use an offline provider/fixture, verify command registration, no ordinary Pi changes and no accidental live requests. Confirm package install/loading semantics using the documented local package mechanism.

**Gate:** real Pi, not a mocked SDK interface, passes a deterministic integration suite. All required surfaces are verified or blockers explicitly identified. A fork is still not authorized by default.

### M1 — Core contracts, state, budgets and fake execution

- [ ] Implement validated config, immutable task/role/action/artifact types, run state reducer, strategy registry, budget controller and append-only trace writer with atomic checkpoints.
- [ ] Implement deterministic fake runtime, fake decision provider, verifier fixture and record/replay interfaces. First end-to-end fixture runs in seconds without any provider.
- [ ] Implement immutable candidate revisions, parent lineage, public-valid checkpoint promotion, explicit rollback and task/evidence reopening in the reducer; prove changed candidate invalidates active checks. Store raw evidence independently of model-visible state. Test a subsequent worker regressing an earlier public-valid candidate, bounded repair, and deterministic restoration without claiming completion of unfinished tasks.
- [ ] Implement structured role result validation, transition guards, cancellation/error outcomes and role/state/policy telemetry.

**Gate:** fake end-to-end run emits a valid manifest/state/projection/decision/outcome/patch record; replay produces equivalent deterministic transitions. Invalid action, malformed response, stale evidence, repeated tasks and exhausted budget cannot become successful runs.

### M2 — Working Pi-powered orchestration and matched standard control

- [ ] Implement `PiSessionRuntime`, explicit child resource policy and role-specific tools/outputs. Record each real Pi call and dispose reliably.
- [ ] Implement the `serial-control-v0` registry roles/prompt pack and first `task-driven-v0` strategy. Use deterministic control first. Each role has a clear analysis/execution responsibility and one scoped assignment.
- [ ] Implement isolated checkout and tool backend based on Pi's public operations adapters or an equivalent isolated runner. Keep worker/finalizer writes and verifier checks bounded. Test actual filesystem/process isolation and credential hygiene; no bare host execution fallback.
- [ ] Implement `pi-standard-matched` arm running the normal pinned Pi coding loop via the same SDK with matched model, prompt/resource policy, settings, candidate environment, tool capabilities and acceptance checks; no Chungus research hooks. Freeze the matching configuration and separate instrumentation from intervention. Any ordinary user-default Pi condition is separately named.
- [ ] Wire extension commands and CLI to the shared core. Demonstrate both workflows on three scripted repository fixtures: single-file fix, multi-file dependent change, and impossible/failing acceptance check.
- [ ] Run cancellation, incomplete-run and real workspace candidate-regression/rollback tests; await settled tool operations before snapshots/checks, verify restored hashes and task/evidence consistency, verify final patches apply to base revision and the parent repo is untouched.

**Gate:** the installed plugin and headless CLI execute real SDK-based, scripted role sessions, produce applicable patches and evidence, and the standard control is runnable. Failed gates do not report success. No live credentials needed.

### M3 — Context selection and recoverable shared memory

- [ ] Implement content-addressed context store, metadata/provenance, role handoff projection, protected items, dependency groups, budgets, stable ordering and projection traces.
- [ ] Implement `full`, `heuristic` and model-ready ranking interfaces for inter-agent selection. Preserve full permitted baseline behavior.
- [ ] Implement scoped Pi `context` hooks, fixed observation masking and deterministic role/task-aware intra-agent selection. Compare real serialized provider requests; maintain valid tool-call/result semantics.
- [ ] Implement exact-ID and bounded lexical retrieval from excluded artifacts. Reintroduce correct source/revision information without contaminating another role or attempt. Expose constrained retrieval tool if needed.
- [ ] Add optional retrieval and context-allocation knobs. Prove mandatory information exceeding budget is explicitly rejected and original context is recoverable after selection.

**Gate:** selection can be enabled independently in either scope, with smaller active prompts in scripted scenarios, correct preserved execution, traceable source IDs and successful retrieval of deliberately omitted required evidence. Do not claim general accuracy improvement from these fixtures.

### M4 — Decision service and compaction

- [ ] Implement disabled, heuristic, native Pi classifier and separately configurable chat-JSON decision providers using off-the-shelf models; validated typed score/enum responses, bounded output, revision-aware cache, deterministic fallback and all-dispatch usage accounting. Exercise native classification through the separate classifier fixture as well as chat through faux.
- [ ] Plug the model ranking into inter-agent and intra-agent selection without changing role prompts or unrelated strategy state. Compare with heuristic and full context.
- [ ] Implement selective representation decisions, versioned summary artifacts, Pi persistent context edits and native compaction replacement. Test proactive boundary compaction separately from threshold-triggered compaction.
- [ ] Build long, repeated multi-turn fixtures that actually trigger at least two compactions and later require a previously excluded fact. Validate preservation of constraints, test evidence, exact code where necessary and all context-edit/summary provenance.
- [ ] Wire config modes for native compaction only, selection only, custom compaction only, and combined. Add failure/fallback/cancellation cases and cache-aware usage metrics.

**Gate:** all context modes run on real Pi with faux responses; the model provides signals and constrained code applies them; raw source information survives; every relevant decision/summary/retrieval consumes tracked budget. Combined mode is independently selectable.

### M5 — Adaptive orchestration and reasoning experiments

- [ ] Implement optional entry routing between registered strategies, task/action ranking, continue/stop value estimates, conditional manager or brainstorm invocation, and per-role supported reasoning level allocation.
- [ ] Implement model-assisted deterministic policy versus model choosing among the same eligible actions, with identical hard constraints. Also provide the heuristic equivalent and optional cheaper full-manager role condition.
- [ ] Keep every new decision opportunity visible, bounded, opt-in and separately identified. Preserve existing fixed strategies unchanged as controls. Do not require the decision model in any baseline.
- [ ] Test valid/invalid proposed actions, conflicts with verifier results, low budget, blocked tasks and no progress. Verify decision errors cannot grant new capabilities or skip required checks.
- [ ] Prove no accidental additional provider calls, accurate usage accounting and correct termination at budget/cancellation boundaries, including naturally continuing Pi tool loops. If needed, use explicitly labeled public agent-core runtime variant rather than a private patch.

**Gate:** adaptive variants can alter execution, context and effort from the same core, and their effects are traceable/replayable. At least one deterministic fixture demonstrably avoids an unnecessary scripted call while preserving its expected result; this is plumbing evidence, not real model research evidence.

### M6 — Reproducible evaluation runner and experiment matrix

- [ ] Implement task manifest, independent paired attempts, fixed ordering/interleaving, configured parallelism, resume without duplicate attempts, frozen candidate grading, per-condition result exports and comparisons.
- [ ] Implement a small public/synthetic fixture evaluation end-to-end offline using both standard Pi and Chungus. Test evaluator isolation and denominator/cost/paired analysis correctness.
- [ ] Include `pi-single-budgeted`, a single-agent continuation/repair control with the same model, declared total inference budget, matched resources/tools/settings and public-check opportunities as multi-agent Chungus. Allow deliberate continuation within that budget under a fixed public-only stopping/selection policy; do not force wasteful spend or choose results by hidden grades. For the raw task domain, additionally compare same-budget single-agent iterative revision using the equivalent public-check policy. Report ordinary matched Pi and one-shot raw baselines separately from same-budget controls.
- [ ] Integrate the original GVS5H reference as a separately named external control using its pinned [reference code](https://github.com/slee-persis/GVS5H) and corrected LiveCodeBench grader. Preserve `SPEC.md`'s exact parity requirements for any native `gvs5h-v2` port; do not label `serial-control-v0` as that port or force paper-era data claims. Run reference code/evaluation in safe isolation. If exact parity is not implemented, expose the upstream comparator honestly and document that the native parity port is pending.
- [ ] Add a raw code-generation task adapter for apples-to-apples evaluation of the new orchestration ideas against the paper's domain: `single` invokes the same model once; `chungus-raw-v0` uses the shared core with fresh direct model calls, a structured task ledger and a versioned candidate solution artifact in place of a repository checkout. These no-tool arms use the identical problem inputs, provider conditions and public-check semantics; hidden grading remains separate. The raw strategy/prompt adaptation is a separately named experiment, not a claim of GVS5H parity. A direct performance claim against the original GVS5H version requires these task-domain-matched comparisons, not a comparison of unrelated leaderboard percentages. For repository-specific claims, use `serial-control-v0` as the reference-shaped comparator and `task-driven-v0` as the new strategy.
- [ ] Freeze a repository-level task suite before making empirical claims: provisionally evaluate [SWE-bench Pro V2](https://labs.scale.com/leaderboard/swe_bench_pro_public_v2); use its current official dataset/grader release, independent evaluation and a predeclared subset. [SWE-bench-Live](https://swe-bench-live.github.io/) is an alternative if dataset/license/environment quality warrants. For raw code-generation studies use [LiveCodeBench](https://github.com/LiveCodeBench/LiveCodeBench) and the reference's frozen release/selection. Do not pool those two task domains.
- [ ] Use a dedicated long-horizon context benchmark or explicitly designed persistent software-workload fixtures where compaction actually occurs; [CompactionBench](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf) is relevant. Do not claim a compaction benefit from a benchmark that almost never compacts.
- [ ] Verify provider/model IDs, limits, tools and budget in a dry run, then obtain explicit approval before the smallest live smoke. Pilot a fixed paired 10–20 task subset; choose larger confirmatory sample size from variance, available budget and paired discordance. Never report a pilot as conclusive or choose cases after seeing outcomes.

**Gate:** benchmark can generate comparable reports from offline fixtures; all live conditions and datasets are recorded, no hidden test leakage; every RQ has an executable comparison config/design. A live run can be blocked by cost, credentials or dataset availability without invalidating the software acceptance; report the blocker rather than invent numbers.

### M7 — Release candidate, documentation and handoff

- [ ] Package the installable extension, headless CLI, example offline and live-opt-in configurations, reproducible installation and compatibility instructions for pinned Pi.
- [ ] Finalize README, architecture, compatibility, experimental protocol, security/workspace, operations and decision rationale docs. List limitations and exact supported modes. Include offline example artifact/report and real automated test evidence.
- [ ] Run `npm ci --ignore-scripts`, typecheck, build, unit, integration, real Pi faux tests, evaluation fixture tests and appropriate reference parity tests. Run in CI without API keys or network inference. Validate macOS and Linux where available; Linux/explicit runner required for real isolated evaluation. Distinguish anything not run.
- [ ] Demonstrate plugin load/unload, normal Pi unaffected when inactive, plugin/headless execution parity, recovery/resume where supported, clean cancellation and applicable patch export.
- [ ] Handoff: working files, test command/exit results, benchmark conditions and outstanding blockers; do not claim performance gains until measured.

**Gate:** all six architecture components are functional, the plugin installs and runs, decisions/selection/compaction/retrieval/adaptive scheduling are configurable, vanilla controls remain valid, and research artifacts can be reproduced. Research hypotheses may fail; software correctness is independent of empirical success.

## 10. Research experiment design and traceability

All comparisons use the same task manifest, starting repository state, model/provider, external grader and declared resource/environment policy except for the explicitly varied intervention. Use independent attempts, not oracle best-of-N or hidden-feedback repair. Fix selection thresholds on development tasks, then evaluate on held-out tasks; do not tune and test on the same subset. Compare actual total cost, including decision and summary calls, retries, warming if enabled, and repeated work. Also measure input/output tokens, elapsed time, cache usage and success. Report confidence intervals and paired effects with sample size/denominators. For cost-matched arms declare the total budget and compare quality at that budget, reporting realized spend; equal per-call token caps alone do not equalize inference. Distinguish gains over ordinary matched Pi from gains over an equally budgeted single-agent continuation/repair policy.

| RQ | Initial comparison | Main outcome |
|---|---|---|
| RQ1.1 | Same DeepSeek single-agent vs new Chungus orchestration; raw task adapter and upstream GVS5H as domain-matched controls where applicable | Paired coding success improvement |
| RQ1.2 | `pi-standard-matched` vs `serial-control-v0` and `task-driven-v0` | Repository task success |
| RQ1.3 | Ordinary and equal-total-budget comparisons, including `pi-single-budgeted` and raw single-agent revision | Quality at equivalent budget; realized spend/tokens |
| RQ1.4 | Reference-shaped vs new orchestration in the same task domain; role sequencing, task-driven scheduling, prompt/handoff/state/verification ablations, separately versioned | Contribution of orchestration changes |
| RQ2.1 | Inter-role full context vs heuristic vs model selection | Success, input usage, costs |
| RQ2.2 | Native context vs old-observation masking vs role/task-aware request selection | Success, request context and cost |
| RQ2.3 | Native summary vs selective heuristic vs selective model compaction | Success and context retention under repeated compactions |
| RQ2.4 | Selection with vs without bounded retrieval | Recovery of needed evidence and downstream outcome |
| RQ2.5 | 2 × 2 selection/compaction enablement, controlled scopes | Interaction and total cost/quality |
| RQ2.6 | Existing role-output/handoff style vs constrained or structured concise handoffs, holding selection/compaction and orchestration fixed | Generation output tokens, downstream input tokens, total cost and task success |
| RQ3.1 | Fixed full workflow vs heuristic/model-assisted entry routing | Cost/quality by task difficulty |
| RQ3.2 | Fixed scheduling vs conditional agent invocation | Calls avoided, task success, cost |
| RQ3.3 | Fixed continuation vs estimated value/early stop, independent grading only | Unnecessary reasoning/calls, quality regressions |
| RQ3.4 | Strong manager vs conditional/cheaper manager or advisory decisions | Cost/quality of management |
| RQ3.5 | Fixed reasoning effort vs role/task-dependent effort | Token usage, latency, task success |
| RQ3.6 | Heuristic only vs model-only allowed-action selection vs model-guided deterministic policy | Decision validity and end-to-end cost/quality |
| RQ4.1 | Best independently validated context and orchestration policies combined vs unoptimized Chungus | Cost savings at retained capability |
| RQ4.2 | Standard Pi vs Chungus across declared operating budgets | Cost–performance Pareto frontier |

In RQ2.5, run all four combinations: neither custom policy, selection only, custom compaction only, both. Record whether selection is inter-agent, intra-agent or both; test the scopes separately first. In RQ3.6 the direct-choice model is confined to the same eligible action vocabulary, permissions and hard safety/budget checks. The research question is the policy/estimation split, not unrestricted model authority.

RQ2.6 is a research comparison, not a requirement for a new context-generation component. Compare the existing role-output/handoff design with variations in what is generated and how much, holding the remaining architecture fixed. Account for the cost of generating that information, its later reuse as input, any additional summary/decision calls and resulting task quality. Do not infer savings from shorter handoffs alone.

Predeclare a meaningful cost reduction and acceptable accuracy-loss margin for RQ4 before the confirmatory evaluation; do not pick them after seeing results. Report both raw success and total cost per successful task. If no successes occur, the latter metric is undefined. A candidate that merely passes public samples has not necessarily solved the benchmark. Grade intermediate candidates only offline under evaluator control where useful to estimate early-stop opportunities; never give those hidden outcomes to agents, use them to choose the submitted result, or use confirmatory outcomes for tuning.

### Research reading anchors

- [GVS5H v2 paper](https://arxiv.org/html/2608.26480v2): the reference motivation, orchestration, evaluation and cost baseline; not a prescription for Chungus's final architecture.
- [The Complexity Trap](https://arxiv.org/abs/2508.21433): deterministic observation masking as a serious baseline for context optimization.
- [Context as a Tool](https://arxiv.org/abs/2512.22087): learned context management in software engineering agents; useful framing even without model training.
- [ACON](https://www.microsoft.com/en-us/research/publication/acon-optimizing-context-compression-for-long-horizon-llm-agents/): context compression and smaller compressors.
- [Scaling Inference-Time Compute with Teams of Coding Agents](https://arxiv.org/abs/2610.17471): role placement and compute allocation comparisons.
- [Learning to Orchestrate Agents with the Conductor](https://arxiv.org/abs/2512.04388): adjacent learned-controller work; do not require an RL training program to test existing lightweight decision models.

## 11. Release checklist for the implementation agent

- [ ] Actual pinned Pi version and source provenance documented; no core fork/private imports.
- [ ] One common core used in plugin and headless runner; ordinary Pi remains unaffected by inactive plugin.
- [ ] Working role registry, serial comparison strategy and original task-driven strategy; no strategy requires hidden grader data or unrestricted model actions.
- [ ] Fresh role sessions, real scoped tools, source-preserving shared ledger, immutable candidate checkpoints, regression recovery and candidate-bound checks.
- [ ] Full, heuristic and model-guided selection in both scopes; native/custom compaction; independent retrieval and allocation; all original context recoverable when authorized.
- [ ] Native Pi classifier supports typed structured signals (with separately identified chat-JSON comparator/fallback), validated code-path references, deterministic fallback, all-dispatch budgets and recorded costs; no training required.
- [ ] Finite role/turn budgets, supported cancellation, explicit incomplete/error outcomes, no destructive default workspace behavior.
- [ ] Verified actual Pi faux integration, unit, end-to-end, state/projection, isolation, benchmark/accounting and cancellation tests.
- [ ] Headless and installable plugin smoke tests completed; real live evaluation not run unless approved and budgeted.
- [ ] All 18 research questions mapped to independent experiment conditions; ordinary and same-budget single-agent controls distinguished; baseline/paper results clearly separated from measurements.
- [ ] Documentation and artifacts reproducible; any unsupported API, unrun test, missing provider or unresolved parity requirement is explicit.

Begin at M0. Do not skip the integration proof, but do not spend the first milestone building all of the original paper's benchmark machinery. Reach M2's working Pi-powered vertical slice, then enable independent research interventions. Iterate on the architecture using measured evidence.
