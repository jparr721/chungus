# Chungus

Chungus is an extension for Pi, a program that lets an AI read and edit code. We test whether breaking a bug fix into smaller steps helps it fix more bugs.

## Benchmark results (superseded)

> **These results are superseded.** They came from a benchmark path that ran a different Chungus from the one a user runs, and the run had other limits:
>
> - The benchmark entry point used benchmark-only settings and skipped the normal `/chungus` path.
> - No setup ran checks or compaction, and Chungus's context-selection setting was `full` (nothing excluded) in every setup. Standard and Task-driven also ran without the decision model.
> - Each setup made one attempt per bug.
> - SWE-rebench's 3,000-second agent time limit was lifted.
> - The same 24 bugs were also used to debug and tune Chungus.
> - The map (the file guide in three setups) has since been removed from Chungus.
>
> Details are in the [audit](docs/audit/2026-12-02-what-went-wrong.md).

**Standalone Pi fixed 10 of 24 bugs for $0.33 in AI costs. No Chungus setup fixed more. Standard + map and Task-driven fixed 9 each; Standard + map spent at least $41.08, of which $39.86 went on building the guides.**

We gave six setups the same 24 SWE-rebench bug reports. Luna wrote the code in every setup. For setups with a **map**, Luna described project files and a second AI, Jev, suggested which files to read for that bug. A fix counted when it passed the benchmark’s official check.

| Setup | How it tackled each bug | Bugs fixed (of 24) | Runs that ended in an error | AI cost, 24 runs |
|---|---|---:|---:|---:|
| Standalone Pi | One conversation using Pi’s usual tools | 10 | 0 | $0.33 |
| Standard | One conversation using Chungus’s instructions and tools | 7 | 0 | $0.47 |
| Standard + map | Same as Standard, with a file guide | 9 | 3 | ≥$41.08 |
| Task-driven | One session plans the fix. Fresh sessions carry out the steps. | 9 | 0 | $0.87 |
| Task-driven + map | The planner and workers also get a file guide | 7 | 3 | ≥$30.78 |
| Task-driven + map + handoff | Jev also picks useful findings from earlier steps for the next worker | 7 | 4 | ≥$42.75 |

**Published run of November 30, 2026, corrected December 2.** Harbor graded all 144 runs. Ten Chungus runs ended in an error; Harbor graded each of them 0, and they count as unsolved. Retries run afterwards on changed code are not counted. Costs include failed fixes and the runs that ended in an error, and **≥** means some call prices were missing.

## Where we are

- **The setups solve different bugs.** Standalone Pi and Standard + map shared seven fixes. The map setup alone fixed `marimo-9766` and `typescript-go-4062` in that comparison. Pi alone fixed `arcadedb-4411`, `fallow-913` and `gleam-5797`; the map setup ended in an error on the first two. Across all six setups, 15 bugs were solved at least once and nine were missed every time.
- **One attempt per setup cannot separate real differences from run-to-run variation.** Without a map, Task-driven fixed four bugs Standard missed and missed two that Standard fixed. Standalone Pi changed outcome on 4 of the 24 bugs between this run and an earlier one.
- **What comes next is open.** These results do not measure Chungus as a user runs it. See the open questions in the research tracker.

- [Bug-by-bug results grid](research/round2/benchmark/snapshots/2026-12-01/README.md#which-setups-solved-each-bug) · Compare all six setups on each of the 24 challenges.
- [Full results](research/round2/benchmark/snapshots/2026-12-01/README.md) · See what each setup tests, how the errored runs are counted, and how long each setup took.
- [Research tracker](research/STATUS.md) · See what changed between setups and the open questions.

## Load the plugin

Run these commands from a checkout with Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

[Usage guide](docs/usage.md) · Run Chungus on your own repository, configure it, or run, resume and review a benchmark.

## Modes

`/chungus TASK` works on the Git repository Pi is open in, in one of four modes (`--mode`):

- **`chungus-gorilla`** (the default) runs the GVS5H paper's loop in Chungus's own wording: a planner, an ideation role and a manager direct worker sessions, and a finalizer runs unless the manager declares the work done.
- **`pi-standard`** runs one session.
- **`pi-single-budgeted`** runs one role, with fresh sessions to repair failing checks or to review its first candidate once.
- **`pi-task-driven`** has a planner split the work into dependent tasks, a worker session for each, a manager for blocked tasks and a finalizer for failing checks.

Its prompts, temperatures and limits are in [`src/gorilla/protocol.json`](src/gorilla/protocol.json).
