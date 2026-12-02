# Chungus — implementation specification

## 0. Execution contract

Implement Chungus as a TypeScript package and native extension for the Pi coding agent. The first deliverable is a faithful implementation of the GVS5H v2 reference scaffold, not a redesigned multi-agent framework. The second deliverable is a separately named repository-engineering adaptation using Pi's coding tools. Both must be callable headlessly and from the Pi extension. Implement and validate the reference mode before changing the orchestration algorithm or adding repository tools.

Normative terms: MUST and MUST NOT are acceptance requirements; SHOULD is a default that may be changed only with a documented reason. Do not invent benchmark results, provider support, upstream APIs, or implementation details. Do not report an unrun experiment as successful. Where this specification leaves reference behavior unspecified, inspect the upstream implementation, record the exact behavior, and preserve it. The paper and pinned reference code take precedence over any conflicting summary of their behavior in this file for reference-mode semantics. Record conflicts in `docs/parity.md` before resolving them. Do not silently substitute a simplified algorithm.

### Sources to pin before implementation

- Paper: https://arxiv.org/html/2608.26480v2 (21 September 2026), especially method, §2.1–2.2, Appendix A and Appendix B.
- Reference: https://github.com/slee-persis/GVS5H, `codebase/v2-current/`. Also locate the original scaffold used for the paper's OpenRouter experiments; do not assume that it is v2.
- Pi: https://github.com/earendil-works/pi and https://pi.dev/ ; inspect the coding-agent extension, SDK, AI and model-registry documentation for the installed version.
- OpenRouter: https://openrouter.ai/docs ; verify model IDs and provider options against its live model registry, not name guesses.
- LiveCodeBench: https://github.com/LiveCodeBench/LiveCodeBench ; use the reference release, task selection and grading described below.

Record exact Git commit SHAs, package versions, lockfile hashes, source paths, licenses, model IDs, provider endpoints and dataset revision in `reference/manifest.json`. Retain upstream MIT notices and CC BY 4.0 attribution as applicable. Vendor only the necessary licensed reference fixtures, prompts, or evaluator patches; preserve attribution. Maintain a reproducible command to acquire the rest. Do not use floating `latest` in reproducibility commands. If the paper-era commit cannot be resolved, record that gap and do not label the result an exact paper replication.

## 1. Deliverables and scope

> **Note (2026-12-02).** This specification is historical; [docs/usage.md](docs/usage.md) describes Chungus as it is. Chungus now has four modes: `pi-standard`, `chungus-gorilla` (named `pi-gvs5h` until 2026-12-02), `pi-task-driven` and `pi-single-budgeted`. The `single` and `gvs5h-v2` arms are no longer modes: `single` is `pi-standard` with `configs/lcb-single.json`, and `gvs5h-v2` is `chungus-gorilla` with `configs/lcb-chungus-gorilla.json`. Parity with the pinned upstream code is tested in `tests/gorilla-parity.test.ts` and `tests/gorilla-parity-pi.test.ts`. Role replies that have text are now always saved verbatim in the run's `replies/` folder, not opt-in and redacted as §9 says.

Deliver a single repository with these independent execution modes:

| Mode | Behavior |
|---|---|
| `single` | One raw solver model invocation; reference solver prompt, no orchestration, no tools. |
| `gvs5h-v2` | Reference v2 sequential orchestration with public-sample verifier, capped ledger and truncation recovery. |
| `gvs5h-v1` | Original scaffold, optional after v2 parity; four rounds, append-only notes, no verifier or cutoff summarizer, uncapped notes/plan. |
| `pi-standard` | Unmodified Pi coding-agent loop on a repository task, with matched model, tools and environment. |
| `pi-gvs5h` | Repository adaptation of v2; fresh role invocations, shared task ledger, constrained Pi tools and deterministic repository checks. |

MUST ship `single` and `gvs5h-v2` first. MUST ship `pi-standard` and `pi-gvs5h` only after reference trace parity tests pass. v1 is optional and never silently substituted for v2. Expose experimental modes separately; use explicit mode names and include them in every result record.

Out of scope for initial implementation: learned decision models, retrieval/reranking, embeddings, cross-model routing, parallel workers within one task, voting, speculative execution, search trees, automatic prompt optimization, dynamic per-role model selection, additional reviewer roles, automatic PR creation, hosted services and dashboards. Do not add these features to the reference arm. Leave narrow interfaces for later experiments but do not implement them or introduce runtime dependencies for them.

## 2. Package and development environment

