# SWE-rebench results, December 1, 2026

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

## Do the scores include the corrected runs?

Yes. The original run produced **134 grades**. Ten runs stopped on errors in Chungus before they produced a usable grade. We fixed Chungus and reran those ten. By 05:26 UTC on December 1, nine retries had a grade. **134 original + 9 completed retries = 143 of 144 grades.** Four retries solved the assigned bug and five received a failing grade. For each rerun, only its new grade counts toward the score.

| Setup that had errors | Original grades kept | Completed retries included | Score shown | Still pending |
|---|---:|---:|---:|---:|
| Standard + map | 9 solved out of 21 | 1 solved out of 3 | 10 / 24 | 0 |
| Task-driven + map | 7 solved out of 21 | 1 solved out of 2 | 8 / 23 | 1 |
| Task-driven + map + handoff | 7 solved out of 20 | 2 solved out of 4 | 9 / 24 | 0 |

The other three setups kept all 24 original grades each. The pending retry is `typescript-go-4062`. When it finishes with a grade, Task-driven + map will have either 8 or 9 solves out of 24. All other setup scores are settled for this run.

For example, Standard + map originally stopped on `arcadedb-4411` because Chungus sent Jev too much text at once. After we fixed that, the same setup ran again and passed the official check. It contributes **one** of the ten Standard + map solves.

## Results

Standalone Pi and Standard + map each solved **10 of 24**. They solved eight of the same tasks. Standard + map spent at least **$41.22** on its graded attempts, including **$39.84** building repository maps. Standalone Pi spent **$0.33**.

![Solved tasks and mean recorded inference cost for each of the six configurations](cost-and-outcomes.png)

| Setup | Bugs solved / graded | AI cost for graded runs | Average cost per graded run | Cost vs. Pi on the same bugs | Average minutes per graded run |
| --- | ---: | ---: | ---: | ---: | ---: |
| Standalone Pi | 10 / 24 | $0.3310 | $0.0138 | 1.0× | 5.3 |
| Standard | 7 / 24 | $0.4726 | $0.0197 | 1.4× | 14.3 |
| Standard + map | 10 / 24 | ≥$41.2225 | ≥$1.7176 | ≥124.5× | 100.1 |
| Task-driven | 9 / 24 | $0.8657 | $0.0361 | 2.6× | 23.0 |
| Task-driven + map | 8 / 23 | ≥$31.1312 | ≥$1.3535 | ≥100.2× | 83.0 |
| Task-driven + map + handoff | 9 / 24 | ≥$44.2557 | ≥$1.8440 | ≥133.7× | 133.2 |

The 143 graded attempts account for at least **$118.28** in model inference. Including recorded spend from original errors and interrupted attempts brings this run's total to at least **$125.96**. The ≥ symbol marks incomplete price receipts. Costs exclude infrastructure and the in-flight retry. The cost ratio compares each configuration with Pi on exactly the tasks graded for both. Agent time excludes Harbor setup and grading.

## Which setups solved each bug?

Read **across a row** to compare the six approaches on one challenge. Read **down a column** to see everything that setup solved or missed. The bugs are sorted by how many setups solved them.

**✓** solved · **×** missed · **pending** means the official check has yet to return a grade. [Download the grid as a PNG](task-outcome-grid.png)

| Bug | Standalone Pi | Standard | Standard + map | Task-driven | Task-driven + map | Task-driven + map + handoff |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| `core-14877` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `marimo-9626` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `ruff-25414` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `arcadedb-4411` | ✓ | × | ✓ | ✓ | ✓ | ✓ |
| `pyscn-500` | ✓ | ✓ | ✓ | ✓ | ✓ | × |
| `vize-1265` | ✓ | ✓ | ✓ | × | ✓ | ✓ |
| `fallow-821` | ✓ | × | ✓ | ✓ | × | ✓ |
| `typescript-go-4062` | × | ✓ | ✓ | ✓ | pending | ✓ |
| `gleam-5797` | ✓ | × | × | ✓ | × | × |
| `lisette-491` | × | × | × | × | ✓ | ✓ |
| `lisette-627` | × | × | × | × | ✓ | ✓ |
| `marimo-9766` | × | ✓ | ✓ | × | × | × |
| `oxc-22623` | ✓ | × | ✓ | × | × | × |
| `fallow-824` | × | × | × | ✓ | × | × |
| `fallow-913` | ✓ | × | × | × | × | × |
| `base-ui-4903` | × | × | × | × | × | × |
| `fallow-762` | × | × | × | × | × | × |
| `lisette-657` | × | × | × | × | × | × |
| `marimo-9754` | × | × | × | × | × | × |
| `mikro-orm-7799` | × | × | × | × | × | × |
| `rewrite-7784` | × | × | × | × | × | × |
| `vinext-1371` | × | × | × | × | × | × |
| `vize-1281` | × | × | × | × | × | × |
| `vize-769` | × | × | × | × | × | × |

## Which bugs were solved and which were missed?

At least one setup solved **15 of 24 bugs**. The other 9 received a failing grade from all six setups.

