# Chungus

Chungus is a Pi extension for GVS5H v2. It runs the reference coding scaffold and a repository adaptation that gives Pi's native agent loop scoped editing tools and public checks. It uses the model, thinking level, and provider credentials selected in Pi.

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

The experimental `--mode pi-task-driven` uses a validated dependency graph and deterministic ready-task scheduling with the same Pi runner and repository tools. It skips routine brainstorming and management; a blocked task may receive one manager-assisted retry, and failed public checks may trigger one finalizer within the round limit. Task completion reports are not proof of acceptance; frozen candidates remain independently graded. The original modes are unchanged.

Ledger snapshots retain their exact content in `attempts/initial/artifacts/ledger`, addressed by the SHA-256 hashes in the snapshot JSON. Candidate events record their parent digest, and `candidate/last-public-valid.json` references the latest changed patch with passing public checks. This is recoverable evidence; automatic rollback is not yet implemented.

Use `/chungus-cancel` to stop a run. The status, inspection and cancellation commands accept `RUN_ID --output DIR` for runs in a custom output directory. Repository artifacts default to `~/.cache/chungus/runs` and stay outside the source checkout. Repository checks run in a local OCI sandbox using a preloaded image pinned by digest.

## Run the paper scaffold

`gvs5h-v2` uses the reference prompts and tool-free role sequence. A task file can be plain text or JSON with `questionContent`, optional `starterCode`, and optional `publicSamples`. Live public stdin samples require an OCI sandbox configured in the policy. `single` runs the reference one-call baseline.

```text
/chungus --mode gvs5h-v2 --task-file /path/to/task.md --live
```

See the [upstream source and license](THIRD_PARTY_NOTICES.md).