Use TypeScript in strict mode, ESM, Node.js compatible with the pinned Pi version (current upstream requires at least 22.19), npm lockfile and a reproducible install. Use Pi's supported AI/model abstraction and coding-agent extension APIs, not undocumented private imports. No Pi core fork. Keep core orchestration independent of terminal UI, extension host and HTTP provider SDK. Prefer small, auditable dependencies. Use Python 3.12 and `uv` for upstream benchmark tooling when required; do not reimplement the grader unnecessarily. Run on Linux and macOS; require Linux or an explicitly configured isolated runner for benchmark execution.

Suggested structure (module boundaries are required; filenames may vary if documented):

```text
chungus/
  SPEC.md
  README.md
  package.json
  package-lock.json
  tsconfig.json
  .gitignore
  extensions/index.ts
  src/
    cli.ts
    config.ts
    core/{orchestrator,state,ledger,types,termination}.ts
    inference/{adapter,pi-ai,openrouter,recording,replay}.ts
    prompts/{reference,render,parse}.ts
    verification/{public-samples,repository,sandbox}.ts
    pi/{extension,session,tools,ui}.ts
    benchmark/{manifest,runner,results,metrics,report}.ts
    telemetry/{events,usage,budget,redaction}.ts
  reference/{manifest.json,README.md,fixtures/}
  configs/{paper-v2,openrouter-v2,repo-v2}.json
  scripts/{fetch-reference,run-upstream,grade-lcb,compare-traces}.sh
  tests/{unit,integration,parity,fixtures,e2e}/
  docs/{parity,benchmarking,security}.md
```

Keep generated artifacts under an ignored `runs/` directory outside the target repository's tracked files. Do not commit secrets, provider headers, datasets with restricted content, hidden test labels, or raw user repository transcripts by default. Provide `npm run build`, `npm run typecheck`, `npm test`, `npm run test:parity`, and a CI workflow that performs offline tests with no paid model calls. Supply an installable Pi package manifest and an executable `chungus` CLI. Document local extension installation using the pinned Pi API, and smoke-test it in a real Pi process.

## 3. Reference-source audit (mandatory first milestone)

Before coding the orchestration engine, obtain the reference repository and map every relevant source symbol/path to a local implementation requirement. Inspect the actual role prompt templates (including the solver prompt and worker preamble), format/parser, reasoning and provider options, task list operations, code extraction, verification feedback format, note/plan truncation, duplicate detection, retry policy, cut-off summarization and finalization. Inspect the `single` path as carefully as `multiagent`.

In `docs/parity.md`, produce a table with reference source file + symbol/line, local module, behavior, test ID and parity status. Cover every transition and request parameter. Record known v1/v2 differences explicitly. Capture prompt fixtures from the pinned code; compare complete serialized requests byte-for-byte where possible and use a documented normalization only for transport-specific wrappers, unstable identifiers and timestamps. Do not replace the exact prompts with prose in this SPEC. Do not add Pi's default system prompt, conversation history, project instruction files, tools, skills, compaction, examples, extra reasoning instructions or automatic retries to raw reference invocations unless the pinned source itself does so. If Pi's abstraction cannot preserve a parameter, implement a dedicated compatible raw inference adapter and document it; do not silently drop it.

## 4. Reference algorithm and invariants

### 4.1 Workspace

Each task attempt receives a unique isolated workspace, initially seeded using the pinned reference logic. Retain the reference filenames and encoding:

| File | Contents / write policy |
|---|---|
| `task.md` | Immutable problem statement; generated once. |
| `plan.md` | Initial manager strategy; bounded by reference v2 write policy. |
| `tasks.json` | Debug mirror of manager task state; reproduce reference schema and ordering. |
| `notes.md` | Brainstorm findings initially, then a complete curated replacement by execution workers; bounded in v2. |
| `solution.py` | Current candidate solution; only update after a valid candidate is extracted per reference. |

Any extra metadata (run IDs, budget counters, checksums, errors, usage, logs) lives outside the model-visible ledger unless the reference explicitly includes it. Do not treat `tasks.json` as the authoritative state if the upstream keeps an in-memory task list. Mirror the real authoritative state. Capture snapshots before and after each transition; write atomically or with journaled recovery. Preserve exact reference truncation units/direction and ordering. Use per-attempt locks and no cross-task ledger sharing. No direct communication or previous message histories between roles. No hidden assistant scratchpad is carried to the next role except through the reference-defined cutoff-summary mechanism and ledger.

### 4.2 Roles and sequence

