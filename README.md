# Chungus

Chungus is a native Pi extension for research on coding-agent orchestration and context management. It preserves the GVS5H v2 reference and standard Pi controls, and adds configurable task-driven scheduling, context policies and advisory decision models. It uses Pi's model catalog and authentication.

## Load the plugin

Use Pi `1.7.0` and Node `>=22.19.0`.

```sh
npm ci
npm run build
pi -e "$PWD/dist/extensions/index.js"
```

To make Chungus available in later Pi sessions, run `pi install "$PWD"` from the built checkout.

## Run a repository task

Put a tool policy in `.chungus.json` at the Git checkout root or pass it explicitly with `--config`. Start from [the example policy](configs/repo-v2.json) and set the editable paths and optional named checks to match the repository. Work starts from the clean `HEAD` snapshot. Select your model and thinking level in Pi before invoking Chungus.

```text
/chungus --config /path/to/policy.json --live --allow-private-repo -- Fix the task
/chungus-status
/chungus-inspect
```

The default mode, `pi-gvs5h`, runs the planner, brainstormer, manager, workers, and finalizer as fresh native Pi agent loops. Use `--mode pi-standard` for one Pi loop with the same workspace and tools. Repository results include the frozen patch and check receipts. If the shared tool budget runs out, Pi can surface an unchanged checkpoint that already passed the configured checks.

The experimental `--mode pi-task-driven` uses a validated dependency graph and configurable ready-task scheduling with the same Pi runner and repository tools. It skips routine brainstorming and management; bounded manager retries and finalization are optional. `pi-single-budgeted` uses the same standard role to recover missing candidates, repair failed checks, or perform one bounded review when no repair was needed (fresh sessions, not a persistent conversation). Task completion reports are not proof of acceptance; frozen candidates remain independently graded. Original control strategies remain available; provider retries are explicitly disabled and role timeouts enforced across repository modes for matched accounting.

Ledger snapshots and retained observations preserve exact content in `attempts/initial/artifacts/ledger`, addressed by SHA-256. Candidate events record their parent digest, and `candidate/last-public-valid.json` references the latest changed patch with passing public checks. Task-driven rollback restores, hash-checks and re-verifies that workspace checkpoint after a regression, reopening later task reports; the outcome remains incomplete. Every mode can submit its last settled candidate when a budget expires; task-driven and budgeted single-role modes may retain an earlier public-valid checkpoint when rollback is enabled. Submitted artifacts have an explicit digest verified before grading; infrastructure-error or cancelled runs are not graded from incidental files. Without configured checks, candidates are unverified, not public-valid.

Use `/chungus-cancel` to stop a run. The status, inspection and cancellation commands accept `RUN_ID --output DIR` for runs in a custom output directory. Repository artifacts default to `~/.cache/chungus/runs` and stay outside the source checkout. Repository checks run in a local OCI sandbox using a preloaded image pinned by digest.

## Configure an experiment

Start with [configs/research.json](configs/research.json), which uses the host's selected model, deterministic policies and no auxiliary model calls. Supply your repository's actual paths, named public checks and OCI image; the example deliberately has no checks. Use an explicit configuration path outside the target checkout, so the source remains clean.

```text
/chungus --mode pi-task-driven --config /path/to/research.json --live --allow-private-repo -- Fix the task
```

| Configuration | Options |
|---|---|
| `models.default`, `models.roles` | `{ "provider": "…", "id": "…", "thinkingLevel": "medium" }`; exact role override, then role prefix (e.g. `worker`), then default, then Pi host selection |
| `research.scheduler.order` | `ordered`, `unblock`, `decision` (rank ready tasks only) |
| `research.scheduler.manager`, `managerRetries`, `finalizer` | `blocked` or `never`; bounded retries; optional finalizer |
| `research.scheduler.entryRouting`, `earlyStop`, `effort`, `effortLevels` | Opt-in model-guided routing, incomplete early stop and supported effort selection; fixed effort by default |
| `research.context.selection` | `full`, `heuristic`, `decision`; `maxChars` bounds the handoff in characters, not provider tokens |
| `research.context.compaction` | `off`, `mask`, `decision`; `observationChars`, `recentObservations`, `minScore` control selective observation masking |
| `research.context.retrieve`, `retrievalLimit` | Optional bounded lexical/exact-ID recall from immutable sources, including a paginated read-only `context_retrieve` tool |
| `research.decision` | `disabled`, `heuristic`, `native-classifier`, `chat-json`; explicit model for paid modes, `maxCalls`, `threshold` |
| `research.roleGuidance` | Additional planner/worker/manager/finalizer prompt text, e.g. concise handoff generation |
| `research.rollback` | Whether task-driven and budgeted single-role recovery can select earlier public-valid checkpoints |
| `singleReview` | Default `true`: allow one same-role review if no repair was needed; `false` for the repair-only comparison |
| `publicSamplePolicy` | `strict` requires successful exit and matching output; `reference` preserves pinned GVS5H semantics (default for `gvs5h-v2`) |
| `maxCalls`, `maxRounds`, `maxTokens`, `maxCostUsd` | Shared dispatch and round limits; optional settled usage limits |

