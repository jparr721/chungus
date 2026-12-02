# Benchmarks

`harbor_benchmark.py` is the one benchmark runner. It runs every cohort task × every setup × attempts through Harbor, and the task's own verifier grades each trial. A benchmark settings file names its kind (`benchmark`), and the runner reads that kind's tasks only through its module. `swe-rebench` ([harbor-benchmark.json](harbor-benchmark.json) holds its defaults) reads a downloaded SWE-rebench Harbor release: `swe_rebench.py` checks it against its inventory and cohort without running it, and writes each cohort task's package with the agent and the verifier offline. The answer is the checkout itself, and every task has a reference fix. `livecodebench` ([livecodebench.json](livecodebench.json)) reads the pinned LiveCodeBench dataset: `livecodebench.py` writes each cohort problem as a Harbor task from the templates in `livecodebench/`. The folder the agents work in holds the problem as `task.md`, an empty `solution.py`, the problem's `.chungus.json` (`repo.allowedPaths` `["solution.py"]` and one output check per stdin public sample) and one Git commit. A separate verifier image grades `solution.py` on every official test with the evaluator files pinned in `reference/manifest.json`: the official evaluator, then the paper's corrected grader for the problems `patched_grader/rescore.py` regrades.

Standalone Pi is Harbor's own Pi agent, at the Pi version in Chungus's `package.json`. Every Chungus setup runs the command a user runs, in the task's container and checkout: `node dist/src/cli.js run --provider … --model … --thinking … --mode MODE --task-file … --repo … [--config SETTINGS] --output …`. Chungus edits the checkout itself, and the runner applies no patch. Both get the same provider, model and thinking level. On LiveCodeBench, a Chungus trial runs with its setup's settings file plus the task's `.chungus.json`, and a key both set is refused. Standalone Pi's answer is the last fenced code block of its final reply, which the benchmark writes to `solution.py` after Pi finishes.

## Phases

From the Chungus checkout, with Harbor's Python (here in Harbor's uv tool environment):

```sh
bun run build
PY=~/.local/share/uv/tools/harbor/bin/python
B=research/round2/benchmark/harbor_benchmark.py
$PY $B setups [--settings FILE]
$PY $B prepare --output RUN [--settings FILE] --model PROVIDER/ID --thinking LEVEL \
  --allow-host HOST [--allow-host HOST] --key-env NAME [--decision-key-env NAME] [--version LABEL]
$PY $B controls --output RUN [--parallel N]
NAME=… $PY $B live --output RUN --confirm-live [--parallel N]
$PY $B resume --output RUN
$PY $B report --output RUN
$PY $B cleanup --output RUN
$PY $B review --model PROVIDER/ID [--settings FILE] [--output RUN]
```

- `setups` prints what a settings file would run, and writes nothing: the benchmark, the settings file, `release`, `runs`, each setup with its mode and decision model, and the task, attempt and trial counts. The Pi commands read every benchmark setting through it.
- `prepare` makes no model calls. It checks the source, writes each task's package into the new folder `RUN`, and freezes the tasks, setups and selection in `RUN/plan.json`. A LiveCodeBench `prepare` first downloads the pinned dataset shards and evaluator files into `release`. `--allow-host` names each host the agents may reach: the model's and each decision model's. `--key-env` and `--decision-key-env` name the environment variables `live` reads the keys from; the keys reach only the agent's run step and are never written.
- `controls` runs the official no-model controls and writes `controls.json`: `nop` (the task as given, which must score 0) on every task, and `oracle` (the reference solution, which must score 1) on each task that has one. A control without a valid grade stops the phase before any paid trial; running `controls` again runs only the controls still without one.
- `live` runs the paid trials on the tasks that passed, only with `--confirm-live`. Trials interleave tasks and setups. After a provider failure it starts no new trials, lets the running ones finish, writes the report and exits with an error that asks you to resume.
- `resume` prints what `live` would still run and the frozen selection (model, thinking level, decision models and the key variables `live` reads), and changes nothing. `live` runs a trial again when its earlier attempt failed on the provider (these first), was cancelled or was interrupted, and keeps every other finished trial.
- `report` rewrites `summary.json`, `trials.json` and `report.html` once the controls have finished.
- `cleanup` removes this run's leftover Docker containers and networks.
- `review` reads only data and writes nothing: the release against its inventory and cohort, publication dates against the model's training cutoff in `cutoffs`, and, with `--output`, how a prepared run's controls graded.

`controls`, `live`, `resume`, `report` and `cleanup` refuse a run whose implementation changed since `prepare`: the built Chungus (`dist/src`), `package.json`, `bun.lock`, the runner's sources, the LiveCodeBench templates and the installed Harbor version. `controls`, `live` and `resume` also refuse a run whose frozen task packages or setup settings changed.