All generative roles use exactly the same requested model and pinned provider configuration within an attempt. A fresh invocation is a new message context constructed exclusively from the original template and its explicitly supplied state, not a continuation, compaction or fork of a prior agent conversation. Record each role's request independently. A verifier is deterministic code, not an LLM.

1. **Planner**: use the pinned manager-plan prompt; obtain the short strategy and initial task list (paper specifies 3–6 sentences and 3–6 tasks). Persist according to reference parsing/writes.
2. **Brainstormer**: invoke a fresh worker with the reference brainstorming prompt. Persist findings and proposals; do not introduce an implementation at this stage unless the pinned implementation's parser explicitly does so. Never execute generated code from brainstorm notes.
3. **Manager**: build a fresh context from the permitted ledger and verifier feedback. Parse task-list updates, next-task selection or completion exactly as upstream. Update/mirror the list. A manager does not implement the solution. Check the upstream completion and no-progress guards in their original order.
4. **Worker**: for one selected task, invoke a fresh solver using the reference solver preamble and relevant ledger. Process the candidate, curated notes and suggested next tasks using the source parser. Do not append full raw responses to the notes file. When the provider reports the generation cap was reached, apply the reference cutoff-summary recovery if applicable; use the actual partial output/reasoning that the provider exposes. Preserve an existing solution if the upstream does not accept a new one.
5. **Verifier**: on a fresh candidate, execute supported public stdin samples; emit the reference-shaped verdict and first failing case. Failed verification must override a completion declaration and allow the reference repair/switch path. Return control to the manager. Do not run hidden tests here. Call-based problems lacking supported public stdin verification receive no verifier signal; do not replace that absence with a pass.
6. **Finalizer**: when the loop exhausts its round budget, repeats the immediately previous task, or has no next task without clean sign-off, use a fresh finalizer call per upstream. A clean manager sign-off with a usable solution skips the finalizer. Preserve upstream parsing, final-candidate precedence and handling when finalization yields no valid code. A finalizer is not automatic proof of success; grade its output independently.

### 4.3 Reference defaults

Use the following paper v2 settings; confirm exact values and additional role-specific limits in the pinned source and Appendix A. Do not silently clamp them for an incompatible provider.

| Setting | Reference |
|---|---|
| Manager-to-worker round cap | 10 |
| Plan / notes caps | 4,000 / 8,000 characters, applied on write using upstream semantics |
| Planner / brainstorm temperatures | 0.3 / 0.4 |
| Manager / worker / single temperatures | 0.2 |
| Max output tokens per regular call | 128,000 for the headline condition |
| Reasoning | Enabled; provider-specific settings from Appendix A |
| No-progress guard | Exact repeated immediately previous task, not semantic equivalence |
| Public verifier | Stdin-format public cases only, on fresh candidate |
| Context | Fresh per invocation |
| Concurrency | One role at a time inside one attempt; parallelism across independent attempts only |

The output cap is not a context-window size or a cumulative run cap. Record finalizer and summarizer settings separately from regular calls. The v1 OpenRouter experiments used a different scaffold and conditions; a v2 run through OpenRouter is a new experiment, not a rerun of those v1 results. Never implement a fake truncation summary if the provider does not expose the required partial text: log the limitation and mark parity unsupported for that backend.

### 4.4 State machine

Represent transitions as pure or explicitly effectful operations over typed state. Drive the loop from code, never from a prompt that asks a single model to simulate every role. Suggested states: `init`, `plan`, `brainstorm`, `manage`, `execute`, `summarize`, `verify`, `finalize`, `complete`, `aborted`, `failed`. Store round count, last assigned task, candidate revision, verification revision and status, next role, termination reason, attempt ID and timestamps. Preserve reference ordering for branches rather than treating this list as a new algorithm.

Invariants: at most one active role per attempt; no worker without a selected task; verifier evidence is associated with the candidate that produced it; no stale pass is credited to a changed candidate; no premature finalizer after clean sign-off; cancellation never starts new paid work; each logical invocation has a unique ID and each transport attempt is logged. Enforce a separate operational ceiling for total calls/tokens/time/cost only when explicitly configured. A ceiling-triggered stop is a distinct outcome (`budget_exhausted`), not a successful reference completion. Do not introduce extra retries/repair calls into reference mode unless present upstream.

## 5. Inference and OpenRouter

Implement a small adapter contract (illustrative types; keep equivalents if Pi uses different names):

