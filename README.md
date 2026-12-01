# Chungus

Pi is a program that lets an AI read and edit code. Chungus is an extension for Pi. We use it to test whether giving the AI a guide to the files, or splitting a bug fix into smaller steps, helps it fix more bugs. We also measure what each fix costs.

## The experiment

We gave six setups the same 24 real bug reports from SWE-rebench. Each started with the project as it was before the bug was fixed. **Luna** is the AI that writes the code in every setup. **Jev** is a second AI that chooses which files or earlier findings look relevant. **Harbor** runs the benchmark’s official check on the proposed fix. A bug counts as solved when that check passes.

| Name in the report | What the coding AI does | What we learn by comparing it |
|---|---|---|
| Standalone Pi | Luna works on the bug in one conversation using Pi’s usual tools. | How many bugs can Pi fix on its own? This is the baseline. |
| Standard | Luna still works in one conversation, this time using Chungus’s instructions and tools for reading and editing files. | Compare with standalone Pi to see what changes just by using Chungus. |
| Standard + map | Before that conversation, Luna writes a short description of each file it maps. Jev reads the bug report and ranks those descriptions. Luna gets a list of promising files to investigate. | Compare with Standard to see whether a file guide helps a single session find a fix. |
| Task-driven | One Luna session makes a plan. Fresh Luna sessions take individual steps, working on the same proposed fix. | Compare with Standard to see whether splitting up the work helps. |
| Task-driven + map | The planner and workers also get suggestions about which files to read, using the same kind of map. | Compare with Task-driven to see whether a file guide helps when the work is split up. |
| Task-driven + map + handoff | Before a fresh session starts, Jev ranks file descriptions **and findings from earlier steps**. The session gets its assignment and the most relevant material that fits. | Compare with Task-driven + map to see whether selecting which earlier discoveries to pass on helps the next session. |

We call the file guide a **System Control map**. In this experiment we built a fresh one at the start of each run that used a map. Its cost and time are included in that setup’s results.

## What we found

Luna fixed **7 of 24** bugs in Standard. With the file guide it fixed **10 of 24**, keeping all seven earlier successes. Standalone Pi also fixed **10 of 24**, including eight of the same bugs. Standard + map spent at least **$41.22** on AI calls, including **$39.84** building the guides. Standalone Pi spent **$0.33**.

**Do these scores include the fixes to Chungus?** Yes. Ten runs originally stopped because Chungus hit an error. We reran those ten with the corrected code. At the December 1 snapshot, **134 original grades + 9 retry grades = 143 of 144**. Four of the nine retries solved the assigned bug and five received a failing grade. Each result counts once. The tenth retry, Task-driven + map on `typescript-go-4062`, was still pending.

Read the [research tracker](research/STATUS.md) for what each change gained or lost and what to try next. The [December 1 benchmark report](research/round2/benchmark/snapshots/2026-12-01/README.md) includes the cost plot, six configurations and individual bug outcomes.

## Load the plugin

Use Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

To make Chungus available in later Pi sessions, run `pi install "$PWD"` from the built checkout.

## SWE-rebench July 2026

Run the full benchmark from interactive Pi with GPT-6 Luna selected at medium
thinking, after logging in to OpenAI (`/login`) and TypeSafe (`/login typesafe`):

```text
/chungus benchmark swe-rebench full
```

It runs standalone Pi and the check-free Chungus configurations, including six
that use the TypeSafe Jev decision model, on each of the 24 reviewed tasks:
3 attempts, 12 trials at a time. `--attempts N`, `--parallel N` and
`--version LABEL` override those defaults. The queue rotates configurations
across tasks from the start of each attempt.
Preparation makes no model calls; it then asks for confirmation with the exact
trial count (tasks × configurations × attempts). The official no-model controls
run next, and only tasks that pass them get paid trials. No trial has a turn,
time or dollar limit. Completed trials are kept when resuming. Transient provider errors
(throttling, overload, 5xx) get the same three backed-off retries standalone Pi
makes by default, in both arms and for Jev. Pi's own logins supply both keys,
and only the paid phase receives them. Open the reported `report.html`, or
`summary.json` beside it, for solve rate, cost and tokens per configuration,
plus every comparison against standalone Pi. The summary records how many
decisions used Jev, a cache, or a fallback for each decision purpose.

