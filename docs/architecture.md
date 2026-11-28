# Chungus architecture

[Implementation specification](../SPEC.md) · [Arena decision](arena.md)

## Shipped structure

The Pi package loads `extensions/index.ts`. The extension captures the selected model, thinking level, and Pi's model registry, then starts an isolated run through `src/application.ts`. The registry owns requests and authentication. `src/reference` owns the paper's tool-free role sequence, prompts, state transitions, extraction and cutoff recovery. `src/pi` supplies the repository adaptation with fresh Pi agent loops, scoped tools, a clean Git snapshot and revision-bound public checks. Both write local receipts and candidate artifacts through `src/storage`. [Current status](status.md)

The sections below record the earlier design, including the standalone runner and provider transport considered at that stage. The current package ships the Pi extension and its runtime.

Chungus has two jobs. It reproduces the GVS5H v2 coding scaffold and its single-call baseline against the upstream Python program. It then adapts the same role sequence to repository engineering using Pi's coding tools and compares it with the standard Pi loop. Reference parity is the release gate for the repository modes. The first implementation slice is the source manifest and the offline Python oracle.

## Scope by mode

| Mode | Execution contract | Earliest release |
| --- | --- | --- |
| `single` | One raw invocation, exact reference solver request, and the upstream submission extractor. | Reference parity |
| `gvs5h-v2` | Serial, fresh, tool-free model invocations with the v2 ledger, cutoff recovery, and public stdin checks. | Reference parity |
| `pi-standard` | One unmodified Pi control loop with the same declared model, editing tools, base revision, setup and acceptance environment as the repository adaptation. | Pi integration |
| `pi-gvs5h` | Fresh bounded Pi sessions per generative role, capability-checked workspace tools, and revision-bound repository gates. | Pi integration |
| `gvs5h-v1` | Published historical snapshot with its own prompts, conditions and traces. | Optional after v2 parity and provenance review |

The CLI and Pi extension use the same application service. Parallelism is across independent attempts. The planned releases exclude learned routing, retrieval, speculative work, voting, extra reviewers, automatic PRs, hosted services and dashboards. Separate experimental conditions can extend the system after the baseline and reporting pipeline are reproducible.

## Source evidence and unresolved pins

