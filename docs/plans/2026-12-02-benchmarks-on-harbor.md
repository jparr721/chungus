# Benchmarks on Harbor Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** One benchmark runner, the Harbor runner, runs SWE-rebench and LiveCodeBench. The second LiveCodeBench path is deleted. Each unsolved trial is classified as a model, harness or provider failure, and resume reruns only unfinished and provider-failed trials.

**Architecture:**
- The Harbor runner (`research/round2/benchmark/harbor_benchmark.py`) stays the only runner. A benchmark settings file names its kind (`"benchmark": "swe-rebench"` or `"livecodebench"`). One module per kind supplies the tasks:
  - `swe_rebench.py` checks the downloaded release and packages its tasks;
  - `livecodebench.py` builds Harbor task folders from the pinned dataset.
- Prepare, controls, live, resume and report are shared and work the same way for both kinds.
- Every Chungus trial runs `node dist/src/cli.js run ...`, the command a user runs.
- A LiveCodeBench task is an ordinary Harbor 0.27.0 task folder:
  - its environment holds the LiveCodeBench folder that Chungus works in;
  - its separate verifier grades `solution.py` with the official evaluator on the full hidden tests.
- The paper's two arms are ordinary settings files (`configs/paper-lcb-single.json`, `configs/paper-lcb-gvs5h.json`).
- The runner classifies each trial from two records:
  - Harbor's receipt (`result.json`);
  - the agent's own final record (Chungus's `status.json` state, or standalone Pi's JSON event stream).
- Resume reruns cancelled, interrupted and provider-failed trials, and nothing else.
- The Pi extension calls the runner for every benchmark command: full, controls, resume and review. It keeps no benchmark logic of its own.

**Tech Stack:**
- Python 3.13 inside Harbor 0.27.0's uv tool environment (`~/.local/share/uv/tools/harbor/bin/python`), tested with `unittest`.
- TypeScript on Node (`--experimental-strip-types`), tested with `node:test`.
- Pi 1.7.0.
- Docker, used by Harbor only. Nothing in this plan runs Docker or a model; tests use fixtures and mocks.

**Baseline:** `b30e579` on `TJ/one-chungus-bench`. That is `9d52f70` plus the two plan documents, so every code line reference below is the same at `9d52f70`, the one-plugin plan's baseline. Tasks scheduled after one-plugin tasks say what state they assume.

**Commands:**
- TypeScript: `npm test`, `npm run typecheck`, `npm run build`. One file: `node --experimental-strip-types --test tests/X.test.ts`.
- Python: `cd research/round2/benchmark && ~/.local/share/uv/tools/harbor/bin/python -B -m unittest discover -p 'test_*.py'`. One file: `... -m unittest test_outcomes -v`.
- Every commit leaves all of these green.

---

## Verified facts this plan relies on

1. **The Harbor 0.27.0 task folder** (installed at `~/.local/share/uv/tools/harbor/lib/python3.13/site-packages/harbor`):
   - `models/task/paths.py:14-29` (`TaskPaths`) lists the parts of a task folder:
     - `instruction.md`;
     - `task.toml`;
     - `environment/` with a `Dockerfile` or `docker-compose.yaml`;
     - `solution/solve.sh`, which the oracle agent copies to `/solution`;
     - `tests/test.sh`, which the verifier copies to `/tests`.
   - `models/task/task.py`: `is_valid_dir` (101-139) needs `task.toml` and an `environment/` folder. `_validate_tests` (160-186) needs `instruction.md` and `tests/test.sh` unless the verifier image is bundled. `checksum` (245-268) is a dirhash of the folder.
   - `models/task/config.py`:
     - `TaskConfig` (853-879) has `schema_version` "1.4", `task` (a `PackageInfo` `org/name`, 289-337), `metadata`, `verifier`, `agent`, `environment`, `solution` and `artifacts`;
     - `NetworkMode` is `no-network`, `public` or `allowlist` (40-45);
     - `VerifierConfig.environment_mode` is `shared` or `separate` (580-612).
   - `models/task/verifier_mode.py:15-140`: a `tests/Dockerfile` makes the verifier a separate, bundled image. The image then owns `/tests/test.sh`, so nothing is uploaded (`verifier/verifier.py:126-133`).
   - `trial/artifact_handler.py:178-199`: a declared artifact such as `/workspace/solution.py` is recreated at the same path in a separate verifier.
   - `verifier/verifier.py:198-310`: the verifier runs `test.sh` and reads `/logs/verifier/reward.txt` or `reward.json`.
   - `models/trial/config.py:237-239`: a trial's `EnvironmentConfig.mounts` apply "for the agent environment only". `ServiceVolumeConfig` (48-55) takes `{"type": "bind", "source", "target"}`.
2. **Harbor still grades after most agent errors.**
   - `trial/single_step.py:74-92`: an agent exception is recorded, and the verifier still runs when the exception's policy has `should_grade`.
   - `models/trial/error_policy.py:37-106`: `NonZeroAgentExitCodeError` has `should_grade=True, has_valid_reward=True`. The `Api*Error` group has `should_grade=True, has_valid_reward=False`. `AgentAuthenticationError` has `should_grade=False`.
3. **Chungus's exit code reaches Harbor.**
   - `agents/installed/base.py:1078`: `exec_as_agent` runs every command under `set -o pipefail`, so the `| tee` in `harbor_agent.py:177` does not hide Chungus's exit.
   - `src/cli.ts:126`: Chungus exits 2 for every state other than `completed`.
   - Harbor maps a failed command to a regex-chosen class over its output (`base.py:1006-1042`, `ERROR_PATTERNS` from 503).
   - So a Chungus trial that ended `budget_exhausted` and was graded 0 is reported as a harness error today, by `outcome` in `harbor_benchmark.py:351-356`. This plan fixes that misclassification.