The runner pauses the full benchmark if Docker fails two consecutive health
checks. Each phase also verifies that Docker can allocate a bridge network for
each concurrent trial. If Docker runs out of subnets during a phase, the runner
lets active trials finish and pauses the queue. Every control must return a valid
grade before paid trials begin. A control without a grade is retried on resume.
The launcher clears the run's Docker trial containers and networks after an
interrupted phase and retries that cleanup when resuming.
Use `/chungus benchmark swe-rebench resume [DIR] [--parallel N]` after Docker
recovers or to continue a cancelled run. Omit `DIR` to use
the latest prepared run. Resume checks the original implementation fingerprint
and uses the run's original parallelism unless you override it. It skips saved
trials and completes any unfinished controls before starting paid trials.

Use `/chungus benchmark swe-rebench retry-errors [ORIGINAL_DIR] [--parallel N]` after a Chungus fix.
The command selects individual task, configuration and attempt numbers from terminal failure receipts.
It recognizes the map-description errors and Jev request-size rejection confirmed in the November run.
Successful patches, ordinary verifier failures, interrupted trials and unrelated errors stay out of the paid queue.
Pi shows the count before spending. Repeating the command skips settled retries and picks up newly confirmed
failures in the original run. Retry artifacts live in a sibling `retries/<original directory name>/` directory.
Its report combines the new outcomes with the original grades and identifies both implementation fingerprints.

System Control maps are built from a specific repository commit. From Pi,
`/chungus map build --repo DIR --commit SHA --model none` uses the no-model floor.
Use `--model provider/id` for a model-built map. The development commands are
`/chungus map build-devset --model provider/id` and
`/chungus map evaluate --builder provider/id --variant plain`. Both accept
`--snapshot owner/repo@SHA` to select a development snapshot. Map building also
accepts `--categories source,test,docs,generated`. Add `--maintain provider/id`
to evaluation to compare a maintained map with a fresh map of the same patched
tree. Pi shows the estimate and asks before paid inference.

For a `pi-task-driven` repository run with System Control localization, set
`research.systemControl.handoffTokens` to jointly rank file entries and prior
findings under one optional prompt budget. The required assignment and check
status stay in the prompt. Workers can retrieve omitted findings by keyword
or artifact ID. See the [handoff decision and alternative](docs/plans/2026-11-29-fresh-role-handoff.md).

Add `--map-builder openai/id` (or `none`) to the full benchmark command to compare
standard and task-driven Chungus with and without System Control against
standalone Pi. Each mapped trial builds its map from the checkout Harbor
prepared after the trial starts and before Jev ranks files. The trial's
cost and time include the build, which the report also itemizes.
`--map-variant criticality` changes Jev's scoring input and
`--map-maintainer openai/id` enables map updates as files change.

The mapped benchmark includes a task-driven arm where Jev ranks files and
findings together under a 4,096-token optional handoff budget. Set
`--handoff-tokens N` to change that budget. Add `--all-conditions` with
`--map-builder` to include the broader decision suite in the same run. Harbor
grades after the agent finishes, so early stopping and finalizer comparisons
require the [study with reviewed public checks](research/round2/benchmark/RUN_STUDY.md).

The one-task paired diagnostic remains available, with the OpenAI API key
from Pi's login and GPT-6 Luna selected at medium thinking:

```text
/chungus benchmark swe-rebench run
/chungus-status
/chungus-cancel
/chungus-inspect
```

The command prepares the reviewed task, runs the official no-model controls,
then runs standalone Pi and Chungus in independent Harbor trials after
confirmation. Open the reported `report.html` to see the version's results.
The diagnostic has no model-turn, time or dollar limit: each arm runs until it
finishes. Optional `--calls N` sets a turn budget and `--version LABEL` a label.
This is a one-task diagnostic, not a full SWE-rebench score. It requires
Docker accessible from Pi and Harbor 0.27.0 on Pi's PATH.