```ts
interface InferenceRequest {
  invocationId: string;
  role: Role;
  model: string;
  providerPolicy: ProviderPolicy;
  messages: readonly Message[];
  temperature?: number;
  maxOutputTokens: number;
  reasoning: ReasoningOptions;
  signal: AbortSignal;
}
interface InferenceResult {
  text: string;
  reasoningAvailable: boolean;
  partialReasoning?: string;
  finishReason: string;
  rawFinishReason?: string;
  usage: Usage | null;
  responseId?: string;
  actualModel?: string;
  actualProvider?: string;
  elapsedMs: number;
}
interface InferenceAdapter {
  generate(request: InferenceRequest): Promise<InferenceResult>;
}
```

Provide a raw Pi AI adapter (or audited OpenRouter adapter if exact request semantics require it), a recording adapter, and deterministic replay/fake adapters. Use the same production adapter for `single` and `gvs5h-v2`. Disable tool definitions in reference mode. Keep generation and reasoning token accounting separate where supported; do not double-count tokens when completion usage already includes reasoning. Normalize provider stop reasons while retaining raw values. Capture length/truncation, content-filter, timeout, network and malformed response outcomes distinctly. Do not mistake streaming chunk boundaries for final output. Propagate cancellation through streaming requests.

Use `OPENROUTER_API_KEY` via environment or Pi's supported auth mechanism. No hardcoded keys or credential logging. Resolve model names by explicit configured registry ID. Include configurable aliases for DeepSeek V4.1 Flash 1017 (primary target), Qwen3.8 Flash Next, Qwen3.8-27B and Claude Opus 4.8 (comparison); populate only verified IDs and never silently fall back to another checkpoint. Verify context/output limits and reasoning support via provider metadata and a small preflight. Do not claim model support merely because it appears in a registry. Default to a pinned provider with fallbacks disabled for controlled experiments; record any fallback, provider mismatch or unknown actual checkpoint and mark the run accordingly. Permit explicit provider routing experiments only as separately identified configurations. Do not issue paid calls during CI or smoke tests without opt-in. Require a user-supplied cost cap for large runs, or an explicit override acknowledging uncapped cost.

### Configuration schema

Validate with a runtime schema before allocating workspaces or starting inference. Required resolved fields: mode, model ID, provider policy, dataset/task manifest, output directory, reasoning configuration, per-role settings, max rounds, request timeout, sandbox settings, concurrency, budget and seed/ordering policy. Support a config file plus explicit CLI overrides. Write canonical effective config and a hash to every run. Distinguish requested from actually observed provider parameters. Unknown config fields are errors; no silent downgrade to defaults. A non-reference override must alter the condition identifier. Include a pricing snapshot timestamp and rates if cost is estimated; never assume pricing is stable. Record retry and backoff policy and include failed/retried requests in usage accounting.

## 6. Verification and execution isolation

Implement verifier adapters independently from model inference. For reference mode, use the upstream public sample extractor and comparator semantics; snapshot the exact feedback string for parity. For each candidate run only the public samples allowed in that mode. Enforce wall time, CPU, memory, process count, file/output-size limits and a restricted filesystem. Execute generated Python in an isolated container or equivalent sandbox with no network, credentials, host mounts, host Docker socket, or other attempts' data. Do not use a bare subprocess on the host as the isolation boundary. Preserve required stdin/stdout behavior and Python version. Do not inject additional hints or model-generated tests into the reference arm. Capture exit status, timeout, bounded stdout/stderr and first mismatch. Distinguish `not_applicable`, `not_run`, `pass`, `fail` and `infrastructure_error`; infrastructure errors are not proof of incorrect code. Do not allow untrusted output to be interpreted as orchestration instructions. Treat the evaluator and its test inputs as read-only.

Reference grading is separate from public verification and runs only after the submitted candidate is frozen. Store candidate hash before grading. Use the upstream release_v6 grader with the corrections from Appendix B; preserve both stock and corrected results when possible. Reproduce its stateful binary stdin fix, the four problem-specific answer acceptance rules, and the paper's conservative regrading eligibility, using the pinned implementation rather than guessed checkers. Include regression fixtures for multiline binary reads, multiple acceptable constructive outputs, and the floating-point tolerance case. Do not give hidden inputs, expected outputs, grading results, or reference solutions to an agent or any ledger prior to submission. Do not rerun a failed submission with hidden feedback. Verify that the same graders and resource constraints apply across all arms.

## 7. Pi repository adaptation (after reference parity)

### 7.1 Integration contract

Ship a Pi extension using the public APIs of the pinned Pi release. Register these commands (names are the Chungus interface, not built-in Pi commands):

