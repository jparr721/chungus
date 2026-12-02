# SWE-rebench results, December 1, 2026

*Corrected December 2, 2026. The December 1 version replaced nine of the ten errored runs with retries on changed code and showed the tenth as pending. This version counts every run exactly as Harbor graded it and counts no retries.*

> **These results are superseded.** They came from a benchmark path that ran a different Chungus from the one a user runs, and the run had other limits:
>
> - The benchmark entry point used benchmark-only settings and skipped the normal `/chungus` path.
> - No setup ran checks or compaction, and Chungus's context-selection setting was `full` (nothing excluded) in every setup. Standard and Task-driven also ran without the decision model.
> - Each setup made one attempt per bug.
> - SWE-rebench's 3,000-second agent time limit was lifted, so the scores are not comparable with official SWE-rebench results.
> - The same 24 bugs were also used to debug and tune Chungus.
>
> Details are in the [audit](../../../../../docs/audit/2026-12-02-what-went-wrong.md).

We gave a coding AI the same 24 real bug reports six different ways. Each time it started with the buggy code and tried to fix it. **Luna** wrote the code. **Pi** gave it tools to work in the project. **Chungus** changed how it worked in five of the six setups. **Harbor** ran the official check and recorded whether the fix passed.

[Jump to the 24-bug result grid](#which-setups-solved-each-bug)

## What each setup tests

| Name in the report | What the coding AI does | What we learn by comparing it |
|---|---|---|
| Standalone Pi | Luna works on the bug in one conversation using Pi’s usual tools. | How many bugs can Pi fix on its own? This is the baseline. |
| Standard | Luna still works in one conversation, this time using Chungus’s instructions and tools for reading and editing files. | Compare with standalone Pi to see what changes just by using Chungus. |
| Standard + map | Before that conversation, Luna writes a short description of each file it maps. Jev reads the bug report and ranks those descriptions. Luna gets a list of promising files to investigate. | Compare with Standard to see whether a file guide helps a single session find a fix. |
| Task-driven | One Luna session makes a plan. Fresh Luna sessions take individual steps, working on the same proposed fix. | Compare with Standard to see whether splitting up the work helps. |
| Task-driven + map | The planner and workers also get suggestions about which files to read, using the same kind of map. | Compare with Task-driven to see whether a file guide helps when the work is split up. |
| Task-driven + map + handoff | Before a fresh session starts, Jev ranks file descriptions **and findings from earlier steps**. The session gets its assignment and the most relevant material that fits. | Compare with Task-driven + map to see whether selecting which earlier discoveries to pass on helps the next session. |

## How the runs are counted

The published run is `chungus-2026-11-30T03-04-45-448Z`: 24 bugs × 6 setups = 144 runs, one attempt each. Harbor graded all 144. Ten Chungus runs ended with an error. Harbor still ran the official check on each of them, and all ten scored 0. They count here as unsolved, and the tables also list them as a separate count.

Harbor marks eight of those ten zeros as valid. It marks the two `arcadedb-4411` zeros as not valid (`reward_valid: false`), because its error policy does that for runs that stop on an API error; here the error came from Jev. Counting those two as 0 or leaving them out gives the same solved counts. Only the number of valid grades for Standard + map and Task-driven + map changes, from 24 to 23.

| Setup | Runs that ended in an error | Bugs |
|---|---:|---|
| Standard + map | 3 | `arcadedb-4411` (Jev request too large), `fallow-913` and `lisette-627` (map file descriptions) |
| Task-driven + map | 3 | `arcadedb-4411` (Jev request too large), `typescript-go-4062` and `vize-769` (map file descriptions) |
| Task-driven + map + handoff | 4 | `fallow-821`, `fallow-913`, `lisette-491` and `vize-769` (map file descriptions) |

Standalone Pi, Standard and Task-driven had no errors.

All ten errored runs were later retried on changed code (commit `3e308da`: new map-builder and repair prompts, splitting of rejected Jev requests, and a vendor header). None of those retries is counted here. The December 1 version counted nine of them. It showed the tenth, Task-driven + map on `typescript-go-4062`, as pending. That retry finished on December 1: Chungus stopped with a context-window error, and Harbor graded it 0.

## Results

Standalone Pi solved **10 of 24**. The best Chungus setups, Standard + map and Task-driven, solved **9** each. Standard + map spent at least **$41.08** on its 24 runs, including **$39.86** building repository maps. Standalone Pi spent **$0.33**.

One attempt per setup cannot separate a real difference from run-to-run variation. Standalone Pi solved 10 bugs both in this run and in the earlier interrupted run (`chungus-2026-11-29T05-40-30-039Z`), but 4 of the 24 bugs changed outcome between the two.

> **Superseded chart.** The chart below is from the December 1 version. It counts the retries and leaves out the errored runs, so it does not match the table. It has not been regenerated.

![Superseded December 1 chart: solved tasks and mean recorded inference cost for each of the six configurations, counting retries](cost-and-outcomes.png)

| Setup | Bugs solved (of 24) | Runs that ended in an error | AI cost, 24 runs | Average cost per run | Cost vs. Pi | Average minutes per run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Standalone Pi | 10 | 0 | $0.3310 | $0.0138 | 1.0× | 5.3 |
| Standard | 7 | 0 | $0.4726 | $0.0197 | 1.4× | 14.3 |
| Standard + map | 9 | 3 | ≥$41.0805 | ≥$1.7117 | ≥124.1× | 95.4 |
| Task-driven | 9 | 0 | $0.8657 | $0.0361 | 2.6× | 23.0 |
| Task-driven + map | 7 | 3 | ≥$30.7763 | ≥$1.2823 | ≥93.0× | 73.3 |
| Task-driven + map + handoff | 7 | 4 | ≥$42.7540 | ≥$1.7814 | ≥129.2× | 120.7 |

The 144 runs recorded at least **$116.28** in model inference. Attempts that were interrupted and restarted add at least $0.04. The uncounted retries recorded at least $23.75 more. Costs include the runs that ended in an error, which spent money before they stopped. The ≥ symbol marks incomplete price receipts. Costs exclude infrastructure. Agent time excludes Harbor setup and grading. Runs that ended in an error stopped before finishing, so their times are not those of full attempts.

Grades were counted with [`docs/audit/r4_grades.py`](../../../../../docs/audit/r4_grades.py). Spend and time were computed with [`docs/audit/r4_costs.mjs`](../../../../../docs/audit/r4_costs.mjs), which uses the receipt accounting in `benchmark-history.mjs` on the original attempts only.

## Which setups solved each bug?

Read **across a row** to compare the six approaches on one challenge. Read **down a column** to see everything that setup solved or missed. The bugs are sorted by how many setups solved them.

**✓** solved · **×** missed · **× (error)** the run ended in an error and Harbor graded it 0.

> **Superseded grid image.** [The PNG grid](task-outcome-grid.png) is from the December 1 version. It counts retries and shows a pending cell, so it does not match the table below. It has not been regenerated.

| Bug | Standalone Pi | Standard | Standard + map | Task-driven | Task-driven + map | Task-driven + map + handoff |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| `core-14877` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `marimo-9626` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `ruff-25414` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `pyscn-500` | ✓ | ✓ | ✓ | ✓ | ✓ | × |
| `vize-1265` | ✓ | ✓ | ✓ | × | ✓ | ✓ |
| `typescript-go-4062` | × | ✓ | ✓ | ✓ | × (error) | ✓ |
| `arcadedb-4411` | ✓ | × | × (error) | ✓ | × (error) | ✓ |
| `fallow-821` | ✓ | × | ✓ | ✓ | × | × (error) |
| `gleam-5797` | ✓ | × | × | ✓ | × | × |
| `lisette-627` | × | × | × (error) | × | ✓ | ✓ |
| `marimo-9766` | × | ✓ | ✓ | × | × | × |
| `oxc-22623` | ✓ | × | ✓ | × | × | × |
| `fallow-824` | × | × | × | ✓ | × | × |
| `fallow-913` | ✓ | × | × (error) | × | × | × (error) |
| `lisette-491` | × | × | × | × | ✓ | × (error) |
| `base-ui-4903` | × | × | × | × | × | × |
| `fallow-762` | × | × | × | × | × | × |
| `lisette-657` | × | × | × | × | × | × |
| `marimo-9754` | × | × | × | × | × | × |
| `mikro-orm-7799` | × | × | × | × | × | × |
| `rewrite-7784` | × | × | × | × | × | × |
| `vinext-1371` | × | × | × | × | × | × |
| `vize-1281` | × | × | × | × | × | × |
| `vize-769` | × | × | × | × | × (error) | × (error) |

## Which bugs were solved and which were missed?

At least one setup solved **15 of 24 bugs**. The other 9 received a failing grade from all six setups.

| Outcome across the six setups | Bugs |
|---|---|
| All six solved (3) | `core-14877`, `marimo-9626`, `ruff-25414` |
| Some solved (12) | `arcadedb-4411`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `marimo-9766`, `oxc-22623`, `pyscn-500`, `typescript-go-4062`, `vize-1265` |
| All six missed (9) | `base-ui-4903`, `fallow-762`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` |

### Solved and missed by each setup

“Missed” means the official check returned a failing grade. It includes the runs that ended in an error, which are also listed in their own column.

| Setup | Solved | Missed | Of the missed, ended in an error |
|---|---|---|---|
| Standalone Pi | **10** · `arcadedb-4411`, `core-14877`, `fallow-821`, `fallow-913`, `gleam-5797`, `marimo-9626`, `oxc-22623`, `pyscn-500`, `ruff-25414`, `vize-1265` | **14** · `base-ui-4903`, `fallow-762`, `fallow-824`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `rewrite-7784`, `typescript-go-4062`, `vinext-1371`, `vize-1281`, `vize-769` | None |
| Standard | **7** · `core-14877`, `marimo-9626`, `marimo-9766`, `pyscn-500`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **17** · `arcadedb-4411`, `base-ui-4903`, `fallow-762`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | None |
| Standard + map | **9** · `core-14877`, `fallow-821`, `marimo-9626`, `marimo-9766`, `oxc-22623`, `pyscn-500`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **15** · `arcadedb-4411`, `base-ui-4903`, `fallow-762`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | **3** · `arcadedb-4411`, `fallow-913`, `lisette-627` |
| Task-driven | **9** · `arcadedb-4411`, `core-14877`, `fallow-821`, `fallow-824`, `gleam-5797`, `marimo-9626`, `pyscn-500`, `ruff-25414`, `typescript-go-4062` | **15** · `base-ui-4903`, `fallow-762`, `fallow-913`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `vinext-1371`, `vize-1265`, `vize-1281`, `vize-769` | None |
| Task-driven + map | **7** · `core-14877`, `lisette-491`, `lisette-627`, `marimo-9626`, `pyscn-500`, `ruff-25414`, `vize-1265` | **17** · `arcadedb-4411`, `base-ui-4903`, `fallow-762`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `typescript-go-4062`, `vinext-1371`, `vize-1281`, `vize-769` | **3** · `arcadedb-4411`, `typescript-go-4062`, `vize-769` |
| Task-driven + map + handoff | **7** · `arcadedb-4411`, `core-14877`, `lisette-627`, `marimo-9626`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **17** · `base-ui-4903`, `fallow-762`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `pyscn-500`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | **4** · `fallow-821`, `fallow-913`, `lisette-491`, `vize-769` |

## Which tasks changed the result

Read the comparison from left to right. A gain is a bug only the second setup solved. A loss is a bug only the first setup solved. Every row compares all 24 bugs.

| First setup → second setup | Bugs compared | Solves | Gained by the second setup | Lost by the second setup |
|---|---:|---:|---|---|
| Standalone Pi → Standard + map | 24 | 10 → 9 | `marimo-9766`, `typescript-go-4062` | `arcadedb-4411`, `fallow-913`, `gleam-5797` |
| Standard → Standard + map | 24 | 7 → 9 | `fallow-821`, `oxc-22623` | None |
| Standard → Task-driven | 24 | 7 → 9 | `arcadedb-4411`, `fallow-821`, `fallow-824`, `gleam-5797` | `marimo-9766`, `vize-1265` |
| Task-driven → Task-driven + map | 24 | 9 → 7 | `lisette-491`, `lisette-627`, `vize-1265` | `arcadedb-4411`, `fallow-821`, `fallow-824`, `gleam-5797`, `typescript-go-4062` |
| Task-driven + map → Task-driven + map + handoff | 24 | 7 → 7 | `arcadedb-4411`, `typescript-go-4062` | `lisette-491`, `pyscn-500` |

Standalone Pi and Standard + map shared seven solves. Some of these differences are runs that ended in an error rather than finished attempts. Standard + map lost `arcadedb-4411` and `fallow-913` that way. Task-driven + map lost `arcadedb-4411` and `typescript-go-4062` that way, and those are the handoff setup’s two gains over it. The handoff setup lost `lisette-491` that way.

In the earlier interrupted run, Standard without a map solved `fallow-821` and `oxc-22623`, the two bugs Standard + map gained here.

Task-driven changed the outcome on six bugs compared with Standard: it gained four and lost two. That is one attempt per setup, and the difference may not repeat.

### Earlier GVS5H run

The earlier interrupted run included the paper-inspired GVS5H setup. On the **23 bugs where both have a Harbor grade** in attempt 1, standalone Pi solved 10 and GVS5H solved 7. Two GVS5H runs ended in an error and were graded 0; the December 1 version left them out and compared 21 bugs, with the same solve counts. GVS5H has no grade for `typescript-go-4062`. These are separate runs from the six-setup comparison above. That run recorded no check events, so GVS5H ran without its verifier. It is not the paper’s GVS5H configuration.

- **GVS5H alone solved** `gleam-5797`, `pyscn-500`.
- **Standalone Pi alone solved** `fallow-821`, `lisette-491`, `marimo-9766`, `oxc-22623`, `ruff-25414`.

## What ran

The benchmark used SWE-rebench July 2026 revision `2026-07-r4`, Pi 1.7.0 and GPT-6 Luna at medium reasoning effort. All 24 tasks passed Harbor's controls. The untouched checkout scored 0 and the reference fix scored 1. Each setup received one attempt per task. Every grade comes from the official verifier. The task's agent, verifier and image-build time limits were lifted for every setup.

Eight of the ten errors occurred while Luna wrote file descriptions for the map. In the other two, Chungus sent Jev more text than it could accept in one request. In the handoff setup, Chungus allowed up to 4,096 tokens for selected files and findings in the next session’s instructions.

## Inspect or reproduce the comparison

> **Superseded dashboard.** [The HTML dashboard](history.html) is from the December 1 version. It uses retry grades in place of the errored runs and treats errored runs as ungraded, so its scores do not match this page. It has not been regenerated.

The dashboard compares matching attempts across the four saved runs. Its CSV export includes individual attempt measurements, receipt hashes and retry status.

The command below rebuilds the dashboard from saved run directories with the same retry substitution, so it does not reproduce the scores on this page. To check this page's numbers, run `python3 -I docs/audit/r4_grades.py` and `node docs/audit/r4_costs.mjs` from the repository root.

```sh
node research/round2/benchmark/benchmark-history.mjs /path/to/benchmarks /path/to/history.html
```

The [benchmark guide](../../README.md#multi-task-benchmark-history) describes how to refresh a local dashboard as new results arrive.
