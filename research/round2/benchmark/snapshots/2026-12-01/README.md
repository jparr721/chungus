# SWE-rebench results, December 1, 2026

At 05:26 UTC, Harbor had graded **143 of 144** task–configuration pairs across 24 tasks. Nine of ten targeted retries had returned an official grade. The remaining retry was `microsoft__typescript-go-4062` under Task-driven + map. Its outcome is pending in this snapshot.

Standalone Pi and Standard + map each solved **10 of 24**. They solved eight of the same tasks. Standard + map spent at least **$41.22** on its graded attempts, including **$39.84** building repository maps. Standalone Pi spent **$0.33**.

![Solved tasks and mean recorded inference cost for each of the six configurations](cost-and-outcomes.png)

| Configuration | Solved / graded | Graded inference USD | USD per grade | Cost vs. Pi on matched tasks | Mean agent minutes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Standalone Pi | 10 / 24 | $0.3310 | $0.0138 | 1.0× | 5.3 |
| Standard | 7 / 24 | $0.4726 | $0.0197 | 1.4× | 14.3 |
| Standard + map | 10 / 24 | ≥$41.2225 | ≥$1.7176 | ≥124.5× | 100.1 |
| Task-driven | 9 / 24 | $0.8657 | $0.0361 | 2.6× | 23.0 |
| Task-driven + map | 8 / 23 | ≥$31.1312 | ≥$1.3535 | ≥100.2× | 83.0 |
| Task-driven + map + handoff | 9 / 24 | ≥$44.2557 | ≥$1.8440 | ≥133.7× | 133.2 |

The 143 graded attempts account for at least **$118.28** in model inference. Including recorded spend from original errors and interrupted attempts brings this run's total to at least **$125.96**. The ≥ symbol marks incomplete price receipts. Costs exclude infrastructure and the in-flight retry. The cost ratio compares each configuration with Pi on exactly the tasks graded for both. Agent time excludes Harbor setup and grading.

## Which tasks changed the result

- At least one configuration solved 15 of 24 tasks. All six solved `ruff-25414`, `marimo-9626` and `core-14877`. Nine tasks had six graded misses.
- In the head-to-head tie, Standard + map solved `marimo-9766` and `typescript-go-4062`, which standalone Pi missed. Standalone Pi solved `fallow-913` and `gleam-5797`, which Standard + map missed.
- Against Standard, Standard + map retained all seven solves and added `arcadedb-4411`, `fallow-821` and `oxc-22623`.

## What ran

The benchmark used SWE-rebench July 2026 revision `2026-07-r4`, Pi 1.7.0 and GPT-6 Luna at medium reasoning effort. All 24 tasks passed Harbor's controls. The untouched checkout scored 0 and the reference fix scored 1. Each configuration received one attempt per task. The retries replaced selected Chungus errors with attempts using a corrected implementation. Each settled grade comes from the official verifier.

**Standalone Pi** uses Harbor's native Pi agent. **Standard** runs one Pi session with Chungus's repository tools. **Task-driven** schedules work across Pi roles from a task dependency graph. Each **+ map** configuration builds a fresh System Control map with Luna inside the timed trial and uses Jev to rank files. **+ handoff** also lets Jev rank prior task findings alongside files under a 4,096-token optional context budget.

The results describe a single attempt per configuration on this cohort. Differences in solved tasks also reflect run-to-run variation. The dashboard records both the original and retry implementation fingerprints.

## Inspect or reproduce the comparison

Download [the self-contained HTML dashboard](history.html) and open it locally. Select a configuration or task to compare matching attempts across the four saved runs. The task matrix shows every outcome. The CSV export includes individual attempt measurements, receipt hashes and retry status.

To regenerate a current dashboard from saved run directories, run this command from the repository root. The input directory should contain the original benchmark folders and their sibling `retries/` folder.

```sh
node research/round2/benchmark/benchmark-history.mjs /path/to/benchmarks /path/to/history.html
```

The HTML bundled here preserves the measurements at the time above. The [benchmark guide](../../README.md#multi-task-benchmark-history) describes how to refresh a local dashboard as new results arrive.
