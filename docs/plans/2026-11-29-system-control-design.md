# System Control: a repository map for Jev

Status: implementation and offline verification on `TJ/system-control`. The paid evaluations and benchmark are pending.

## Goal

Cut the exploration Luna does before and while it edits. In standalone Pi's
SWE-rebench runs so far, the median trial spent 43% of its cost before its
first edit (range 19–69%).

System Control keeps a map of the repository: one entry per file. At the start
of a task, Jev reads the task and one line per file, and predicts which files
matter. Luna starts from those files' entries and keeps all its tools, so a
wrong prediction costs only the exploration Luna would have done anyway.

## The map

One JSONL file per repository, commit and builder model:
`~/.cache/chungus/maps/<repo>/<commit>/<builder>.jsonl`. It is stored outside the
checkout, so it is never part of a patch.

The first line is a header: repository, commit, builder model, a hash of the
build prompt, and the build's token and cost receipts.

Each further line is one entry per tracked text file. Binary files are skipped.

```json
{
  "path": "src/pi/workspace.ts",
  "blob": "…the file's Git blob ID at this commit…",
  "purpose": "Copies the repository into a private Git snapshot and produces candidate patches.",
  "behavior": ["Runs git with a sanitized environment", "Never writes inside the source checkout"],
  "criticality": { "level": "high", "why": "Every repository run reads and writes through it." },
  "assumptions": ["Starts from a clean HEAD checkout", "git is on PATH"],
  "symbols": ["git", "openRepository", "repositoryPath", "Git could not … the repository snapshot"],
  "dependsOn": ["src/storage/runs.ts", "src/config.ts"],
  "usedBy": ["src/pi/repository.ts", "src/pi/harbor-workspace.ts"]
}
```

- **The builder model writes:**
  - `purpose`, in the words an issue would use, describing what the file does from the outside.
  - `behavior`.
  - `criticality`.
  - `assumptions`.
  - `symbols`: names an issue might mention, such as functions, classes, types, CLI flags, config keys, rule names and error messages.
  - `dependsOn`: the file's imports, as repository paths.
- **Code fills in:**
  - `path` and `blob`, the Git blob ID from `git ls-tree`. It is free to read on the host and in the trial container, and marks an entry as stale when its file changes.
  - `usedBy`, by reversing `dependsOn`.
  - A check of `dependsOn`. Paths that don't exist are dropped and counted.
- **All fields are kept to start.** The builder evaluation decides which ones Jev's line uses (see below).
- **Building:** small files are batched into one request. Each request returns one JSON entry per file. A file too large for the builder's context window gets an entry marked "too large to describe".

**Jev's line** is built from the entry:
`path — purpose · symbols`. A variant with criticality is
`path — purpose · criticality · symbols`.

**Luna receives** the full entries, but only for the files Jev selected.

## Where it sits in the pipeline

```
Before any run, once per repository + commit
  BUILD     builder model writes the map

Every run (runRepository, src/pi/repository.ts)
  open workspace → load map (commit must equal the task base; file hashes checked)
  LOCALIZE  Jev: task + one line per file → selected files
  pi-standard:     standard ──► MAINTAIN
  pi-gvs5h:        planner → brainstormer → [manager → worker:N ──► MAINTAIN]… → finalizer ──► MAINTAIN
  pi-task-driven:  (entry route) → planner → [pick task → LOCALIZE task → worker ──► MAINTAIN → (manager if blocked)]… → finalizer ──► MAINTAIN
```

- **Build** (`/chungus map build --model <model>`):
  - It runs from Pi as its own command, so keys come only from Pi's authentication.
  - It works on a shallow fetch of the task's base commit (`git fetch --depth=1 origin <commit>`), whose tracked files are identical to the trial container's checkout.
  - It runs before the benchmark. The benchmark's preparation phase only checks that a map exists for each task's base commit.
  - Each trial container receives a copy of the map, the same way `ChungusPi` copies `dist/src`.
  - The map's hash joins the implementation identity, so every trial uses the same map.
  - The build cost is reported as a separate one-time cost.