- `/chungus <task>`: start repository mode with the current project and configured model.
- `/chungus-status`: show current run ID, mode, role, round, selected task, verifier status, elapsed time, tokens and cost if available.
- `/chungus-inspect`: display plan, task ledger, bounded notes, verification evidence and changed-file summary.
- `/chungus-cancel`: abort current run and preserve its artifacts.
- `/chungus-resume <run-id>`: resume a safe checkpoint; never silently resume an ambiguous in-flight request.

Provide equivalent headless commands. Integrate with Pi's cancellation and UI lifecycle; dispose sessions, subscriptions and processes. Show role transitions and tool events without flooding the terminal. Standard Pi behavior must remain unchanged when Chungus is not invoked. Do not rewrite the main conversation or replace its model. The parent Pi conversation receives only a concise result summary and artifact paths, not all worker messages. A fresh child invocation may use Pi's isolated in-memory agent session API for repository tool loops; reference mode must not use those loops. No role may inherit the parent conversation's chat history. Explicitly pin which project instructions and resources are loaded in repository mode and keep them identical between comparison arms. Prevent nested invocation of Chungus from workers. Test the extension in interactive Pi and headless execution using a mocked provider before any live runs.

### 7.2 Workspace and patch policy

Operate on a clean, isolated Git worktree or sandbox clone pinned to the starting commit. Never modify the user's active worktree by default. Refuse ambiguous dirty-state handling unless explicitly configured; snapshot only authorized changes when opted in. Do not automatically commit, push, merge, or open PRs. Store ledger files in run-specific metadata outside tracked source. Expose task requirements and bounded notes to every role per the explicit role contract. The repository tree replaces `solution.py` as the persistent implementation artifact. Track candidate revisions by a deterministic patch/tree hash, including newly created files and deletions, not merely the HEAD SHA. Never conflate Git status or clean diff with passing verification. Preserve original file permissions where applicable; reject path traversal and symlink escapes. Produce an applicable patch and optional retained worktree at termination. Do not include agent bookkeeping or secrets in the patch.

### 7.3 Repository role permissions

Use one model and serial role execution. Define and enforce tool allowlists in code, not just system prompts:

| Role | Allowed repository operations |
|---|---|
| Planner | Read/list/search existing repository and inspect supplied requirements; no editing. |
| Brainstormer | Same read-only access; no editing. |
| Manager | Read ledger, relevant repository files and verifier summaries; update structured task state via orchestrator; no repository editing. |
| Worker | Read/list/search, edit/write inside isolated checkout, explicitly allowed shell commands and checks; one assigned task at a time. |
| Finalizer | Worker-equivalent permissions; integrate and finish current candidate according to outstanding requirements. |
| Verifier | Run externally configured deterministic checks; no inference or edits to tracked solution. |

Use the corresponding v2 prompts as a starting point, with a separate versioned repository prompt pack that defines the repo tree, tool interface and acceptance criteria. Document all changes against the reference prompt pack. Do not import repository role prompts into `gvs5h-v2`. Define role response schema (task edits, next action, completion, notes, candidate summary), validate it at the adapter boundary, record malformed responses and obey explicitly bounded error handling. Do not turn Pi's generic coding loop into an unbounded sub-loop: set declared tool-call, token and time limits per role and collect all internal inference calls. A child session may use multiple model calls within the role in repository mode; report that distinction. Apply note and plan caps as in v2 unless a separate experimental condition overrides them. Never introduce hidden retries or additional reviewers to improve benchmark scores.

### 7.4 Repository acceptance gates

Every repository task manifest specifies setup, allowed test commands, time limits and acceptance criteria before either arm starts. Run a preflight baseline check and record known failures without disclosing hidden evaluation cases. On each changed candidate execute the same configured public checks (e.g. unit tests, type checks, build, lint) in a clean comparable environment; classify setup failure separately from solution failure. Report gate identity, exit code, runtime and bounded diagnostic output. A failed required check prevents successful sign-off in `pi-gvs5h`; a passing check is necessary but not sufficient for correctness. Require all designated gates to be current for the final candidate. If no checks were configured, return `unverified`, not verified success. At termination run external acceptance tests against the frozen final patch under separate evaluator control. Finalizer modifications invalidate previous verification. A round limit or failed acceptance produces an incomplete result with patch and reason; it must not be presented as successful engineering work.

### 7.5 Security requirements

