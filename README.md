# Chungus

Chungus is an extension for Pi, a program that lets an AI read and edit code. We test whether giving the AI a guide to the files or breaking a bug fix into smaller steps helps it fix more bugs.

## Benchmark results

**With a file guide, Chungus Standard fixed 10 of 24 bugs, up from 7. Pi on its own also fixed 10, for $0.33 in AI costs. Standard with the guide spent at least $41.22.** Building the guides accounted for $39.84.

We gave six setups the same 24 SWE-rebench bug reports. Luna wrote the code in every setup. For setups with a **map**, Luna described project files and a second AI, Jev, suggested which files to read for that bug. A fix counted when it passed the benchmark’s official check.

| Setup | How it tackled each bug | Bugs fixed / graded | AI cost for graded runs |
|---|---|---:|---:|
| Standalone Pi | One conversation using Pi’s usual tools | 10 / 24 | $0.33 |
| Standard | One conversation using Chungus’s instructions and tools | 7 / 24 | $0.47 |
| Standard + map | Same as Standard, with a file guide | 10 / 24 | ≥$41.22 |
| Task-driven | One session plans the fix. Fresh sessions carry out the steps. | 9 / 24 | $0.87 |
| Task-driven + map | The planner and workers also get a file guide | 8 / 23 | ≥$31.13 |
| Task-driven + map + handoff | Jev also picks useful findings from earlier steps for the next worker | 9 / 24 | ≥$44.26 |

**December 1, 2026 snapshot.** Harbor graded 143 of the 144 runs, including nine retries after we fixed problems in Chungus. The Task-driven + map retry on `typescript-go-4062` was still pending. Each completed setup counts once per bug. Costs include failed fixes, and **≥** means some call prices were missing.

## Where we are

- **The setups solve different bugs.** Standalone Pi and Standard + map shared eight of their ten fixes. The map setup alone fixed `marimo-9766` and `typescript-go-4062` in that comparison. Pi alone fixed `fallow-913` and `gleam-5797`. Across all six setups, 15 bugs were solved at least once and nine were missed every time.
- **Splitting up the work helped on some tasks.** Without a map, Task-driven fixed four bugs Standard missed and missed two that Standard fixed. That took it from seven solves to nine. We have one graded attempt per setup on each of those 24 bugs, so the repeatability of that gain is still open.
- **The next experiment is a cheaper map.** The full map was built afresh for each bug. We propose using the bug report to choose a smaller set of files to describe. We would start on four previously graded bugs, keep the model and tools the same, and compare the fixes, cost and time with their saved runs.

- [Bug-by-bug results grid](research/round2/benchmark/snapshots/2026-12-01/README.md#which-setups-solved-each-bug) · Compare all six setups on each of the 24 challenges.
- [Full results](research/round2/benchmark/snapshots/2026-12-01/README.md) · See what each setup tests, which retries count, and how long it took.
- [Research tracker](research/STATUS.md) · See what changed between setups and which experiment we propose next.

## Load the plugin

Run these commands from a checkout with Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

[Usage guide](docs/usage.md) · Run Chungus on your own repository, configure it, or start and resume a benchmark.