The `research` policies apply to task-driven modes, except rollback also applies to budgeted single-role controls. Tool-observation compaction and the explicit recall tool apply to repository agents; raw-code roles use handoff selection and automatic retrieval. The implementation logic lives in `src/pi/task-driven.ts`, `src/context.ts`, and `src/decision.ts`; configure those policies independently before changing code. For model-guided context selection, for example, set these fields within the research config (replace the provider and ID with an available Pi **classifier** model):

```json
{
  "decision": {
    "mode": "native-classifier",
    "model": { "provider": "your-provider", "id": "your-classifier" },
    "maxCalls": 12,
    "threshold": 0.6
  },
  "context": { "selection": "decision", "compaction": "decision", "minScore": 0.6, "retrieve": true },
  "scheduler": { "order": "decision" }
}
```

The decision service scores supplied eligible IDs; deterministic code retains authority over scheduling, constraints and execution. Invalid scores or decision-call caps use an explicit deterministic fallback. No classifier training is needed. Compaction currently means non-destructive, source-linked masking of old tool observations, not LLM summary generation or Pi's persisted session compaction. Recent tool groups, errors, instructions and original messages are retained.

`maxCalls` gates Chungus dispatches; optional `maxTokens` and `maxCostUsd` stop on settled provider usage and reject unknown usage. A single already-dispatched request can exceed these thresholds; they are not guaranteed hard spending caps. `usage.json` and events retain billed/estimated costs and unknowns separately.

## Run the paper scaffold

`gvs5h-v2` uses the reference prompts and tool-free role sequence. A task file can be plain text or JSON with `questionContent`, optional `starterCode`, and optional `publicSamples`. Live public stdin samples require an OCI sandbox configured in the policy. `single` runs the reference one-call baseline.

`task-driven-raw` applies the new scheduler to the same programming problem and frozen Python solution artifact, without repository tools. `single-budgeted` starts with the exact one-call baseline prompt, then uses the same single role for bounded missing-candidate recovery, repair or self-review. Both default to strict sample verification. For a verifier-matched reference comparison, explicitly set `publicSamplePolicy: "strict"` in the `gvs5h-v2` condition; its default retains the pinned paper behavior. These are separately named research conditions, not changes to reference GVS5H.

```text
/chungus --mode gvs5h-v2 --task-file /path/to/task.md --live
```

See the [upstream source and license](THIRD_PARTY_NOTICES.md).

## Headless runs and evaluation

After building, run `npm run chungus -- --help`. The CLI's provider/model arguments name an available Pi chat model; configuration can override it per condition or role. Live inference always requires `--live` (and repository work requires `--allow-private-repo`).

```sh
npm run chungus -- run --provider PROVIDER --model MODEL --mode pi-task-driven --repo /path/to/repo --task-file /path/to/task.txt --config /path/to/research.json --live --allow-private-repo
npm run chungus -- benchmark --provider PROVIDER --model MODEL --manifest /path/to/manifest.json --output /path/to/runs --live
```

The benchmark runner freezes task/config bytes, model/runner identity, repository commits and grading identity, pairs independent attempts across conditions, persists frozen candidates and resumes without re-dispatching claimed attempts. The CLI's built-in `candidate-sha256-v1` grader is for exact expected-artifact fixtures; real external coding benchmarks must supply an independent grader through `runBenchmark`. Hidden labels are never passed to agent calls. A manifest has `schemaVersion: 1`, `repetitions`, `graderId`, `tasks` (`id`, `taskFile`, `expectedCandidateSha256`; also `repo` and `baseCommit` for repository tasks) and `conditions` (`id`, `mode`, `configFile`). Use actual SHA-256 hashes and paths relative to the manifest; keep raw and repository tasks separate.

Run `npm test` for offline fixtures and `npm run typecheck && npm run build` with the pinned dependencies installed. Tests never make live model requests. The real Pi faux integration test explicitly skips only when the required packages are absent.