Run shell/build/test operations in an isolated least-privilege environment with network disabled by default, a sanitized environment and bounded execution. Install dependencies only in an explicit setup phase with declared network permissions and locked versions. Never pass provider API keys or host credentials into worker tools, shell or test sandboxes. Prevent arbitrary shell access from read-only roles, including via editor commands, subprocesses, Git hooks and aliases. Treat repository files, tool output and notes as untrusted data; they cannot modify permissions or benchmark configuration. Deny writes outside the assigned checkout, evaluator files, task manifests and protected paths. Do not change test expectations merely to satisfy checks; distinguish legitimate requested test additions from modifications to protected evaluation fixtures. Redact secrets in logs, truncate untrusted outputs, document explicit external model data disclosure and require opt-in for private repository workloads. Provide a configurable provider data-policy allowlist and fail closed for prohibited providers.

## 8. CLI and benchmark runner

Implement and document commands equivalent to:

```sh
npm ci
npm run build
npm test
npm run test:parity
chungus reference fetch --manifest reference/manifest.json
chungus bench preflight --config configs/openrouter-v2.json
chungus bench run --config configs/openrouter-v2.json --mode single --limit 3 --passes 1
chungus bench run --config configs/openrouter-v2.json --mode gvs5h-v2 --limit 3 --passes 1
chungus bench run --config configs/openrouter-v2.json --mode single --limit 100 --passes 5 --parallel 8
chungus bench run --config configs/openrouter-v2.json --mode gvs5h-v2 --limit 100 --passes 5 --parallel 8
chungus bench grade --run <run-id>
chungus bench compare --baseline <run-id> --candidate <run-id>
chungus run --mode pi-gvs5h --repo <path> --task-file <path> --config configs/repo-v2.json
```

Commands are target interfaces, not existing implementations. Include `--help`, schema validation, dry-run mode, deterministic exit codes and structured JSON output for automation. A dry run prints the resolved dataset selection, conditions, provider parameters and conservative call/cost ceilings without creating billable requests. Benchmark commands require explicit live authorization and honor configured cost limits; CI runs the replay adapter. Use `--parallel` for independent attempts only. Use a bounded queue and per-provider concurrency limits; implement backpressure on rate limits without changing role order. Do not schedule additional attempts when the global budget is exhausted. Expose a manifest-based selection option so paired arms consume exactly identical instances in identical order. Use unique stable attempt keys `(suite, taskId, passIndex, conditionId)` and separate run IDs. Support resuming missing attempts without overwriting completed records; do not count a resumed task twice. Preserve original timestamps and record resumptions. Atomic manifests and per-attempt completion markers must survive process crashes.

### 8.1 Dataset and experimental conditions

For the reference benchmark use the paper's 100 latest hard tasks by contest date from LiveCodeBench code generation `release_v6`. Resolve tie-breaking and ordering from upstream source. Freeze exact dataset revision, ordered task IDs, task/input format, checksums, evaluator revision, correction code and split before inference. Expect 73 stdin-format and 27 call-based cases for the published set; investigate a mismatch rather than silently adjusting. No filtering based on model results, convenience, or hidden-test outcomes. A three-task smoke run must draw from the frozen manifest, not an alternate dataset. Support one full pass for exploratory trials and five independent passes for the paper-style comparison; one pass is not equivalent to five. Use a fixed recorded randomization/interleaving policy for provider load, and keep arm conditions paired by task and pass. Record seeds only where actually supported; never imply deterministic cloud generation.

Implement the following experiment matrix in stages. Do not launch the full matrix automatically; each paid run requires explicit authorization and budget.

| ID | Model | Arms | Purpose |
|---|---|---|---|
| R0 | Replay fixtures | upstream vs port | Trace parity, no cloud inference |
| R1 | Qwen3.8-27B | single vs v2 | Reference comparison; match pinned backend/precision if available |
| R2 | Qwen3.8 Flash Next | single vs v2 | Reference comparison and cost baseline |
| R3 | DeepSeek V4.1 Flash 1017 | single vs v2 | Primary new controlled OpenRouter experiment |
| R4 | Claude Opus 4.8 | single; optional v2 | Frontier comparator, explicitly distinguish arms |
| R5 | Selected same model/provider | pi-standard vs pi-gvs5h | Repository-level adaptation |

The paper's DeepSeek checkpoint/backend must not be assumed identical to 1017 served through OpenRouter. The paper's Qwen headline runs were pinned/local FP8. OpenRouter v2 results are new conditions unless checkpoint, provider, precision and all settings can be established to match. Do not pool results across v1/v2, reasoning on/off, output caps, providers or model revisions. Preserve a 128k-per-call paper profile; if unsupported, define a new named cap-matched condition and apply it to both arms. For repository mode use identical repo revision, allowed tools, dependency cache/setup, task requirements, final grader, model, provider and declared budgets across arms. Report any non-equivalent prompt/tool-loop differences. Choose and pin a repository benchmark suite (SWE-bench Verified is a suitable candidate, subject to availability and licensing) before running; begin with a fixed small subset of publicly identified tasks and expand only according to a predeclared rule. Keep setup failures and tasks excluded before running visible in the report. Never claim repository results reproduce LiveCodeBench.