`/chungus benchmark swe-rebench` on its own reviews the July 2026 inventory and its official control receipts. The published run used the `full` command and Harbor's official verifier. All 24 included tasks scored zero on the untouched checkout and one with the reference fix.

The review binds the selected Luna model and medium effort to the documented cutoff, requires an explicit disposition for all 111 published problems, checks dates of the original issue and solution PR, and checks pinned task, verifier, image and control receipt identities. Only reviewed ordinary non-security engineering tasks are eligible. The cost-tier plan reports the number of paired attempts and nominal settled cost against the declared approval; identical ceilings are not evidence of identical realized compute.

## LiveCodeBench in Pi

The primary study is blocked until a reviewed, full-test, post-cutoff cohort is ready. The public LiveCodeBench v6 release predates the published Luna training cutoffs. The default `/chungus benchmark livecodebench` command refuses to spend credits on the old diagnostic cohort. Select a model and reasoning effort inside Pi; the explicit diagnostic command remains available for infrastructure checks only:

```text
/chungus benchmark livecodebench smoke
/chungus-status
/chungus-cancel
/chungus-inspect
```

The benchmark command presents the selected model, reasoning level and nominal $10 inference ceiling (20 attempts, $0.50 per attempt). Accepting it prepares the pinned five-problem LiveCodeBench v6 smoke cohort, pulls a Python Docker image if required, independently checks known-good and known-bad solutions, then runs the four native Chungus capability controls. No model inference starts if preparation or grading validation fails. Python 3, Node and a working Docker daemon are required; no separate model login or benchmark script is needed. The first preparation downloads approximately 134 MB.

The progress widget shows per-condition grades, in-flight and settled model calls, observed input/output/reasoning/cache tokens, billed and catalog-estimated costs, and elapsed time. Unknown or in-flight receipts are not treated as zero. `/chungus-inspect` displays the final comparison and report path. Frozen inputs, outputs and usage artifacts are stored under `~/.cache/chungus/benchmarks/livecodebench-smoke/`. Cancelling retains settled results. The nominal spend is a settled-usage ceiling, not a hard pre-dispatch maximum.

This fixed cohort uses genuine competition problems and a small, independent slice of their hidden tests. It is for end-to-end validation, **not** a full LiveCodeBench score or a GVS5H paper replication. No general benchmark source or repository target is accepted by this native command.

## Run a repository task

Put a tool policy in `.chungus.json` at the Git checkout root or pass it explicitly with `--config`. Start from [the example policy](configs/repo-v2.json) and set the editable paths and optional named checks to match the repository. Work starts from the clean `HEAD` snapshot. Select your model and thinking level in Pi before invoking Chungus.

```text
/chungus --config /path/to/policy.json --live --allow-private-repo -- Fix the task
/chungus-status
/chungus-inspect
```

The default mode, `pi-gvs5h`, runs the planner, brainstormer, manager, workers, and finalizer as fresh native Pi agent loops. Use `--mode pi-standard` for one Pi loop with the same workspace and tools. Repository results include the frozen patch and check receipts. If the shared tool budget runs out, Pi can surface an unchanged checkpoint that already passed the configured checks.

The experimental `--mode pi-task-driven` uses a validated dependency graph and configurable ready-task scheduling with the same Pi runner and repository tools. It skips routine brainstorming and management; bounded manager retries and finalization are optional. `pi-single-budgeted` uses the same standard role to recover missing candidates, repair failed checks, or perform one bounded review when no repair was needed (fresh sessions, not a persistent conversation). Task completion reports are not proof of acceptance; frozen candidates remain independently graded. Original control strategies remain available; provider retries are explicitly disabled and role timeouts enforced across repository modes for matched accounting.

