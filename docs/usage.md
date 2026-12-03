# Using Chungus

- [Load the plugin](#load-the-plugin)
- [Run a benchmark (SWE-rebench or LiveCodeBench)](#benchmarks)
- [Fix a bug in your own repository](#run-a-repository-task)
- [How Chungus changes your folder](#how-chungus-changes-your-folder)
- [Configure an experiment](#configure-an-experiment)
- [Run the LiveCodeBench setup](#run-the-livecodebench-setup)
- [Use the command line and run the tests](#command-line-and-tests)

## Load the plugin

Use Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

To make Chungus available in later Pi sessions, run `pi install "$PWD"` from the built checkout.

## Benchmarks

Run a benchmark from interactive Pi with the model and thinking level to test selected, after logging in (`/login`) to its provider and to the provider of any decision model the setups use. Standalone Pi and every Chungus setup run that model and thinking level. Harbor runs the trials in Docker: Pi needs Harbor on its `PATH` and access to Docker. SWE-rebench also needs its downloaded release in the settings' `release` folder and Harbor 0.27.0, the version its release inventory was taken with.

```text
/chungus benchmark full [--settings FILE] [--parallel N] [--version LABEL]
/chungus benchmark controls [--settings FILE] [--parallel N] [--version LABEL]
/chungus benchmark resume [DIR | --settings FILE] [--parallel N]
/chungus benchmark review [DIR] [--settings FILE]
```

The benchmark settings file chooses the benchmark and what runs: `--settings FILE` (a relative path is resolved from Pi's folder), else `.chungus-benchmark.json` in Pi's folder if there is one, else the runner's defaults, SWE-rebench ([harbor-benchmark.json](../research/round2/benchmark/harbor-benchmark.json)): `chungus-gorilla` on every cohort bug, one attempt each. `--settings research/round2/benchmark/livecodebench.json` is LiveCodeBench's LCB-100, the paper's 100 problems, with standalone Pi and Chungus-worded versions of the paper's two arms: `pi-standard` with [configs/lcb-single.json](../configs/lcb-single.json) and `chungus-gorilla` with [configs/lcb-chungus-gorilla.json](../configs/lcb-chungus-gorilla.json). `livecodebench-smoke.json` beside it runs the same setups on five problems that have reference programs. Chungus hands the file to the Harbor runner, its only reader; the [benchmark settings](../research/round2/benchmark/README.md#benchmark-settings) table lists every key.

- `full` prepares every task and setup (no model calls), then asks for confirmation with the exact trial count (tasks × setups × attempts). The official no-model controls run next: each task as given must score 0, and its reference solution, when it has one, must score 1. Only tasks that pass get paid trials. `--parallel N` overrides the trials at a time, and `--version LABEL` names the run, which is created in the settings' `runs` folder.
- `controls` prepares a run the same way and runs only its no-model controls, with no keys. `resume` continues it with the paid trials.
- `resume` continues the run in `DIR`, or else the latest prepared run in the settings' `runs` folder. It needs the model and thinking level the run was prepared with and the same built Chungus and runner, and it uses the run's parallelism unless `--parallel` overrides it. It first finishes any control without a valid grade. It reruns trials cancelled by stopping the benchmark, interrupted trials and provider-failed ones, the provider-failed ones first, runs the trials not yet started, and keeps every other finished trial.
- `review` reads only data and makes no model calls. It checks the release against its inventory and cohort, as preparation does, and counts the cohort tasks published after the selected model's training cutoff in the settings' `cutoffs`; a model without one is noted, not refused. It also counts tasks without a known publication date. With `DIR`, it reports how many of that run's tasks passed their controls, and notes when the run was prepared with another model or Chungus has changed since.

Pi's own logins supply the keys, and only the paid phase receives them. The benchmark adds no turn or dollar limit, and lifts the tasks' declared time limits unless the settings set `taskTimeLimits`. After a provider failure, live starts no new trials, lets the running ones finish, writes the report and asks you to resume. Pi checks Docker during the controls and the paid trials, and stops the phase after two failed checks in a row; resume after Docker recovers. Before the controls and before the paid trials, the runner checks that Docker can create a network for each trial running at once and removes the run's leftover trial containers and networks; Pi removes them again after an interrupted phase. `/chungus-status` shows the latest benchmark's stage and folder, and `/chungus-cancel` stops a running one.

Each finished trial has one of four outcomes (`outcomes.py`):

- solved: Harbor's verifier gave reward 1.
- provider failure: the model provider kept failing until the agent's retries ran out. Chungus records this as its run state `provider_error`; standalone Pi writes it to its JSON event stream (`pi.txt`). Resume runs these again.
- model failure: the agent ended normally and Harbor graded the result 0. For Chungus this is the run state `completed` or `budget_exhausted`, whatever error Harbor recorded; for standalone Pi, Harbor recorded no error and Pi's last reply ended normally.
- harness failure: everything else, so that every trial counts. Harbor gave no grade; Chungus ended `infra_error`, `unsupported` or `cancelled`, or left no state; or, for standalone Pi, Harbor recorded an error, or Pi's last reply ended in an error (a 401, a 400, a context overflow, retries that stopped early) or was aborted, or Pi recorded no reply.

Every trial counts in the solve rate: solved trials out of every finished trial. Open the reported `report.html`, or `summary.json` and `trials.json` beside it, for each setup's solve rate, outcomes, cost and tokens, and every comparison against standalone Pi on the same task and attempt. The runner rewrites them after every settled trial. Each Chungus trial keeps its saved role replies in the trial's agent logs (`chungus-replies/`). `node research/round2/benchmark/benchmark-history.mjs RUNS_FOLDER` builds a page of every run in a runs folder.

### LiveCodeBench

Each problem is a Harbor task. The folder the agents work in holds the problem as `task.md`, an empty `solution.py`, the problem's `.chungus.json` and one Git commit. Every agent gets the paper's problem prompt word for word, and the answer is `solution.py`. Chungus writes the last fenced code block of each writing role's reply there (`replyFile`). For standalone Pi, the benchmark writes the last fenced code block of Pi's final reply there after Pi finishes, replacing whatever Pi's tools wrote; a final reply without one leaves `solution.py` empty.

The problem's `.chungus.json` has one output check per stdin public sample, and Chungus runs with the setup's settings plus this file. Chungus's sample checks run in the task container, the project folder, as on your own machine; a LiveCodeBench task needs no Docker inside it. A separate verifier image grades `solution.py` on every official test, with the official evaluator and the paper's corrected grader. LCB-100 has no reference programs, so its tasks run only the untouched-task control, and the report lists the tasks eligible without a reference control.

LiveCodeBench cannot run yet. `full`, `controls` and `review` refuse a LiveCodeBench settings file whose images are not pinned by digest, or whose evaluator has no pinned files or no `timeoutSec`. Pinning them is two of the owner's approval steps (steps 1 and 3 of the benchmark plan in the source repository, [docs/plans/2026-12-02-benchmarks-on-harbor.md](plans/2026-12-02-benchmarks-on-harbor.md#steps-that-cost-money-or-need-docker-each-needs-the-owners-approval)):

1. Pin `images.task` and `images.verifier` in `livecodebench.json` by digest (`NAME@sha256:DIGEST`).
2. Pin the evaluator in `reference/manifest.json` under `liveCodeBench.evaluator`: its files with their SHA-256, the verifier's pip requirements with their hashes, and `timeoutSec`.

The first `full` or `controls` downloads the two pinned dataset shards (about 692 MB) before it checks these pins. Until then, `review` stops with "Download the dataset first: run prepare"; `full` and `controls` are what run prepare.

## Run a repository task

Open Pi in a folder of a Git repository that has at least one commit, select a model and thinking level, and run:

```text
/chungus Fix the failing date parser
/chungus --mode pi-task-driven --config /path/to/settings.json -- Fix the failing date parser
/chungus --task-file /path/to/task.md
```

Text after `/chungus` is the task. With flags, put the task after ` -- ` or pass `--task-file FILE`. Starting a run is the consent to run the selected model; there is no separate confirmation. `/chungus-status`, `/chungus-inspect` and `/chungus-cancel` act on the latest run started in this Pi session. For another run, give them its `RUN_ID`, plus `--output DIR` if it was written elsewhere.

Settings come from `--config FILE`, else the file `$CHUNGUS_CONFIG` names, else `.chungus.json` in Pi's folder. Relative paths in flags and in the `output` setting resolve from Pi's folder. Without a settings file, roles may edit any file and no checks run. In the example [configs/repo-v2.json](../configs/repo-v2.json), roles may write only under `src`, may neither read nor write `tests`, and there are no checks.

Each role call is a fresh Pi agent loop. Roles work through Chungus's file tools: `repo_list`, `repo_read` and `repo_search`, and for roles that write `repo_write`, `repo_edit`, `repo_remove` and `repo_check`, which runs a configured check. `repo_read` is standalone Pi's own `read`: a 1-indexed line `offset` and a line `limit`, at most 2000 lines or 50 KB a call, reading only text files the settings permit. When the settings restrict no path (`repo.allowedPaths` is `["*"]` and `repo.protectedPaths` is empty, the default), roles that write also get standalone Pi's own `bash`, run in the project folder with the `shellCommandPrefix` and `shellPath` settings of the Pi session `/chungus` was typed in (for `chungus run`, your global Pi settings, as for the thinking level), to run commands such as the project's tests. A shell can read and change any file, so when either setting restricts a path, writers keep only the file tools, which enforce them. No variable whose name contains KEY, SECRET or TOKEN, in any case, reaches the shell, as with Codex CLI's opt-in secret-name exclusion; the filter goes by name only, so a command can still read a key from a file, or from the environment of the process running Chungus (on Linux, `/proc/PID/environ`). Like Pi's, the shell sets no time limit on a command. Pi extensions' `tool_call` handlers, such as a permission gate, do not see the roles' tool calls, bash included. `repo_search` reads regular expressions in RE2 syntax, close to ripgrep's (no backreferences or lookaround; a Unicode escape is `\x{e9}`), and matches them in linear time, so no pattern can hang a run.

- `chungus-gorilla`, the default, runs the GVS5H paper's loop in Chungus's own wording. The paper's role prompts were written for one Python program; Chungus's swap only the domain words and the output rule, as upstream does to move the loop to another domain, and every difference is listed in `tests/paper-wording.ts`. A writer with file tools is told to make its changes with them and replies without code; a writer without tools returns the whole solution file in its reply's CODE section. `primary_plan` writes a plan and task list and `ideation` lists approaches. `primary_manage` then gives each `worker:N` its task and decides when the work is done. `cutoff_summary` summarizes a worker reply cut off at the output limit, and `finalize` runs unless the manager declared the work done. Only `worker` and `finalize` can have tools. Without `replyFile`, the manager and workers are shown the patch of every edit so far as the current solution. When there are checks, the manager gets their result after each worker that wrote or ran a command, in the paper's feedback format, naming checks rather than sample tests; a failing check that compares no output shows its id and the end of its output.
- `pi-standard` runs one session of the `standard` role.
- `pi-single-budgeted` runs the `standard` role, then fresh sessions while the checks fail or nothing has changed (`standard:repair-N`), or one to review a first candidate that needed no repair (`standard:review-2`; `singleReview: false` skips it). It stops after `maxRounds` sessions in all, or after a session that changes nothing.
- `pi-task-driven` runs Chungus's own scheduler. `planner` returns tasks with dependencies, which are checked for unknown IDs and cycles. A `worker:N` session does each ready task, `manager` decides whether a blocked task is retried, and `finalizer` repairs failing checks once every task is reported done. Planner and manager can read files but not write them.

Checks run once on the folder as Chungus found it (the baseline), again on each new candidate, and again after a role's shell command, which can change what they see without changing the candidate. When a run completes, `outcome.json` has `verification` (`pass` or `fail` by the checks, `unverified` without checks) and `status` (`not_graded`, `incomplete` or `no_candidate`): Chungus does not grade its own work. A run's `status.json` ends in `completed`, `cancelled`, `budget_exhausted`, `unsupported` (for example, a check's command could not start), `provider_error` or `infra_error`. A temporary provider error (throttling, overload, a 5xx, a dropped connection) is retried three times with backoff, as standalone Pi does by default; if it persists, the run ends `provider_error`. When a limit stops a run, it submits its last candidate, or, with rollback on, the last one that passed every check, if there is one.

Runs are written to `~/.cache/chungus/runs/RUN_ID/` (or under `output` or `--output`), which must be outside the repository. Each run folder has `status.json`, `events.jsonl`, `usage.json`, `config.resolved.json`, `replies/` (see below) and `attempts/initial/`. That holds `outcome.json`; `candidate/change.patch` (the submitted patch), `candidate/revisions/` (each candidate's patch, named by its SHA-256) and `candidate/last-public-valid.json` (the last changed candidate that passed every check); `verification/` (check receipts); and `ledger/`, `snapshots/` and `artifacts/ledger/` (the role ledger, its checkpoints, and stored content named by SHA-256).

## How Chungus changes your folder

- Chungus works directly in the repository's folder (the top of the Git worktree Pi's folder is in), starting from it as it is: uncommitted, staged and untracked changes included. It records its versions in the run folder, never in your index or `.git`; a role's shell command, like standalone Pi's, can run any command, `git` included.
- The patch holds only what roles change through Chungus's file tools or, without tools, through `replyFile`. As with Claude Code's checkpoints, a file only a shell command changed (build output, caches, or a file it edits) stays in the folder but is never part of the patch or a version, nor rolled back; once a file tool has changed a file, later shell changes to it are part of it. Checks judge the folder, so a verdict, and the last candidate that passed every check, can depend on a change the patch does not carry. Edits stay in the folder when the run ends. Symbolic links and submodules can be read but not changed.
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
| `repo.allowedPaths`, `repo.protectedPaths` | all | Paths roles may write (default `["*"]`, anywhere), and paths roles may neither read nor write (default none). With either one restricting a path, writing roles get no shell |
| `repo.instructions` | all | Files whose text is added to every role's system prompt |
| `repo.checks[]` | all | `{ "id", "argv", "timeoutMs" }`: a command run in the folder, without a shell, that passes on exit 0. With `stdout` it is an output check: `stdin` (default empty) is its input, and it passes when its trimmed stdout equals `stdout`, trimmed, and it exits 0, or whatever its exit code with `ignoreExitCode: true` (the paper's sample rule) |
| `models.default`, `models.roles.<role>` | all | `{ "provider", "id", "thinkingLevel" }` from Pi's catalog. A role instance (`worker:2`) uses its own entry, then its role's, then `models.default`, then Pi's selection |
| `roles.<role>` | all | `tools: false` runs the role without file tools; `temperature` is 0 to 2, or `null` for none; `systemPrompt` replaces the mode's. `tools` is set per role; an instance (`worker:2`) may set the other two, on top of its role's |
| `replyFile` | all | The checkout-relative file a writing role without tools writes the code from its reply to. chungus-gorilla and pi-task-driven also show it to their roles as the current solution |
| `maxRounds` | pi-single-budgeted, chungus-gorilla, pi-task-driven | pi-single-budgeted: sessions in all, the first included (default 10). chungus-gorilla: worker rounds (default 10, the paper's). pi-task-driven: worker and finalizer sessions (default: no cap) |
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
| `repo.maxToolCallsPerRole`, `repo.maxToolCalls` | all | Optional tool-call budgets for one role session and for the whole run, all roles together. Unset means none |
| `output` | all | Where runs are written. The default, `"runs"`, means `~/.cache/chungus/runs` |

The roles each mode reads, for `models.roles` and `roles`:
- `pi-standard`: `standard`.
- `pi-single-budgeted`: `standard`, and its instances `standard:repair-N` and `standard:review-N`.
- `chungus-gorilla`: `primary_plan`, `ideation`, `primary_manage`, `worker` (and `worker:N`), `finalize` and `cutoff_summary`. Only `worker` and `finalize` read `tools`.
- `pi-task-driven`: `planner`, `worker` (and `worker:N`), `manager` and `finalizer`, plus `standard` only with `research.scheduler.entryRouting: true`.

`replyFile` goes with `tools: false` on the writing roles: `standard`, chungus-gorilla's `worker` and `finalize`, and pi-task-driven's `worker`, `finalizer` and routed `standard`. Before any model call, Chungus refuses either one without the other, a `replyFile` the repository paths do not let roles write, and a `worker` whose `tools` differ from its mode's `finalize` or `finalizer`. In pi-task-driven, `worker` and `finalizer` without tools also need `roles.worker.systemPrompt` and `roles.finalizer.systemPrompt` (on the role, not an instance), since the mode's default prompt asks for JSON without a code fence.

chungus-gorilla sends the paper's temperatures (0.3 for `primary_plan`, 0.4 for `ideation`, 0.2 for the other roles), except to a model Pi marks as a reasoning model; the run's events then record `temperatureLeftOut`. The other modes send no temperature by default. A `roles.<role>.temperature` setting is always sent, and `null` sends none. Providers enforce their own range, and Pi itself leaves temperature out in some cases, such as Anthropic with thinking on.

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

## Run the LiveCodeBench setup

It has no mode of its own. The paper's LiveCodeBench setup is `chungus-gorilla` with [configs/lcb-chungus-gorilla.json](../configs/lcb-chungus-gorilla.json), and its one-call baseline is `pi-standard` with [configs/lcb-single.json](../configs/lcb-single.json), whose prompt is chungus-gorilla's solver prompt. Both write the program to `solution.py`. Both use Chungus's wording, so they are not a reproduction of the paper's prompts. The prompts, temperatures and limits are in `src/gorilla/protocol.json`.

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

3. Open Pi in that folder and run `/chungus --task-file task.md` (chungus-gorilla is the default), or `/chungus --mode pi-standard --task-file task.md` with the baseline's settings.

No role has tools in this setup. The CODE section of a worker's or finalizer's reply is written to `solution.py`, and the manager and workers are shown that file as the current solution. chungus-gorilla starts only in this setup or the repository one (tools and no `replyFile`). The checks run on each new program, and after a worker writes the manager gets their result in the paper's feedback format. A problem without stdin samples has no checks, so that step never runs. If `python3` cannot start, the run ends `unsupported`. The baseline's settings set no temperature; add `roles.standard.temperature: 0.2` for the paper's.

See the [upstream source and license](../THIRD_PARTY_NOTICES.md).

## Command line and tests

After building, `bun run chungus -- --help` shows the command line. `run` starts the same run as `/chungus` in `--repo DIR` (default: the current folder), prints its outcome as JSON, and exits 0 when the run completed and 2 when it ended any other way. `--provider` and `--model` name a chat model in Pi's catalog; the settings' `models.default` and `models.roles` override it.

```sh
bun run chungus -- run --provider PROVIDER --model MODEL --mode pi-task-driven --repo /path/to/repo --task-file /path/to/task.txt --config /path/to/research.json
```

Run `bun run test` for offline fixtures (core and research tests) and `bun run typecheck && bun run build` with the pinned dependencies installed. The benchmark runner's Python tests need the build first, because one reads `dist/src/gorilla/protocol.json`, and Harbor's Python, here in Harbor's uv tool environment:

```sh
bun run build
cd research/round2/benchmark && ~/.local/share/uv/tools/harbor/bin/python -B -m unittest discover -p 'test_*.py'
```

Tests never make live model requests. The real Pi faux integration test explicitly skips only when the required packages are absent.
