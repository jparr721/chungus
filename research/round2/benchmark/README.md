# Live benchmark preparation

This directory adapts the existing Chungus benchmark runner; it does not
change implementation code or make model requests on its own.

**Current state (December 2, 2026):** This page was first written before any live
run, when provider requests, Docker and the official graders were untested here.
That is out of date for SWE-rebench. The Harbor runner described under
[Full Harbor benchmark](#full-harbor-benchmark) has made paid runs in Docker,
graded by each task's official verifier through Harbor. Its controls scored the
untouched checkout 0 and the reference fix 1 on all 24 cohort tasks. This update
does not re-check the `run.ts` driver or the LiveCodeBench (`lcb-oci.ts`) and
SWE-bench Verified (`swe-grader.ts`) grader modules described in sections 1–4.

## 1. Freeze the datasets

- **Raw coding:** use [LiveCodeBench release v6](https://github.com/LiveCodeBench/LiveCodeBench)
  and the 100 most recent hard tasks used by the [GVS5H paper](https://arxiv.org/html/2608.26480v2)
  as a comparability set, plus a separate unseen-by-this-study set where available.
  Retain the pinned dataset revision, reviewed task IDs, and the paper's
  evaluator corrections; do not infer exact paper parity from a similar score.
- **Repository coding:** select 50 ordinary non-security software maintenance
  tasks from [SWE-bench Verified](https://www.swebench.com/SWE-bench/faq/).
  Freeze the task IDs, clean base commit per case, official grader revision,
  and the repository paths/checks. Group tasks by a common reviewed tool and
  check policy; the current benchmark runner uses one config per condition,
  not per task. Record exclusions before model runs.

Export an explicitly reviewed local JSON array from the pinned dataset.
Only ordinary benign tasks should be included. Do not copy private tests,
solutions or evaluator data into public task files or this repository. The
adapter accepts local JSON (not executable/pickle datasets). Handle upstream
dataset loading and official evaluation in a separately prepared trusted
environment; the LiveCodeBench loader uses code-enabled and serialized
dataset handling, so pin and verify its source before loading anything.

## 2. Prepare a manifest

Create a local specification:

```json
{
  "kind": "lcb",
  "dataset": "livecodebench/code_generation_lite:release_v6",
  "datasetRevision": "<exact pinned dataset revision>",
  "graderId": "<exact pinned independent grader identity>",
  "recordsFile": "reviewed-records.json",
  "selectedIds": ["<reviewed question ID>"],
  "configFile": "capability-control.json",
  "repetitions": 5
}
```

LCB uses `question_id`, `question_content`, `starter_code`,
`public_test_cases`. SWE uses `instance_id`, `problem_statement`,
`base_commit`; set `kind: "swe"` and supply `repoLocations` mapping
each reviewed ID to its exact clean local checkout. Include a reviewed
repository policy in the SWE config. The tool strips all unrelated fields,
including gold patches and hidden tests. Public functional samples are
retained, but Chungus's current public verifier executes stdin samples only.

Use an explicit `maxCostUsd` (and optionally `maxCalls`) and a preloaded pinned sandbox
image in the control config. A `maxTokens` ceiling is optional; it counts
cached input, which multi-call arms re-send, so it binds on them first. Same-model baselines must
not use per-role model overrides. Prepare the manifest:

```sh
node --experimental-strip-types research/round2/benchmark/prepare.ts +  /path/to/spec.json /path/to/new-prepared-directory
```

The four conditions use the same model, explicit budgets, strict public
sample semantics and no context/decision optimization. This measures a
verifier-matched GVS5H control; a separate paper-parity condition must
preserve the reference verifier and the paper's other serving settings.
The current provider budget gate uses settled usage, not guaranteed hard
per-request/token caps. Check receipts and cap overshoots before describing
a run as equal-budget.

## 3. Attach the independent grader

The existing built-in CLI compares exact candidate hashes, which is not a
valid general coding benchmark. The research driver instead calls a trusted
local grader module implementing:

```ts
export const graderId = "<same pinned identity as manifest>";
export async function grade(request, signal) {
  // request: kind, dataset, datasetRevision, vendorId, frozen candidate
  // Evaluate through the independently prepared isolated official grader.
  // Return "pass" or "fail"; throw for infrastructure or missing truth.
}
```

For LCB, use the pinned corrected evaluator's hidden test outcomes for the
specific question ID. The upstream evaluator accepts question IDs and a
list of submitted code; its standard custom-evaluator command expects the
complete selected benchmark, so a one-candidate grading module must either
select that exact instance through the evaluator API or consume the official
grader's per-instance results. For SWE, use its official isolated evaluator
and match the `instance_id` to the frozen patch. Neither evaluator module
has been live-smoke-tested here. Do not substitute model judgment, expected
artifact hashes, or public-test success for independent grading.

The LCB adapter `lcb-oci.ts` and `lcb_grade.py` implement the single-case
official-evaluator protocol. Prepare a pinned image containing the corrected
official evaluator and `/grader/lcb_grade.py`, with a private
`/grader/lcb-samples.json` containing the exact dataset revision and
`samples` mapping question IDs to the evaluator's official
`{"input_output":"..."}` records. Keep that data out of the repository
and agent workspaces. The adapter uses Chungus's existing network-isolated,
resource-limited OCI runner. For example, an operator-owned trusted local
grading module can export the factory result:

```ts
import { createLcbGrader } from "/path/to/chungus/research/round2/benchmark/lcb-oci.ts";
export const { graderId, grade } = createLcbGrader({
  image: "<reviewed evaluator image>@sha256:<digest>",
  datasetRevision: "<exact pinned dataset revision>",
  graderId: "<exact pinned independent grader identity>",
  timeoutMs: 120000
});
```

This image has not been built or run here. Validate the official evaluator
and the resource limits on known-good and known-bad tasks first.

For SWE-bench, `swe-grader.ts` calls an operator-prepared pinned official
harness via its documented CLI. Provide an absolute interpreter in its
trusted virtual environment, a pinned private local dataset JSON file
and digest, a private existing evaluation directory, and a test timeout:

```ts
import { createSweGrader } from "/path/to/chungus/research/round2/benchmark/swe-grader.ts";
export const { graderId, grade } = await createSweGrader({
  python: "/path/to/pinned-swe-env/bin/python",
  datasetFile: "/private/pinned-verified.json",
  datasetSha256: "<sha256 of pinned private JSON>",
  datasetRevision: "<exact dataset revision>",
  evaluationDirectory: "/private/evaluator-runs",
  graderId: "<exact pinned independent grader identity>",
  timeoutSeconds: 1800
});
```

The adapter retains official logs and per-instance reports and does not
run candidate code on the host. Prebuild and review the task images,
ensure the evaluator is isolated and has no model credentials, and
smoke-test the actual pinned harness/report format. Docker access and
official SWE grading are untested in this environment.

## 4. Run only after a live smoke test

Install pinned Pi dependencies on an authorized machine, authenticate
through Pi normally, validate the isolated official grader on known-good
and known-bad harmless fixtures, then execute a small budgeted manifest.
Inspect task outcomes, usage receipts, frozen patches/solutions and grade
errors. Only proceed to the larger manifests once these checks pass.

```sh
node --experimental-strip-types research/round2/benchmark/run.ts --help
```

The driver requires an explicit provider/model, trusted grader module,
attempt count and approved nominal spend before dispatch. It isolates the
grading index from model inputs and freezes model/implementation/evaluator
identity with the existing benchmark runner. The nominal cost ceiling
is an estimate based on settled per-attempt limits, not a hard spend cap.

For the final benchmark report, run:

```sh
node research/round2/benchmark/analyze.mjs /path/to/runs/report.json
```

This compares the same tasks and repetitions, resamples tasks rather than
individual repeated answers, reports ungraded outcomes separately and
includes the possible range due to missing grades. Cost ratios remain
unknown when the native runner cannot account for actual usage.

## Offline verification

```sh
bun run test
```

That runs these research tests together with the core suite.

The tests validate public field projection, private label exclusion,
same-model controls, explicit budgets, frozen manifests and exact Git
base commits. They consume no provider credentials or untrusted code.

## Full Harbor benchmark

`harbor_benchmark.py` runs every cohort task × every setup × attempts. Standalone
Pi is Harbor's own Pi agent. Every Chungus setup runs the command a user runs,
inside the task's own container and checkout:

```sh
node dist/src/cli.js run --provider P --model M --thinking T --mode MODE --task-file FILE --repo DIR [--config FILE] --output DIR
```

Chungus edits the checkout itself; the runner applies no patch. It copies the
run's `events.jsonl`, `usage.json`, `status.json` and candidate patch into the
trial's agent logs. Each trial is graded by the task's unchanged official
verifier. Standalone Pi gets the same provider, model, thinking level and Pi
version (the one in Chungus's `package.json`).

```sh
bun run build
B=research/round2/benchmark/harbor_benchmark.py
python $B setups [--settings FILE]
python $B prepare --output RUN [--settings FILE] --model PROVIDER/ID --thinking LEVEL \
  --allow-host MODEL_HOST [--allow-host DECISION_HOST] --key-env NAME [--decision-key-env NAME] [--version LABEL]
python $B controls --output RUN [--parallel N]
NAME=… python $B live --output RUN --confirm-live [--parallel N]
python $B resume --output RUN     # what live would still run, and the frozen selection; changes nothing
python $B report --output RUN     # rewrite summary.json, trials.json and report.html
python $B cleanup --output RUN    # remove this run's leftover Docker containers and networks
```

Use the Python interpreter that has Harbor installed. `setups` prints what a
settings file would run (setup IDs, modes, decision models and their modes, task
and trial counts) and the resolved `release`, `runs`, `review` and `cutoffs`,
without writing anything. The Pi commands read every benchmark setting through
it. `resume` also prints the frozen model, thinking level, decision models and
the key variable names the live phase reads. `--allow-host` names every host the agents may
reach: the model's and each decision model's. It replaces Harbor's own guess.
`--key-env` and `--decision-key-env` name environment variables; their values
are read in the live phase, passed only to the agent's run step and never
written. For a provider Harbor knows, the key is passed under that provider's
usual variable; for others, name the variable Pi reads.

### Benchmark settings

`harbor-benchmark.json` holds the defaults. A settings file passed with
`--settings` overrides any top-level value; a relative path resolves against
the file that names it. Unknown keys are refused.

| Key | Default | Meaning |
| --- | --- | --- |
| `release` | `~/.cache/chungus/benchmarks/swe-rebench-07-2026` | Downloaded release folder |
| `releaseInventory` | `swe-rebench-2026-07-r4-provenance.json` | The release's own inventory: dataset, revision, tree hash, Harbor version, languages, network-required tasks and each task's publication date |
| `cohort` | `swe-rebench-control-cohort.json` | Tasks to run and each one's frozen statement, instruction and verifier hashes |
| `tasks` | `null` (every cohort task) | A list of cohort task IDs to run |
| `attempts` | `3` | Attempts per task and setup |
| `parallel` | `12` | Trials at once; `--parallel` overrides it per phase |
| `taskTimeLimits` | `false` | `true` applies each task's declared agent, verifier and build limits |
| `setupHosts` | npm, Node, GitHub hosts | Hosts the container may reach while agents install |
| `prices` | `{}` | USD per million tokens by `provider/id`: `{"input", "output", "cacheRead", "cacheWrite"}` |
| `setups` | see below | What to run |
| `runs` | `~/.cache/chungus/benchmarks/swe-rebench-runs` | Folder the Pi commands create runs in (`prepare --output` names one run directly) |
| `review` | `null` | Folder of the Pi readiness review (`review.json` and its control receipts) |
| `cutoffs` | `{}` | Training cutoffs by `provider/id` (`YYYY-MM-DD`) for the Pi readiness review; a model without one is reported, not refused |

The default `setups` are standalone Pi (`{"id": "pi", "agent": "pi"}`), the
modes `pi-standard`, `pi-gvs5h`, `pi-task-driven` and `pi-single-budgeted` with no
settings file, and `{"settingsFolder": "settings", "modes": ["pi-task-driven"]}`:
every settings file in `settings/`, run in each listed mode (setup ID
`MODE_FILESTEM`). The files are ordinary Chungus settings, exactly what a user
writes; only the benchmark's own setup says which modes they run in. A single setup can
also be `{"id": "…", "mode": "…", "settings": "file.json"}`. A setup's settings
file may not set `models`: every setup runs on the selected model. A settings
file whose `research.decision` uses `native-classifier` or `chat-json` names the
decision model; `setups` and the plan list it.

### What a run records and reports

`prepare` writes `plan.json`: the selection, every settings value and the hash
of each file it came from (settings, defaults, inventory, cohort, each setup's
settings file, frozen under `settings/`), the Pi, Bun and Harbor versions, and
an implementation hash over the built package, its lockfile and the runner.
Only tasks whose untouched base scores 0 and whose reference fix scores 1 get
live trials. Trials interleave tasks and setups and resume after an
interruption with the same implementation only: a settled trial is kept, and an
interrupted one is moved aside and run again from the start. An errored trial
counts as Harbor graded it and is never re-run.

Every report splits unsolved trials into model failures (Harbor graded the
result 0 and recorded no error) and harness errors (Harbor recorded an error,
or gave no grade). It shows each trial's agent time and how many exceeded the
task's declared agent limit. Each model call's cost comes from the provider's
bill, then a `prices` entry, then Pi's catalog; a call with none of these is
unpriced, its tokens are still counted, and the trial's cost is marked
incomplete. Decision-model calls are totalled separately. Each Chungus setup
is compared with standalone Pi and, for a settings file, with its mode without
settings, on the same task and attempt. Interrupted attempts' spend is
reported apart from settled trials. `summary.json`, `trials.json` and
`report.html` are rewritten after every settled trial.

### Multi-task benchmark history

The [December 1 snapshot](snapshots/2026-12-01/README.md), corrected on December 2, has the six-configuration comparison. It counts Harbor's grade for every run of the published run, including the ten that ended in an error (each graded 0), and counts no retries. Standalone Pi solved 10 of 24 bugs; the best Chungus setups solved 9.

**These results are superseded.** The benchmark path ran a different Chungus from the one a user runs, and the run had other limits: benchmark-only settings; no checks or compaction in any setup and the context-selection setting `full` (nothing excluded), and no decision model in Standard and Task-driven; one attempt per setup; the 3,000-second agent time limit lifted; and the same 24 bugs also used to debug and tune Chungus. See the [audit](../../../docs/audit/2026-12-02-what-went-wrong.md). The snapshot's cost plot, PNG grid and dashboard are from the December 1 version, which counted retries, and are superseded too.

Three statements elsewhere on this page do not describe the published run:

- The published run used six setups with one attempt each, not every ablation. The planned run of every ablation (`chungus-2026-11-29T05-40-30-039Z`, 21 setups × 3 attempts) stopped after about 130 trials.
- In the published run, two trials stopped because Jev rejected a request as too large, although requests were already split using an estimate of Jev's window. Re-splitting a request after Jev rejects it was added afterwards (commit `3e308da`) and was not part of the published run.
- The runner and its dashboard treat a run that ends in an error as ungraded. The corrected snapshot counts Harbor's recorded grade of 0 for those runs instead.

Run `node research/round2/benchmark/benchmark-history.mjs RUNS_FOLDER [OUTPUT.html]`
to build a history page (default `RUNS_FOLDER/history.html`) from every run
`harbor_benchmark.py` prepared in that folder; add `--watch` to refresh it as
trials settle. The page reads each run's own `plan.json`, `controls.json` and
`trials.json` and adds no pricing of its own. Runs prepared by another runner
are listed as not shown. For each setup it shows solved, model failures and
harness errors, spend, decision-model spend and time over the declared limit;
its CSV export includes interrupted attempts. For historical comparisons,
choose a setup and metric, then optionally a task. By default, each version is
compared with the selected version on their shared settled attempts. Choose
“Same pairs across all versions” to use one common sample throughout the chart.