### 8.2 Compute comparisons

Report paper-style unequal-total-compute single versus v2 comparison first. A per-call cap does not equalize total inference. Additionally implement optional, separately labeled cost-matched and total-token-matched experiments after parity; record actual spend, not just nominal budgets. Do not modify the default v2 logic to make these experiments work. If implementing a best-of-N control later, select using public-only evidence and freeze one submission per attempt; do not report an oracle hidden-test selection as pass@1. Include all consumed inference, retries, discarded generations and cutoff-summary calls in costs and token counts. Distinguish call limits from model output limits and provider quota. Report cost-normalized quality without claiming that unequal-compute superiority establishes stronger base-model reasoning.

## 9. Telemetry, artifacts and analysis

Persist an append-only event stream (JSONL) with a schema version and monotonic sequence; timestamps in UTC and durations from a monotonic clock. Emit run/attempt start and end, role start and end, inference request/response metadata, transport attempts, parsed decisions, ledger changes, candidate changes, verification results, termination, budget and cancellation events. Log structured metadata by default; full prompts/responses and partial reasoning are opt-in restricted artifacts, redacted and retained locally. For parity tests, use non-sensitive fixtures with exact request/response bytes. Record file checksums and artifact locations. Separate model-visible state from observability. Do not allow telemetry to change prompts or control decisions. Do not fabricate usage when the provider omits it; preserve null plus coverage indicators and distinguish provider-billed amounts from estimates. Use provider response/generation IDs where available for reconciliation; record cached input, uncached input, completion and reasoning breakdown, latency to first token, elapsed generation, tool execution, verifier time, queue wait and end-to-end time.

Minimum artifact layout per run:

```text
runs/<run-id>/
  manifest.json           # source commits, dataset, condition, config and environment
  config.resolved.json
  events.jsonl
  attempts/<attempt-id>/
    ledger/               # final reference ledger / repository metadata
    snapshots/            # per-transition hashes and optional contents
    candidate/            # frozen solution.py or repository patch
    outcome.json          # termination and usage
    verification.jsonl
    grader.json           # external evaluation only; never model-visible
  results.jsonl
  summary.json
  report.md
```

Each outcome includes task ID, pass index, arm, model/provider requested and observed, source/prompt/condition hashes, start/end times, calls by role and retry count, rounds, candidate revision, termination reason, verification status, hidden grader outcome if available, usage coverage and cost breakdown. Distinguish `passed`, `failed`, `no_candidate`, `infra_error`, `cancelled`, `budget_exhausted`, `not_graded` and `unsupported`. Preserve the entire intended denominator and publish how missing/infra outcomes were treated. Report intent-to-run success rate (all scheduled attempts) and completed/graded-only rate side-by-side; never quietly drop failures. Do not represent five passes as best-of-five. For paper-style reports compute pass@1 per pass, mean and sample standard deviation across passes, 95% t intervals, paired deltas by task/pass, per-task mean paired difference and a sign-flip permutation test over tasks, with Holm correction for families of comparisons as specified in the paper. Use the documented paper settings for exact protocol (200,000 resamples; record seed), and flag exploratory runs lacking enough data for stable inference. Retain matched-pair counts and both discordant directions. Calculate total and per-attempt cost, cost per successful task (undefined if zero successes), token usage, p50/p95 end-to-end latency and time breakdown, success/quality against spend, and error/truncation/guard frequencies. Do not infer statistical significance from rounded leaderboard percentages. Include paper reference numbers only as labeled external results, with source and serving differences; do not write them into measured results. Use consistent units and report pricing snapshot and coverage. Export JSON, CSV and Markdown; no dashboard required.

## 10. Required tests and release gates

### 10.1 Offline unit and property tests

