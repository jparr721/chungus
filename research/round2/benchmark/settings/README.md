# Research variants as settings files

These are the research variants as ordinary Chungus settings files. Pass one to Chungus like any other settings
file:

```
/chungus --mode pi-task-driven --config research/round2/benchmark/settings/selected.json -- TASK
```

Every value the variant depends on is written out: none of them falls back to a `src/config.ts` default.
`tests/variant-settings.test.ts` loads every file through `loadConfig` and checks that nothing was filled in from
a default. The benchmark runs them through `{"settingsFolder": "settings", "modes": ["pi-task-driven"]}` in
`harbor-benchmark.json`.

What the files leave out, on purpose:

- **`repo` and `models`**: these come from your own setup. Two variants only do something when your repository has
  checks (see "Needs checks"); checks are specific to a repository, so they are not written here.
- **Budgets** (`maxCalls`, `maxRounds`, `timeoutMs`, `maxCostUsd`, `maxTokens`, `decision.maxCalls`): leaving one
  out is the only way to say "no limit", which is what every benchmark condition used.

## What "no settings file" means

The comparison column below is against Chungus with no settings file: edit any file, no checks, and context
management and the decision model off. With no `research` section, pi-task-driven uses the `src/config.ts`
scheduler defaults (`ordered`, manager on `blocked` with 1 retry, finalizer on, early stop, entry routing and
adaptive effort off), and rollback is on.

## The files

Every file is the `full` control plus the change in its row.

| File | Original id | What it changes compared with no settings file | Takes effect in | Needs checks | Needs a decision model |
| --- | --- | --- | --- | --- | --- |
| `full.json` | `full`; also `pi-standard`, `pi-single-budgeted`, `pi-gvs5h`, `pi-task-driven` (capability study) and `manager-reference` | Rollback off. Context handling on, in pass-through form: selection `full`, compaction `off`, no retrieval. Nothing is withheld or masked, but task notes and results reach the next role as hashed "context artifacts" instead of inline JSON, and every tool output is archived as an artifact. | pi-task-driven. pi-single-budgeted only through rollback, and only with checks. | No | No |
| `selected.json` | `selected` | Selection `heuristic`: a note or task result that shares no word with the next role's task is withheld from its handoff. | pi-task-driven | No | No |
| `selected-retrieval.json` | `selected-retrieval` | `selected` plus retrieval: up to 3 earlier notes or tool outputs that are no longer current but match the next task are added to its handoff, and roles get the `context_retrieve` tool. | pi-task-driven | No | No |
| `selected-mask.json` | `selected-mask` | `selected` plus compaction `mask`: tool outputs over 1000 characters, older than the two most recent, are cut to their head and tail with an artifact ID. | pi-task-driven | No | No |
| `selected-mask-retrieval.json` | `selected-mask-retrieval` | `selected-mask` plus retrieval, so a masked output can be read back by its ID. | pi-task-driven | No | No |
| `concise.json` | `concise` | Role guidance for worker, manager and finalizer: aim for at most 600 characters of notes and 300 of summary. | pi-task-driven | No | No |
| `unblock.json` | `unblock` | Order `unblock`: among ready tasks, the one most pending tasks depend on runs first. | pi-task-driven | No | No |
| `no-manager.json` | `no-manager` | Manager `never`: a task a worker reports blocked stays blocked. | pi-task-driven | No | No |
| `no-finalizer.json` | `no-finalizer` | Finalizer off: no repair role when checks still fail after every task is done. | pi-task-driven | **Yes**. Without checks the finalizer never runs, so this file behaves like `full.json`. | No |
| `decision-selection.json` | `decision-selection` (repository studies) | `selected-mask-retrieval` plus selection `decision`: the decision model scores each note, result and retrieved item, and only items scoring at least 0.6 are handed over. | pi-task-driven | No | **Yes** |
| `decision-selection-unmasked.json` | `decision-selection` (raw-code studies) | `selected-retrieval` plus selection `decision`; compaction stays off. | pi-task-driven | No | **Yes** |
| `decision-retention.json` | `decision-retention` | `selected-mask-retrieval` plus compaction `decision`: old tool outputs the decision model scores at least 0.6 stay in full, the rest are masked. | pi-task-driven | No | **Yes** |
| `decision-both.json` | `decision-both` | `selected-mask-retrieval` with both selection and compaction set to `decision`. | pi-task-driven | No | **Yes** |
| `entry.json` | `entry` | Entry routing: before planning, the decision model may send the task to a single standard role (standard must score at least 0.6 and beat task-driven). | pi-task-driven | No | **Yes** |
| `early-stop.json` | `early-stop` | Early stop: at each passing checkpoint the decision model may stop before the remaining tasks (stop must score at least 0.6 and beat continue). | pi-task-driven | **Yes**. The decision model is asked only at a checkpoint whose checks all pass, so without checks early stop never fires. | **Yes** |
| `heuristic-order.json` | `heuristic-order` | Order `decision` with decision mode `heuristic`: among ready tasks, the one sharing the most words with the notes and task runs first. | pi-task-driven | No | No (local word overlap) |
| `model-order.json` | `model-order` | Order `decision`: the decision model's highest-scored ready task runs first. The threshold is not applied here. | pi-task-driven | No | **Yes** |
| `adaptive-effort.json` | `adaptive-effort` | Effort `decision`: the decision model picks each role's thinking level from the listed levels its model supports. Below 0.6 a role keeps its configured level. | pi-task-driven | No | **Yes** |