Ledger snapshots and retained observations preserve exact content in `attempts/initial/artifacts/ledger`, addressed by SHA-256. Candidate events record their parent digest, and `candidate/last-public-valid.json` references the latest changed patch with passing public checks. Task-driven rollback restores, hash-checks and re-verifies that workspace checkpoint after a regression, reopening later task reports; the outcome remains incomplete. Every mode can submit its last settled candidate when a budget expires; task-driven and budgeted single-role modes may retain an earlier public-valid checkpoint when rollback is enabled. Submitted artifacts have an explicit digest verified before grading; infrastructure-error or cancelled runs are not graded from incidental files. Without configured checks, candidates are unverified, not public-valid.

Use `/chungus-cancel` to stop a run. The status, inspection and cancellation commands accept `RUN_ID --output DIR` for runs in a custom output directory. Repository artifacts default to `~/.cache/chungus/runs` and stay outside the source checkout. Repository checks run in a local OCI sandbox using a preloaded image pinned by digest.

## Configure an experiment

Start with [configs/research.json](configs/research.json), which uses the host's selected model, deterministic policies and no auxiliary model calls. Supply your repository's actual paths, named public checks and OCI image; the example deliberately has no checks. Use an explicit configuration path outside the target checkout, so the source remains clean.

```text
/chungus --mode pi-task-driven --config /path/to/research.json --live --allow-private-repo -- Fix the task
```

| Configuration | Options |
|---|---|
| `models.default`, `models.roles` | `{ "provider": "…", "id": "…", "thinkingLevel": "medium" }`; exact role override, then role prefix (e.g. `worker`), then default, then Pi host selection |
| `research.scheduler.order` | `ordered`, `unblock`, `decision` (rank ready tasks only) |
| `research.scheduler.manager`, `managerRetries`, `finalizer` | `blocked` or `never`; bounded retries; optional finalizer |
| `research.scheduler.entryRouting`, `earlyStop`, `effort`, `effortLevels` | Opt-in model-guided routing, incomplete early stop and supported effort selection; fixed effort by default |
| `research.context.selection` | `full`, `heuristic`, `decision`; `maxChars` bounds the handoff in characters, not provider tokens |
| `research.context.compaction` | `off`, `mask`, `decision`; `observationChars`, `recentObservations`, `minScore` control selective observation masking |
| `research.context.retrieve`, `retrievalLimit` | Optional bounded lexical/exact-ID recall from immutable sources, including a paginated read-only `context_retrieve` tool |
| `research.decision` | `disabled`, `heuristic`, `native-classifier`, `chat-json`; explicit model for paid modes, `maxCalls`, `threshold` |
| `research.roleGuidance` | Additional planner/worker/manager/finalizer prompt text, e.g. concise handoff generation |
| `research.rollback` | Whether task-driven and budgeted single-role recovery can select earlier public-valid checkpoints |
| `singleReview` | Default `true`: allow one same-role review if no repair was needed; `false` for the repair-only comparison |
| `publicSamplePolicy` | `strict` requires successful exit and matching output; `reference` preserves pinned GVS5H semantics (default for `gvs5h-v2`) |
| `maxCalls`, `maxRounds`, `maxTokens`, `maxCostUsd` | Optional limits; unset means none. Without `maxRounds`, task-driven modes run until every task is settled, while GVS5H and the budgeted single-role controls use their design default of 10 rounds |
| `timeoutMs`, `repo.roleTimeoutMs`, `repo.checks[].timeoutMs` | Optional wall-clock deadlines. Unset means none: a run, role or check continues until it finishes |
| `repo.maxToolCallsPerRole`, `repo.maxToolCallsPerSlot` | Optional tool-call budgets. Unset means none |

Repository workspaces have no file-count, file-size or tree-size limits, and keep symlinks and submodules as read-only entries. The check sandbox isolates programs (no network, read-only image, unprivileged user, no capabilities) but sets no process, file, memory, storage or CPU limits.