- **Localize:**
  - It runs right after the workspace opens, before entry routing, the planner or the standard role.
  - Candidates are one line per file, split across requests to fit Jev's 64,000-token window. Candidate IDs are file indexes, because a path can be longer than the 120-character ID limit.
  - Every file scoring at or above the decision threshold (0.6) is selected, with no fixed count.
  - The selected entries go into the first role's prompt as data, never as instructions.
  - In task-driven mode, it runs again for each worker task, using the task description, when the worker prompt is built (`prompt()` in `src/pi/task-driven.ts`).
- **Maintain:**
  - It hooks into `checkCandidate()` in `src/pi/repository.ts`, where a new revision is recorded (`committed?.digest !== candidate.digest`) and the changed files are known.
  - A `system-control` role, on a cheaper model, rewrites the changed files' entries. Code recomputes `usedBy`.
  - Map versions are saved per candidate digest under the run's attempt directory, so a rollback restores the matching map.
  - It finishes before the next role starts, and its calls are accounted like any other role's.

**Failures:**
- A missing map, or a map built for the wrong commit, when the configuration asks for one: a configuration error before any paid call.
- Jev or the System Control model failing after Pi's retries: an infrastructure error, not a silent skip.

**Configuration:** `research.systemControl`, with three settings:
- the map file;
- whether localization is on;
- the maintenance model.

The [fresh-role handoff decision](2026-11-29-fresh-role-handoff.md) defines
the opt-in joint ranking of file entries and task findings under one budget,
and the separate-ranking alternative.

## Choosing the builder model

- **Candidates:**
  - Astra (`gpt-6.2-astra`): $8 input / $40 output per million tokens.
  - Sol (`gpt-6.2-sol`): $2 / $10.
  - Terra (`gpt-6.1-terra`): $1 / $5.
  - Luna: $0.10 / $0.50.
  - A floor built with no model: paths, declared names and each file's leading doc comment. It has no import parsing, and no Git history, since shallow fetches don't include it.
- **Development set:** the 87 tasks in SWE-rebench release `2026-07-r4` that are not among the 24 benchmark tasks. The 24 stay untouched for the benchmark. This evaluation needs only the repository at its base commit, the issue text and the list of files the reference fix changes. It needs no Docker environment.
- **Step 0 (free):** measure each development repository's tracked text, broken down into source, tests, docs and generated or fixture files. That gives each model's exact build cost. If one category dominates the cost, decide then whether to describe it.
- **Main measure:** Jev gets the task and one builder's map. The score is:
  - the share of the reference fix's files that Jev selects (recall);
  - how many files it selects in total (fewer is less for Luna to read).

  The reference fix is used only for scoring, never shown to Jev or Luna.
- **Also measured:**
  - the accuracy of `dependsOn`, checked against parsed imports where they can be parsed;
  - entry length, which sets the size of Jev's requests;
  - build cost and time.
- **Jev's line:** each map is tested with and without `criticality`. That costs only Jev calls.
- **Maintenance:** apply each reference fix, have the maintenance model update the changed entries, and compare localization against a fresh build.
- **Decision:** the best localization per dollar.

## Then, the paid benchmark

`pi-standard` and `pi-task-driven`, each with and without the map, against
standalone Pi, on the 24 reviewed tasks. These land before it:

- **The `marimo-9754` line endings.** The check compares a hash of the
  instruction Harbor actually passes.
- **The `openrewrite-7784` pre-modified checkout.** Chungus starts from the
  checkout as Harbor prepared it, which is what standalone Pi sees, and its patch
  is applied to the working tree.
- **Resuming a cancelled benchmark.**

## Order of work

1. Step 0: the development set and size measurement.
2. The map format, validation and builder, tested offline with Pi's faux provider.
3. The localization evaluator.
4. The builder comparison (paid: builds and Jev calls).
5. Pipeline integration: localize and maintain, with configuration and tests.
6. The maintenance evaluation.
7. The paid benchmark.

Every step is test-first. Tests make no paid calls.

## Open questions

- **Jev's real price.** Pi's catalog lists Jev at $0, so receipts record its calls as free.
- **What to describe,** decided after step 0.
- **Which model maintains the map.** It may simply be the cheapest builder that scores well.