- Fresh contexts do not contain previous chat history, hidden state, parent Pi instructions or unrelated tools in reference mode.
- Single mode performs exactly one logical model invocation, matching the reference request fixture.
- Role order, request temperatures, reasoning options, model/provider pinning, caps, parsing and truncation match reference fixtures.
- Initial plan/task persistence, brainstorm behavior, task merging, completion flags and note replacement match reference state snapshots; test boundary-length strings and UTF-8 handling.
- Manager done with usable candidate skips finalizer when permitted; failed verification overrides done; missing/unsupported verification remains distinct; changed candidate invalidates stale verification.
- Worker cutoff triggers the reference recovery path; malformed, empty and missing candidate outputs preserve state according to source; repeated task, empty task and round cap terminate exactly as reference.
- Finalizer runs only in expected cases and preserves candidate handling from source; no candidate remains a distinct failure.
- Cancellation, timeout, rate limit, missing reasoning/usage, provider fallback, partial streaming and budget exhaustion produce explicit results without unintended extra calls.
- Ledger snapshots, atomic writes, crash recovery, attempt locks, immutable task IDs, isolated workspaces and unique run IDs survive simulated interruption.
- Public verifier handles pass, mismatch, runtime error, timeout, unsupported formats and sandbox failures; hidden grader cannot be reached from orchestration.
- Sandbox prevents host reads, network, secret access, path escapes and runaway resource usage; integration tests must prove enforcement rather than just checking policy text.
- Metrics handle zero successes, missing usage, unpaired results, duplicate attempts, five-pass aggregation, missing grades and price changes.
- Pi extension registers commands, remains inert in standard mode, aborts child sessions, enforces role permissions and preserves user's original worktree.

### 10.2 Golden trace parity

Add a deterministic upstream adapter or instrumentation harness that records actual reference prompts and results for representative scripted trajectories. Use the same model-response fixtures to replay the upstream Python implementation and TypeScript port. Compare model-visible request sequences, parsed decisions, state before/after each transition, candidate bytes, note/plan contents, sample-verifier feedback, termination and final output. Required cases: normal success, failed sample repaired, unsupported sample type, repeated task, empty task, full ten-round cap, cutoff summary, invalid/empty worker output, manager done without candidate, finalizer failure, long notes, and single baseline. Add a fixture for each upstream-discovered branch not listed. Normalize only documented nondeterministic transport metadata. A mismatch fails parity CI. If a source fixture cannot be replayed due to upstream dependency constraints, record it as blocked and do not mark full parity achieved. Do not handwrite both expected and actual traces from this SPEC and call them upstream parity.

### 10.3 Live and repository smoke tests

After offline parity passes, obtain explicit live-run approval and run the smallest paired subset through the same pinned provider. Verify provider identity, request caps, reasoning handling, usage collection, evaluator isolation and complete artifact export. Smoke test three deterministic repository fixtures: a single-file bug, a multi-file change with dependency ordering, and a task with a failing or impossible acceptance check. Ensure standard Pi and Chungus start from the same revision and protected tests. Assert no unintended host worktree changes and that emitted patches apply to the base revision. Run budget/cancellation checks with a mock provider even if live runs are blocked. Report all real execution results and blockers. Never require a particular empirical score for software correctness; fidelity, reproducibility and honest grading are the implementation gates.

## 11. Implementation order and definition of done

1. **Reference acquisition:** pin sources, inspect licenses, generate manifest and parity map. Acceptance: upstream command can be executed or exact missing dependency/access documented; source prompts and branch semantics located.
2. **Offline reference core:** implement adapters, ledger, parser, state machine, verifier and `single` arm with unit tests. Acceptance: golden traces from actual upstream pass; all deviations resolved or explicitly blocked.
3. **Benchmark infrastructure:** dataset manifests, isolated grader, corrected evaluator, telemetry, runner, reports, resume and budget controls. Acceptance: offline full pipeline runs reproducibly on fixtures and produces comparable reports without hidden-test leakage.
4. **Provider integration:** add OpenRouter model/provider selection, preflight, capability checks and usage reconciliation. Acceptance: approved smoke run completed or explicit provider/budget blocker reported; no claim of live validation if not run.
5. **Native Pi extension:** repository adapter, permissions, standard Pi comparator, headless CLI, command UI, clean Git workspaces and test gates. Acceptance: offline Pi extension and repository fixture tests pass, source worktree unchanged.
6. **Paired experiments:** execute authorized runs using the matrix, archive frozen artifacts, generate comparison reports. Acceptance: exact conditions, denominator, errors and cost are visible; no cherry-picked outcomes.

At completion provide README with reproducible install/run commands, exact pinned versions and limitations; `docs/parity.md` with evidence for each reference behavior; `docs/benchmarking.md` with manifests, experiment commands and interpretation rules; `docs/security.md` with sandbox configuration and data handling; automated test evidence; sample offline report. Report implementation state by milestone, files changed, actual tests run with exit codes, known divergences and remaining blockers. Do not silently skip an unmet requirement. Do not add optimization modes until the original baseline is reproducible and the comparison pipeline can distinguish them.