# System Control Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Fix the benchmark's known Chungus failures, build System Control (a repository map Jev uses to point Luna at the right files), choose the map builder model on a held-out development set, and run the next benchmark with and without the map.

**Architecture:**
- A map is a JSONL file per repository, commit and builder: one header, then one entry per tracked file.
- Pure modules in `src/system-control/` parse, link and render it.
- A builder batches files into model requests through Pi, using the existing `RunContext.dispatch` receipts and Pi retry policy.
- Jev localizes through the existing `DecisionRanker`, with a new `file_relevance` purpose.
- The pipeline loads the map in `runRepository`, localizes before the first role (and per worker task in task-driven mode), and maintains it in `checkCandidate`.

**Tech stack:**
- TypeScript on Node 22.19+ with `node --test`, Bun for installs, Pi 1.7.0 (`@earendil-works/pi-ai`, `pi-coding-agent`).
- Python 3.13 in Harbor's venv for the benchmark runner.
- Git plumbing through `git()` in `src/pi/workspace.ts`.

**Design:** `docs/plans/2026-11-29-system-control-design.md`.

**Rules for every task:**
- **Test first:** watch the test fail, then make it pass.
- **Branch:** commit on `TJ/system-control` only.
- **Main checkout:** never touch `/Users/0xkato/Desktop/Hobby/chungus`, because the benchmark is running from it.
- **Credentials:** never write a key to a file or a manifest. Paid steps (marked **PAID**) need the user's confirmation, with a cost estimate shown first.

**Commands** (run from the worktree root, `~/.config/superpowers/worktrees/chungus/system-control`):
- Node tests: `node --experimental-strip-types --test tests/<file>.test.ts`
- All tests: `bun run typecheck && bun run test`
- Python: `cd research/round2/benchmark && ~/.local/share/uv/tools/harbor/bin/python -B -m unittest <module>`

---

## Phase 1: Fix the benchmark's known failures

### Task 1: Check the instruction Harbor actually passes (marimo-9754)

The cause:
- Harbor gives the agent `strip_canary(path.read_text())`, which turns CRLF into LF.
- The cohort's `statementSha256` hashes the raw file bytes.