## Benchmark settings

A settings file names its kind with `benchmark` (default `swe-rebench`). The kind's defaults file holds every other value, and the settings file overrides any top-level value. A relative path resolves against the file that names it. Unknown keys, another kind's keys included, are refused.

| Key | SWE-rebench default | LiveCodeBench default | Meaning |
| --- | --- | --- | --- |
| `benchmark` | `swe-rebench` | `livecodebench` | The benchmark kind |
| `release` | `~/.cache/chungus/benchmarks/swe-rebench-07-2026` | `~/.cache/chungus/benchmarks/livecodebench` | SWE-rebench: the downloaded release folder. LiveCodeBench: where `prepare` caches the dataset shards and evaluator files |
| `releaseInventory` | `swe-rebench-2026-07-r4-provenance.json` | `../../../reference/manifest.json` | What the source is checked against. SWE-rebench: the release's dataset, revision, tree hash, Harbor version, languages, network-required tasks and each task's publication dates. LiveCodeBench: the manifest's `liveCodeBench` section, which pins the dataset shards, LCB-100's expected counts and the evaluator |
| `cohort` | `swe-rebench-control-cohort.json` | `lcb100_hardest_v6.json` | The tasks to run. SWE-rebench: each with its frozen statement, instruction and verifier hashes. LiveCodeBench: a JSON array of problem IDs |
| `tasks` | `null` | `null` | `null` for every cohort task, or a list of cohort task IDs |
| `attempts` | `1` | `3` | Attempts per task and setup |
| `parallel` | `12` | `12` | Trials at once; `--parallel` overrides it per phase |
| `taskTimeLimits` | `false` | `false` | `true` applies each task's declared agent, verifier and build limits |
| `setupHosts` | npm, Node and GitHub hosts | the same | Hosts the container may reach while agents install |
| `prices` | `{}` | `{}` | USD per million tokens by `provider/id`: `{"input", "output", "cacheRead", "cacheWrite"}` |
| `cutoffs` | `{}` | `{}` | Training cutoffs by `provider/id` (`YYYY-MM-DD`), read only by `review`; a model without one is noted, not refused |
| `runs` | `~/.cache/chungus/benchmarks/swe-rebench-runs` | `~/.cache/chungus/benchmarks/livecodebench-runs` | Folder the Pi commands create runs in (`prepare --output` names one run directly) |
| `setups` | see below | see below | What to run |
| `images` | – | `python:3.12-bookworm`, `python:3.12-slim-bookworm` | `{"task", "verifier"}`: the image the agents and sample checks run in, and the verifier's base image. `prepare` refuses an image not pinned by digest (`NAME@sha256:DIGEST`) |
| `references` | – | `null` | `null`, or a file mapping problem IDs to reference programs for the oracle control |
| `sampleCheckTimeoutMs` | – | `10000` | Each sample check's `timeoutMs` |

The default SWE-rebench run is `chungus-gorilla` with no settings file, one attempt per bug. Add `{"id": "pi", "agent": "pi"}` to `setups` to run standalone Pi as well, any other mode as `{"mode": "…"}`, and `{"settingsFolder": "settings", "modes": ["pi-task-driven"]}` for every settings file in [settings/](settings/README.md), run in each listed mode (setup ID `MODE_FILESTEM`). The LiveCodeBench setups are standalone Pi, `pi-standard` with `configs/lcb-single.json` and `chungus-gorilla` with `configs/lcb-chungus-gorilla.json`. A single Chungus setup is `{"mode": "…"}` or `{"mode": "…", "settings": "file.json"}`, with an optional `id` (default: the mode, or `MODE_FILESTEM` with a settings file). A setup's settings file is an ordinary Chungus settings file and may not set `models`: every setup runs the selected model. A settings file whose `research.decision` uses `native-classifier` or `chat-json` names a decision model; `setups` and the plan list it, and all decision models must come from one provider.

[livecodebench-smoke.json](livecodebench-smoke.json) sets only `benchmark`, `cohort` ([lcb-smoke-cohort.json](lcb-smoke-cohort.json), five problems) and `references` ([lcb-smoke-references.json](lcb-smoke-references.json)), so its controls run both `nop` and `oracle`. LCB-100 has no references: its tasks run only `nop`, and a task whose empty `solution.py` scores 0 is eligible.

