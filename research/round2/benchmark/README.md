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

`harbor_benchmark.py` runs every reviewed task × every configuration from
`benchmarkConditions` in `study.mjs` × attempts. The configurations are
standalone Pi (Harbor's own Pi agent), each Chungus mode, and every context,
scheduler and decision-model ablation. Decision configurations use TypeSafe
`jev-latest` through Pi's native classifier; adaptive effort chooses among
Luna's supported levels read from Pi's catalog. Each trial runs in the task's
own container and is graded by its unchanged official verifier.

```sh
bun run build
python research/round2/benchmark/harbor_benchmark.py prepare --release /path/to/downloaded-release --output /path/to/run --version LABEL --attempts N --parallel N
python research/round2/benchmark/harbor_benchmark.py controls --output /path/to/run --parallel N
OPENAI_API_KEY=… TYPESAFE_API_KEY=… python research/round2/benchmark/harbor_benchmark.py live --output /path/to/run --parallel N --confirm-live
python research/round2/benchmark/harbor_benchmark.py report --output /path/to/run
```

Only tasks whose untouched base scores 0 and whose reference fix scores 1 get
live trials. Trials interleave tasks and resume after an interruption: settled
trials are kept, and an interrupted one is moved aside and run again from the
start. No trial is re-run after it settles. Within a trial, a transient provider
error (throttling, overload, 5xx, dropped connection, never a context overflow)
gets standalone Pi's default recovery: up to three consecutive retries with 2 s
exponential backoff, for Luna roles and Jev decisions alike, each a separate
receipted request recorded as a `provider_retry` event. No trial or control has a deadline:
the task spec's agent (3000 s), verifier (3000 s) and image build (1800 s) limits
are all lifted, while its 1 CPU / 4 GiB environment is kept as published. A provider or infrastructure
failure counts as an error, never as an unsolved task. Decision requests have
no call cap. A decision larger than Jev's 64,000-token window is split across
several requests, and it falls back to the heuristic only when a single
candidate cannot fit, which is recorded as `context_window`.

## First native Harbor comparison

The reviewed Pyscn task is a single-task diagnostic: standalone Pi 1.7.0 and
Chungus, GPT-6 Luna medium, no model-turn limit (unless `--calls` is given) and no agent
deadline (both arms override the task's 3000 s limit). It is not a full
SWE-rebench score. The Harbor-native workspace uses the task's Git object
database instead of copying a source snapshot. It preserves existing symlinks and gitlinks as immutable entries
without following them; this pilot does not edit submodule contents. Public
repository checks are not wired into this diagnostic; only Harbor's original
independent grader determines success.

Build the package, then use the Python interpreter for Harbor 0.27.0:

```sh
bun run build
python research/round2/benchmark/harbor_pair.py prepare --release /path/to/downloaded-release --output /path/to/version-run --version version-label
python research/round2/benchmark/harbor_pair.py controls --output /path/to/version-run
```

Preparation freezes the task, verifier, model and implementation identity.
The official untouched-base and reference-solution controls must produce 0
and 1 respectively. The setup phase requires Harbor's supported phase-specific
network policy; benchmark sources are not exposed to agent networking. The
actual Docker image, dependency installation, configured provider credential,
and official controls must work before live execution. Explicitly approve the
provider spending limit before running the live phase:

```sh
python research/round2/benchmark/harbor_pair.py live --output /path/to/version-run --confirm-live
```

Neither arm has a turn, time or dollar ceiling unless `--calls` is given at
prepare; compare their actual usage in the report. Harbor's completed turns and Chungus's dispatches are accounted for
separately; estimated costs are labeled. A failed infrastructure trial is not
a zero benchmark score. Each phase refreshes its local `report.html`. To plot
matched versions together, pass their run directories in chronological order:

```sh
node research/round2/benchmark/harbor-report.mjs history.html /path/to/version-a /path/to/version-b
```

Reports compare official success, cache-inclusive input, output, cached tokens,
inference cost, and agent execution time. Missing receipts stay unknown.
Different task identities, models, reasoning levels or budgets cannot be
combined into the same version history.

### Multi-task benchmark history

The [December 1 snapshot](snapshots/2026-12-01/README.md), corrected on December 2, has the six-configuration comparison. It counts Harbor's grade for every run of the published run, including the ten that ended in an error (each graded 0), and counts no retries. Standalone Pi solved 10 of 24 bugs; the best Chungus setups solved 9.

**These results are superseded.** The benchmark path ran a different Chungus from the one a user runs, and the run had other limits: benchmark-only settings; no checks or compaction in any setup and the context-selection setting `full` (nothing excluded), and no decision model in Standard and Task-driven; one attempt per setup; the 3,000-second agent time limit lifted; and the same 24 bugs also used to debug and tune Chungus. See the [audit](../../../docs/audit/2026-12-02-what-went-wrong.md). The snapshot's cost plot, PNG grid and dashboard are from the December 1 version, which counted retries, and are superseded too.

Three statements elsewhere on this page do not describe the published run:

- The published run used six setups with one attempt each, not every ablation. The planned run of every ablation (`chungus-2026-11-29T05-40-30-039Z`, 21 setups × 3 attempts) stopped after about 130 trials.
- In the published run, two trials stopped because Jev rejected a request as too large, although requests were already split using an estimate of Jev's window. Re-splitting a request after Jev rejects it was added afterwards (commit `3e308da`) and was not part of the published run.
- The runner and its dashboard treat a run that ends in an error as ungraded. The corrected snapshot counts Harbor's recorded grade of 0 for those runs instead.

Run `node research/round2/benchmark/benchmark-history.mjs` to rebuild
`~/.cache/chungus/benchmarks/swe-rebench-july-2026/benchmarks/history.html`
from saved receipts. Add `--watch` to refresh it when the runner publishes results.
The optional positional arguments are the benchmark root and output HTML path.
This offline report covers the six-arm comparison, earlier partial runs and new
version folders. Its CSV export includes original, interrupted and retry records.
The grade and mean execution metrics use the effective attempt. Recorded spend
retains superseded costs. Missing receipt charges appear as partial totals.
For historical comparisons, choose a configuration and metric, then optionally a
task. By default, each version is compared with the selected version on their
shared graded attempts. Choose “Same pairs across all versions” to use one
common sample throughout the chart.