"Needs a decision model" means TypeSafe's `jev-latest` through Pi's native classifier interface, which is a paid
service and needs its key in Pi. **No file takes effect in pi-standard or chungus-gorilla**: those modes read none of
these settings (see "What takes effect" below).

## Values that differ from `src/config.ts` defaults

| Value | In these files | `src/config.ts` default | Files |
| --- | --- | --- | --- |
| `research.rollback` | `false` | `true` | all |
| `research.decision.threshold` | `0.6` | `0.5` | all (used only by files with a decision model) |
| `research.context.minScore` | `0.6` | the decision threshold, so `0.5` | all (used only with selection or compaction `decision`) |
| `research.context.maxChars` | `1000000` | `32000` | all (it limits only `heuristic` and `decision` selection, and retrieval) |
| `research.scheduler.effortLevels` | `off`, `low`, `medium`, `high`, `xhigh`, `max` | `low`, `medium`, `high` | `adaptive-effort.json` (Luna's levels; each role keeps only the levels its own model supports) |
| `research.decision.model` | `typesafe/jev-latest` | none | the eight files marked "Needs a decision model" |
| `research.decision.mode` | `native-classifier` | `disabled` | same eight files |
| `research.decision.mode` | `heuristic` | `disabled` | `heuristic-order.json` |
| `research.roleGuidance` | 600 / 300 character targets | none | `concise.json` |

The other values written out match the defaults: `observationChars` 1000, `recentObservations` 2,
`retrievalLimit` 3, `managerRetries` 1.

## Not written

- `manager-cheap` (manager-model study): it replaces only the manager's model, and it needs a manager model. The
  benchmark never set one, and choosing one is a decision still to be made.
- `capability-cost-N`: same settings as `full.json` with a lower `maxCostUsd`. That is a budget, not a variant.
- The capability study's `pi-standard`, `pi-single-budgeted`, `pi-gvs5h` and `pi-task-driven` conditions, and
  `manager-reference`: they are `full.json` run with `--mode` set to that mode.

## What takes effect

Established with offline tests that drive the real repository modes through Pi's faux provider and a scripted
local decision model (`tests/features-context.test.ts`, `tests/features-decisions.test.ts`,
`tests/features-checks.test.ts`). Tests marked `todo` assert an effect the code accepts but never applies.

- **pi-task-driven** applies every setting above.
- **pi-standard** and **chungus-gorilla** ignore the whole `research` section (`src/pi/repository.ts`): they build no
  decision model (`startRepository` constructs it only for pi-task-driven), read no context, scheduler or rollback
  setting (`runRepository` reads the `research` section only in pi-task-driven, and rollback only in pi-task-driven
  and pi-single-budgeted), and limit context management and effort to roles other than `standard` (the context and
  effort handling in `runRepository` skips `standard`). Chungus accepts these files in those modes without a
  warning.
- In pi-task-driven, a task that entry routing sends to its `standard` role also loses compaction, retrieval and
  adaptive effort for that role (the same context and effort handling for `standard`).
- The finalizer, rollback and early stop act only on check results, so without checks none of them ever runs.
- With decision mode `heuristic`, entry routing, adaptive effort and early stop always abstain: the heuristic scores
  every route, level and stop as 0 (the heuristic fallback in `createDecisionRanker`). Ordering uses word overlap with the notes and task,
  and selection or compaction set to `decision` fall back to `heuristic` selection and `mask`.
- When every candidate scores below the threshold: selection `decision` hands over no notes, results or retrieved
  items at all; compaction `decision` masks everything it can, as `mask` does; entry routing keeps the task-driven
  scheduler; effort keeps each role's configured level; early stop continues. Ordering is the exception: it follows
  the scores even when all of them are below the threshold.