4. **Standalone Pi exits 0 on a provider failure in JSON mode.**
   - `pi-coding-agent/dist/modes/print-mode.js:117-140` sets a failing exit code only in text mode.
   - Its provider retries appear only in the event stream that Harbor saves as `agent/pi.txt` (Harbor's `agents/installed/pi.py` drops only `message_update` lines):
     - `auto_retry_start {attempt, maxAttempts, delayMs, errorMessage}` (`core/agent-session.js:3212`);
     - `auto_retry_end {success:false, attempt, finalError}` once retries stop (1623-1630);
     - `finalError: "Retry cancelled"` when retries are aborted (3189).
5. **Chungus records its final state.**
   - `RunState` is defined at `src/storage/runs.ts:9`. `RunStore.finish` (157-164) writes it to `status.json`, and the state is chosen at `src/run.ts:172-175`.
   - `harbor_agent.py` copies `status.json` to the trial's `agent/chungus-status.json` (27-28) and sets `agent_result.metadata.chungus.state` (191-203).
6. **When a Chungus failure is transient, the retries ran out.**
   - In `src/pi/session.ts:269-283`, the loop leaves on a transient failure only after `recovery.maxRetries`.
   - `withRecovery` (`src/provider-recovery.ts:32-41`) returns a transient failure only when `failures >= maxRetries`.
7. **Chungus reads one settings file:** `--config`, else `$CHUNGUS_CONFIG`, else `DIR/.chungus.json` (`src/application.ts:15-17`). `harbor_agent.py:170-174` passes `--config` whenever the setup has a settings file.
8. **Chungus checks need an OCI runtime.**
   - Checks run only through `runOci`, with `docker` as the default runtime (`src/verification/oci.ts:223`) and `--pull=never` (157-159).
   - They need `sandbox.image` (`src/config.ts:89, 257-260`).
   - A Harbor task container has neither unless the task gives it one.
9. **A trial is settled once its receipt exists** and is not `CancelledError` (`harbor_benchmark.py:288-304`). Before a rerun, the old folder is renamed `*.interrupted-<uuid>` (307-311).
10. **The LiveCodeBench pins already exist as data.**
    - `reference/manifest.json` → `liveCodeBench` pins the repository, the revision `0fe84c39…`, `test5.jsonl` and `test6.jsonl` (sha256 and bytes), the ordered IDs file `lcb100_hardest_v6.json` and the expected counts (100 / 73 stdin / 27 functional).
    - `lcb-smoke.json` pins the same repository, revision and `test6.jsonl`.
11. **`lcb_grade.py` was never built or run** (`research/round2/benchmark/README.md:124`). The smoke path graded three sampled hidden tests with its own harness (`prepare_lcb_smoke.py:224-238`). It never used the full hidden tests.
12. **The paper's port runs only stdin public samples** (`src/verification/public-samples.ts:77`). A functional (LeetCode) problem has no checks (one-plugin plan, Risk 11).
13. **The two keys the variant files carry are unread by the modes they run in.**
    - `singleReview` is read only by `pi-single-budgeted` (`src/pi/repository.ts:313`, `!== false`, so `true` is the default) and the raw modes.
    - `publicSamplePolicy` is read only by `gvs5h-v2`, the raw modes and best-of-N (`src/run-reference.ts:68,121`, `src/run-raw.ts:301`, `src/run-best-of-n.ts:48`).

## Decisions this plan makes (the owner can veto any of them)

- **Outcome labels.** There are four: `solved`, `model failure`, `harness failure` and `provider failure`. "harness error" becomes "harness failure".
- **A provider failure that still solved is `solved`.** Harbor's grade 1 wins over everything else. A provider failure is rerun only when it did not solve.
- **A Chungus `budget_exhausted` run graded 0 is a model failure.** The run ended normally inside the limits its settings set, and a user would see the same thing.
- **For a Chungus trial, Chungus's recorded state decides, not the class Harbor guessed from its output.** Harbor's regex can only see Chungus's exit-2 text (Fact 3), so the runner does not use Harbor's exception class for Chungus trials. Other Harbor exceptions still make a harness failure when there is no grade.
- **(Overridden by the owner's answers below.) Standalone Pi is not in the LiveCodeBench default setups.** The paper's problem prompt asks for a code block in the reply, not a file, so standalone Pi would always score 0. Anyone who wants it can add `{"id": "pi", "agent": "pi"}` to the settings.
- **Plan `schemaVersion` becomes 3.** Old runs cannot be resumed (the implementation fingerprint changes anyway). `benchmark-history.mjs` lists schema-2 runs as skipped. Their pages stay in `snapshots/2026-12-01/`.
- **Every image a LiveCodeBench task uses is named in its settings file and must be pinned by digest.** `prepare` refuses a tag-only image.
- **Nothing in the dataset path is capped.** The shards are pinned by SHA-256, so `decode_private` and `tree_digest` read without size limits. This matches the earlier lifting of workspace limits (`b354481`).

## Target layout (after this plan)

```text
research/round2/benchmark/
  harbor_benchmark.py      the runner: setups, prepare, controls, live, resume, report, review, cleanup
  outcomes.py              (new, Task 2; code moved out of harbor_benchmark.py) grade, provider failure, outcome
  release_files.py         (new, Task 4; moved out of inspect_swe_rebench.py) sha, read_regular, tree_digest
  swe_rebench.py           (renamed from inspect_swe_rebench.py, Task 4) release check, cohort, offline task packages
  livecodebench.py         (new, Tasks 3 and 8) dataset reader, Harbor task builder
  livecodebench/           (new, Task 8) task templates: environment.Dockerfile, verifier.Dockerfile, test.sh, grade.py (from lcb_grade.py)
  harbor_agent.py          NativePi, ChungusPi (merges the task's .chungus.json, Task 9)
  benchmark_settings.py    settings per benchmark kind
  benchmark_usage.py
  benchmark-history.mjs/.html
  harbor-benchmark.json    SWE-rebench defaults ("benchmark": "swe-rebench")
  livecodebench.json       (new, Task 10) LiveCodeBench defaults: LCB-100, the paper's two arms
  livecodebench-smoke.json (new, Task 10) the five smoke problems with their reference programs
  lcb-smoke-cohort.json, lcb-smoke-references.json   (new, Task 10; from lcb-smoke.json)
  lcb100_hardest_v6.json, swe-rebench-*.json, settings/ (18 files), snapshots/
deleted: run.ts, prepare.ts, study.mjs, evidence.mjs, analyze.mjs, lcb-oci.ts, swe-grader.ts, prepare_lcb_smoke.py,
         run_swe_rebench_controls.py, swe-rebench-review.ts, swe-rebench-workspace-audit.json, lcb-smoke.json,
         lcb_grade.py (moved), RUN_STUDY.md and their tests
src/      deleted: benchmark.ts, benchmark-telemetry.ts; cli.ts has no `benchmark` command
extensions/ deleted: benchmark-view.ts; native-benchmark.ts keeps only the runner launcher and selection code
```

## What happens to each file of the second LiveCodeBench path

| File | Fate | Why |
|---|---|---|
| `src/benchmark.ts` (473) | Deleted (Task 3) | Its own runner: manifest, pairing, candidate grading. Harbor does all of this. |
| `src/benchmark-telemetry.ts` (83) | Deleted (Task 3) | Used only by `benchmark.ts`, the smoke view and `tests/benchmark-progress.test.ts`. |
| `src/cli.ts` `benchmark` command (10, 15, 16-26, 47-61, 67-83, 112-126) | Deleted (Task 3) | A second entry point. The `run` command stays, since the benchmark runs it. |
| `src/usage.ts` `accountInferenceEvents`, `DispatchObservations`, `UsageMetric` | Deleted (Task 3) | Unused once `benchmark.ts` and the telemetry are gone. `normalizeUsage` and `priceTokens` stay. |
| `research/round2/benchmark/run.ts` | Deleted (Task 3) | The smoke runner. It also held a third implementation fingerprint. |
| `research/round2/benchmark/prepare.ts` | Deleted (Task 3) | Builds the smoke manifest and its conditions. Remove it from `tsconfig.build.json:4`. |
| `study.mjs`, `evidence.mjs`, `analyze.mjs` | Deleted (Task 3) | Study generation and analysis for the deleted runner. The 18 settings files are now the variant list. |
| `lcb-oci.ts` | Deleted (Task 3) | Ran `lcb_grade.py` through Chungus's OCI runner. Harbor's verifier replaces it. |
| `swe-grader.ts` | Deleted (Task 3) | A SWE grader for `run.ts`. Harbor's task verifier replaces it. |
| `prepare_lcb_smoke.py` | Deleted (Task 3) | Its shard download, digest-checked cache and safe pickle decoding move to `livecodebench.py` (Task 3). Its case sampling, grader templates, OCI preflight and manifest writing are dropped. |
| `lcb_grade.py` | Reused (Task 8) | Moved to `livecodebench/grade.py`. It keeps the official evaluator call and the pass rule, and now reads the full hidden tests and writes Harbor's reward. |
| `lcb-smoke.json` | Reshaped (Task 10) | The five IDs become `lcb-smoke-cohort.json` and the positive controls become `lcb-smoke-references.json`. Its limits, ceilings, repetitions and conditions are dropped. |
| `lcb100_hardest_v6.json`, `lcb-paper-cohort.test.ts` | Kept | The LCB-100 cohort and its pin to upstream. |
| `run_swe_rebench_controls.py` | Deleted (Task 4) | A second controls runner. `load_scope`, `validate_source` and `materialize_control` move to `swe_rebench.py`, and `require_docker` moves to the runner. |
| `inspect_swe_rebench.py` | Renamed `swe_rebench.py` (Task 4) | One module per benchmark kind. |
| `swe-rebench-review.ts` | Deleted (Task 6) | Its facts were hard-coded. The checks it shared with the runner move to the runner's `review` phase, reading data only. |
| `swe-rebench-workspace-audit.json` | Deleted (Task 6) | Vestigial: `classifyWorkspaceMetadata` accepts every tree. |
| `extensions/benchmark-view.ts` | Deleted (Task 3) | The smoke view. `clearBenchmarkView` becomes a two-line local in `extensions/index.ts`. |
| `extensions/native-benchmark.ts` | Trimmed (Tasks 3, 4, 6) | Deleted: the smoke code (22-26, 28-49, 225-347), the inventory and identity checks (77-110) and the standalone controls (349-353, 763-808). Kept: the runner launcher, the selection and key code, `runHelper`, the Docker watch. |
| `RUN_STUDY.md` | Deleted (Task 3) | Documents the deleted runner. |
| Tests | With their code (Tasks 3, 4, 6) | `tests/benchmark.test.ts`, `tests/benchmark-progress.test.ts`, `tests/benchmark-view.test.ts`, `prepare.test.ts`, `study.test.mjs`, `evidence.test.mjs`, `analyze.test.mjs`, `native-study.test.ts`, `test_prepare_lcb_smoke.py` (its two dataset tests move), `tests/swe-rebench-review.test.ts`, and the smoke, readiness and controls cases in `tests/native-benchmark.test.ts`. |
| `package.json` `files` (11-33) | Edited (Tasks 3, 4, 6, 10) | Drop the deleted files and `dist/research/round2/benchmark`. Add the new modules and data. |

## Order and parallelism

Both plans run on one branch, in this order. A task marked parallel may be dispatched together with the others in its wave, because their files do not overlap.

| Step | Plan | Tasks | Parallel? | Needs |
|---|---|---|---|---|
| 1 | this, wave B1 | 1, 2, 3 | Yes, all three. They may also run alongside one-plugin wave A1 (disjoint files). | nothing |
| 2 | this, wave B2 | 4 | No | 2 (`harbor_benchmark.py`), 3 (`extensions/*`, `package.json`) |
| 3 | this, wave B3 | 5, then 6 | No (both edit `harbor_benchmark.py`, `benchmark_settings.py`, `extensions/index.ts`) | 4 |
| 4 | one-plugin | Tasks 1-9 (its waves A1-A4) | per its table | — |
| 4a | this, wave B4 | 7 | Run it right after one-plugin Task 2 (both edit `src/pi/session.ts`). It is parallel with one-plugin A2. | one-plugin 2 |
| 5 | one-plugin | Task 10 | — | Its Step 0 gate is clean once this plan's Tasks 1 and 3 are in. Only `extensions/index.ts:390` (`gvs5h-v2` help line) remains, and one-plugin Task 12 rewrites it. |
| 6 | this, wave B5 | 8 | No | one-plugin 10 (`dist/src/gvs5h/protocol.json` exists), this plan's 6 |
| 7 | this, wave B6 | 9, 10 | Yes, both | 8 |
| 8 | one-plugin | Tasks 11, 12 | per its table | Task 11's gate (`grep -ln singleReview …`) is clean after this plan's Task 1. Task 11's per-mode refusal must accept `replyFile`, `roles`, `repo` and `sandbox` for `pi-standard` and `pi-gvs5h` (the LiveCodeBench arms). |
| 9 | this, wave B7 | 11, 12 | Yes, both | one-plugin 12 (docs text), one-plugin 11 (`src/application.ts`) |

**Why this order:**
- One-plugin Phase B is gated on this plan, and the gate needs only the deletions and the settings files (steps 1-3).
- The LiveCodeBench builder reads the paper's prompt templates from the built `protocol.json`, which first exists under that name after one-plugin Task 10. Building it later avoids a rename in the middle.
- The provider-failure state is the "Task 2 adds this" part of the owner's decision in the one-plugin plan (one-plugin lines 1779-1781). That plan's Task 2 text does not include it, so this plan's Task 7 adds it right after.

**The provider-failure contract between the two plans:**
- Chungus writes `status.json` `state: "provider_error"` when a model call's retries ran out on a transient provider error (Task 7).
- The runner reads it through `agent_result.metadata.chungus.state` (Task 2).

---

## Wave B1

### Task 1: The 18 variant settings files without `singleReview` and `publicSamplePolicy`

**Parallel group:** B1 (with Tasks 2 and 3). **Depends on:** nothing.

This changes no behaviour (Fact 13). The files run with `pi-task-driven` (`harbor-benchmark.json:20`), which reads neither key.

**Files:**
- Modify: `research/round2/benchmark/settings/*.json` (18 files; lines 2-3 of each)
- Modify: `tests/variant-settings.test.ts:27`
- Modify: `research/round2/benchmark/settings/README.md:1-23` and the `early-stop.json` row

**Step 1: Write the failing test**

In `tests/variant-settings.test.ts`, replace line 27 with the line below. It does not name the two removed keys, so one-plugin Task 10's gate grep stays clean.

```ts
    assert.deepEqual(Object.keys(raw), ["research"], name);
```

**Step 2: Run it and confirm it fails**

Run: `node --experimental-strip-types --test tests/variant-settings.test.ts`
Expected: FAIL, because the actual keys are `["singleReview", "publicSamplePolicy", "research"]`.

**Step 3: Remove the keys**

```bash
cd research/round2/benchmark/settings
for f in *.json; do python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d.pop("singleReview"); d.pop("publicSamplePolicy"); open(p,"w").write(json.dumps(d, indent=2)+"\n")' "$f"; done
git diff --stat   # 18 files, 36 deletions, nothing else
```

Check that each file's `research` block is byte-identical apart from the two removed lines: `git diff -U0 | grep '^[-+] ' | grep -v -e singleReview -e publicSamplePolicy` prints nothing. If `json.dumps` reformatted anything, delete the two lines by hand instead.

**Step 4: Rewrite the README's stale parts**

In `settings/README.md`, rewrite lines 1-23:
- These are the research variants as ordinary Chungus settings files.
- Pass one with `/chungus --mode pi-task-driven --config research/round2/benchmark/settings/selected.json -- TASK`. There is no `--live` or `--allow-private-repo`; neither flag exists (`grep -n "live" src/application.ts src/cli.ts` is empty).
- `tests/variant-settings.test.ts` loads every file through `loadConfig`.
- The benchmark runs them through `{"settingsFolder": "settings", "modes": ["pi-task-driven"]}` in `harbor-benchmark.json`.
- Drop every mention of `study.mjs`, `buildStudies`, `CONDITION_SETTINGS` and "equals what study.mjs generates".

Elsewhere in the README:
- Rename the table column "study.mjs id" to "Original id". Keep its values, which are the ids the variants were first published under.
- In the `early-stop.json` row, replace "Harbor runs reject it (`src/harbor-diagnostic.ts:115`)" with "It never fires without checks". The file `harbor-diagnostic.ts` no longer exists.
- Do not change the variant list.

**Step 5: Run the tests**

Run: `node --experimental-strip-types --test tests/variant-settings.test.ts && npm run typecheck`
Expected: PASS. The README test still finds a row for every file.

Run the Python suite (command above). Expected: PASS. `test_benchmark_settings.py` uses its own fixture files.

**Step 6: Commit**

```bash
git add research/round2/benchmark/settings tests/variant-settings.test.ts
git commit -m "settings: the 18 variant files carry only their research block"
```

---

### Task 2: Three outcome classes, and resume reruns provider failures

**Parallel group:** B1. **Depends on:** nothing. It reads the `provider_error` state that Task 7 writes. Its tests use fixtures.

**Files:**
- Create: `research/round2/benchmark/outcomes.py` (`harbor_grade` and `reward` move here from `harbor_benchmark.py:336-356`)
- Create: `research/round2/benchmark/test_outcomes.py`
- Modify: `research/round2/benchmark/benchmark_usage.py:22-29` (rename `_json_lines` → `json_lines`; update its three callers)
- Modify: `research/round2/benchmark/harbor_benchmark.py`:
  - the module docstring, 17-20;
  - `settled`, 302-304;
  - `archive_pending_attempt`, 307-311;
  - `work_items`, 314-323;
  - delete `reward`, `harbor_grade` and `outcome`, 336-356;
  - `trial_row`, 382-400;
  - `interrupted_rows`, 403-414;
  - `run_trials`, 463-479;
  - `run_controls`, 508-509;
  - `setup_summary`, 559-585;
  - `write_report`, 626-673;
  - `run_live`, 714-746;
  - the plan's `schemaVersion`, 199 and 222;
- Modify: `research/round2/benchmark/test_harbor_benchmark.py`:
  - imports, 15-17;
  - `NoRetryTest`, 113-134;
  - `OutcomeTest`, 136-143;
  - `ReportTest`, 330-367;
  - the resume test, 466-503;
  - `plan_fixture`, 63;
- Modify: `research/round2/benchmark/benchmark-history.mjs`, `benchmark-history.html` (lines 15, 18, 24, 91, 100, 125, 141), `benchmark-history.test.mjs`

**Step 1: Write the failing tests** (`test_outcomes.py`)

```python
"""How a trial ended, from Harbor's receipt and the agent's own records. No Docker, no model."""
import json
import unittest

from outcomes import outcome, pi_provider_failure, provider_failed


def receipt(reward=None, error=None, state=None):
    return {"exception_info": None if error is None else {"exception_type": error},
            "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
            "agent_result": {"metadata": {} if state is None else {"chungus": {"state": state}}}}


def pi_log(*events):
    return "\n".join(["installer noise", *(json.dumps(event) for event in events)])


START = {"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 2000, "errorMessage": "429"}
ERROR = {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "429"}}
REPLY = {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}


def exhausted(attempt=3, final="429 rate limit"):
    return {"type": "auto_retry_end", "success": False, "attempt": attempt, "finalError": final}


class ChungusOutcomeTest(unittest.TestCase):
    def test_the_recorded_state_decides_and_harbor_s_exit_class_does_not(self):
        cases = [
            (receipt(1, "NonZeroAgentExitCodeError", "budget_exhausted"), "solved"),
            (receipt(0, None, "completed"), "model failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "budget_exhausted"), "model failure"),
            (receipt(0, "ApiRateLimitError", "provider_error"), "provider failure"),
            (receipt(None, "AgentAuthenticationError", "provider_error"), "provider failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "infra_error"), "harness failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "unsupported"), "harness failure"),
            (receipt(0, None, None), "harness failure"),  # no status.json at all
            (receipt(None, "VerifierTimeoutError", "completed"), "harness failure"),
        ]
        for saved, expected in cases:
            with self.subTest(saved=saved):
                self.assertEqual(outcome(saved, "chungus"), expected)


class PiOutcomeTest(unittest.TestCase):
    def test_retries_spent_on_the_last_reply_is_a_provider_failure(self):
        self.assertTrue(pi_provider_failure(pi_log(START, ERROR, exhausted())))
        self.assertEqual(outcome(receipt(0), "pi", pi_log(START, ERROR, exhausted())), "provider failure")

    def test_recovered_cancelled_or_unretried_errors_are_not_provider_failures(self):
        recovered = pi_log(START, ERROR, {"type": "auto_retry_end", "success": True, "attempt": 1}, REPLY)
        cancelled = pi_log(START, ERROR, exhausted(1, "Retry cancelled"))
        early = pi_log(START, ERROR, exhausted(1))  # a non-retryable error after one retry
        later = pi_log(START, ERROR, exhausted(), REPLY)
        for log in (recovered, cancelled, early, later, None, ""):
            with self.subTest(log=log):
                self.assertFalse(pi_provider_failure(log))

    def test_standalone_pi_outcomes(self):
        self.assertEqual(outcome(receipt(1), "pi", None), "solved")
        self.assertEqual(outcome(receipt(0), "pi", pi_log(REPLY)), "model failure")
        self.assertEqual(outcome(receipt(0, "AgentTimeoutError"), "pi", None), "harness failure")
        self.assertEqual(outcome(receipt(None), "pi", None), "harness failure")

    def test_controls_are_never_provider_failures(self):
        self.assertFalse(provider_failed(receipt(0, None, "provider_error"), "nop", None))
```

**Step 2: Run them and confirm they fail**

Run: `cd research/round2/benchmark && ~/.local/share/uv/tools/harbor/bin/python -B -m unittest test_outcomes -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'outcomes'`.

**Step 3: Write `outcomes.py`**

```python
"""How a benchmark trial ended. The runner reads only Harbor's receipt and the agent's own records.

- solved: Harbor's verifier gave reward 1.
- provider failure: the model provider kept failing until the agent's retries ran out. Chungus records this as its
  run state `provider_error`; standalone Pi writes it to its JSON event stream (`pi.txt`). Resume runs these again.
- model failure: the agent ended normally and Harbor graded the result 0. For Chungus this is the run state
  `completed` or `budget_exhausted`; for standalone Pi, Harbor recorded no error.
- harness failure: everything else, so that every trial counts. Harbor recorded an error or gave no grade, or
  Chungus ended `infra_error`, `unsupported` or `cancelled`, or left no state.
"""
from benchmark_usage import json_lines

OUTCOMES = ("solved", "model failure", "harness failure", "provider failure")
FINISHED_STATES = ("completed", "budget_exhausted")
PROVIDER_STATE = "provider_error"
# Pi's finalError when the user stops a retry series (pi-coding-agent core/agent-session.js, _finishCancelledRetry).
RETRY_CANCELLED = "Retry cancelled"


def harbor_grade(saved):
    """Harbor's grade for a trial, including one whose agent errored: Harbor grades the checkout it left."""
    rewards = ((saved or {}).get("verifier_result") or {}).get("rewards") or {}
    value = rewards.get("reward")
    return int(value) if set(rewards) == {"reward"} and value in (0, 1) else None


def control_reward(result):
    """A control's grade: only a clean verifier result counts."""
    if result is None or not result.reward_valid or result.exception_info is not None:
        return None
    values = result.verifier_result.rewards
    return values["reward"] if values and set(values) == {"reward"} and values["reward"] in (0, 1) else None


def chungus_state(saved):
    return (((saved.get("agent_result") or {}).get("metadata") or {}).get("chungus") or {}).get("state")


def pi_provider_failure(log):
    """True when standalone Pi's last reply was a provider error and its retries for it were all spent."""
    spent = failed = False
    limit = None
    for event in json_lines(log):
        kind = event.get("type")
        if kind == "auto_retry_start":
            limit, spent = event.get("maxAttempts"), False
        elif kind == "auto_retry_end":
            spent = (event.get("success") is False and event.get("finalError") != RETRY_CANCELLED
                     and limit is not None and event.get("attempt") == limit)
        elif kind == "message_end" and (event.get("message") or {}).get("role") == "assistant":
            failed = event["message"].get("stopReason") == "error"
            if not failed:
                spent = False
    return spent and failed


def provider_failed(saved, agent, pi_log=None):
    if agent == "chungus":
        return chungus_state(saved) == PROVIDER_STATE
    if agent == "pi":
        return pi_provider_failure(pi_log)
    return False  # nop and oracle controls make no model calls


def outcome(saved, agent, pi_log=None):
    grade = harbor_grade(saved)
    if grade == 1:
        return "solved"
    if provider_failed(saved, agent, pi_log):
        return "provider failure"
    if grade is None:
        return "harness failure"
    if agent == "chungus":
        return "model failure" if chungus_state(saved) in FINISHED_STATES else "harness failure"
    return "harness failure" if saved.get("exception_info") else "model failure"
```

**Step 4: Run them**

Run: `... -m unittest test_outcomes -v`
Expected: PASS.

**Step 5: Write the failing runner tests** (`test_harbor_benchmark.py`)

1. Change the imports so `harbor_grade` comes from `outcomes`, and drop `outcome` and `reward` from the `harbor_benchmark` import. Delete `OutcomeTest`, which `test_outcomes.py` now covers.
2. Rename `NoRetryTest.test_an_errored_trial_is_settled_and_counts_as_harbor_graded_it` to `test_an_errored_trial_is_settled_unless_it_failed_on_the_provider`. Keep its two `NonZeroAgentExitCodeError` cases, which stay settled. Add a Chungus `provider_error` case:

```python
            provider = {**result, "agent_result": {"metadata": {"chungus": {"state": "provider_error"}}}}
            chungus_item = next(item for item in items if item[1]["agent"] == "chungus")
            chungus_config = trial_config(root, plan, *chungus_item)
            saved_trial(chungus_config, provider)
            self.assertIn(chungus_item, list(work_items(root, plan, ["task-0"])), "a provider failure runs again")
```

3. In `test_resume_counts_and_reschedules_only_interrupted_trials`, give `check_pending` a `**_` parameter, because `run_trials` gains `keep_starting`. Add a fourth directory whose receipt is a Chungus `provider_error`. Assert:
   - `remaining` grows by one;
   - the folder is archived as `*.provider-failure-*`, not `*.interrupted-*`.
4. Add `test_live_stops_starting_trials_after_a_provider_failure`. Call `run_live` with `run_trials` mocked to call `done` for a provider-failed item and then return. Assert:
   - `run_live` raises `RuntimeError` matching `failed on the model provider.*Resume`;
   - `write_report` was still called;
   - `keep_starting()` is `False` after the failure.
5. In `ReportTest`:
   - The archived-spend test writes one `*.interrupted-0123` and one `*.provider-failure-4567` folder. Expect `written["archived"]` with a `reason` per row, and `summary["setups"]["pi"]["rerunAttempts"] == {"interrupted": 1, "provider failure": 1}`.
   - The summary test uses the new labels and expects the keys `harnessFailures` and `providerFailures`.
   - Expect `solveRate == solved / trials`, where the trials include provider failures.
6. `plan_fixture` writes `"schemaVersion": 3`.

Run: `... -m unittest test_harbor_benchmark -v`
Expected: FAIL on the new and changed tests.

**Step 6: Change the runner**

```python
from outcomes import OUTCOMES, FINISHED_STATES, control_reward, harbor_grade, outcome

# Why an attempt's folder was moved aside before it ran again; the suffix names the archive.
ARCHIVES = {"interrupted": "interrupted", "provider failure": "provider-failure"}


def agent_log(config, agent):
    """Standalone Pi's JSON event stream for a trial; Chungus's record is in Harbor's receipt."""
    return optional_text(config.trials_dir / config.trial_name / "agent/pi.txt") if agent == "pi" else None


def trial_outcome(config, agent):
    saved = saved_result(config)
    return None if saved is None else outcome(saved, agent, agent_log(config, agent))


def settled(config, agent):
    # A trial Harbor finished is final, except one that failed on the provider: resume runs that one again.
    result = trial_outcome(config, agent)
    return result is not None and result != "provider failure"


def archive_pending_attempt(config, agent):
    directory = config.trials_dir / config.trial_name
    if directory.exists():
        # Keep the earlier attempt's logs and spend outside the path the new trial will use.
        reason = "provider failure" if trial_outcome(config, agent) == "provider failure" else "interrupted"
        directory.rename(directory.with_name(f"{directory.name}.{ARCHIVES[reason]}-{uuid4().hex}"))
```

Then make these changes:
- `work_items` calls `settled(trial_config(...), setup["agent"])`.
- `run_controls` calls `archive_pending_attempt(config, name)`, and its `receipt`/`reward` uses become `control_reward`.
- `run_live` calls `archive_pending_attempt(config, item[1]["agent"])`.
- `trial_row` computes `"outcome": outcome(saved, setup["agent"], agent_log(config, setup["agent"]))`.
- `interrupted_rows` becomes `archived_rows`, which loops over `ARCHIVES` and adds `"reason": reason` to each row.

`run_trials` gains a stop condition. Every trial already queued but not yet started is skipped and stays pending for resume:

```python
async def run_trials(configs, parallel, on_done, keep_starting=lambda: True):
    gate = asyncio.Semaphore(parallel)
    failures = []

    async def one(config, item):
        async with gate:
            if not keep_starting():
                return  # left pending; resume runs it
            ...  # unchanged body
```

In `run_live`:

```python
    provider_failures = []

    def done(config, item):
        ...  # as before
        if row["outcome"] == "provider failure":
            provider_failures.append(row)
        detail = f" ({failure_reason(row)})" if row["outcome"] == "harness failure" else ""
        ...
    try:
        await run_trials(pending, parallel, done, keep_starting=lambda: not provider_failures)
    finally:
        summary = write_report(output, plan, collect(output, plan), controls)
    if provider_failures:
        first = provider_failures[0]
        raise RuntimeError(f"{first['task']} {first['setup']} attempt {first['attempt']} failed on the model provider; "
                           "no further trials were started. Resume to run it again and continue.")
```

`failure_reason(row)` is `row["chungusState"]` when that is set and not in `FINISHED_STATES`. Otherwise it is `row["error"] or "no grade"`.

`setup_summary` counts every outcome:

```python
    counted = {name: sum(row["outcome"] == name for row in rows) for name in OUTCOMES}
    harness = [failure_reason(row) for row in rows if row["outcome"] == "harness failure"]
    ...
            "solved": counted["solved"], "modelFailures": counted["model failure"],
            "harnessFailures": counted["harness failure"], "harnessFailureTypes": merge_counts({r: 1} for r in harness) or {},
            "providerFailures": counted["provider failure"],
            # Every trial Harbor finished is in the denominator, whatever its outcome.
            "solveRate": counted["solved"] / len(rows) if rows else None,
            ...
            "rerunAttempts": merge_counts({row["reason"]: 1} for row in archived) or {},
            "rerunCostUsd": sum(r["usage"]["costUsd"] for r in archived if r["usage"]["costUsd"] is not None),
```

(It replaces `interruptedAttempts` and `interruptedCostUsd`.)

Report changes:
- `write_report` writes `{"trials": rows, "archived": archived}`.
- The by-setup table gains "Harness failures" and "Provider failures" columns.
- The explanation paragraph (659-664) becomes the four definitions from `outcomes.py`'s docstring, plus: "Resume runs provider failures again and keeps every other finished trial. An attempt that was interrupted or failed on the provider is kept apart, with its spend, under 'Rerun attempts'."
- The docstring at the top of the file (17-20) changes to match: "A trial Harbor finished is final unless it failed on the model provider; resume runs those again. After a provider failure, live starts no further trials."
- The plan's `schemaVersion` becomes 3 in `prepare` (199) and `load_plan` (222).

**Step 7: Update the history page**

In `benchmark-history.mjs`:
- `collectHistory` reads `schemaVersion === 3`. Its skip reason becomes `"prepared before failures were classified three ways (plan schema 2); see snapshots/2026-12-01"`.
- `loadRun` reads `recorded.archived` and calls `measurement(r, r.reason)`.
- `summarizeSlots` returns `harnessFailures` and `providerFailures` in place of `harnessErrors`.

In `benchmark-history.html`:
- Use the four labels in lines 15, 24, 91, 100, 141.
- Add a "?" mark for provider failure.
- Add a Provider failures column in 125.
- Line 18 says "attempts interrupted or failed on the provider before they ran again".

Update `benchmark-history.test.mjs` to the new labels and schema. Its `doesNotMatch(/retr(y|ies)/)` check must still pass, so word the new text with "run again", not "retry".

**Step 8: Run everything**

Run the Python suite, then `npm test`.
Expected: PASS.

**Step 9: Commit**

```bash
git add research/round2/benchmark/{outcomes.py,test_outcomes.py,benchmark_usage.py,harbor_benchmark.py,test_harbor_benchmark.py,benchmark-history.mjs,benchmark-history.html,benchmark-history.test.mjs}
git commit -m "benchmark: classify every trial as solved, model, harness or provider failure; resume reruns provider failures"
```

---

### Task 3: Delete the second LiveCodeBench path, keeping its dataset reader

**Parallel group:** B1. **Depends on:** nothing.

**Files:**
- Create: `research/round2/benchmark/livecodebench.py`, with the dataset reader moved from `prepare_lcb_smoke.py:107-209`
- Create: `research/round2/benchmark/test_livecodebench.py`, with two tests moved from `test_prepare_lcb_smoke.py:64-73, 102-120`
- Delete: `src/benchmark.ts`, `src/benchmark-telemetry.ts`, `extensions/benchmark-view.ts`, `tests/benchmark.test.ts`, `tests/benchmark-progress.test.ts`, `tests/benchmark-view.test.ts`
- Delete in `research/round2/benchmark/`: `run.ts`, `prepare.ts`, `prepare.test.ts`, `study.mjs`, `study.test.mjs`, `evidence.mjs`, `evidence.test.mjs`, `analyze.mjs`, `analyze.test.mjs`, `native-study.test.ts`, `lcb-oci.ts`, `swe-grader.ts`, `prepare_lcb_smoke.py`, `test_prepare_lcb_smoke.py`, `RUN_STUDY.md`
- Modify: `src/cli.ts` (remove the `benchmark` command: imports at 10, `graderId` 15, help lines 18 and 26, `implementationFingerprint` 47-61, the `benchmark` branches at 67-83 and 112-126)
- Modify: `src/usage.ts` (delete `accountInferenceEvents` from 70, `DispatchObservations` 7-14 and `UsageMetric` 15-20, if `npm run typecheck` shows no other user), `tests/usage.test.ts:13-38`
- Modify: `extensions/index.ts`:
  - imports, 8-17;
  - `dependencies`, 35-41;
  - the smoke state `activeBenchmark` and `recentBenchmark`;
  - line 67 (`candidateFilename`);
  - 296-375 (the `livecodebench` refusal and the smoke command);
  - the status, inspect, cancel and shutdown handlers, 405-442;
- Modify: `extensions/native-benchmark.ts` (delete 12-13, 16-18, 22-49, 225-347; keep `benchmarkRoot` 37-42)
- Modify: `tests/native-benchmark.test.ts` (imports 9-16, 18-22; delete the tests at 36, 80, 207 and 225)
- Modify: `package.json:14-15, 24` (`dist/research/round2/benchmark`, `prepare_lcb_smoke.py`, `study.mjs`), `tsconfig.build.json:4`
- Modify: `research/round2/benchmark/README.md` (delete sections 1-4, lines 1-191; Task 11 writes the new top)

**Step 1: Move the dataset reader, test first**

Create `test_livecodebench.py` with the two tests from `test_prepare_lcb_smoke.py`:
- `test_private_data_only_encoding` (64-73);
- `test_pinned_cache_validates_digest_before_reusing` (102-120).

Change them to call the new signatures below. Run: `... -m unittest test_livecodebench -v`. Expected: FAIL (no module).

Create `livecodebench.py` with these functions, generalised from the smoke cohort's dict to explicit pins:
- `shard_url(repository, revision, shard)`, from 115-117;
- `download_shard(path, url, pin)`, from 132-146, where `pin = {"sha256": ..., "bytes": ...}` as in `reference/manifest.json`. It checks the exact byte count instead of a maximum.
- `cached_shard(cache, repository, revision, shard, pin, fetch)`, from `checked_cached_shard` 149-179. With `fetch=False`, a missing shard raises `ValueError("Download the dataset first: run prepare")`.
- `decode_private(raw)`, from 182-209, without `max_unpacked` (see Decisions).

Drop the module-level cancellation globals. The runner's process handling (SIGTERM → task cancel) replaces them.

Run: `... -m unittest test_livecodebench -v`. Expected: PASS.

**Step 2: Delete the TypeScript benchmark path**

```bash
git rm src/benchmark.ts src/benchmark-telemetry.ts extensions/benchmark-view.ts tests/benchmark.test.ts \
  tests/benchmark-progress.test.ts tests/benchmark-view.test.ts
cd research/round2/benchmark && git rm run.ts prepare.ts prepare.test.ts study.mjs study.test.mjs evidence.mjs \
  evidence.test.mjs analyze.mjs analyze.test.mjs native-study.test.ts lcb-oci.ts swe-grader.ts prepare_lcb_smoke.py \
  test_prepare_lcb_smoke.py RUN_STUDY.md
```

**Step 3: Fix what referenced them**

`src/cli.ts`:
- Remove the `benchmark` command: its help lines, `--manifest`, `graderId`, `implementationFingerprint` and both `manifestPath` branches.
- `run` becomes the only command.
- The help text keeps the `run` usage only.

`src/usage.ts` and `tests/usage.test.ts`:
- Delete the now-unused exports.
- Delete the `accountInferenceEvents` test case.

`extensions/index.ts`:
- Remove the deleted imports.
- Remove the `startBenchmark` dependency, `beginBenchmark`, `activeBenchmark`, `recentBenchmark` and every branch that reads them.
- Replace `clearBenchmarkView` with a local function:

```ts
  function clearBenchmarkView(ui: ExtensionCommandContext["ui"]) {
    ui.setStatus("chungus-benchmark", undefined);
    ui.setWidget("chungus-benchmark", undefined);
  }
```

- At line 67, name the frozen candidate's folder instead of a file name that depends on the mode:

```ts
      const message = checkpoint ? `Chungus exhausted its budget. Frozen candidate in ${join(result.directory, "attempts", "initial", "candidate")}`
```

- Delete the `livecodebench` refusal and the smoke command (296-375). An unknown benchmark word falls through to the usage notice at 300-303. That notice now lists only the SWE commands; Task 4 renames them.

`extensions/native-benchmark.ts`:
- Delete `LCB_SMOKE`, `expectedModes`, `expectedIds`, `dataRevision`, `expectedDataset`, `NativeBenchmarkHandle`, `PreparePaths`, `benchmarkAssets`, `runSmokePreparation`, `obj`, `exactHash`, `validatePreparedSmoke`, `fingerprint`, `startNativeSmokeBenchmark`.
- Delete the imports these used: `launch`, `runBenchmark`, `BenchmarkProgress`, `waitForRun`, `preflight`, `IndependentGrader`, `PiSession`.
- Keep `obj` only if `controlProgress` still uses it. Task 4 deletes that.

`tests/native-benchmark.test.ts`:
- Delete the tests at 36 (assets), 80 (preflight), 207 and 225 (smoke).
- Delete the LCB constants at 18-22.
- Delete the `prepare` import.

`package.json` and `tsconfig.build.json`:
- Delete `"dist/research/round2/benchmark"`, `"research/round2/benchmark/prepare_lcb_smoke.py"` and `"research/round2/benchmark/study.mjs"` from `files`. Add `"research/round2/benchmark/livecodebench.py"`.
- `tsconfig.build.json` `include` becomes `["extensions/**/*.ts", "src/cli.ts"]`.

`research/round2/benchmark/README.md`: delete lines 1-191, which describe the deleted runner. Start the file at "## Full Harbor benchmark" under a new `# Benchmarks` heading. Task 11 finishes it.

**Step 4: Check that nothing still points at the deleted path**

```bash
grep -rnE "benchmark\.ts|benchmark-telemetry|benchmark-view|prepare_lcb_smoke|lcb-oci|swe-grader|study\.mjs|evidence\.mjs|analyze\.mjs|RUN_STUDY|startNativeSmokeBenchmark|LCB_SMOKE|candidateFilename|runBenchmark" \
  src extensions tests research package.json tsconfig*.json docs/usage.md README.md | grep -v snapshots/
```

Expected: the only matches are in `docs/usage.md`, which Task 11 rewrites. Note them in the commit message.

**Step 5: Run everything**

Run: `npm test && npm run typecheck && npm run build`, then the Python suite.
Expected: PASS. `ls dist/research` fails, because nothing compiles there any more.

**Step 6: Commit**

```bash
git add -A src extensions tests research package.json tsconfig.build.json
git commit -m "benchmark: delete the second LiveCodeBench path; keep its pinned dataset reader in livecodebench.py"
```

---

## Wave B2

### Task 4: One SWE-rebench module, one controls implementation, one fingerprint

**Group:** B2. **Depends on:** Tasks 2 and 3.

**Files:**
- Create: `research/round2/benchmark/release_files.py` (`sha`, `read_regular`, `tree_digest` from `inspect_swe_rebench.py:25-53`)
- Rename: `inspect_swe_rebench.py` → `swe_rebench.py`. Add to it:
  - `load_scope`, `validate_source` and `materialize_control` from `run_swe_rebench_controls.py:23-84`;
  - `derived_package` from `harbor_benchmark.py:86-112`.
- Delete: `research/round2/benchmark/run_swe_rebench_controls.py`
- Modify: `harbor_benchmark.py` (imports 41-45; `RUNNER_FILES` 56-57 and `implementation_identity` 74-83; `require_docker` moves in from `run_swe_rebench_controls.py:101-107`)
- Modify: `test_release_inventory.py:8-10`, `test_harbor_benchmark.py:15-18`, `test_harbor_agent.py` (if it imports either module)
- Modify: `extensions/native-benchmark.ts`:
  - delete `SweRebenchControlHandle` (349-353), `controlProgress` (763-772) and `startSweRebenchControls` (776-808);
  - add `controlsOnly` to `runHarborBenchmarkPhases` (611-690);
- Modify: `extensions/index.ts` (the router at 215-303: generic command words; controls through the runner; delete `activeControls` and `recentControls`)
- Modify: `research/round2/benchmark/swe-rebench-review.ts` (delete `auditSweRebenchControls`, 366-417) and `tests/swe-rebench-review.test.ts` (its cases)
- Modify: `tests/native-benchmark.test.ts` (rewrite 251 "Harbor controls"; delete 290 "control progress")
- Modify: `package.json:16-17`

**Step 1: Write the failing Python tests**

In `test_release_inventory.py`, import from the new modules:

```python
import swe_rebench
from release_files import tree_digest
from swe_rebench import inspect, load_scope, validate_source
```

Replace every `mock.patch("inspect_swe_rebench.…")` with `swe_rebench.…`.

Add to `test_harbor_benchmark.py`:

```python
class FingerprintTest(unittest.TestCase):
    def test_the_fingerprint_covers_every_built_file_and_every_runner_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("dist/src/cli.js", "dist/src/gvs5h/protocol.json", "package.json", "bun.lock"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(name)
            before = harbor_benchmark.implementation_identity(root)
            (root / "dist/src/gvs5h/protocol.json").write_text("changed")
            self.assertNotEqual(harbor_benchmark.implementation_identity(root), before, "built data files count")
        self.assertEqual(harbor_benchmark.runner_sources(), sorted(
            p for p in harbor_benchmark.BENCHMARK.glob("*.py") if not p.name.startswith("test_")))
        self.assertFalse((harbor_benchmark.BENCHMARK / "run_swe_rebench_controls.py").exists(), "one controls runner")

    def test_tree_digest_has_no_size_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            big = Path(directory) / "big"
            big.write_bytes(b"x" * (5 * 1024 * 1024))
            self.assertEqual(len(tree_digest(Path(directory))), 64)
```

Run the Python suite. Expected: FAIL, because the modules are missing.

**Step 2: Move the code**

```bash
cd research/round2/benchmark
git mv inspect_swe_rebench.py swe_rebench.py
```

1. Create `release_files.py` with `sha`, `read_regular` and `tree_digest`. Keep `read_regular`'s refusal of symlinks and non-files and its `MAX_FILE_BYTES`: it reads small metadata files. Make `tree_digest` hash each regular file in 1 MiB chunks with no total cap, keeping its symlink refusal and its path ordering.
2. In `swe_rebench.py`, import those three from `release_files`, and append `load_scope`, `validate_source` and `materialize_control` unchanged.
3. Move `derived_package` from `harbor_benchmark.py` into `swe_rebench.py`.
4. `git rm run_swe_rebench_controls.py`.
5. In `harbor_benchmark.py`:

```python
from release_files import read_regular, sha, tree_digest
from swe_rebench import Task, derived_package, load_scope, validate_source


def runner_sources():
    """The runner's own source files; with the built Chungus package they are the implementation a run is tied to."""
    return sorted(path for path in BENCHMARK.glob("*.py") if not path.name.startswith("test_"))


def implementation_identity(root):
    """Every built Chungus file, its lockfile, the runner's sources and the installed Harbor. Resume needs the same."""
    if not (root / "dist/src/cli.js").is_file():
        raise ValueError("Build Chungus first (npm run build)")
    files = sorted(path for path in (root / "dist/src").rglob("*") if path.is_file())
    entries = [[p.relative_to(root).as_posix(), file_sha256(p)] for p in files]
    entries += [[name, file_sha256(root / name)] for name in ("package.json", "bun.lock")]
    entries += [[p.relative_to(BENCHMARK).as_posix(), file_sha256(p)] for p in runner_sources()]
    entries.append(["harbor", harbor_version()])
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()
```

6. Move `require_docker` here, and delete `RUNNER_FILES`.

This is the only implementation fingerprint left: `src/cli.ts:47-61`, `run.ts` and `native-benchmark.ts:292-304` were deleted in Task 3.

**Step 3: Write the failing extension test for controls**

Rewrite `tests/native-benchmark.test.ts:251` ("Harbor controls …"). Its new name is: "controls prepare a run and run only the no-model controls, so resume can continue it". Using the existing `runHarborBenchmarkPhases` fixture style (see the test at 398):
- call it with `controlsOnly: true`;
- assert the phases run are exactly `["prepare", "controls"]`;
- assert `confirm` received the plan;
- assert no keys reached any phase's environment.

Delete the test at 290 (`controlProgress`). Run: `node --experimental-strip-types --test tests/native-benchmark.test.ts`. Expected: FAIL.

**Step 4: One controls path in the extension**

In `runHarborBenchmarkPhases`, add `controlsOnly?: true` to the fresh-start variant of `BenchmarkStart`. After the controls phase:

```ts
    if (options.controlsOnly) return "controls";
```

The result type becomes `"declined" | "controls" | "finished"`. In `launchHarborBenchmark`, a `"controls"` outcome returns `{ report: join(directory, "controls.json") }`.

In `extensions/index.ts`, the router uses generic command words (Open question 7, option (a)):

```ts
    const [word = "", rest = ""] = raw.trim().split(/\s+(.*)/s);
    if (word === "full") return startFullBenchmark(rest, ctx);
    if (word === "controls") return startFullBenchmark(rest, ctx, { controlsOnly: true });
    if (word === "resume") return resumeFullBenchmark(rest, ctx);
    if (word === "review") return reviewBenchmark(rest, ctx);   // Task 6; until then the usage notice
    ctx.ui.notify("Use /chungus benchmark full|controls|resume|review [--settings FILE]. The settings file says which benchmark runs.", "info");
```

`startFullBenchmark(args, ctx, { controlsOnly })`:
- With `controlsOnly`, it asks "Run the official no-model controls?" with `${plan.tasks} tasks × 2 controls` and the note "Resume continues this run with paid trials".
- It passes `controlsOnly` through to `startNativeHarborBenchmark`.

Also in `extensions/index.ts`:
- Delete `activeControls`, `recentControls`, `startSweRebenchControls` and `SweRebenchControlHandle`, and every branch that reads them.
- Update the help lines at 385-388 to the generic words. Leave line 390 to one-plugin Task 12.
- Every user-facing message that said "SWE-rebench benchmark" says "benchmark".
- `resumeNativeHarborBenchmark`'s error (757) says "No prepared benchmark was found".
- The Docker-watch message at `native-benchmark.ts:203` says `/chungus benchmark resume`.

Delete `auditSweRebenchControls` (`swe-rebench-review.ts:366-417`) and its cases in `tests/swe-rebench-review.test.ts`.

In `package.json`: replace `inspect_swe_rebench.py` with `swe_rebench.py`, delete `run_swe_rebench_controls.py`, and add `release_files.py` and `outcomes.py`.

**Step 5: Run everything**

Run the Python suite, then `npm test && npm run typecheck && npm run build`.
Expected: PASS. Then:

```bash
grep -rnE "inspect_swe_rebench|run_swe_rebench_controls|CHUNGUS_CONTROL|swe-rebench (full|resume|controls)" src extensions tests research package.json
```

prints nothing.

**Step 6: Commit**

```bash
git add -A research/round2/benchmark extensions tests package.json
git commit -m "benchmark: one SWE-rebench module, one controls run (prepare + controls, resumable), one implementation fingerprint"
```

---

## Wave B3

### Task 5: The benchmark kind is a setting

**Group:** B3 (before Task 6). **Depends on:** Task 4.

**Files:**
- Modify: `research/round2/benchmark/benchmark_settings.py`:
  - the docstring, 1-7;
  - `DEFAULTS` and `KEYS`, 14-16;
  - `load_settings`, 116-131;
  - `_apply`, 56-71;
- Modify: `research/round2/benchmark/harbor-benchmark.json` (add `"benchmark": "swe-rebench"`)
- Modify: `research/round2/benchmark/swe_rebench.py` (add the source interface below)
- Modify: `research/round2/benchmark/harbor_benchmark.py`:
  - `cohort_tasks`, 130-139;
  - `describe_setups`, 142-156;
  - `prepare`, 159-217;
- Modify: `test_benchmark_settings.py`, `test_harbor_benchmark.py` (`PrepareTest`, 231+)
- Modify: `extensions/native-benchmark.ts` (`BenchmarkDescription` 385-397, `benchmarkDescription` 415-437 gain `benchmark`), `extensions/index.ts` (confirm titles), `tests/native-benchmark.test.ts` (`described()` 23-27, contract tests 757 and 777)

**The source interface.** Each kind's module exposes four functions. The runner calls only these.

```python
def cohort_ids(settings) -> list[str]
    """The cohort's task IDs in order, after the settings' `tasks` filter (unknown IDs are refused)."""
def load(settings, fetch) -> dict
    """Check the release against its inventory and cohort; returns {"dataset", "revision", "rows", ...}.
    `fetch` allows downloads (prepare only)."""
def package(source, row, destination, settings) -> dict
    """Write one Harbor task folder at `destination`; return the plan's task entry."""
def published(source) -> dict[str, list[str]]
    """Each cohort task's source publication dates (YYYY-MM-DD), for the readiness review (Task 6)."""
```

A plan task entry always has these keys:

```text
id, baseCommit, instructionSha256, agentTimeoutSec, taskName, taskChecksum, taskTreeSha256, package,
reference (bool: the task has a solution/ for the oracle control),
agentMounts (list of Harbor ServiceVolumeConfig for Chungus setups; [] for SWE-rebench)
```

**Step 1: Write the failing tests**

In `test_benchmark_settings.py`:

```python
    def test_the_kind_picks_its_defaults_and_its_own_keys(self):
        settings = load_settings()
        self.assertEqual(settings["benchmark"], "swe-rebench")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "s.json"
            write(path, {"benchmark": "no-such-benchmark"})
            with self.assertRaisesRegex(ValueError, "benchmark must be one of swe-rebench"):
                load_settings(path)
```

In `PrepareTest`, assert that a prepared plan has:
- `plan["benchmark"] == "swe-rebench"`;
- `plan["source"] == {"dataset": ..., "revision": ..., "release": ..., "inventory": {...}, "cohort": {...}}`;
- `reference: True` and `agentMounts: []` on each task entry.

Run: Python suite. Expected: FAIL.

**Step 2: Implement**

In `benchmark_settings.py`:

```python
HERE = Path(__file__).resolve().parent
# Each benchmark kind's shipped defaults; a settings file names its kind and overrides any value.
DEFAULTS = {"swe-rebench": HERE / "harbor-benchmark.json"}
COMMON = ("benchmark", "release", "releaseInventory", "cohort", "runs", "tasks", "attempts", "parallel",
          "taskTimeLimits", "setupHosts", "prices", "cutoffs", "setups")
KIND_KEYS = {"swe-rebench": ()}


def load_settings(path=None):
    """The kind's defaults, overridden by `path` when given. Each run records the result."""
    raw = digest = None
    if path is not None:
        path = Path(path).resolve()
        raw, digest = _read(path)
    kind = (raw or {}).get("benchmark", "swe-rebench")
    if kind not in DEFAULTS:
        raise ValueError(f"Benchmark setting benchmark must be one of {', '.join(DEFAULTS)}")
    ...  # as before, with KEYS = COMMON + KIND_KEYS[kind]
```

The `review` key is removed here, together with its `_apply` branch. It moves to Task 6's behaviour, and nothing reads it any more.

In `swe_rebench.py`, add `cohort_ids`, `load`, `package` and `published`. They wrap the existing functions:
- `load` is `load_scope` + `validate_source`;
- `package` is the body of `prepare`'s loop (`harbor_benchmark.py:179-186`) + `derived_package`;
- `published` comes from the inventory rows (`issuePublished`, `solutionPublished`).

In `harbor_benchmark.py`:
- Add `SOURCES = {"swe-rebench": swe_rebench}`.
- `describe_setups` returns `"benchmark": settings["benchmark"]` and `len(source.cohort_ids(settings))` as `tasks`. It no longer returns `review` or `cutoffs`; the review reads them itself.
- `prepare` calls `source = SOURCES[loaded["benchmark"]]`, `found = source.load(loaded, fetch=True)` and `source.package(...)` per row.
- The plan records `"benchmark"`, plus `"source"` with the dataset, revision, release path and the inventory and cohort paths and hashes.
- `trial_config` adds `mounts=task["agentMounts"] or None` to `EnvironmentConfig` only when `setup["agent"] == "chungus"`. Standalone Pi never gets a mount.

In the extension:
- `BenchmarkDescription` gains `benchmark: string`, and loses `review` and `cutoffs`.
- The confirm titles read `Run the full ${described.benchmark} benchmark?`.
- Update `described()` in the tests and the two contract tests.

**Step 3: Run everything**

Python suite, then `npm test && npm run typecheck`. Expected: PASS.

**Step 4: Commit**

```bash
git add -A research/round2/benchmark extensions tests
git commit -m "benchmark: a settings file names its benchmark kind; the runner reads tasks through that kind's module"
```

---

### Task 6: The readiness review is a runner phase that reads only data

**Group:** B3 (after Task 5). **Depends on:** Task 5.

This review does only what the runner does not already do. The table below shows what happens to each check of the old review.

| Old check (`swe-rebench-review.ts`) | Now |
|---|---|
| Dataset, revision, 111 tasks, Harbor 0.27.0, revision `2026-07-r4` (6-11, 93, 216) | `swe_rebench.inspect` against the inventory file. It is already called by `load`, so the review calls `load(settings, fetch=False)`. |
| Cohort hash `bde5dbaa…`, workspace audit hash (10-11) | Gone. Data files are recorded by their hash in the plan, not pinned in code. |
| Cohort task hashes against the release | `validate_source`, through `load`. |
| Training cutoff and date eligibility (88-126, 241-242, 274) | `review` here: from `published()` and the settings' `cutoffs`. A missing cutoff is a note, not a refusal. |
| The fixed date window `2026-05-15`..`2026-07-01` (274) | Gone. Publication dates are inventory data. |
| `review.json` dispositions and exclusion reasons (202-296) | Gone (Open question 8). |
| Study budget tiers and the 10,000-attempt limit (297-321) | Gone. The settings give attempts and parallelism. |
| Control receipts nop 0 and oracle 1 (333-364) | `read_controls` on a prepared run, when `--output` is given. |
| Workspace metadata audit (128-200) | Gone. It accepted every tree. |

**Files:**
- Modify: `research/round2/benchmark/harbor_benchmark.py` (`PHASES` 52; new `review`; `parser`; `run_phase`)
- Modify: `research/round2/benchmark/benchmark_settings.py` (docstring: `cutoffs` is read by the review phase)
- Delete: `research/round2/benchmark/swe-rebench-review.ts`, `tests/swe-rebench-review.test.ts`, `research/round2/benchmark/swe-rebench-workspace-audit.json`
- Modify: `extensions/native-benchmark.ts` (delete `inspectSweRebenchInventory` 77-98, `checkReleaseIdentity` 102-110 and the import at 19; add `reviewHarborBenchmark`)
- Modify: `extensions/index.ts` (delete the `swe-rebench` readiness branch 259-295, the import at 17, and the dependencies `inspectSweRebench` and `reviewSweRebench`; add `reviewBenchmark`)
- Modify: `tests/native-benchmark.test.ts` (rewrite 160, 299, 316 as one review test; delete 198)
- Modify: `package.json:26` (delete the workspace audit)

**Step 1: Write the failing Python test**

```python
class ReviewTest(unittest.TestCase):
    def test_review_reads_cutoffs_and_dates_from_data_and_never_refuses_a_missing_cutoff(self):
        source = SimpleNamespace(load=lambda settings, fetch: {"dataset": "d", "revision": "r", "rows": [{"id": "a"}, {"id": "b"}]},
                                 published=lambda found: {"a": ["2026-05-20", "2026-05-21"], "b": ["2026-05-01"]})
        settings = {"benchmark": "fixture", "cutoffs": {"acme/big": "2026-05-10"}, "file": "s.json"}
        with mock.patch.dict(harbor_benchmark.SOURCES, {"fixture": source}), \
             mock.patch("harbor_benchmark.load_settings", return_value=settings):
            known = harbor_benchmark.review(None, "acme/big")
            unknown = harbor_benchmark.review(None, "acme/other")
        self.assertEqual((known["tasks"], known["afterCutoff"], known["notAfterCutoff"]), (2, 1, ["b"]))
        self.assertIsNone(unknown["afterCutoff"])
        self.assertRegex(unknown["notes"][0], "No training cutoff for acme/other")
        self.assertNotIn("controls", known)
```

Add a second test: with `--output` pointing at a prepared fixture run that has `controls.json`, the result includes `{"controls": {"tasks": 3, "eligible": 1}}`.

**Step 2: Implement**

```python
def review(settings_path, model, output=None):
    """Readiness from data only: the release matches its inventory and cohort (the same check prepare makes), which
    cohort tasks were published after the model's training cutoff in the settings, and how a prepared run's controls
    graded. Makes no model calls, downloads nothing and writes nothing."""
    settings = load_settings(settings_path)
    source = SOURCES[settings["benchmark"]]
    found = source.load(settings, fetch=False)
    cutoff = settings["cutoffs"].get(model)
    dates = source.published(found)
    after = sorted(task for task, days in dates.items() if cutoff is not None and days and min(days) > cutoff)
    result = {"benchmark": settings["benchmark"], "settings": settings["file"], "dataset": found["dataset"],
              "revision": found["revision"], "tasks": len(found["rows"]), "model": model, "cutoff": cutoff,
              "afterCutoff": None if cutoff is None else len(after),
              "notAfterCutoff": None if cutoff is None else sorted(set(dates) - set(after)), "notes": []}
    if cutoff is None:
        result["notes"].append(f"No training cutoff for {model} in the benchmark settings (cutoffs); "
                               "no task was checked against one.")
    if output is not None:
        plan = load_plan(output)
        controls = read_controls(output, plan)
        result["controls"] = {"tasks": len(controls), "eligible": sum(entry["eligible"] for entry in controls.values())}
    return result
```

`parser()` adds the `review` phase with `--settings`, a required `--model`, and `--output`. `run_phase` prints `json.dumps(review(...))`.

**Step 3: The extension review command**

In `native-benchmark.ts`, add the function below. It is checked like `benchmarkDescription`: `benchmark`, `tasks` and `model` are text and positive, and `notes` is a list of strings.

```ts
/** The runner's readiness review (`harbor_benchmark.py review`): data only, no model calls. */
export async function reviewHarborBenchmark(settings: string | undefined, model: string, output?: string): Promise<BenchmarkReview>
```

In `index.ts`, `reviewBenchmark(args, ctx)` does the following:
- It parses `[DIR] [--settings FILE]`.
- It runs the review with the model selected in Pi.
- It notifies one block:

```text
<benchmark> <revision>: <tasks> tasks; <afterCutoff>/<tasks> published after <model>'s cutoff <cutoff>
(or the note); controls: <eligible>/<tasks> pass (when DIR is given). No model calls were made.
```

Replace the tests at 160, 299 and 316 with one test in which a stub `reviewHarborBenchmark` dependency:
- is called with the selected model and the settings file;
- produces that notice;
- leads to no phase running.

Delete the test at 198 (`checkReleaseIdentity`).

**Step 4: Delete the old review**

```bash
git rm research/round2/benchmark/swe-rebench-review.ts tests/swe-rebench-review.test.ts research/round2/benchmark/swe-rebench-workspace-audit.json
```

Remove `swe-rebench-workspace-audit.json` from `package.json`.

**Step 5: Run everything**

Python suite, then `npm test && npm run typecheck && npm run build`. Expected: PASS. Then:

```bash
grep -rnE "2026-07-r4|SWEREBENCH_|111|bde5dbaa|0005e459|2026-05-15|2026-07-01|0\.27\.0" extensions src research/round2/benchmark/*.py research/round2/benchmark/*.mjs
```

prints nothing outside test fixtures.

**Step 6: Commit**

```bash
git add -A research/round2/benchmark extensions tests package.json
git commit -m "benchmark: the readiness review is a runner phase that reads only data; delete the hard-coded review"
```

---

## Wave B4

### Task 7: Chungus records a provider failure as `provider_error`

**Group:** B4. Run it right after one-plugin Task 2, which edits `src/pi/session.ts`. **Depends on:** one-plugin Task 2. If that task already records provider failures, skip to Step 4 and check the tests below.

This implements Open question 5, option (a): a provider failure is a *retryable* error whose retries ran out. By Fact 6, a transient failure at the end of a call means its retries ran out. A non-retryable error stays `infra_error`, which is a harness failure: an invalid key (401), a bad request (400) or a context overflow.

**Files:**
- Modify: `src/storage/runs.ts:9` (add `"provider_error"`)
- Modify: `src/run.ts:23` (add `ProviderFailure`) and `:172-175`
- Modify: `src/pi/session.ts:~285-290` (the `throw` after the retry loop; the line moves with one-plugin Task 2)
- Modify: `src/decision.ts:224, 315-317`
- Modify: `tests/pi.integration.test.ts:132`, `tests/decision.test.ts:529`, `tests/run.test.ts`

**Step 1: Write the failing tests**

- `tests/pi.integration.test.ts:132`: the exhausted 429 case expects `"provider_error"`. The non-retryable cases at 105 and 258 stay `"infra_error"`. Add `assert.equal((await providerFailure.result).state, "infra_error", "a non-retryable provider error is not a provider failure")` beside 105.
- `tests/decision.test.ts:529`: the persistent 429 case expects `"provider_error"`. The 401 case at 493 stays `"infra_error"`.
- `tests/run.test.ts`: add a test in which an `execute` that throws `new ProviderFailure("x")` ends with `state === "provider_error"`, `status.json` says so, and `summary.reason === "x"`.

Run: `node --experimental-strip-types --test tests/run.test.ts tests/decision.test.ts tests/pi.integration.test.ts`
Expected: FAIL.

**Step 2: Implement**

`src/storage/runs.ts:9`:

```ts
export type RunState = "running" | "completed" | "cancelled" | "budget_exhausted" | "infra_error" | "unsupported" | "provider_error";
```

`src/run.ts`:

```ts
/** The model provider kept failing with a retryable error until the retries ran out. A benchmark reruns such a run. */
export class ProviderFailure extends Error {}
...
        : error instanceof UnsupportedRun ? "unsupported"
        : error instanceof ProviderFailure ? "provider_error"
        : "infra_error";
```

`src/pi/session.ts`: where the role throws "Pi role did not settle with a usable response", throw `ProviderFailure` when the final reply is transient (its retries are spent). The message is unchanged:

```ts
        const detail = reply?.role === "assistant" && reply.errorMessage ? `: ${redactCredentials(reply.errorMessage)}` : "";
        const spent = reply?.role === "assistant" && isTransientFailure(reply, selected.model.contextWindow);
        throw new (spent ? ProviderFailure : Error)(`Pi role did not settle with a usable response${detail}`);
```

`src/decision.ts`: `ask` returns a transient failure only once its retries are spent:

```ts
      if (outcome.kind === "failed") throw providerFailure(outcome.errorMessage,
        isTransientFailure(outcome, (classifier ?? chat)?.contextWindow));
...
function providerFailure(message: string | undefined, spent: boolean): Error {
  const text = `Decision model request failed: ${message ? redactCredentials(message) : "no response"}`;
  return spent ? new ProviderFailure(text) : new Error(text);
}
```

Then run `grep -rn '"infra_error"' src extensions`. Every place that lists the states must also handle `provider_error`. The extension's `attach` (index.ts:62-75) already shows any state.

**Step 3: Run everything**

Run: `npm test && npm run typecheck && npm run build`
Expected: PASS. If one-plugin Task 8 is already in, its `single-infra` parity case still expects `infra_error`: the oracle's reply is "401 Unauthorized", which is not retryable.

**Step 4: Commit**

```bash
git add src/storage/runs.ts src/run.ts src/pi/session.ts src/decision.ts tests/run.test.ts tests/decision.test.ts tests/pi.integration.test.ts
git commit -m "run: a provider failure that exhausted its retries ends the run as provider_error"
```

---

## Wave B5

### Task 8: LiveCodeBench problems as Harbor tasks

**Group:** B5. **Depends on:**
- Task 6;
- one-plugin Task 10 (`src/gvs5h/protocol.json`, built to `dist/src/gvs5h/protocol.json`);
- one-plugin Task 1 (`repo.checks[].stdin/stdout/ignoreExitCode`).

**Files:**
- Modify: `research/round2/benchmark/livecodebench.py` (add `cohort_ids`, `load`, `package`, `published`, `problem_prompt`, `sample_checks`)
- Create: `research/round2/benchmark/livecodebench/environment.Dockerfile`, `livecodebench/verifier.Dockerfile`, `livecodebench/test.sh`
- Move: `research/round2/benchmark/lcb_grade.py` → `research/round2/benchmark/livecodebench/grade.py` (`git mv`, then edit)
- Modify: `research/round2/benchmark/benchmark_settings.py` (`DEFAULTS["livecodebench"]`, `KIND_KEYS["livecodebench"]`)
- Modify: `research/round2/benchmark/harbor_benchmark.py` (`SOURCES`; `runner_sources()` adds `livecodebench/*`; controls skip the oracle when `reference` is false)
- Modify: `reference/manifest.json` (add the empty `liveCodeBench.evaluator` block below; the owner fills it, see "Steps that cost money or need Docker" 3)
- Modify: `research/round2/benchmark/test_livecodebench.py`

**What one task folder contains** (Fact 1). The network sections are the ones `swe_rebench.derived_package` writes, so both kinds run under one network policy.

```text
<id>/
  task.toml
      schema_version = "1.4"
      [task] name = "livecodebench/<question_id>"
      [metadata] platform, difficulty, contest_date      (from the dataset row)
      [agent] network_mode = "no-network"
      [verifier] network_mode = "no-network"; environment_mode = "separate"
      [environment] network_mode = "allowlist"; allowed_hosts = <setupHosts>
      artifacts = ["/workspace/solution.py"]
  instruction.md            problem_prompt(row): the paper's buildCodePrompt, rendered from protocol.json
  environment/Dockerfile    FROM <images.task>; COPY --from=<images.dockerCli> /usr/local/bin/docker /usr/local/bin/docker
                            (only when the task has checks); COPY workspace /workspace; WORKDIR /workspace
  environment/workspace/    task.md (= instruction.md), solution.py (empty), .chungus.json, .git (one commit)
  tests/Dockerfile          FROM <images.verifier>; COPY evaluator/ /grader/; RUN pip install --no-deps --require-hashes
                            -r /grader/requirements.txt; COPY hidden.json grade.py test.sh /tests/
  tests/test.sh, tests/grade.py, tests/hidden.json, tests/evaluator/…  (the evaluator files pinned in the manifest)
  solution/solve.sh         only with a reference program: writes it to /workspace/solution.py
```

`.chungus.json` (Fact 7, Open question 2 (a)) holds only the problem's own facts:

```json
{ "repo": { "allowedPaths": ["solution.py"], "checks": [ { "id": "sample-1", "argv": ["python3", "solution.py"],
  "stdin": "…", "stdout": "…", "ignoreExitCode": true, "timeoutMs": <sampleCheckTimeoutMs> } ] },
  "sandbox": { "image": "<images.checks>" } }
```

- The checks come from the public samples whose `testtype` contains "stdin", the paper's rule (Fact 12).
- A problem with no stdin sample gets `{"repo": {"allowedPaths": ["solution.py"]}}` and no sandbox. Its `agentMounts` is `[]`.
- A problem with checks gets `agentMounts = [{"type": "bind", "source": <dockerSocket>, "target": "/var/run/docker.sock"}]` (Open question 1 (a)).

The `.git` commit is made with `git -c user.name=livecodebench -c user.email=livecodebench@invalid commit` and `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` set to `2000-01-01T00:00:00Z`. That makes `baseCommit` reproducible. `TaskChecks` checks it at run time (`harbor_agent.py:72-81`).

`hidden.json` is the official evaluation sample, built the way the evaluator's own `get_evaluation_sample` builds it. Confirm the field names against `lcb_runner/benchmarks/code_generation.py` at the pinned commit:

```json
{ "questionId": "…", "datasetRevision": "<revision>", "timeoutSec": <evaluator.timeoutSec>,
  "sample": { "input_output": "{\"inputs\": [public…, private…], \"outputs\": […], \"fn_name\": <metadata.func_name or null>}" } }
```

**Step 1: Write the failing tests** (`test_livecodebench.py`; no network, no Docker)

Write a fixture with:
- a two-problem `.jsonl` shard: one stdin problem from AtCoder, and one functional LeetCode problem with a `func_name` and private tests as compressed pickle literals;
- a manifest pinning the shard's sha256 and bytes;
- a fixture evaluator folder;
- fixture images pinned by fake digests.

Tests:
1. `test_problem_prompt_is_the_paper_s`:
   - For each oracle case in `reference/fixtures/upstream-oracle.json` with `mode == "single"`, `problem_prompt(case["task"])` equals the user message of `case["expected"]["requests"][0]`.
   - This pins the Python renderer to the paper. It reads the templates (`user.codeQuestion`, `user.codeStarter`, `user.codeStdin`, `prompts.formatStarter`, `prompts.formatStdin`) from `dist/src/gvs5h/protocol.json`. Run `npm run build` first. It fills `{name}` placeholders in one pass and leaves unknown ones as written, like one-plugin Task 3's `fill`.
2. `test_a_task_folder_is_a_valid_harbor_task`:
   - `package` writes the folder.
   - `Task(folder)` loads.
   - `resolve_task_verifier_mode(task.config)` is `separate`, and `resolve_verifier_environment_definition(...)` is bundled.
   - `task.config.artifacts` names `/workspace/solution.py`.
   - `git -C environment/workspace rev-parse HEAD` equals `entry["baseCommit"]`, and repeating the build gives the same commit.
   - `solution.py` is empty.
3. `test_checks_come_from_stdin_samples_only`:
   - The stdin problem's `.chungus.json` has one check per stdin sample, plus a sandbox and the socket mount.
   - The functional problem has no checks, no sandbox and no mount.
4. `test_hidden_tests_are_every_official_test_and_stay_out_of_the_workspace`:
   - `hidden.json` has public + private inputs in order, with `fn_name`.
   - No file under `environment/` contains a private output.
5. `test_load_refuses_a_shard_that_does_not_match_its_pin_and_never_downloads_without_fetch`.
6. `test_lcb100_counts_are_checked_against_the_manifest`:
   - The manifest's `expected` counts are checked only when the cohort file is the manifest's `orderedIds.path` and the `tasks` filter is null.
   - A mismatch is refused.
7. `test_images_must_be_pinned_by_digest`.
8. `test_a_reference_program_becomes_the_oracle_solution`: with `references` set, the task has `solution/solve.sh` and `reference: True`; without it, there is no `solution/` and `reference: False`.

In `test_harbor_benchmark.py`, add `test_controls_skip_the_oracle_for_a_task_without_a_reference`:
- with a plan task `reference: False`, only `nop` runs;
- `controls.json` records `{"nop": 0, "oracle": null, "eligible": true}`;
- `read_controls` accepts it.

Run: the Python suite. Expected: FAIL.

**Step 2: Implement**

`livecodebench.py`:
- `cohort_ids(settings)` reads the cohort file, a JSON array of IDs like `lcb100_hardest_v6.json`, and applies the `tasks` filter.
- `load(settings, fetch)`:
  1. Reads `releaseInventory` (the manifest).
  2. For each shard in `liveCodeBench.dataset.shards`, calls `cached_shard(Path(settings["release"]), …, fetch)`.
  3. Streams the shards and keeps the rows whose `question_id` is in the cohort. It refuses duplicates and missing IDs.
  4. Checks `liveCodeBench.expected` as in test 6.
  5. Fetches the evaluator files named in `liveCodeBench.evaluator.files` when `fetch` is true, from `https://raw.githubusercontent.com/<repo>/<commit>/<path>` into `release/evaluator/<commit>/`, and checks each file's sha256.
  6. Checks the image digests in `settings["images"]`.
  7. Returns `{"dataset", "revision", "rows", "evaluator", "protocol"}`.
- `package(found, row, destination, settings)` writes the folder above from the templates in `livecodebench/`, loads it with `Task`, and returns the entry:
  - `taskName` and `taskChecksum` come from `Task`;
  - `instructionSha256` is `sha(task.instruction.encode())`;
  - `agentTimeoutSec` is `task.config.agent.timeout_sec`;
  - `taskTreeSha256` is `tree_digest(destination)`;
  - `reference` and `agentMounts` are as above.
- `published(found)` returns `{row["question_id"]: [row["contest_date"][:10]]}`.

`livecodebench/grade.py` is moved from `lcb_grade.py` and keeps its evaluator call and pass rule:

```python
"""Grade /workspace/solution.py against every official test of one LiveCodeBench problem.

Runs in the task's separate verifier image, which holds the evaluator files pinned in reference/manifest.json and
this problem's full official tests (/tests/hidden.json). Writes Harbor's reward: 1 when every test passes, else 0.
An ambiguous evaluator result raises, so Harbor records no reward and the trial is a harness failure.
"""
import contextlib
import json
import sys
from pathlib import Path


def main():
    problem = json.loads(Path("/tests/hidden.json").read_text())
    solution = Path("/workspace/solution.py")
    code = solution.read_text() if solution.is_file() else ""
    sample = problem["sample"]
    tests = json.loads(sample["input_output"])
    if not tests["inputs"] or len(tests["inputs"]) != len(tests["outputs"]):
        raise ValueError("Invalid official tests")
    with contextlib.redirect_stdout(sys.stderr):
        from lcb_runner.evaluation.compute_code_generation_metrics import evaluate_generations_by_problem

        outcomes, metadata = evaluate_generations_by_problem(([code], sample, False, problem["timeoutSec"]))
    if len(outcomes) != 1 or len(metadata) != 1:
        raise RuntimeError("Incomplete evaluator result")
    if metadata[0].get("error_message") == "TestRunnerError":
        raise RuntimeError("The evaluator reported an ambiguous runner error")
    checks = outcomes[0]
    passed = len(checks) == len(tests["inputs"]) and all(check > 0 for check in checks)
    Path("/logs/verifier/reward.txt").write_text("1" if passed else "0")


if __name__ == "__main__":
    main()
```

If Open question 4 is answered (a), the paper's corrected grader: read `patched_grader/rescore.py` at the pinned commit. Make `grade.py` call the same function with the same arguments, and copy `patched_grader/` into `tests/evaluator/`. Add a test that pins the import line `grade.py` uses to the one `rescore.py` uses; the fixture evaluator is a copy of the pinned files.

`livecodebench/test.sh`:

```bash
#!/bin/bash
set -euo pipefail
PYTHONPATH=/grader python3 -B /tests/grade.py
```

In `benchmark_settings.py`, the defaults file `livecodebench.json` arrives in Task 10. Until then the kind is accepted only with an explicit settings file. Code it as `DEFAULTS["livecodebench"] = HERE / "livecodebench.json"`, with the existence check deferred to `load_settings`. The new keys are:

```python
KIND_KEYS["livecodebench"] = ("images", "references", "sampleCheckTimeoutMs", "dockerSocket")
```

`images` is `{"task", "verifier", "checks", "dockerCli"}`, each pinned by digest. `references` is a path or null. `dockerSocket` is a path.

In `harbor_benchmark.py`:
- `SOURCES["livecodebench"] = livecodebench`.
- `runner_sources()` also returns `sorted(BENCHMARK.glob("livecodebench/*"))`.
- `run_controls` runs `oracle` only for tasks with `reference`. Eligibility is `nop == 0 and (oracle == 1 or not task["reference"])`.
- `read_controls` accepts `oracle: null` exactly when the plan task has no reference.
- The report lists "eligible without a reference control" per task (Open question 3).

`reference/manifest.json`: add this block under `liveCodeBench`:

```json
"evaluator": { "repository": "<gvs5h.repository>", "commit": "<gvs5h.commit>", "files": {}, "requirements": {},
               "timeoutSec": null }
```

With an empty `files`, `prepare` refuses: "Pin the LiveCodeBench evaluator files in reference/manifest.json (liveCodeBench.evaluator) before preparing". The owner's network step (below) fills it. `tests/lcb-paper-cohort.test.ts` must still pass; it reads only `orderedIds`.

**Step 3: Run everything**

Run: `npm run build`, then the Python suite, then `npm test && npm run typecheck`.
Expected: PASS.

**Step 4: Commit**

```bash
git add -A research/round2/benchmark reference/manifest.json
git commit -m "livecodebench: each problem is a Harbor task (workspace = the LCB folder; separate verifier on the full official tests)"
```

---

## Wave B6

### Task 9: Chungus trials combine the setup's settings with the task's `.chungus.json`

**Parallel group:** B6 (with Task 10). **Depends on:** Task 8.

**Files:**
- Modify: `research/round2/benchmark/harbor_agent.py` (`ChungusPi.run` 165-183; `populate_context_post_run` 191-203; `EVIDENCE` 27-28)
- Modify: `research/round2/benchmark/harbor_benchmark.py` (`run_controls` and `run_live`: make sure the check image is on the host)
- Modify: `research/round2/benchmark/test_harbor_agent.py`, `test_harbor_benchmark.py`

**Step 1: Write the failing tests**

```python
class TaskSettingsTest(unittest.TestCase):
    def test_the_setup_s_settings_and_the_task_s_own_facts_are_combined_and_never_overlap(self):
        setup, task = '{"replyFile": "solution.py", "roles": {"worker": {"tools": false}}}', '{"repo": {"checks": []}, "sandbox": {"image": "i@sha256:' + "a" * 64 + '"}}'
        self.assertEqual(json.loads(merged_settings(setup, task)), {**json.loads(setup), **json.loads(task)})
        self.assertEqual(merged_settings(setup, None), setup, "SWE-rebench tasks have no .chungus.json")
        self.assertIsNone(merged_settings(None, task), "without setup settings Chungus reads .chungus.json itself")
        with self.assertRaisesRegex(ValueError, "both set repo"):
            merged_settings('{"repo": {}}', task)
```

Add an agent test in the existing `test_harbor_agent.py` style, with a fake environment whose `exec` returns the task's `.chungus.json`. Assert:
- the uploaded `settings.json` is the merged text;
- `agent/chungus-settings.json` is written to the trial logs;
- `metadata.chungus.settingsSha256` is the merged file's hash, and `setupSettingsSha256` is the setup file's hash.

Add a runner test: `trial_config` mounts `agentMounts` for a Chungus setup and never for `pi`. Before any LiveCodeBench trial, `ensure_check_images(plan)` runs `docker image inspect <images.checks>`, and `docker pull` when it is missing, with `subprocess` mocked.

Run: Python suite. Expected: FAIL.

**Step 2: Implement**

```python
def merged_settings(setup_text, task_text):
    """The settings Chungus runs with: the setup's file plus the task's own facts (its `.chungus.json`), like a user who
    writes one settings file for this problem. A key both define is refused, never silently chosen."""
    if task_text is None or setup_text is None:
        return setup_text  # no task facts, or Chungus reads the task's .chungus.json itself (Fact 7)
    setup, task = json.loads(setup_text), json.loads(task_text)
    both = sorted(set(setup) & set(task))
    if both:
        raise ValueError(f"The setup settings and the task's .chungus.json both set {', '.join(both)}")
    return json.dumps({**setup, **task}, indent=2) + "\n"
```

In `ChungusPi.run`:
- After `_checked_repository`, read `.chungus.json` with `cat` through `exec_as_agent`. A non-zero exit means `None`.
- Compute `merged_settings`.
- Upload the result in place of `self.settings_text`.
- Write it to `self.logs_dir / "chungus-settings.json"`.
- Record both hashes in `populate_context_post_run`.

In `harbor_benchmark.py`, `ensure_check_images(plan)` runs at the start of `run_controls` and `run_live` for every distinct `sandbox.image` in the plan's LiveCodeBench tasks. Record those in the task entry as `checkImage` (`None` for SWE). A missing image after the pull is an error before any trial.

**Step 3: Run everything**

Python suite. Expected: PASS.

**Step 4: Commit**

```bash
git add research/round2/benchmark/{harbor_agent.py,harbor_benchmark.py,test_harbor_agent.py,test_harbor_benchmark.py}
git commit -m "benchmark: a Chungus trial runs the setup's settings plus the task's own .chungus.json, with the host's container runtime for checks"
```

---

### Task 10: The LiveCodeBench settings and data files

**Parallel group:** B6 (with Task 9). **Depends on:** Task 8.

**Files:**
- Create: `research/round2/benchmark/livecodebench.json`, `livecodebench-smoke.json`, `lcb-smoke-cohort.json`, `lcb-smoke-references.json`
- Delete: `research/round2/benchmark/lcb-smoke.json`
- Modify: `research/round2/benchmark/test_benchmark_settings.py`, `tests/native-benchmark.test.ts` (contract test 757 runs `setups --settings livecodebench.json`)
- Modify: `package.json` `files` (add the four files, `livecodebench/`, `lcb100_hardest_v6.json` and `reference/manifest.json`)

**Step 1: Write the failing tests**

```python
    def test_the_shipped_livecodebench_settings_run_the_paper_s_two_arms_on_lcb100(self):
        described = describe_setups(BENCHMARK / "livecodebench.json")
        self.assertEqual(described["benchmark"], "livecodebench")
        self.assertEqual([(s["mode"], Path(s["settings"]).name) for s in described["setups"]],
                         [("pi-standard", "paper-lcb-single.json"), ("pi-gvs5h", "paper-lcb-gvs5h.json")])
        self.assertEqual(described["tasks"], len(json.loads((BENCHMARK / "lcb100_hardest_v6.json").read_text())))

    def test_the_smoke_settings_are_five_problems_each_with_a_reference(self):
        settings = load_settings(BENCHMARK / "livecodebench-smoke.json")
        ids = json.loads(Path(settings["cohort"]).read_text())
        self.assertEqual(sorted(json.loads(Path(settings["references"]).read_text())), sorted(ids))
```

The extension contract test: the real runner's `setups` reply for `livecodebench.json` passes `benchmarkDescription`.

**Step 2: Write the files**

`livecodebench.json`. Relative paths resolve against this file:

```json
{
  "benchmark": "livecodebench",
  "release": "~/.cache/chungus/benchmarks/livecodebench",
  "releaseInventory": "../../../reference/manifest.json",
  "cohort": "lcb100_hardest_v6.json",
  "runs": "~/.cache/chungus/benchmarks/livecodebench-runs",
  "tasks": null,
  "attempts": 3,
  "parallel": 12,
  "taskTimeLimits": false,
  "setupHosts": ["registry.npmjs.org", "nodejs.org", "raw.githubusercontent.com", "github.com"],
  "prices": {},
  "cutoffs": {},
  "images": { "task": "python:3.12-bookworm", "verifier": "python:3.12-slim-bookworm",
              "checks": "python:3.12-slim-bookworm", "dockerCli": "docker:cli" },
  "references": null,
  "sampleCheckTimeoutMs": 10000,
  "dockerSocket": "/var/run/docker.sock",
  "setups": [
    {"mode": "pi-standard", "settings": "../../../configs/paper-lcb-single.json"},
    {"mode": "pi-gvs5h", "settings": "../../../configs/paper-lcb-gvs5h.json"}
  ]
}
```

- The images are tags until the owner pins them, so `prepare` refuses with the digest message from Task 8 test 7. That is intended: pinning needs Docker.
- `sampleCheckTimeoutMs` 10000 is the value one-plugin Task 8 uses in `tests/lcb-folder.ts`.
- `attempts` and `parallel` match `harbor-benchmark.json`.

The other three files:
- `livecodebench-smoke.json`: `{"benchmark": "livecodebench", "cohort": "lcb-smoke-cohort.json", "references": "lcb-smoke-references.json"}`.
- `lcb-smoke-cohort.json`: the five IDs from `lcb-smoke.json` `tasks[].id`, in order.
- `lcb-smoke-references.json`: `{id: positiveControl}` for the same five.

Then `git rm lcb-smoke.json`.

**Step 3: Run everything**

Python suite, then `npm test`. Expected: PASS.

**Step 4: Commit**

```bash
git add -A research/round2/benchmark tests/native-benchmark.test.ts package.json
git commit -m "livecodebench: shipped settings for LCB-100 (the paper's two arms) and the five-problem smoke subset, as data"
```

---

## Wave B7

### Task 11: The documentation matches the benchmark commands

**Parallel group:** B7 (with Task 12). **Depends on:** Tasks 4-10 and one-plugin Task 12. This task is written on top of that task's text in `docs/usage.md` and `README.md`.

**Files:**
- Modify: `docs/usage.md` (TOC 3-9; SWE-rebench section 23-71; delete the LiveCodeBench smoke section 73-88; the headless section 167-178)
- Modify: `README.md` (the benchmark line, and the paragraph naming results, if one-plugin Task 12 kept it)
- Modify: `research/round2/benchmark/README.md` (the whole file, now starting at "## Full Harbor benchmark")

**Step 1: `docs/usage.md`**

The TOC has one line, "Run a benchmark (SWE-rebench or LiveCodeBench)". Replace lines 23-88 with one section, "## Benchmarks". It covers:
- `/chungus benchmark full [--settings FILE] [--parallel N] [--version LABEL]`;
- `/chungus benchmark controls [--settings FILE]`: prepares a run and runs only the no-model controls; `resume` continues it;
- `/chungus benchmark resume [DIR | --settings FILE] [--parallel N]`;
- `/chungus benchmark review [DIR] [--settings FILE]`.

It also says:
- The settings file chooses the benchmark. The default is SWE-rebench (`harbor-benchmark.json`). LiveCodeBench LCB-100 with the paper's two arms is `--settings research/round2/benchmark/livecodebench.json`. The five-problem smoke subset is `livecodebench-smoke.json`.
- The four outcomes, word for word from `outcomes.py`.
- Resume reruns cancelled, interrupted and provider-failed trials and keeps every other finished trial. After a provider failure, live starts no new trials and asks you to resume.
- Every trial counts in the solve rate.
- What the review reports.
- Replace the old line 47 ("An errored trial … never run again").

Headless section:
- Delete the `benchmark` CLI line (173) and its paragraph (176).
- Delete the stale `--live --allow-private-repo` flags from 172.
- Keep the test commands at 178, with Harbor's interpreter path spelled out.

**Step 2: `research/round2/benchmark/README.md`**

The file opens with `# Benchmarks`:
- one paragraph on the kinds;
- the runner's phases, including `review`;
- the settings table, with `benchmark`, the LiveCodeBench keys, and no `review`;
- "What a run records": the four outcomes, `archived` rows with reasons, schema 3;
- the history section.

Every command in it must run as written. The `--help` of `harbor_benchmark.py` and the README's phase list must agree.

**Step 3: Check**

```bash
grep -rnE "swe-rebench (full|resume|controls)|livecodebench smoke|harness error|never run again|--allow-private-repo|benchmark --provider|study\.mjs|RUN_STUDY" README.md docs research/round2/benchmark/*.md
```

Expected: nothing.

Run: `npm test` (`tests/variant-settings.test.ts` reads the settings README).

**Step 4: Commit**

```bash
git add README.md docs/usage.md research/round2/benchmark/README.md
git commit -m "docs: one benchmark section for both kinds, the four outcomes, and resume"
```

---

### Task 12: Final cleanup and gates

**Parallel group:** B7 (with Task 11). **Depends on:** one-plugin Task 11 (`src/application.ts`).

**Files:**
- Modify: `src/application.ts:37, 73` and `src/pi/repository.ts:32, 68` (delete `expectedBaseCommit`: its only callers, the CLI `benchmark` command and `run.ts`, were deleted in Task 3; line numbers as left by the one-plugin plan)
- Modify: tests that pass `expectedBaseCommit`, if any (`grep -rn expectedBaseCommit tests`)

**Step 1: Delete `expectedBaseCommit`**

Run `grep -rn expectedBaseCommit src extensions tests`. Delete the option, its plumbing and its check. Run `npm test && npm run typecheck`. Expected: PASS.

**Step 2: Gates** (each prints nothing)

```bash
grep -rnE "inspect_swe_rebench|run_swe_rebench_controls|swe-rebench-review|prepare_lcb_smoke|lcb-oci|swe-grader|benchmark-telemetry|benchmark-view|src/benchmark" src extensions tests research package.json tsconfig*.json docs README.md | grep -v snapshots/
grep -rnE '"harness error"|interruptedAttempts|schemaVersion": 2' research/round2/benchmark/*.py research/round2/benchmark/*.mjs research/round2/benchmark/*.html
grep -ln singleReview research/round2/benchmark/settings/*.json
node -e 'for (const f of require("./package.json").files) if (!require("fs").existsSync(f)) console.log("missing", f)'
```

Run every command: `npm test && npm run typecheck && npm run build`, then the Python suite. Expected: PASS.

**Step 3: Commit**

```bash
git add -A src tests
git commit -m "cleanup: drop expectedBaseCommit, whose only callers were the deleted benchmark entry points"
```

---

## Owner answers (2026-12-02)

- **Q1, checks inside a Harbor trial.** This was settled by an earlier owner decision: checks run "in the project folder, the same way Pi's shell runs commands. No Docker needed. In the benchmark this is the task's container." One-plugin Task 4 (rewritten) runs checks as local processes. As a result:
  - no Docker socket is mounted and no Docker CLI is put into task images;
  - a task's `.chungus.json` has no `sandbox`;
  - the LiveCodeBench environment image needs Python for `solution.py`, and nothing else.

  Fact 8 and Task 8 must be read with this in mind.
- **Q2-Q8: (a), as recommended.** The owner also accepted this plan's own decisions: a budget-exhausted run that scores 0 is a model failure, schema version 3, digest-pinned images, and no caps on the dataset path.
- **Standalone Pi on LiveCodeBench: one answer rule for every agent.** Every agent gets the paper's prompt word for word. The answer is the last fenced code block in the agent's final reply, which is how LiveCodeBench itself grades. Chungus already does this through `replyFile`. For standalone Pi, the benchmark's `NativePi` adapter writes that block to `solution.py` after Pi finishes. If there is no block, `solution.py` stays empty and the trial scores 0. Standalone Pi joins the LiveCodeBench default setups. The owner: "we can do that and try it but it's important that we don't become a benchmarking thing. We become a useful harness." So this rule lives only in the benchmark's adapter, and nothing in Chungus changes for it.

## Open questions for the owner

1. **How Chungus's output checks run inside a Harbor trial.** Checks need a container runtime (Fact 8), and a Harbor task container has none.
   - (a) Mount the host's Docker socket into the agent environment of Chungus LiveCodeBench trials only, with the Docker CLI copied into the task image. Chungus runs its checks exactly as on a user's machine, with no Chungus change. Standalone Pi, which has a shell, never gets the socket. **Recommended.**
   - (b) A new Chungus sandbox runtime that runs checks as a local process, for when Chungus itself already runs inside a container. This is a Chungus behaviour change.
   - (c) No checks in Harbor LiveCodeBench runs. The paper's verifier step never runs, so pi-gvs5h would not be the paper's loop.
2. **How a setup's settings and the task folder's `.chungus.json` combine.** Chungus reads one settings file (Fact 7).
   - (a) The benchmark's Chungus agent writes one file per trial: the setup's settings plus the task's `repo` and `sandbox`. It refuses any key both set. This is what a user writes by hand for one problem. **Recommended.**
   - (b) One Harbor task per arm, each with a complete `.chungus.json`. That doubles the tasks and controls.
   - (c) Chungus learns to layer settings files. This is a Chungus behaviour change.
3. **Controls for LCB-100, which has no reference solutions.**
   - (a) Run only the nop control when a task has no reference. A task is eligible when the empty `solution.py` scores 0, and the report counts these tasks separately. **Recommended.**
   - (b) Write or obtain reference programs for all 100 problems, then run both controls.
   - (c) No controls for LiveCodeBench.
   - The smoke subset keeps its five reference programs, so it checks the verifier both ways.
4. **Which grader.**
   - (a) The paper's corrected grader (`patched_grader/` applied the way `rescore.py` applies it), so numbers are comparable with the paper. **Recommended.**
   - (b) The stock official evaluator call that `lcb_grade.py` makes today.
5. **Which provider errors count as provider failures.**
   - (a) Only retryable errors (throttling, overload, 5xx, dropped connections) whose retries ran out, the same rule the retry policy uses. A 401, 400, 404 or context overflow stays a harness failure, because rerunning would not help without a fix. **Recommended.**
   - (b) Any error reply from the provider, including an invalid key and quota errors. Then Task 7 also changes the 401 tests at `tests/pi.integration.test.ts:105,258` and `tests/decision.test.ts:493`, and one-plugin Task 8's `single-infra` case.
6. **What live does after a provider failure.**
   - (a) It starts no new trials, lets running trials finish, writes the report and exits, asking you to resume. Resume runs the failed trial first and then the rest. **Recommended.** It matches "you fail on number 4, now you restart number 4".
   - (b) It keeps going, and resume reruns every provider failure at the end.
7. **Command names.**
   - (a) `/chungus benchmark full|controls|resume|review [--settings FILE]`, where the settings file says which benchmark. **Recommended.**
   - (b) Keep a benchmark prefix (`swe-rebench full`, `livecodebench full`, …), which adds a second word that the settings file already decides.
8. **What the readiness review keeps.**
   - (a) A data-only review:
     - the release against its inventory and cohort;
     - publication dates against the model's cutoff in the settings;
     - a prepared run's controls.
     It drops the hand-written `review.json` dispositions, the exclusion vocabulary, the study budget tiers and the workspace audit. **Recommended.**
   - (b) Keep per-task dispositions as a data file per benchmark, checked by the review.

## Risks

1. **The Docker socket gives root on the host** to whatever can use it inside the container (Open question 1 (a)).
   - Chungus's model has no shell tool (`src/pi/tools.ts`), and only Chungus LiveCodeBench trials get the socket.
   - Chungus's check containers run with `--network=none --read-only --user=65532 --cap-drop=ALL`.
   - A Chungus bug that ran arbitrary commands through the socket would still reach the host.
2. **The problem prompt is rendered in Python and in TypeScript.**
   - Task 8 test 1 pins the Python renderer to the paper's oracle requests through the built `protocol.json`.
   - A future template change that only the TypeScript side handles would fail that test, not pass silently.
3. **LCB-100's contest dates (2025) are before most current models' training cutoffs.** The review reports this; it does not block. Results are paper parity, not a contamination-free score.
4. **Size.**
   - The two shards are about 692 MB.
   - Some problems' hidden tests are tens of MB. Each task bundles its hidden tests in its own verifier image, so 100 tasks mean 100 verifier images.
   - Docker layer sharing keeps the evaluator and Python layers shared.
5. **The verifier image build needs network for `pip`.** It is pinned with `--require-hashes`. A build failure is a harness failure in controls, before any paid trial.
6. **Pi's event names.** Standalone Pi's provider-failure detection reads `auto_retry_start` and `auto_retry_end` from Pi 1.7.0. A Pi upgrade that renames them would turn provider failures back into model failures. `test_outcomes.py` pins the shapes. Re-check on every Pi upgrade.
7. **Harbor's regex on Chungus output.** For Chungus trials the runner ignores Harbor's exception class. If `status.json` is missing (the copy failed), the trial is a harness failure even if the provider was at fault. That counts against Chungus, never for it.
8. **One-plugin Task 11's per-mode refusal must accept the merged LiveCodeBench settings** (`replyFile`, `roles`, `repo`, `sandbox`) for `pi-standard` and `pi-gvs5h`. If it refuses any of them, the arms fail at start as harness failures in the first smoke.
9. **History.** `benchmark-history.mjs` skips schema-2 runs. The published 2026-12-01 pages stay in `snapshots/`.
10. **Old run folders cannot be resumed.** The fingerprint now covers every built file, and the plan schema is 3.

## Steps that cost money or need Docker (each needs the owner's approval)

Nothing in Tasks 1-12 runs any of these. Tests use fixtures and mocks.

| # | Step | Needs | Cost |
|---|---|---|---|
| 1 | Pin `images.task`, `images.verifier`, `images.checks`, `images.dockerCli` in `livecodebench.json` by digest (`docker pull` + `docker image inspect --format '{{json .RepoDigests}}'`) | Docker, network | none |
| 2 | Download the two LiveCodeBench shards (the first `prepare` with `livecodebench.json` does this) | network only (~692 MB) | none |
| 3 | Fetch the evaluator files from GVS5H at commit `40ec3d29…`, write their sha256 to `reference/manifest.json` → `liveCodeBench.evaluator.files`, read `rescore.py` for Open question 4 and `timeoutSec`, and write the verifier's pip requirements with hashes | network only | none |
| 4 | LiveCodeBench smoke controls: `/chungus benchmark controls --settings research/round2/benchmark/livecodebench-smoke.json`. It builds 5 task images and 5 verifier images and runs nop + oracle | Docker | none |
| 5 | LCB-100 controls (`controls --settings …/livecodebench.json`): 100 task images and 100 verifier images, nop only (Open question 3 (a)) | Docker | none |
| 6 | SWE-rebench controls again under the new runner (the fingerprint changed) | Docker | none |
| 7 | One-trial smoke of each LiveCodeBench arm on one smoke problem (`tasks: ["abc393_b"]`, `attempts: 1`). It checks the Docker socket and the checks inside the trial, and one-plugin Risk 1 (temperature) | Docker, model | 2 paid trials |
| 8 | LCB-100 live: 100 tasks × 2 arms × 3 attempts = 600 trials | Docker, model | paid |
| 9 | SWE-rebench live with the new classification | Docker, model | paid |
