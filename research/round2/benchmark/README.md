# Benchmarks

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