| Source | Verified during design | Stage 1 disposition |
| --- | --- | --- |
| GVS5H paper and code | arXiv `2608.26480v2`. Public code SHA `40ec3d29a809e0c0a64a4f360fae3085d8f2464f`. The scoped v1, v2 and vendored grader trees are identical at the paper-date public commit `3fce99071e5a03254b529402f60f8807431baaa6`. | Use the first SHA as the executable parity target. The bundled `v1-be9dfa2` directory is present and the abbreviated original SHA did not resolve in public history. Identify exact campaign provenance before claiming historical replication. [Paper](https://arxiv.org/html/2608.26480v2) · [Pinned GVS5H tree](https://github.com/slee-persis/GVS5H/tree/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase) |
| Pi | Installed `1.7.0`. Reviewed release tag `v1.7.0` at `fb0fe823539f6d04850f6e34748c01f01f212e1f`. npm publishes both `@earendil-works/pi-ai@1.7.0` and `@earendil-works/pi-coding-agent@1.7.0` with Node `>=22.19.0`. | Pin the npm artifacts, integrity and lockfile. Gate compatibility with a real Pi 1.7.0 process. [Pi release](https://github.com/earendil-works/pi/tree/v1.7.0) |
| LiveCodeBench | The shipped `lcb100_hardest_v6.json` has 100 ordered, unique IDs. Its SHA-256 is `1d40aff3a25c865225b9bfd32ed543b6b83e3ec9754b6a048ce50a74b95cc95c`. Official grader revision `28fef95ea8c9f7a547c8329f2cd3d32b92c1fa24` and HF lite revision `0fe84c3912ea0c4d4a78037083943e8f0c4dd505` are discovery anchors. | Resolve the exact stock grader and matching dataset-loader revisions. Verify the expected 73 stdin and 27 call-based tasks against the released ID fixture. Pin the authors' fork and corrections independently. [LiveCodeBench](https://github.com/LiveCodeBench/LiveCodeBench) · [Dataset](https://huggingface.co/datasets/livecodebench/code_generation_lite) |
| OpenRouter | Public catalog entries exist for `deepseek/deepseek-v4.1-flash-1017`, `qwen/qwen3.8-27b` and `anthropic/claude-opus-4.8`. Qwen3.8 Flash Next has no verified exact catalog entry. Endpoint listings report different completion ceilings for the same model. | Require a live capability check before calling any endpoint supported. Keep Flash Next unresolved pending an exact serving ID. Record model, endpoint, precision when observable, reasoning options and pricing snapshot. [Model catalog](https://openrouter.ai/api/v1/models) · [DeepSeek endpoint list](https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints) |

Record paths, versions, SHA-256 hashes, licenses and acquisition commands in `reference/manifest.json`. Include exact source trees, Python dependencies and grader image digests. Preserve MIT notices, paper attribution and upstream evaluator licenses by path. Keep contest problem text and private tests out of version control. Synthetic fixtures can cover branch and byte-level parity.

## Where the source changes the implementation scope

`docs/parity.md` will carry the source symbol, call or branch, local owner, fixture ID and disposition for each behavior. These conflicts already have concrete fixture targets.

| Area | Required decision and test |
| --- | --- |
| Ledger and parser | Initialize precisely the files the oracle observes, including the empty `answer.md` in v2. The task mirror first becomes nonempty after the initial manager. Source IDs can be reassigned on curation. Bound note payloads using Python code points. Ideation adds a heading and newlines, workers add a trailing newline, and those bytes sit outside the payload cap. Compare exact Python JSON, whitespace, casing and `repr` behavior. [Ledger and parser](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/multiagent.py#L86-L271) |
| Repeat guard and cutoff | The comparison is Python `strip().lower()` for consecutive assignments. A length-limited worker can supply a complete fenced solution, and its notes replacement is skipped. The summarizer uses the reply selected by transport, which may already be reasoning-only on some backends. Preserve the upstream crop, fallback, and manager-summary bounds. An empty or invalid finalizer extraction retains prior code. [Worker and cutoff](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/multiagent.py#L274-L365) |
| Public evidence | A successful parser write triggers the normal worker verifier even for identical bytes. The source rejects `done` only after a failure on that turn. A later turn with no write can reach `done` against the same previously failing code. Preserve the transition and report the known failing evidence with its candidate hash. The finalizer has no reference public rerun. Report changed, untested final code as such. Repository mode requires passing current gates for sign-off. [Verifier and loop](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/multiagent.py#L368-L476) |
| Submission | `single_solve` returns raw text and the benchmark wrapper applies LiveCodeBench's ClaudeCode extractor. V2 uses the worker extractor for ledger writes and the benchmark extractor on the returned fenced candidate. Compare the raw answer, ledger code and frozen submission independently. [Single](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/multiagent.py#L479-L496) · [Benchmark wrapper](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/run_bench.py#L109-L172) |
| Transport | The upstream OpenAI-compatible helper uses a nonstreaming request, up to 16 attempts, cap reduction on selected context errors, and provider rerouting. Reproduce the selected reference profile against mock wire responses. Controlled OpenRouter uses a different condition with one pinned endpoint, fixed caps and a separately declared retry policy. [Transport](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/orchestrator.py#L87-L226) · [Routing documentation](https://openrouter.ai/docs/guides/routing/provider-selection) |

Two pre-design probes ran the upstream Python code under 3.12.16 using canned model responses and, where needed, a canned sample failure. They confirmed the single call, normalized repeat, failed finalizer preservation, cutoff behavior and fresh-only failure override. The probes used zero model requests, executed zero candidate programs and provide evidence for fixture design. Full parity, sandbox, grader and live endpoint validation belong to the release gates below.

## Runtime boundaries and public contract

Use concrete mode engines behind one run service. The reference engine owns Python-compatible decisions. The repository engine owns role coordination and sign-off. `single` and `pi-standard` are direct baselines. The runner owns effect execution, persistence, and cancellation for every mode. This keeps the reference path readable against the upstream program and gives Pi a narrow responsibility for coding sessions, tools, and command UI.

```mermaid
flowchart LR
  CLI[Headless CLI] --> Run[Run service]
  Ext[Pi commands] --> Run
  Bench[Benchmark scheduler] --> Run
  Run --> Ref[Single and reference v2]
  Run --> Repo[Standard Pi and repository v2]
  Ref --> Raw[Raw inference]
  Repo --> SDK[Pi coding sessions]
  Ref --> Public[Public verifier]
  Repo --> Public
  Run --> Frozen[Frozen submission]
  Frozen --> Grade[External grader]
  Grade --> Report[Benchmark report]
```

The following signatures describe boundaries to implement. Unqualified references denote validated domain types. Mode, phase, action, receipt, evidence, and result use discriminated unions. Public exports are the application service and result contracts.

```ts
 type RunSpec = ReferenceRunSpec | RepositoryRunSpec
 type ReferenceMode = "single" | "gvs5h-v2"
 type RepositoryMode = "pi-standard" | "pi-gvs5h"
 type AttemptKey = { suite: string; taskId: string; passIndex: number; conditionId: string }

 interface RunService {
   prepare(input: RunInput): Promise<ResolvedRun>
   start(spec: ResolvedRun, signal: AbortSignal): Promise<RunHandle>
   resume(id: RunId, signal: AbortSignal): Promise<RunHandle>
   inspect(id: RunId): Promise<RunView>
   cancel(id: RunId): Promise<void>
 }

 interface RunHandle {
   readonly id: RunId
   readonly result: Promise<RunOutcome>
   changes(signal: AbortSignal): AsyncIterable<RunProgress>
 }

 type V2Phase =
   | { at: "plan" }
   | { at: "brainstorm" }
   | { at: "manage"; input: ManagerInput }
   | { at: "execute"; task: Assignment }
   | { at: "summarize"; cutoff: CutoffInput }
   | { at: "verify"; freshWrite: CandidateWrite }
   | { at: "finalize"; reason: GuardReason }
   | { at: "freeze"; reason: TerminationReason }
   | { at: "terminal"; outcome: AttemptOutcome }

 function nextReferenceAction(state: V2State): ReferenceAction
 function applyReferenceReceipt(state: V2State, receipt: ReferenceReceipt): V2State

 interface RawInference {
   generate(request: RawRequest, signal: AbortSignal): Promise<GenerationReceipt>
 }
 interface PiSessions {
   runStandard(request: StandardInput, signal: AbortSignal): Promise<PiReceipt>
   runRole(request: RepositoryRoleInput, signal: AbortSignal): Promise<RoleReceipt>
 }
 interface PublicVerifier {
   check(request: PublicCheckInput, candidate: CandidateRevision, signal: AbortSignal): Promise<PublicEvidence>
 }
 interface ExternalGrader {
   grade(submission: FrozenSubmission, suite: EvaluatorRelease, signal: AbortSignal): Promise<GradeRecord>
 }
```

| Module | Owner |
| --- | --- |
| `src/config.ts`, `src/cli.ts`, `src/run/` | Strict input/config validation, composition, mode dispatch, run and attempt IDs, bounded scheduling, lifecycle and sanitized views. The application service accepts only validated public task and repository inputs. |
| `src/core/reference/`, `src/core/repository/` | Policy for each mode. The v2 state holds round, prior assignment, ordered tasks, proposals, ledger and candidate references, and the current-turn verification signal. Its transitions are independent of filesystem, SDK and wall time. The repository state holds selected task, patch/tree revision and required gates. |
| `src/prompts/reference/`, `src/prompts/repository/` | Versioned prompt packs, reference render/parse rules and the repository response schema. Source parsing stays permissive where Python is permissive. |
| `src/storage/`, `src/telemetry/` | One writer per attempt, transition checkpoints, immutable artifact bytes, candidate revisions, event sequencing and redaction. The ledger store projects bytes requested by the engine. It never curates tasks. |
| `src/inference/` | Explicit model and transport profiles, request/response conversion, bounded transport attempts, recording, replay, and admission before paid work. Reference requests contain exact messages and no coding-agent context. |
| `src/pi/`, `extensions/index.ts` | Native command registration, reader views, fresh child sessions, permitted tool operations and cleanup. |
| `src/verification/`, `src/evaluation/` | Public comparison and resource isolation. A separate evaluator entry point owns hidden inputs and accepts only frozen submissions. |
| `src/benchmark/`, `reference/`, `scripts/` | Source acquisition, oracle, selection manifests, paired scheduling, grade joins, metrics and exports. |

`RawRequest` carries the invocation ID, role, model, provider policy, exact ordered messages, temperature, output cap, reasoning settings and timeout. `GenerationReceipt` preserves selected reply text, the available reasoning representation, raw and normalized stop reasons, requested and observed identity, response ID, nullable usage, transport attempts and timings. Distinguish an empty valid generation, a cutoff, a refusal, a network or timeout failure, and a malformed or incomplete stream. `PublicEvidence` records `not_applicable`, `not_run`, `pass`, `fail` or `infrastructure_error` with candidate and check identities. The outcome carries the engine termination, public evidence, and separate external grade.

## Reference execution

1. Resolve config and render `build_code_prompt` from the public task. Seed one isolated workspace per attempt, including attempts with identical task text. `single` renders the exact system and user messages, makes one logical call at 0.2, and passes the raw response to the pinned submission extractor.
2. V2 calls planner at 0.3, ideation at 0.4, and initial manager at 0.2. Each call receives a fresh message array built only from the source-selected fields. The manager curates the ordered task list in engine state. `tasks.json` mirrors that state after the source-defined transitions.
3. Check the source loop predicate and normalized repeat guard before assigning a worker. Increment the round on assignment. Parse the worker response, preserve valid code on cutoff, and take the source summarizer branch where applicable. A candidate write has both an ordinal and a bytes hash. The ordinal preserves source write-triggered checks while the hash binds the evidence to exact code. After any eligible public check, pass the source feedback string and worker summary to a fresh manager, apply the fresh failure override, and mirror tasks again. The tenth worker still gets its following manager.
4. Accept source manager sign-off with a usable candidate or call the finalizer for the upstream trigger. Freeze submission bytes after source extraction. Report the last check against the submitted revision independently of the source's completion decision. Only external grading can set the benchmark verdict.

The Python oracle drives actual imported upstream entrypoints with scripted responses. It observes exact model-visible requests, temperatures, parser decisions, before/after state, file bytes, sample feedback, branch order and submitted bytes. TypeScript replays the same fixtures. A separate fake HTTP server tests transport requests and response behavior against Python without relying on a cloud model. Canonicalize only documented wrappers, IDs and timestamps. Run a real sandbox integration suite separately from oracle cases that inject sample verdicts.

## Persistence, admission and resume

One local coordinator owns the run and sequences events. Attempts have isolated ledgers and one active effect each. Use a per-run SQLite store for attempts, ownership fences, dispatch state, reservations, checkpoint heads and event sequence. Use a local filesystem and stage, sync and atomically publish immutable candidate and ledger blobs before committing a reference to them. Ledger views, outcome files and JSONL are recoverable projections of the committed store. Pin and verify the SQLite runtime on Linux and macOS during stage 2. [Node SQLite API at Pi’s minimum Node version](https://github.com/nodejs/node/blob/v22.19.0/doc/api/sqlite.md)

`prepareDispatch` records an effect ID, wire-attempt ID, owner fence and budget reservation atomically before transport can send. `recordReceipt` binds accounting and the minimum recoverable response data to that dispatch. `commitStep` consumes the matching receipt and advances checkpoint, candidate references and event sequence in one transaction. Each operation checks the owner fence and expected phase. This prevents a stale process from advancing an attempt after takeover. The coordinator proves prior-process death or termination before reclaiming mutation rights to a workspace.

| Durable state | Behavior on restart |
| --- | --- |
| Last checkpoint and no dispatch intent | Resume at the declared next effect. |
| Intent recorded and send conclusively absent | Dispatch once under the reserved invocation ID. Absence of a receipt alone is insufficient evidence. |
| Dispatch possible and receipt missing | Record billing and execution ambiguity. Reconcile charges using available provider identifiers and preserve the intended result slot. A reconciled charge does not recover the missing model reply. Hold the reservation until settlement, and resume from a reply only if the provider supplies a usable response with matching identity. An explicitly authorized replacement execution has its own ID and clear lineage. |
| Durable receipt and incomplete checkpoint | Apply the receipt and publish the checkpoint without another generation. Keep the minimum restart data in a restricted spool. Mark the boundary non-resumable when retention policy disallows the required data. |
| Interrupted repository role | Reap its execution and quarantine the partial tree. Restore the last committed tree for any safe continuation. Preserve the partial patch with its incomplete status. |
| Cancelled or budget exhausted | Close admission first, abort active streams, sessions and process groups, and retain artifacts. Any outstanding provider charge stays in accounting. |

The scheduler freezes intended keys before work. The stable key is `(suite, taskId, passIndex, conditionId)`. Execution ID and run ID are separate. Resume preserves completion markers, first-start time and the denominator. `inspect` reads a sanitized projection. A headless cancel request is addressed to the live owner of that run and acknowledged after the owner closes admission.

Reserve budget before every transport send, including allowed retries, discarded responses, cutoff calls and Pi inner calls. Use known conservative pricing and prompt-plus-output limits for hard spend caps. Unknown bills retain their ceiling until reconciled. Track exact, estimated and unavailable usage separately. Provider concurrency limits and backpressure apply between permitted sends. A ten-round v2 attempt bounds logical calls at 34, before transport amplification. `single` bounds logical calls at one. Dry run reports both bounds, selected task keys, effective settings and known or unavailable spend bounds. Configuration validates unknown fields, aliases, explicit overrides, task/prompt/image revisions, reasoning, caps, timeout, isolation, concurrency, ordering, and budgets before workspace creation. Hash the resolved config and condition. Record requested and observed parameters separately.

## Inference and endpoint policy

Compare the Pi AI public transport with captured upstream wire requests. Pi 1.7.0's OpenAI-completions implementation uses streaming and normalizes stop reasons and usage. The upstream helper sends `stream:false`, preserves provider fields and may select reasoning when response content is empty. Use an audited raw HTTP adapter for profiles where those differences affect parity. The same configured adapter serves both reference arms. Use public Pi model/auth APIs where their output meets the contract. The recording adapter logs the selected request and receipts according to retention policy. The replay adapter validates exact request identity and fixture consumption before returning canned responses. [Pi transport source](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/api/openai-completions.ts)

Pin the production OpenRouter model and an eligible endpoint, require requested parameters, and disable fallback. Use a separate profile for the historical transport's retry and reroute behavior. Keep `paper-v2` at 128,000 output tokens per regular call, with separate summarizer and finalizer settings, and document serving-specific reasoning. A lower cap or a different reasoning policy gets a new condition applied equally across both arms. Preflight checks exact endpoint routing, context including prompt, supported parameters, output cap, usage by token category and code/data disclosure policy. The smallest authorized live run tests real identity, usage, stop reasons and recovery. Defer an unsupported or unverified condition rather than switching models. Preserve partial output and native stop only when exposed and permitted. Reject a backend for cutoff parity if it cannot provide the source-required input. [Paper protocol](https://arxiv.org/html/2608.26480v2#A1) · [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)

## Pi repository modes and native commands

The pinned full-control Pi SDK example creates `ModelRuntime`, supplies model, resources and settings, then creates a session with `SessionManager.inMemory(cwd)`. It subscribes, prompts, and disposes the session in `finally`. Follow that lifecycle with a run-local runtime. Verify the selected model, subscribe before prompting, wait for settlement, and on cancellation await abort before disposal. Disable discovered extensions, MCP, undeclared instructions, prompt templates and nested Chungus. Pin project resources for both arms. Use a run-local `ModelRuntime.registerProvider` seam with the admission check at transport send. The SDK invokes `modelRuntime.streamSimple` with its own setup and lifecycle. Disable implicit retry, compaction and cache warming in the matched settings unless the condition explicitly enables and meters them. The fake endpoint must observe exactly the admitted sends in both arms, including any enabled retry, and zero sends after the budget or cancellation closes. Private imports and post-response event counting are insufficient to meet this contract. [Pi full-control example](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/sdk/12-full-control.ts) · [SDK session construction](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/sdk.ts) · [Model runtime](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/model-runtime.ts)

1. Resolve the base revision, public requirements, locked setup, gate IDs and argv, protected resources, tool permissions and external evaluator identity before either arm starts. Reject ambiguous dirty state. An explicit dirty snapshot includes only authorized changes in a distinct base identity. Copy the base into an isolated sandbox checkout. Record baseline checks and setup failures separately.
2. `pi-standard` runs one native coding session with worker-equivalent tools and declared matched conditions. Its publication boundary is the single settled session tree. The public verifier checks that tree after settlement, outside the standard prompt loop. `pi-gvs5h` publishes a candidate at each committed editing role boundary and verifies changed trees before further manager decisions. Record this difference in verification cadence along with prompt, role and tool-loop differences. Planner and brainstormer can read, list and search. Manager also receives ledger and gate summaries and returns structured task decisions. Only the engine applies those updates. Worker and finalizer get confined edit/write and manifest-approved shell operations. Tools use Pi's public factories with sandbox operations where supported, or the same supported custom tool definitions in both arms. Shell checks in both arms prove that undeclared commands, protected paths and credentials are inaccessible below the Pi tool boundary.
3. Validate repository responses for task edits, next action, completion, bounded replacement notes and candidate summary. Default malformed-response handling keeps the last committed candidate and an incomplete diagnostic. Count role calls and each Pi model dispatch independently. Cap time, tool calls and inference per role. Include repository prompt hashes and declared role budgets in the condition. Keep the source's plan and notes bounds, with any policy change versioned in the repository profile.
4. Capture canonical base, sorted paths, file modes, symlink targets, new files, deletions and bytes for each candidate. Produce a binary-safe Git patch with a private index in the isolated environment. Exclude protected files, dependencies, run bookkeeping and secrets. Compare the post-apply tree hash on a clean base. Bind gate evidence to exact candidate digest, check set and environment. A finalizer change invalidates previous evidence and requires a rerun. Required failures prevent sign-off. With zero configured gates the result is `unverified`. Failed acceptance, a round cap, and an interrupted run can all yield a usable patch with an incomplete outcome.
5. Freeze the final patch before external acceptance. Return the patch, reason and artifact paths. Git mutations stay inside the isolated checkout, while the user's active worktree remains outside the sandbox. Committing, pushing, merging and PR creation are outside the run service.

`/chungus <task>` defaults to repository adaptation using the current project and configured model. Explicit `--mode` and task/config arguments allow the reference and baseline modes through the same command. `/chungus-status`, `/chungus-inspect`, `/chungus-cancel`, and `/chungus-resume <run-id>` call the same service as `chungus status`, `inspect`, `cancel`, and `resume`. Return control after creating the run handle so status and cancel work during execution. Display bounded role, round, task, gate, timing, usage and cost progress. Use `pi.appendEntry` with a renderer for the result summary and artifact paths. That entry stays out of parent model context. Shutdown disposes owned runs, tools, subscriptions and status UI. Package the extension with the Pi manifest and host peers, and pin the dev/headless dependency versions in the lockfile. [Pi extension commands and entries](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md) · [Pi packaging](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/packages.md)

## Sandbox and evaluator boundary

Use one pinned Linux OCI execution backend initially. macOS supports an explicitly configured Linux runner. A missing or failed sandbox yields a visible infrastructure or unsupported result. Copy minimal inputs to isolated scratch. Enforce nonroot execution, restricted filesystem, read-only inputs, no host mounts or sockets, no provider keys, no network by default, and bounded CPU, memory, PIDs, wall time, output and file sizes. Terminate and reap the job on abort. Enable dependency network access only in the declared setup phase and transfer the pinned result into the sealed execution environment. Check resolved paths and enforce protected writes below the tool API. Treat repository instructions, logs and verifier diagnostics as data. Private repository context requires explicit disclosure authorization and an allowed provider.

Run public stdin cases in source order with the pinned comparator and timeout. Carry the bounded exact first failure and all case counts. Preserve the source behavior for a nonzero exit with matching nonempty stdout while keeping the exit code in telemetry. Disallow evaluator dependencies and private test mounts in every live attempt. The hidden evaluator accepts the immutable submitted hash and a suite key. It loads cases in a fresh isolated grader job and exports schema-checked verdicts. The legacy in-process LiveCodeBench candidate execution belongs inside that isolated outer job. Restrict its input visibility and artifact export. Retain the stock execution as a named comparator and disclose any hardening that changes grading behavior. [Reference sample comparator](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/multiagent.py#L368-L408) · [Paper evaluator discussion](https://arxiv.org/html/2608.26480v2#A2)

## Benchmark and reporting

Freeze the `release_v6` dataset revision, ordered task IDs, case split, hashes, grader versions, paired conditions and pass indices before scheduling. Reconstruct descending contest-date selection using upstream loader order for ties, compare the exact ID fixture and investigate a format mismatch. Run the three-task smoke from that manifest. Predeclare the interleaving seed and provider limits. Fix a repository suite, licensed task subset, base commits and expansion rule before R5.

Use the pinned Python evaluator rather than rewriting its checkers. Retain stock, stateful-binary-stdin and conservative corrected outcomes when available. Pin stage ordering and source eligibility before claiming paper reproduction. The conservative rescorer checks previously failed non-starter-code submissions for specified IDs or buffer usage. Preserve the three construction checkers and the floating tolerance case for `abc385_f`, along with synthetic multiline binary reads. Freeze the same candidate hash before all grader variants, and join results only after freeze. [Pinned evaluator fork](https://github.com/slee-persis/GVS5H/tree/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/livecodebench) · [Conservative rescorer](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/v2-current/escalation/patched_grader/rescore.py#L119-L152)

| Condition | Planned comparison |
| --- | --- |
| R0 | Offline actual-upstream and TypeScript replay. |
| R1 | Qwen3.8-27B `single` versus v2. Require pinned serving and precision for a paper-style claim. The historical 250k single arm used a token-exact 128k replay, which is its own reproduction requirement. |
| R2 | Qwen3.8 Flash Next `single` versus v2 when an exact serving configuration is available. |
| R3 | DeepSeek V4.1 Flash 1017 `single` versus v2 on a new controlled OpenRouter condition. |
| R4 | Claude Opus 4.8 `single`, with optional v2 if the serving settings are valid and pinned. |
| R5 | `pi-standard` versus `pi-gvs5h` on a pinned repository subset with matched inputs and evaluation. The [Blade sharding pilot](autoresearch.md) is the first fixed task. |

Report unequal total compute at matched per-call settings first. Version any later cost- or token-matched experiment separately. Freeze one candidate per attempt. Preserve intended slots and graded-only rates with denominators, missing pairs and both discordant counts. Keep `no_candidate`, `infra_error`, `cancelled`, `budget_exhausted`, `not_graded` and `unsupported` distinct from graded passes or failures. Report per-pass pass@1, mean and sample SD, 95% t intervals, task/pass pairing, per-task mean differences and a seeded 200,000-resample sign-flip test with Holm correction over declared families. Label a single exploratory pass separately. Report total and per-attempt spend, cost per success when defined, latency p50/p95 and its measurement population, and usage coverage, error, cutoff and guard frequency. Supply paired comparisons only for compatible conditions. [Paper statistics](https://arxiv.org/html/2608.26480v2#S2.SS2)

Keep `runs/<run-id>/` outside the target checkout. Store `manifest.json`, `config.resolved.json`, sequenced `events.jsonl`, and per-attempt `ledger/`, `snapshots/`, `candidate/`, `outcome.json`, `verification.jsonl`, and grader-only `grader.json`. Export `results.jsonl`, summary JSON, CSV and report Markdown. Record UTC timestamps and monotonic durations, identity and cap observations, prices and billed versus estimated cost, nullable first-token, queue, inference, tool and verification timings, token categories, schema versions and artifact hashes. Keep raw prompts, replies and reasoning as restricted local opt-in artifacts. Grades, costs and operational metadata are outside model-visible state.

## Implementation sequence and release gates

| Stage | Deliverables | Required evidence |
| --- | --- | --- |
| 1. Source acquisition | `reference/manifest.json`, reproducible fetch/bootstrap command, source prompts and fixtures, license notices, `docs/parity.md`. | Each branch, parser and request parameter maps to upstream and to an oracle fixture or named gap. Audit v1 provenance, dataset split, grader lineage, provider settings and lock/image integrity. The original Python oracle runs offline or records the exact blocker. |
| 2. Offline reference | Strict ESM TypeScript package and CLI, `single`, v2, replay adapter, reducer, ledger and isolated public checks. | Actual upstream golden traces match normal success, sample repair, unsupported cases, repeated task, empty next task, ten rounds, cutoff, malformed/empty output, done without candidate, finalizer failure and long notes. Cover the source differences above and additional discovered branches. Exercise cancellation, unknown usage, stale evidence, atomic writes and real sandbox denials in CI. |
| 3. Benchmark infrastructure | Frozen selection, paired scheduler, recovery, isolated graders, metrics and export. | Offline fixture pipeline reproduces results and demonstrates one result per intended key after interrupted intent, receipt, checkpoint and grade. Counterexamples exercise concurrent budget reservations, hidden-input isolation, zero successes, unpaired attempts, duplicate records and missing usage. |
| 4. Provider integration | Controlled OpenRouter profile, model/endpoint catalog preflight, production transport, redaction and lineage. | Mock HTTP covers wire settings, retry branches, context errors, unsupported reasoning, dropped or partial responses, rate limits and mismatches. Carry the live capability gate into stage 6. |
| 5. Native Pi | Both repository modes, installable extension, headless commands and frozen patches. | Use a real pinned Pi process with mocked inference. Exercise inert load, start/status/inspect/cancel/resume, and both arms on a single-file bug, ordered multi-file work and an impossible gate. Verify exact tool inventory, sandbox denials, matched setup, candidate freshness, applicable patches, and an untouched source worktree. Re-run reference parity. |
| 6. Paired experiments | Live capability smoke, authorized matrix cells and attributable comparison reports. | After mocked interactive and headless Pi verification, run the smallest authorized three-task pair to check real identity, caps, reasoning, usage, isolation and exports. Record any provider or authorization blocker. Archive conditions, denominators, artifacts and spend for each authorized run. Every result carries its mode, serving identity and validation status. Fidelity and reproducible grading are the software gates. |

Ship `npm ci`, build, typecheck, unit tests and parity test entry points with offline CI. Linux runs actual sandbox enforcement tests, and macOS exercises supported headless and package paths. The `chungus` binary supplies `reference fetch`, `bench preflight`, `bench run`, `bench grade`, `bench compare`, and run lifecycle commands with help, JSON, documented exit codes and dry run. The remaining deliverables are the reproducible README, `docs/parity.md`, `docs/benchmarking.md`, `docs/security.md`, test execution evidence and a sample offline report.