The shipped `livecodebench.json` names its images by tag, and `reference/manifest.json` leaves the evaluator's `files`, `requirements` and `timeoutSec` empty, so `prepare` and `review` refuse it. Filling them in needs Docker and the network: steps 1 and 3 of the plan's [steps that cost money or need Docker](../../../docs/plans/2026-12-02-benchmarks-on-harbor.md#steps-that-cost-money-or-need-docker-each-needs-the-owners-approval).

## What a run records

- `plan.json` (`schemaVersion` 3): the benchmark and its source (dataset, revision, release, and the inventory and cohort with their hashes); every settings value except `runs` and `cutoffs`, with the hashes of the settings and defaults files; each setup, with its settings file frozen under `settings/`; the model, thinking level, allowed hosts and key variable names; the Pi, Bun and Harbor versions; the implementation hash; and each task's entry, with its package under `tasks/ID/package` and the package's tree hash. A run prepared by an earlier runner cannot be resumed.
- `controls.json`: each task's `nop` and `oracle` grades (`oracle` is `null` for a task without a reference solution) and whether it is eligible.
- `trials/TASK/`: Harbor's trial folders. A Chungus trial's agent logs hold Chungus's output (`chungus.txt`), the settings it ran with (`chungus-settings.json`), and its run's `chungus-events.jsonl`, `chungus-usage.json`, `chungus-status.json`, `chungus-candidate.patch` and saved role replies (`chungus-replies/`). Standalone Pi's agent log is its JSON event stream (`pi.txt`).
- An attempt about to run again is first moved aside as `*.interrupted-<id>` or `*.provider-failure-<id>`. `trials.json` lists these under `archived`, each with its `reason` (`interrupted` or `provider failure`) and its spend.
- `summary.json`, `trials.json` and `report.html`, rewritten after every settled trial and by `report`.

Each trial's `outcome` is `solved`, `model failure`, `harness failure` or `provider failure`, as `outcomes.py` defines them; the [usage guide](../../../docs/usage.md#benchmarks) quotes the definitions. For a Chungus trial with a grade, Chungus's recorded state decides, not the error Harbor recorded. Every finished trial counts in the solve rate.

For each setup the report shows the solve rate, the four outcome counts, the mean cost and how many trials are fully priced, the cost sources, decision-model spend, mean tokens, agent time, trials over the task's declared agent limit, and the rerun attempts with their spend; `summary.json` also counts harness failures by reason. Each Chungus setup is compared with standalone Pi and, for a setup with a settings file, with its mode without settings, on the same task and attempt. Each model call's cost comes from the provider's bill, then a `prices` entry, then Pi's catalog; a call with none of these is unpriced, its tokens are still counted, and the trial's cost is marked incomplete. The report also lists the tasks eligible without a reference control.

## History

The [December 1 snapshot](snapshots/2026-12-01/README.md), corrected on December 2, has the published six-setup comparison. It counts Harbor's grade for every run of the published run, including the ten that ended in an error (each graded 0), and counts no retries. Standalone Pi solved 10 of 24 bugs; the best Chungus setups solved 9.

**These results are superseded.** The benchmark path ran a different Chungus from the one a user runs, and the run had other limits: benchmark-only settings; no checks or compaction in any setup and the context-selection setting `full` (nothing excluded), and no decision model in Standard and Task-driven; one attempt per setup; the 3,000-second agent time limit lifted; and the same 24 bugs also used to debug and tune Chungus. See the [audit](../../../docs/audit/2026-12-02-what-went-wrong.md). The snapshot's cost plot, PNG grid and dashboard are from the December 1 version, which counted retries, and are superseded too.

The published run differs from what this page describes:

- It used six setups with one attempt each, not the default setups. The planned run of every ablation (`chungus-2026-11-29T05-40-30-039Z`, 21 setups × 3 attempts) stopped after about 130 trials.
- Two of its trials stopped because Jev rejected a request as too large, although requests were already split using an estimate of Jev's window. Re-splitting a request after Jev rejects it was added afterwards (commit `3e308da`) and was not part of the published run.
- The runner and dashboard it used treated a run that ended in an error as ungraded. The corrected snapshot counts Harbor's recorded grade of 0 for those runs instead.

Run `node research/round2/benchmark/benchmark-history.mjs RUNS_FOLDER [OUTPUT.html]` to build a history page (default `RUNS_FOLDER/history.html`) from every run `harbor_benchmark.py` prepared in that folder; add `--watch` to refresh it as trials settle. The page reads each run's own `plan.json`, `controls.json` and `trials.json` and adds no pricing of its own. Runs with an earlier plan schema, or prepared by another runner, are listed as not shown. For each setup it shows solved, model, harness and provider failures, spend, decision-model spend and time over the declared limit; its CSV export includes the rerun attempts. For historical comparisons, choose a setup and metric, then optionally a task. By default, each version is compared with the selected version on their shared settled attempts. Choose "Same pairs across all versions" to use one common sample throughout the chart.