The `research` policies apply to task-driven modes, except rollback also applies to budgeted single-role controls. Tool-observation compaction and the explicit recall tool apply to repository agents; raw-code roles use handoff selection and automatic retrieval. The implementation logic lives in `src/pi/task-driven.ts`, `src/context.ts`, and `src/decision.ts`; configure those policies independently before changing code. For model-guided context selection, for example, set these fields within the research config (replace the provider and ID with an available Pi **classifier** model):

```json
{
  "decision": {
    "mode": "native-classifier",
    "model": { "provider": "your-provider", "id": "your-classifier" },
    "maxCalls": 12,
    "threshold": 0.6
  },
  "context": { "selection": "decision", "compaction": "decision", "minScore": 0.6, "retrieve": true },
  "scheduler": { "order": "decision" }
}
```

The decision service scores supplied eligible IDs; deterministic code retains authority over scheduling, constraints and execution. Invalid scores or decision-call caps use an explicit deterministic fallback. No classifier training is needed. Compaction currently means non-destructive, source-linked masking of old tool observations, not LLM summary generation or Pi's persisted session compaction. Recent tool groups, errors, instructions and original messages are retained.

`maxCalls`, when set, gates Chungus dispatches; optional `maxTokens` and `maxCostUsd` stop on settled provider usage and reject unknown usage. A single already-dispatched request can exceed these thresholds; they are not guaranteed hard spending caps. `usage.json` and events retain billed/estimated costs and unknowns separately.

## Run the paper scaffold

`gvs5h-v2` uses the reference prompts and tool-free role sequence. A task file can be plain text or JSON with `questionContent`, optional `starterCode`, and optional `publicSamples`. Live public stdin samples require an OCI sandbox configured in the policy. `single` runs the reference one-call baseline.

`task-driven-raw` applies the new scheduler to the same programming problem and frozen Python solution artifact, without repository tools. `single-budgeted` starts with the exact one-call baseline prompt, then uses the same single role for bounded missing-candidate recovery, repair or self-review. Both default to strict sample verification. For a verifier-matched reference comparison, explicitly set `publicSamplePolicy: "strict"` in the `gvs5h-v2` condition; its default retains the pinned paper behavior. These are separately named research conditions, not changes to reference GVS5H.

```text
/chungus --mode gvs5h-v2 --task-file /path/to/task.md --live
```

See the [upstream source and license](THIRD_PARTY_NOTICES.md).

## Headless runs and evaluation

After building, run `bun run chungus -- --help`. The CLI's provider/model arguments name an available Pi chat model; configuration can override it per condition or role. Live inference always requires `--live` (and repository work requires `--allow-private-repo`).

```sh
bun run chungus -- run --provider PROVIDER --model MODEL --mode pi-task-driven --repo /path/to/repo --task-file /path/to/task.txt --config /path/to/research.json --live --allow-private-repo
bun run chungus -- benchmark --provider PROVIDER --model MODEL --manifest /path/to/manifest.json --output /path/to/runs --live
```

The benchmark runner freezes task/config bytes, model/runner identity, repository commits and grading identity, pairs independent attempts across conditions, persists frozen candidates and resumes without re-dispatching claimed attempts. The CLI's built-in `candidate-sha256-v1` grader is for exact expected-artifact fixtures; real external coding benchmarks must supply an independent grader through `runBenchmark`. Hidden labels are never passed to agent calls. A manifest has `schemaVersion: 1`, `repetitions`, `graderId`, `tasks` (`id`, `taskFile`, `expectedCandidateSha256`; also `repo` and `baseCommit` for repository tasks) and `conditions` (`id`, `mode`, `configFile`). Use actual SHA-256 hashes and paths relative to the manifest; keep raw and repository tasks separate.

Run `bun run test` for offline fixtures (core and research tests) and `bun run typecheck && bun run build` with the pinned dependencies installed. The Harbor runner's Python tests use Harbor 0.27.0's interpreter: `cd research/round2/benchmark && <harbor python> -B -m unittest discover -p 'test_*.py'`. Tests never make live model requests. The real Pi faux integration test explicitly skips only when the required packages are absent.
