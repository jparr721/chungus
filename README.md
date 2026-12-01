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

**December 1, 2026 snapshot.** The scores include 134 original grades and nine retries on corrected Chungus code. One Task-driven + map retry was still pending. **≥** means “at least” because some call prices were missing.

- [Full results](research/round2/benchmark/snapshots/2026-12-01/README.md) · See what each setup tests, which bugs it fixed, which retries count, and how long it took.
- [Research tracker](research/STATUS.md) · See what changed between setups and which experiment we propose next.

## Load the plugin

Run these commands from a checkout with Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

[Usage guide](docs/usage.md) · Run Chungus on your own repository, configure it, or start and resume a benchmark.