**Files:**
- Modify: `research/round2/benchmark/inspect_swe_rebench.py` (task row: add `instructionSha256`)
- Modify: `research/round2/benchmark/swe-rebench-control-cohort.json` (add `instructionSha256` to all 24 rows; regenerate, don't hand-edit)
- Modify: `research/round2/benchmark/harbor_agent.py:105-107` (`run()` check)
- Test: `research/round2/benchmark/test_harbor_benchmark.py` (`ChungusAgentTest`)

**Step 1: Write the failing test.** Add it to `ChungusAgentTest`. Same setup as `test_any_reviewed_task_mode_and_configuration_with_only_the_decision_key_forwarded`, but:
- the instruction is `"line one\nline two\n"`;
- `task["instructionSha256"]` is `sha256("line one\nline two\n")`;
- `statementSha256` is the CRLF variant's hash.

Assert that the run proceeds, meaning `harbor-diagnostic.js` is invoked. Add a second assertion: a different instruction raises `ValueError("Instruction differs from the reviewed task statement")`.

**Step 2:** Run `python -B -m unittest test_harbor_benchmark.ChungusAgentTest`. Expected: FAIL. The current check compares against `statementSha256`.

**Step 3: Implement.**
- In `inspect_swe_rebench.py`, next to `statementSha256`, add `"instructionSha256": sha(official.instruction.encode("utf-8"))`. `official` is the Harbor `Task`.
- Regenerate the cohort rows' new field from the downloaded release: a one-off script over `~/.cache/chungus/benchmarks/swe-rebench-07-2026/<id>` using `Task(path).instruction`, run with Harbor's Python. Keep every other field byte-identical, and check with `git diff --stat`.
- In `harbor_agent.py` `run()`: `hashlib.sha256(instruction.encode()).hexdigest() != self.task["instructionSha256"]`.

**Step 4:** Tests pass. Then confirm on real data: for all 24 rows, `instructionSha256 == sha256(Task(pkg).instruction)`. Only `marimo-team__marimo-9754` differs from `statementSha256`.

**Step 5:** Commit: `fix: check the instruction Harbor passes, not the raw task file`.

### Task 2: Start from the checkout Harbor prepared (openrewrite-7784)

The cause:
- The openrewrite image ships with `settings.gradle.kts` modified.
- `resolveHarborRepository()` (`src/pi/harbor-workspace.ts:25`) requires `git diff --quiet HEAD`.
- Standalone Pi works on top of the modified file.

**Files:**
- Modify: `src/pi/harbor-workspace.ts`
- Modify: `research/round2/benchmark/harbor_agent.py` (the patch apply in `run()`)
- Test: `tests/harbor-workspace.test.ts`, `research/round2/benchmark/test_harbor_benchmark.py`

**Step 1: Write the failing tests** in `tests/harbor-workspace.test.ts`. The fixture is a Git repo with `a.txt` (committed as `one`) and `b.txt`. After the commit, the working tree has `a.txt` = `prepared`, which simulates the image.
- (a) `openHarborWorkspace` succeeds, and `read("a.txt")` returns `prepared`.
- (b) Editing only `b.txt` gives a patch that does not mention `a.txt`, and it applies with `git apply` on the prepared working tree.
- (c) Editing `a.txt` to `final` gives a patch whose preimage is `prepared`. After `git apply`, the working tree's `a.txt` is `final`.
- (d) The run records the pre-modified paths. `resolveHarborRepository` returns `{ root, base, prepared: ["a.txt"] }`.

**Step 2:** Run `node --experimental-strip-types --test tests/harbor-workspace.test.ts`. Expected: FAIL with "Git could not diff the repository snapshot".

**Step 3: Implement.**
- In `resolveHarborRepository`, replace the `diff --quiet` call with `git diff --name-only -z --no-ext-diff --no-textconv --ignore-submodules=all HEAD --`. Return the sorted list as `prepared`.
- In `openHarborWorkspace`, after building `original` from `ls-tree source.base`, overlay each prepared path with its working-tree content:
  - `git hash-object -w -- <path>` gives the oid, and the mode comes from `ls-files -s`;
  - a deleted path is removed from `original`.
- Build a start tree. Use a temporary index: `read-tree <base>`, `update-index --index-info` with the prepared entries, then `write-tree` → `startTree`.
- In `patch()`, use `startTree` wherever `source.base` is used, in both `read-tree` and `diff --cached`.
- `RepositorySource` gains `prepared?: readonly string[]`.
- `runRepository` emits `store.event("harbor_checkout_prepared", { paths })` when the list isn't empty.
- In `harbor_agent.py`, apply to the working tree as standalone Pi's edits are: `git apply --check -- {patch} && git apply -- {patch}`, with no `--index`. Update the Python test that asserts the command.

**Step 4:** All tests pass.

**Step 5:** Commit: `fix: start Chungus from the checkout Harbor prepared, as standalone Pi does`.

### Task 3: Resume a cancelled benchmark

**Files:**
- Modify: `extensions/native-benchmark.ts` (a `resume` plan path in `runHarborBenchmarkPhases`)
- Modify: `extensions/index.ts` (the `swe-rebench resume [DIR]` subcommand, defaulting to the most recent benchmark directory)
- Modify: `research/round2/benchmark/harbor_benchmark.py` (`live`: remove trial directories without `result.json` before scheduling)
- Test: `tests/native-benchmark.test.ts`, `research/round2/benchmark/test_harbor_benchmark.py`

**Step 1: Write the failing tests.**
- **Python:** `work_items` already skips settled trials. Add a test that an unsettled trial directory left by a cancel is removed and rescheduled, and that settled ones are kept.
- **TypeScript:** `resume` on a directory reruns only the live phase, with no prepare and no controls. It refuses when the implementation identity differs, and keeps the original `parallel` unless `--parallel` is given.

**Step 2:** Both fail.

**Step 3: Implement.** The new phase reuses the existing live helper, with keys only in the live environment as today. The confirm text shows the remaining trial count.

**Step 4:** All tests pass.

**Step 5:** Commit: `feat: resume a cancelled benchmark without repeating finished trials`.

### Task 4: Default parallelism (the user chooses the number)

Change `HARBOR_BENCHMARK.parallel` in `extensions/native-benchmark.ts` from 4 to the user's number. Docker has 16 CPUs, and each trial uses 1 CPU and 4 GB. Update the test that asserts the default and the README line. Commit: `chore: run N benchmark trials at once by default`.

---

## Phase 2: The map

### Task 5: Map format, links and Jev's line

**Files:**
- Create: `src/system-control/map.ts`
- Test: `tests/system-control-map.test.ts`

**Step 1: Write the failing tests.**

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { jevLine, linkEntries, parseMap, serializeMap, type MapEntry, type MapHeader } from "../src/system-control/map.ts";

const header: MapHeader = { kind: "chungus-system-map", version: 1, repository: "o/r", commit: "a".repeat(40),
  builder: "openai/gpt-6.2-sol", promptSha256: "b".repeat(64), files: 2, usage: null };
const entry = (path: string, dependsOn: string[] = []): MapEntry => ({ path, blob: "c".repeat(40), status: "described",
  purpose: `does ${path}`, behavior: [], criticality: { level: "low", why: "x" }, assumptions: [], symbols: ["f"], dependsOn, usedBy: [] });

test("a map round-trips and rejects a wrong file count", () => {
  const text = serializeMap(header, [entry("a.ts"), entry("b.ts")]);
  assert.deepEqual(parseMap(text).entries.map((e) => e.path), ["a.ts", "b.ts"]);
  assert.throws(() => parseMap(serializeMap({ ...header, files: 3 }, [entry("a.ts"), entry("b.ts")])), /file count/);
});

test("links drop unknown paths, count them, and reverse into usedBy", () => {
  const { entries, droppedLinks } = linkEntries([entry("a.ts", ["b.ts", "missing.ts", "a.ts"]), entry("b.ts")]);
  assert.deepEqual(entries[0]!.dependsOn, ["b.ts"]);
  assert.deepEqual(entries[1]!.usedBy, ["a.ts"]);
  assert.equal(droppedLinks, 2, "an unknown path and a self-link");
});

test("Jev's line has path, purpose and symbols; the variant adds criticality", () => {
  assert.equal(jevLine(entry("a.ts"), "plain"), "a.ts — does a.ts · f");
  assert.equal(jevLine(entry("a.ts"), "criticality"), "a.ts — does a.ts · low · f");
  assert.equal(jevLine({ path: "img.png", blob: "d".repeat(40), status: "binary" }, "plain"), "img.png — (binary)");
});
```

**Step 2:** Run `node --experimental-strip-types --test tests/system-control-map.test.ts`. Expected: FAIL, the module is missing.

**Step 3: Implement** `src/system-control/map.ts`:
- Types: `MapHeader` as in the test, and `MapEntry` with `status: "described" | "binary" | "too_large"`. The described fields are optional unless the status is `described`.
- `parseMap(text)`: JSONL. The first line is the header, every field is validated with `keys`/`requiredText` from `src/config.ts`, and paths go through `repositoryPath`. Paths must be unique and blobs 40 or 64 hex characters. `files` must equal the entry count.
- `serializeMap`: one `JSON.stringify` per line, in path order, ending with a newline.
- `linkEntries`: keep only `dependsOn` paths that exist in the map and aren't the file itself, de-duplicated and sorted. Count the rest as `droppedLinks`, and set `usedBy` by reversal.
- `jevLine(entry, variant)`: `path — purpose · [criticality ·] symbols.join(", ")`. Binary and too-large files render as `path — (binary)` or `path — (too large to describe)`.

**Step 4:** Tests pass.

**Step 5:** Commit: `feat: System Control map format, links and Jev's file line`.

### Task 6: Tracked files at a commit

**Files:**
- Create: `src/system-control/tree.ts`
- Test: `tests/system-control-tree.test.ts`

**Step 1: Write the failing tests** against a temporary Git repo with `src/a.ts`, `tests/a.test.ts`, `docs/x.md`, a binary `img.png` (contains NUL) and `package-lock.json`. Assert that `trackedFiles(repo, commit)` returns `{ path, blob, bytes, binary, category }` in path order, with these categories:
- `src/a.ts` → `source`
- `tests/a.test.ts` → `test`
- `docs/x.md` → `docs`
- `package-lock.json` → `generated`
- `img.png` → binary

**Step 2:** FAIL.

**Step 3: Implement.**
- `git ls-tree -r -l -z <commit>` gives mode, blob, size and path. Skip modes `120000` and `160000`.
- Read each blob with one `git cat-file --batch` process and stream the output through `git()` input. It's binary when the first 8,000 bytes contain a NUL.
- `category` is decided from the path by an ordered rule list:
  - lock files, `*.min.js`, `vendor/`, `third_party/`, `node_modules/`, `dist/`, `*.generated.*` and `*.snap` → `generated`;
  - paths matching `/(^|\/)(tests?|__tests__|spec|testdata|fixtures?)\//` or `*_test.go`, `*.test.*`, `*.spec.*`, `test_*.py` → `test`;
  - `*.md`, `*.rst`, `*.txt` and `docs/` → `docs`;
  - everything else → `source`.

  This is only for the step-0 report, never for excluding files.
- Also export `readBlobs(repo, blobs)` → `Map<blob, Buffer>` for the builder.

**Step 4:** PASS.

**Step 5:** Commit: `feat: list a commit's tracked files with size, binary flag and category`.

---

## Phase 3: Development set and step 0 (free)

### Task 7: Export the development set

The 87 tasks of release `2026-07-r4` that aren't in the cohort.

**Files:**
- Create: `research/system-control/prepare_devset.py`
- Create: `research/system-control/test_prepare_devset.py`
- Output, never committed: `~/.cache/chungus/system-control/devset.json`. It contains task statements and reference-fix file lists, which the cohort keeps out of Git.

**Step 1: Write the failing test** with a fixture release directory of 2 tasks. Each has `instruction.md` with CRLF and a `tests/config.json` with `repo`, `base_commit` and a `patch` touching `src/x.py` and `tests/test_x.py`. A cohort lists one of them. Assert that the output has only the other task, with:
- `statement` equal to Harbor's `Task(path).instruction` (LF);
- `goldFiles: ["src/x.py", "tests/test_x.py"]`, parsed from the `diff --git a/… b/…` headers, with both sides kept for renames and `/dev/null` dropped.

**Step 2:** FAIL.

**Step 3: Implement.** Use Harbor's Python and the `Task` class, as `inspect_swe_rebench.py` does. Verify the README hash of the release (`README_SHA256`) before reading, and write the output atomically with mode 0600.

**Step 4:** PASS. Run it on the real release and check that it prints `87 tasks, N repositories`.

**Step 5:** Commit: `research: export the held-out System Control development set`.

### Task 8: Fetch each base commit

**Files:**
- Create: `research/system-control/fetch.ts`
- Test: `tests/system-control-fetch.test.ts`

**Step 1: Write the failing test.** Use a local bare "remote" with two commits. `fetchCommit(cache, remoteUrl, commit)` creates `cache/<owner>__<repo>.git` once and makes `<commit>` available. A second call for another commit reuses the repo. A missing commit throws.

**Step 2:** FAIL.

**Step 3: Implement.** `git init --bare` once, then `git fetch --depth=1 --no-tags <url> <commit>`, using the existing `git()` with `GIT_ALLOW_PROTOCOL` set to `https:file` only in this call. Verify `cat-file -t <commit>` = `commit`. The CLI entry point loops over `devset.json` with a progress line and continues after a failure, listing failures at the end.

**Step 4:** PASS. Run it for real. It needs network, but it's free.

**Step 5:** Commit: `research: fetch development-set base commits as shallow bare repositories`.

### Task 9: Size and cost report

**Files:**
- Create: `research/system-control/sizes.ts`
- Test: `tests/system-control-sizes.test.ts`

**Step 1: Write the failing test.** For a fixture of two tasks' `trackedFiles` results and a price table, `costReport()` returns, per repository commit:
- bytes and estimated tokens per category, at 3 characters per token, the same conservative `CHARS_PER_TOKEN` as `src/decision.ts`;
- per model, an estimated input cost of tokens × input price, and an estimated output cost of described files × 150 tokens × output price.

Tasks that share a repository and commit are counted once.

**Step 2:** FAIL.

**Step 3: Implement.** Prices come from Pi's catalog through `ModelRegistry.find`, never hand-written. The report goes to `~/.cache/chungus/system-control/sizes.json` plus a printed table.

**Step 4:** PASS. Run it for real.

**Step 5:** Commit: `research: measure development-set repositories and estimate map build cost`.

**CHECKPOINT A:** show the user the size and cost table. They decide:
- which categories to describe;
- which builders to run;
- whether the cost is acceptable.

---

## Phase 4: The builder

### Task 10: Batched model builder

**Files:**
- Create: `src/system-control/build.ts`
- Test: `tests/system-control-build.test.ts` (uses Pi's faux provider, as `tests/pi.integration.test.ts` does)

**Step 1: Write the failing tests.**
- (a) Batching: requests fit 90% of the builder's context window, using `CHARS_PER_TOKEN` as in `requestGroups` (`src/decision.ts`). A file larger than one request becomes `too_large`, and binary files become `binary`. Neither is sent.
- (b) Each model reply must be a JSON array with exactly the requested paths and field types. Split malformed batches and retry an isolated file once with an explicit JSON example. If the second reply also fails validation, retain its path and blob as `description_failed`, record the reason, and continue. Both attempts contribute usage receipts.
- (c) Each dispatch goes through `run.dispatch("system-control:build", …)`, with a `describePiReply` receipt.
- (d) Transient provider failures retry with the `PI_RECOVERY` policy.
- (e) Finished batches are cached at `<cache>/batches/<sha256(model, promptSha256, blobs)>.json`. A rerun after a failure re-sends only the unfinished batches.
- (f) The final map has `usedBy` set by `linkEntries`, and the header's `usage` sums the receipts.

**Step 2:** FAIL.

**Step 3: Implement.**
- **Extract first.** Move `ask`'s retry loop from `src/decision.ts` into `src/provider-recovery.ts` as `withRecovery(attempt, recovery, contextWindow, signal, onRetry)`. `decision.ts` and `build.ts` both use it. Keep the `decision.test.ts` tests passing unchanged.
- **The system prompt** is fixed text, kept in `build.ts` and hashed into `promptSha256`. It describes each field:
  - `purpose`: from the outside, in the words an issue would use;
  - `behavior`;
  - `criticality` (low, medium or high, with why);
  - `assumptions`;
  - `symbols`: functions, classes, types, CLI flags, config keys, rule names, error messages;
  - `dependsOn`: repository paths this file imports.
- **The user message** is a JSON array of `{ path, content }`, marked as data, never instructions.

**Step 4:** PASS.

**Step 5:** Commit: `feat: build a System Control map with any Pi model, resumable per batch`.

### Task 11: The no-model floor

**Files:**
- Modify: `src/system-control/build.ts` (`buildFloor`)
- Test: same test file

**Step 1: Write the failing test.** For a TypeScript file with a leading `/** Doc */` and `export function foo`, a Python file with a docstring and `def bar`, a Go `func Baz`, a Rust `pub fn qux` and a Java `public class Q`, the expected entries are:
- `purpose` = the first doc-comment sentence, or `""`;
- `symbols` = the declared names;
- `dependsOn` = `[]`, and the other fields empty.

**Step 2:** FAIL.

**Step 3: Implement** with one regex table per language (go, java, python, rust, typescript), keyed by file extension.

**Step 4:** PASS.

**Step 5:** Commit: `feat: a no-model System Control floor from declared names and doc comments`.

### Task 12: Pi commands to build maps

**Files:**
- Modify: `extensions/index.ts`
- Create: `extensions/system-control.ts` (keeps `index.ts` from growing)
- Test: `tests/system-control-command.test.ts`

**Step 1: Write the failing tests.**
- `/chungus map build --repo DIR --commit SHA --model provider/id|none` writes `~/.cache/chungus/maps/<owner>__<repo>/<commit>/<provider>__<id>.jsonl`. The output directory is injectable in tests.
- `/chungus map build-devset --model …` shows the step-0 cost estimate and the task and repository counts, then asks `ctx.ui.confirm` before any paid call. Declining makes no call.
- `/chungus map build` is refused while any other Chungus run is active.

**Step 2:** FAIL.

**Step 3: Implement.** Builds run as an ordinary `startRun` run, so status, cancel and receipts work as for any run. Use the existing `launching`/`trackHarborRun` helpers in `extensions/index.ts`.

**Step 4:** PASS. Also run a manual smoke build with `--model none` on one development repository.

**Step 5:** Commit: `feat: /chungus map build and build-devset`.

---

## Phase 5: Localization and the builder comparison

### Task 13: `file_relevance` and `localize()`

**Files:**
- Modify: `src/decision.ts` (purpose and instruction)
- Create: `src/system-control/localize.ts`
- Test: `tests/system-control-localize.test.ts`

**Step 1: Write the failing tests** with a scripted `DecisionRanker`.
- `localize(rank, task, map, { variant, threshold }, signal)` sends candidates with IDs `f0…fN` and `jevLine` text.
- It returns the selected entries (score ≥ threshold) sorted by score, plus every score.
- A ranker reply missing an ID raises an error. It isn't silently skipped, matching the decision rules.
- The `file_relevance` instruction reads: "Is this file likely to need reading or changing to complete the task?"

**Step 2:** FAIL.

**Step 3: Implement.** Add `"file_relevance"` to `DecisionPurpose` and to `instructions`. `localize` is about 30 lines and reuses `rank`.

**Step 4:** PASS.

**Step 5:** Commit: `feat: Jev file localization over a System Control map`.

### Task 14: Evaluate a builder on the development set

**Files:**
- Extend: `extensions/system-control.ts` with `/chungus map evaluate --builder provider/id|none [--variant plain|criticality]`
- Create: `src/system-control/evaluate.ts`
- Test: `tests/system-control-evaluate.test.ts`

**Step 1: Write the failing tests.** For fixture tasks with `goldFiles` and a scripted ranker, the per-task result has:
- `recall` = selected gold files ÷ gold files present in the map;
- `selected` = the number of files selected;
- `missingGold`;
- Jev `requests`.

The summary has mean recall, the share of tasks with full recall, the median of `selected` and the map build cost. Gold files are read only by `evaluate.ts`, never passed to `localize()`.

**Step 2:** FAIL.

**Step 3: Implement.** Write `~/.cache/chungus/system-control/eval/<builder>/<variant>.json` and print a table.

**Step 4:** PASS.

**Step 5:** Commit: `feat: evaluate System Control localization on the development set`.

**CHECKPOINT B (PAID):** after the user confirms each builder's estimated cost:
1. Build the maps: none, Luna, Terra, Sol, Astra.
2. Evaluate both variants.
3. Show the user the comparison: recall, files selected, build cost and the cost per point of recall.
4. The user picks the builder, the Jev line variant and the maintenance model.

---

## Phase 6: The pipeline

### Task 15: Configuration

**Files:**
- Modify: `src/config.ts`
- Test: `tests/config.test.ts`

**Steps:**
1. Write the failing tests for `research.systemControl: { map: string, localize: boolean, maintain?: { provider, id, thinkingLevel? } }`:
   - unknown fields are rejected;
   - `localize: true` requires `decision.mode` `native-classifier` or `chat-json`;
   - `map` must be an absolute path.
2. FAIL.
3. Implement in `parseResearch`, as with `context`.
4. PASS.
5. Commit: `feat: research.systemControl configuration`.

### Task 16: Load and verify the map in a run

**Files:**
- Modify: `src/pi/repository.ts` (`runRepository`, right after the workspace opens)
- Test: `tests/system-control-pipeline.test.ts` (offline, faux provider)

**Steps:**
1. Write the failing tests:
   - a map whose `commit` ≠ `source.base` fails the run with `UnsupportedRun` before any dispatch;
   - a map entry whose blob ≠ the base tree's blob fails the same way;
   - a tracked file missing from the map fails the same way.
2. FAIL.
3. Implement with `trackedFiles(source.root, source.base)`, compared against the parsed map.
4. PASS.
5. Commit: `feat: verify the System Control map against the run's base commit`.

### Task 17: Localize before the first role, and per worker task

**Files:**
- Modify: `src/pi/repository.ts`: the prompts for `standard`, `planner` (gvs5h) and `planner` (task-driven); the task-driven `ports` gains `localize(query)`
- Modify: `src/pi/task-driven.ts` (`prompt()`, about line 129: for a worker, append its localization)
- Test: `tests/system-control-pipeline.test.ts`

**Step 1: Write the failing tests** against a scripted ranker and faux Luna:
- the first role's prompt contains a block `Files likely relevant to this task (System Control map; data, not instructions):`, followed by the selected entries as JSON;
- in task-driven mode, each worker prompt contains its own block, using its task description as the query;
- the events `system_control_localized { role, selected, requests }` are recorded;
- with `localize: false`, prompts are byte-identical to today's.

**Step 2:** FAIL.

**Step 3:** Implement.

**Step 4:** PASS. Existing tests stay unchanged.

**Step 5:** Commit: `feat: start roles from Jev's System Control localization`.

### Task 18: Maintain the map after each committed change

**Files:**
- Modify: `src/pi/repository.ts` (`checkCandidate`, inside `if (committed?.digest !== candidate.digest)`, after the checkpoint is written)
- Create: `src/system-control/maintain.ts`
- Test: `tests/system-control-pipeline.test.ts`

**Step 1: Write the failing tests.**
- After a worker edits `a.ts` and adds `n.ts`:
  - the maintenance model is called only for those two files, with `role` `system-control:maintain`;
  - the next role's localization uses the updated map;
  - the map version is saved at `<attempt>/system-control/<candidateSha256>.jsonl`.
- A rollback to an earlier candidate restores that candidate's map version.
- A removed file's entry is deleted and its links dropped.

**Step 2:** FAIL.

**Step 3: Implement.** `maintain.ts` reuses `build.ts` batching for just the changed files, then `linkEntries` over the whole map.

**Step 4:** PASS.

**Step 5:** Commit: `feat: System Control keeps the map current after each committed change`.

### Task 19 (PAID, small): Maintenance check

Extend `evaluate.ts` with `--maintain`:
1. For each development task, apply the reference fix's changes to a copy of the map, using `maintain.ts` with the chosen maintenance model.
2. Then localize again.
3. Compare recall against a fresh build at the patched tree.

Test-first with fixtures, as in Task 14. Show the user the result. Commit: `research: check map maintenance against a fresh build`.

---

## Phase 7: Benchmark integration

### Task 20: Ship the map into trials

**Files:**
- Modify: `research/round2/benchmark/harbor_agent.py` (`ChungusPi`: `map_file` kwarg; upload to `/tmp/chungus-diagnostic/map.jsonl` in `install`; pass `--map`)
- Modify: `src/harbor-diagnostic.ts` (`--map` flag, placed into `research.systemControl.map`)
- Modify: `research/round2/benchmark/harbor_benchmark.py` and `harbor_pair.py`:
  - `prepare` checks that a map exists for every task's base commit, for the chosen builder;
  - `implementation_identity` includes each map's sha256;
  - each condition records its `systemControl` setting.
- Test: `test_harbor_benchmark.py`, `tests/native-benchmark.test.ts`

**Steps:**
1. Write the failing tests:
   - a configuration with `systemControl` uploads that task's map and passes `--map`;
   - prepare refuses when a map is missing, naming the task;
   - the identity changes when a map changes.
2. FAIL.
3. Implement.
4. PASS.
5. Commit: `feat: give each benchmark trial its task's System Control map`.

### Task 21: The next benchmark's configurations and report

**Files:**
- Modify: `research/round2/benchmark/harbor-conditions.mjs`
- Modify: `research/round2/benchmark/study.mjs` (studies)
- Modify: `research/round2/benchmark/harbor_benchmark.py` (`summarize`: `mapBuildCostUsd` per configuration)
- Tests: `study.test.mjs`, `test_harbor_benchmark.py`

**Steps:**
1. Write the failing tests:
   - the plan has `native-pi`, `pi-standard`, `pi-standard-map`, `pi-task-driven` and `pi-task-driven-map`;
   - the studies are `versus-native-pi` for all four, and `map` (each mode with and without the map);
   - the summary reports the one-time map build cost separately from per-trial cost.
2. FAIL.
3. Implement.
4. PASS.
5. Commit: `research: the System Control benchmark configurations`.

**CHECKPOINT C:**
- Run the full test suite and CI's research replay.
- Push the branch, with the user's approval.
- After the current benchmark's first pass is cancelled, start the new benchmark from Pi on the user's command.

---

## Not in this plan

- Hiding keys from the process list. Harbor passes `-e KEY=value` to `docker compose exec`, so the fix belongs in Harbor.
- The 16-output and 2,000-character cutoffs for mid-run context decisions (`src/context.ts:80`, `:173`). That's a separate, labelled change if those configurations come back.