| Outcome across the six setups | Bugs |
|---|---|
| All six solved (3) | `core-14877`, `marimo-9626`, `ruff-25414` |
| Some solved (12) | `arcadedb-4411`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `marimo-9766`, `oxc-22623`, `pyscn-500`, `typescript-go-4062`, `vize-1265` |
| All six missed (9) | `base-ui-4903`, `fallow-762`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` |

### Solved and missed by each setup

“Missed” means the official check returned a failing grade. The pending TypeScript retry has its own column.

| Setup | Solved | Missed | Pending |
|---|---|---|---|
| Standalone Pi | **10** · `arcadedb-4411`, `core-14877`, `fallow-821`, `fallow-913`, `gleam-5797`, `marimo-9626`, `oxc-22623`, `pyscn-500`, `ruff-25414`, `vize-1265` | **14** · `base-ui-4903`, `fallow-762`, `fallow-824`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `rewrite-7784`, `typescript-go-4062`, `vinext-1371`, `vize-1281`, `vize-769` | None |
| Standard | **7** · `core-14877`, `marimo-9626`, `marimo-9766`, `pyscn-500`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **17** · `arcadedb-4411`, `base-ui-4903`, `fallow-762`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | None |
| Standard + map | **10** · `arcadedb-4411`, `core-14877`, `fallow-821`, `marimo-9626`, `marimo-9766`, `oxc-22623`, `pyscn-500`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **14** · `base-ui-4903`, `fallow-762`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `mikro-orm-7799`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | None |
| Task-driven | **9** · `arcadedb-4411`, `core-14877`, `fallow-821`, `fallow-824`, `gleam-5797`, `marimo-9626`, `pyscn-500`, `ruff-25414`, `typescript-go-4062` | **15** · `base-ui-4903`, `fallow-762`, `fallow-913`, `lisette-491`, `lisette-627`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `vinext-1371`, `vize-1265`, `vize-1281`, `vize-769` | None |
| Task-driven + map | **8** · `arcadedb-4411`, `core-14877`, `lisette-491`, `lisette-627`, `marimo-9626`, `pyscn-500`, `ruff-25414`, `vize-1265` | **15** · `base-ui-4903`, `fallow-762`, `fallow-821`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | **1** · `typescript-go-4062` |
| Task-driven + map + handoff | **9** · `arcadedb-4411`, `core-14877`, `fallow-821`, `lisette-491`, `lisette-627`, `marimo-9626`, `ruff-25414`, `typescript-go-4062`, `vize-1265` | **15** · `base-ui-4903`, `fallow-762`, `fallow-824`, `fallow-913`, `gleam-5797`, `lisette-657`, `marimo-9754`, `marimo-9766`, `mikro-orm-7799`, `oxc-22623`, `pyscn-500`, `rewrite-7784`, `vinext-1371`, `vize-1281`, `vize-769` | None |

## Which tasks changed the result

Read the comparison from left to right. A gain is a bug only the second setup solved. A loss is a bug only the first setup solved. Each row uses bugs with an official grade from both setups.

| First setup → second setup | Bugs compared | Solves | Gained by the second setup | Lost by the second setup |
|---|---:|---:|---|---|
| Standalone Pi → Standard + map | 24 | 10 → 10 | `marimo-9766`, `typescript-go-4062` | `fallow-913`, `gleam-5797` |
| Standard → Standard + map | 24 | 7 → 10 | `arcadedb-4411`, `fallow-821`, `oxc-22623` | None |
| Standard → Task-driven | 24 | 7 → 9 | `arcadedb-4411`, `fallow-821`, `fallow-824`, `gleam-5797` | `marimo-9766`, `vize-1265` |
| Task-driven → Task-driven + map | 23 | 8 → 8 | `lisette-491`, `lisette-627`, `vize-1265` | `fallow-821`, `fallow-824`, `gleam-5797` |
| Task-driven + map → Task-driven + map + handoff | 23 | 8 → 8 | `fallow-821` | `pyscn-500` |

Standalone Pi and Standard + map shared eight solves. Splitting Standard into fresh sessions changed the outcome on six bugs. Task-driven gained four and lost two. The two comparisons covering 23 bugs both exclude `typescript-go-4062`.

### Earlier GVS5H run

The earlier interrupted run included the paper-inspired GVS5H setup. On the **21 bugs graded for both** in attempt 1, standalone Pi solved 10 and GVS5H solved 7. These are separate runs from the six-setup comparison above.

- **GVS5H alone solved** `gleam-5797`, `pyscn-500`.
- **Standalone Pi alone solved** `fallow-821`, `lisette-491`, `marimo-9766`, `oxc-22623`, `ruff-25414`.

## What ran

The benchmark used SWE-rebench July 2026 revision `2026-07-r4`, Pi 1.7.0 and GPT-6 Luna at medium reasoning effort. All 24 tasks passed Harbor's controls. The untouched checkout scored 0 and the reference fix scored 1. Each configuration received one attempt per task. The retries replaced selected Chungus errors with attempts using a corrected implementation. Each settled grade comes from the official verifier.

Eight of the ten original errors occurred while writing file descriptions. In the other two, Chungus sent Jev more text than it could accept. In the handoff setup, Chungus allowed up to 4,096 tokens for selected files and findings in the next session’s instructions.

The results describe a single attempt per configuration on this cohort. Differences in solved tasks also reflect run-to-run variation. The dashboard records both the original and retry implementation fingerprints.

## Inspect or reproduce the comparison

Download [the self-contained HTML dashboard](history.html) and open it locally. Select a configuration or task to compare matching attempts across the four saved runs. The task matrix shows every outcome. The CSV export includes individual attempt measurements, receipt hashes and retry status.

To regenerate a current dashboard from saved run directories, run this command from the repository root. The input directory should contain the original benchmark folders and their sibling `retries/` folder.

```sh
node research/round2/benchmark/benchmark-history.mjs /path/to/benchmarks /path/to/history.html
```

The HTML bundled here preserves the measurements at the time above. The [benchmark guide](../../README.md#multi-task-benchmark-history) describes how to refresh a local dashboard as new results arrive.
