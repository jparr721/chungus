# Using Chungus

- [Load the plugin](#load-the-plugin)
- [Run or resume SWE-rebench](#swe-rebench-july-2026)
- [Run the LiveCodeBench diagnostic](#livecodebench-in-pi)
- [Fix a bug in your own repository](#run-a-repository-task)
- [How Chungus changes your folder](#how-chungus-changes-your-folder)
- [Configure an experiment](#configure-an-experiment)
- [Run the paper's LiveCodeBench setup](#run-the-papers-livecodebench-setup)
- [Use the command line and run checks](#headless-runs-and-evaluation)

## Load the plugin

Use Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

To make Chungus available in later Pi sessions, run `pi install "$PWD"` from the built checkout.

## SWE-rebench July 2026

Run the full benchmark from interactive Pi with the model and thinking level to
test selected, after logging in (`/login`) to its provider and to the provider of
any decision model the setups use:

```text
/chungus benchmark swe-rebench full [--settings FILE] [--parallel N] [--version LABEL]
```

What runs comes from a benchmark settings file: `--settings FILE`, else
`.chungus-benchmark.json` in Pi's folder if there is one, else the runner's own
defaults (standalone Pi, every Chungus mode and every research settings file, on
every cohort task, 3 attempts, 12 trials at a time). Chungus hands the file to the
Harbor runner, its only reader; the [benchmark settings](../research/round2/benchmark/README.md#benchmark-settings)
table lists every key. `--parallel N` overrides the trials at a time and
`--version LABEL` names the run, which is created in the settings' `runs` folder.
Every setup runs the model and thinking level selected in Pi.
Preparation makes no model calls; it then asks for confirmation with the exact
trial count (tasks × setups × attempts). The official no-model controls run
next, two per task (the untouched checkout and the reference fix), and only
tasks that pass them get paid trials. No trial has a turn or dollar limit, and
no time limit unless the settings turn on the tasks' own. Transient provider errors
(throttling, overload, 5xx) get the same three backed-off retries standalone Pi
makes by default. An errored trial counts as Harbor graded it and is never run
again. Pi's own logins supply the keys, and only the paid phase receives them.
Open the reported `report.html`, or `summary.json` beside it, for solve rate,
cost and tokens per setup, plus every comparison against standalone Pi.
`node research/round2/benchmark/benchmark-history.mjs RUNS_FOLDER` builds a page
of every run in a runs folder.

The runner pauses the full benchmark if Docker fails two consecutive health
checks. Each phase also verifies that Docker can allocate a bridge network for
each concurrent trial. Every control must return a valid grade before paid
trials begin. A control without a grade runs again on resume.
The launcher clears the run's Docker trial containers and networks after an
interrupted phase, and the runner clears them again when resuming.
Use `/chungus benchmark swe-rebench resume [DIR | --settings FILE] [--parallel N]`
after Docker recovers or to continue a cancelled run. Omit `DIR` to use the
latest prepared run in the settings' `runs` folder. Resume needs the model and
thinking level the run was prepared with, checks the original implementation
fingerprint and uses the run's original parallelism unless you override it. It
skips settled trials and completes any unfinished controls before starting paid
trials. `/chungus benchmark swe-rebench controls [--settings FILE]` runs only the
official no-model controls on the settings' `release`.

`/chungus benchmark swe-rebench [--settings FILE]` on its own reviews the July 2026 inventory and its official control receipts. It reads `release`, `review` (the review folder) and `cutoffs` (training cutoffs by `provider/id`) from the same benchmark settings; a model with no cutoff is reported, not refused. The published run used the `full` command and Harbor's official verifier. All 24 included tasks scored zero on the untouched checkout and one with the reference fix.

The review binds the selected model and thinking level to the model's cutoff in the settings, when there is one, requires an explicit disposition for all 111 published problems, checks dates of the original issue and solution PR, and checks pinned task, verifier, image and control receipt identities. Only reviewed ordinary non-security engineering tasks are eligible. The cost-tier plan reports the number of paired attempts and nominal settled cost against the declared approval; identical ceilings are not evidence of identical realized compute.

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

Open Pi in a folder of a Git repository that has at least one commit, select a model and thinking level, and run:

```text
/chungus Fix the failing date parser
/chungus --mode pi-task-driven --config /path/to/settings.json -- Fix the failing date parser
/chungus --task-file /path/to/task.md
```

Text after `/chungus` is the task. With flags, put the task after ` -- ` or pass `--task-file FILE`. Starting a run is the consent to run the selected model; there is no separate confirmation. `/chungus-status`, `/chungus-inspect` and `/chungus-cancel` act on the latest run started in this Pi session. For another run, give them its `RUN_ID`, plus `--output DIR` if it was written elsewhere.

Settings come from `--config FILE`, else the file `$CHUNGUS_CONFIG` names, else `.chungus.json` in Pi's folder. Relative paths in flags and in the `output` setting resolve from Pi's folder. Without a settings file, roles may edit any file and no checks run. In the example [configs/repo-v2.json](../configs/repo-v2.json), roles may write only under `src`, may neither read nor write `tests`, and there are no checks.

Each role call is a fresh Pi agent loop. Roles have no shell: they work through Chungus's file tools (`repo_list`, `repo_read`, `repo_search`, and for roles that write `repo_write`, `repo_edit`, `repo_remove` and `repo_check`, which runs a configured check).

- `pi-gvs5h`, the default, runs the GVS5H paper's loop with the paper's prompts, verbatim. `primary_plan` writes a plan and task list and `ideation` lists approaches. `primary_manage` then gives each `worker:N` its task and decides when the work is done. `cutoff_summary` summarizes a worker reply cut off at the output limit, and `finalize` runs unless the manager declared the work done. Only `worker` and `finalize` can have tools. Without `replyFile`, the manager and workers are shown the patch of every edit so far as the current solution. When there are checks, the manager gets their result after each worker that wrote, in the paper's feedback format; for a failing check that compares no output, that line is Chungus's own, as the paper has one only for samples.
- `pi-standard` runs one session of the `standard` role.
- `pi-single-budgeted` runs the `standard` role, then fresh sessions while the checks fail or nothing has changed (`standard:repair-N`), or one to review a first candidate that needed no repair (`standard:review-2`; `singleReview: false` skips it). It stops after `maxRounds` sessions in all, or after a session that changes nothing.
- `pi-task-driven` runs Chungus's own scheduler. `planner` returns tasks with dependencies, which are checked for unknown IDs and cycles. A `worker:N` session does each ready task, `manager` decides whether a blocked task is retried, and `finalizer` repairs failing checks once every task is reported done. Planner and manager can read files but not write them.

Checks run once on the folder as Chungus found it (the baseline) and again on each new candidate. When a run completes, `outcome.json` has `verification` (`pass` or `fail` by the checks, `unverified` without checks) and `status` (`not_graded`, `incomplete` or `no_candidate`): Chungus does not grade its own work. A run's `status.json` ends in `completed`, `cancelled`, `budget_exhausted`, `unsupported` (for example, a check's command could not start), `provider_error` or `infra_error`. A temporary provider error (throttling, overload, a 5xx, a dropped connection) is retried three times with backoff, as standalone Pi does by default; if it persists, the run ends `provider_error`. When a limit stops a run, it submits its last candidate, or, with rollback on, the last one that passed every check, if there is one.

Runs are written to `~/.cache/chungus/runs/RUN_ID/` (or under `output` or `--output`), which must be outside the repository. Each run folder has `status.json`, `events.jsonl`, `usage.json`, `config.resolved.json`, `replies/` (see below) and `attempts/initial/`. That holds `outcome.json`; `candidate/change.patch` (the submitted patch), `candidate/revisions/` (each candidate's patch, named by its SHA-256) and `candidate/last-public-valid.json` (the last changed candidate that passed every check); `verification/` (check receipts); and `ledger/`, `snapshots/` and `artifacts/ledger/` (the role ledger, its checkpoints, and stored content named by SHA-256).

## How Chungus changes your folder

- Chungus works directly in the repository's folder (the top of the Git worktree Pi's folder is in), starting from it as it is: uncommitted, staged and untracked changes included. It records its versions in the run folder, never in your index or `.git`.
- Roles change files only through Chungus's file tools or, without tools, through `replyFile`. Their edits stay in the folder when the run ends. Symbolic links and submodules can be read but not changed.
- Checks run in the folder the way Pi's shell runs a command: with your environment, no sandbox, and no memory or CPU limit. A check stops at its own `timeoutMs`, at the run's `timeoutMs`, and, when a role runs it with `repo_check`, at `repo.roleTimeoutMs`; with none of these set it runs until it finishes. Files a check writes stay in the folder.
- Versions, rollback and `change.patch` cover only the files roles wrote or removed, ignored files included. A check's reports and caches are never in them. A check that rewrites a file a role edited (a formatter, say) does change that file's next version.
- Rollback (pi-single-budgeted and pi-task-driven, `research.rollback`) puts back only files roles edited: each as it was in the version rolled back to, or, if a role first edited it later, as it was just before that first edit. So it never deletes a file you had, and it keeps what a check wrote before a role first edited that file.
- `change.patch` is measured from the folder as Chungus found it, so it applies to the folder you started from. If a check changed a file before a role edited it, that change is in the file's patch too. A file your ignore rules covered when Chungus started is the exception: its patch starts from the file as it was just before a role first edited it.
- `change.patch` can differ from what the folder holds: it is an earlier candidate after a limit stops a run with rollback on, or after a reply that breaks its role's reply format; and it is the last candidate as the roles left it, before its checks ran, so a check that rewrites a file on that candidate leaves the folder ahead of the patch.
- Each model response that has text is saved verbatim, settled or not, as `replies/<sequence>-<role>.txt` in the run folder, so a role session that uses tools saves several. The role name is made file-safe (`worker:1` becomes `worker%3A1`).

## Configure an experiment

[configs/research.json](../configs/research.json) is a `pi-task-driven` example with the selected model, deterministic research policies and no extra model calls. Add your repository's paths and checks; it has none.

```text
/chungus --mode pi-task-driven --config /path/to/research.json -- Fix the task
```

Chungus refuses an unknown setting or a bad value. Before any model call, it also refuses a setting or role the mode does not read, naming both: `Setting maxRounds is not used by mode pi-standard`. The Modes column says which modes read each setting.

| Setting | Modes | Values |
|---|---|---|
| `repo.allowedPaths`, `repo.protectedPaths` | all | Paths roles may write (default `["*"]`, anywhere), and paths roles may neither read nor write (default none) |
| `repo.instructions` | all | Files whose text is added to every role's system prompt |
| `repo.checks[]` | all | `{ "id", "argv", "timeoutMs" }`: a command run in the folder, without a shell, that passes on exit 0. With `stdout` it is an output check: `stdin` (default empty) is its input, and it passes when its trimmed stdout equals `stdout`, trimmed, and it exits 0, or whatever its exit code with `ignoreExitCode: true` (the paper's sample rule) |
| `models.default`, `models.roles.<role>` | all | `{ "provider", "id", "thinkingLevel" }` from Pi's catalog. A role instance (`worker:2`) uses its own entry, then its role's, then `models.default`, then Pi's selection |
| `roles.<role>` | all | `tools: false` runs the role without file tools; `temperature` is 0 to 2, or `null` for none; `systemPrompt` replaces the mode's. `tools` is set per role; an instance (`worker:2`) may set the other two, on top of its role's |
| `replyFile` | all | The checkout-relative file a writing role without tools writes the code from its reply to. pi-gvs5h and pi-task-driven also show it to their roles as the current solution |
| `maxRounds` | pi-single-budgeted, pi-gvs5h, pi-task-driven | pi-single-budgeted: sessions in all, the first included (default 10). pi-gvs5h: worker rounds (default 10, the paper's). pi-task-driven: worker and finalizer sessions (default: no cap) |
| `singleReview` | pi-single-budgeted | Default `true`: one review session when the first needed no repair; `false` for repair only |
| `research.rollback` | pi-single-budgeted, pi-task-driven | Default `true`: when the checks fail at the end, or a limit stops the run, submit the last candidate that passed every check |
| `research.scheduler.order` | pi-task-driven | `ordered`, `unblock`, `decision` (rank ready tasks only) |
| `research.scheduler.manager`, `managerRetries`, `finalizer` | pi-task-driven | `blocked` or `never`; manager retries per blocked task (0 to 5, default 1); finalizer on or off (default on) |
| `research.scheduler.entryRouting`, `earlyStop`, `effort`, `effortLevels` | pi-task-driven | Opt-in model-guided routing, incomplete early stop and supported effort selection; fixed effort by default. They act only with a `native-classifier` or `chat-json` decision model |
| `research.context.selection` | pi-task-driven | `full`, `heuristic`, `decision`; `maxChars` bounds the handoff in characters, not provider tokens |
| `research.context.compaction` | pi-task-driven | `off`, `mask`, `decision`; `observationChars`, `recentObservations`, `minScore` control selective observation masking |
| `research.context.retrieve`, `retrievalLimit` | pi-task-driven | Optional bounded lexical/exact-ID recall from immutable sources, including a paginated read-only `context_retrieve` tool |
| `research.decision` | pi-task-driven | `disabled`, `heuristic`, `native-classifier`, `chat-json`; a `model` for the last two, `maxCalls`, `threshold`, and optional `headers`, `overflowRetryHeaders` and `price` |
| `research.roleGuidance` | pi-task-driven | Additional planner/worker/manager/finalizer prompt text, e.g. concise handoff generation |
| `maxCalls`, `maxTokens`, `maxCostUsd` | all | Optional limits; unset means none |
| `timeoutMs`, `repo.roleTimeoutMs`, `repo.checks[].timeoutMs` | all | Optional deadlines for a run, a role session and a check. Unset means none |
| `repo.maxToolCallsPerRole`, `repo.maxToolCallsPerSlot` | all | Optional tool-call budgets for one role session and for all of a run's roles together. Unset means none |
| `output` | all | Where runs are written. The default, `"runs"`, means `~/.cache/chungus/runs` |

The roles each mode reads, for `models.roles` and `roles`:
- `pi-standard`: `standard`.
- `pi-single-budgeted`: `standard`, and its instances `standard:repair-N` and `standard:review-N`.
- `pi-gvs5h`: `primary_plan`, `ideation`, `primary_manage`, `worker` (and `worker:N`), `finalize` and `cutoff_summary`. Only `worker` and `finalize` read `tools`.
- `pi-task-driven`: `planner`, `worker` (and `worker:N`), `manager` and `finalizer`, plus `standard` only with `research.scheduler.entryRouting: true`.

`replyFile` goes with `tools: false` on the writing roles: `standard`, pi-gvs5h's `worker` and `finalize`, and pi-task-driven's `worker`, `finalizer` and routed `standard`. Before any model call, Chungus refuses either one without the other, a `replyFile` the repository paths do not let roles write, and a `worker` whose `tools` differ from its mode's `finalize` or `finalizer`.

pi-gvs5h sends the paper's temperatures (0.3 for `primary_plan`, 0.4 for `ideation`, 0.2 for the other roles), except to a model Pi marks as a reasoning model; the run's events then record `temperatureLeftOut`. The other modes send no temperature by default. A `roles.<role>.temperature` setting is always sent, and `null` sends none. Providers enforce their own range, and Pi itself leaves temperature out in some cases, such as Anthropic with thinking on.

The `research` settings apply to pi-task-driven, except `research.rollback`, which pi-single-budgeted also reads. With `research.context`, each role prompt includes the earlier notes and task results that `selection` picks, and `retrieve` adds matching archived ones. Old tool results in a role's session are masked (`compaction`), and `retrieve` also gives roles with tools a `context_retrieve` tool to read them back. The routed `standard` role gets none of this. The code is in `src/pi/task-driven.ts`, `src/context.ts` and `src/decision.ts`. For model-guided context selection, for example, set these fields within the research config (replace the provider and ID with an available Pi **classifier** model):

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

`maxCalls`, when set, caps model requests, retries and decision-model requests included. `maxTokens` and `maxCostUsd` stop on settled provider usage, and stop once usage is unknown. A request already sent can pass these thresholds; they are not guaranteed hard spending caps. `usage.json` and the events keep billed and estimated costs and unknowns apart.

## Run the paper's LiveCodeBench setup

It has no mode of its own. The GVS5H paper's LiveCodeBench setup is `pi-gvs5h` with [configs/paper-lcb-gvs5h.json](../configs/paper-lcb-gvs5h.json), and its one-call baseline is `pi-standard` with [configs/paper-lcb-single.json](../configs/paper-lcb-single.json). Both write the program to `solution.py`. The paper's prompts, temperatures and limits are in `src/gvs5h/protocol.json`.

1. Make a Git repository for the problem, with at least one commit. Put the problem text in a file there, worded as the paper words it: `user.codeQuestion`, then `user.codeStdin` or `user.codeStarter` with its `{format}` filled from `prompts.formatStdin` or `prompts.formatStarter`, all from `protocol.json`.
2. Write the folder's `.chungus.json`: the settings file's contents, plus one output check per public stdin sample. `"timeoutMs": 10000` and `"ignoreExitCode": true` are the paper's sample rule.

   ```json
   {
     "replyFile": "solution.py",
     "roles": { "worker": { "tools": false }, "finalize": { "tools": false } },
     "repo": {
       "checks": [
         { "id": "sample-1", "argv": ["python3", "solution.py"], "stdin": "3\n1 2 3\n", "stdout": "6\n", "ignoreExitCode": true, "timeoutMs": 10000 }
       ]
     }
   }
   ```

3. Open Pi in that folder and run `/chungus --task-file task.md` (pi-gvs5h is the default), or `/chungus --mode pi-standard --task-file task.md` with the baseline's settings.

No role has tools in this setup. The code in a worker's or finalizer's reply (the paper's CODE rule) is written to `solution.py`, and the manager and workers are shown that file as the current solution. pi-gvs5h starts only in this setup or the repository one (tools and no `replyFile`). The checks run on each new program, and after a worker writes the manager gets their result in the paper's feedback format. A problem without stdin samples has no checks, so that step never runs. If `python3` cannot start, the run ends `unsupported`. The baseline's settings set no temperature; add `roles.standard.temperature: 0.2` for the paper's.

See the [upstream source and license](../THIRD_PARTY_NOTICES.md).

## Headless runs and evaluation

After building, run `bun run chungus -- --help`. The CLI's provider/model arguments name an available Pi chat model; configuration can override it per condition or role. Live inference always requires `--live` (and repository work requires `--allow-private-repo`).

```sh
bun run chungus -- run --provider PROVIDER --model MODEL --mode pi-task-driven --repo /path/to/repo --task-file /path/to/task.txt --config /path/to/research.json --live --allow-private-repo
bun run chungus -- benchmark --provider PROVIDER --model MODEL --manifest /path/to/manifest.json --output /path/to/runs --live
```

The benchmark runner freezes task/config bytes, model/runner identity, repository commits and grading identity, pairs independent attempts across conditions, persists frozen candidates and resumes without re-dispatching claimed attempts. The CLI's built-in `candidate-sha256-v1` grader is for exact expected-artifact fixtures; real external coding benchmarks must supply an independent grader through `runBenchmark`. Hidden labels are never passed to agent calls. A manifest has `schemaVersion: 1`, `repetitions`, `graderId`, `tasks` (`id`, `taskFile`, `expectedCandidateSha256`; also `repo` and `baseCommit` for repository tasks) and `conditions` (`id`, `mode`, `configFile`). Use actual SHA-256 hashes and paths relative to the manifest; keep raw and repository tasks separate.

Run `bun run test` for offline fixtures (core and research tests) and `bun run typecheck && bun run build` with the pinned dependencies installed. The Harbor runner's Python tests use Harbor 0.27.0's interpreter: `cd research/round2/benchmark && <harbor python> -B -m unittest discover -p 'test_*.py'`. Tests never make live model requests. The real Pi faux integration test explicitly skips only when the required packages are absent.
