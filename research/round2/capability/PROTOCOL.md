# Capability replication protocol (key-free)

This experiment improves the size, repetition and pairing of the initial
Luna code-reasoning pilot. It does **not** run DeepSeek, Pi, the original
GVS5H sequence, LiveCodeBench or SWE-bench; those require separate live
provider and evaluation-harness preparation. Equal role-call counts do not
mean equal reasoning, token or monetary budgets.

## Corpus and experiment

- 60 authored JavaScript async function bodies in 20 coding families,
  three explicit variants per family. Inputs and scoring code are archived;
  `manifest.json` records frozen input and fixture hashes.
- Three repetitions per condition. Each stage is split into three batches
  of 20 items (one variant per family) with fixed shuffle and rotation.
  A 60-item agent originally declined the volume without returning an answer;
  no answers were collected before changing the batch design.
  Complete the whole 60-case round before extending repetitions. If model
  capacity prevents completing the full corpus three times, the fixed
  variant-a cohort (one case of every family, selected by ID suffix, not
  observed outcomes) is the explicit smaller replication checkpoint.
  Such results must be reported separately from the full-corpus run.
- Three conditions: one-shot solver, the same one-shot answer given to
  a new same-role reviewer, and separate planner guidance given to a new
  worker. Initial answers are shared between one-shot and review conditions;
  a fresh planner stage is required for the planner/worker condition.
- All generating agents use Luna. The four model stages each have nine
  separate sessions (36 sessions planned), no history inherited. Model
  agents read only their designated input and write only their designated
  JSON response. They reason manually; no execution, external calls or
  automated calculations of fixture answers. Every prediction counts, even
  if uncertain. No hidden grader feedback or selective retry.
- The scorer executes the trusted, author-written function bodies, then
  uses deep equality on JSON predictions; no model-generated code is
  evaluated. Missing predictions count as incorrect. Raw responses are
  never corrected; if a whole response is malformed JSON, independently
  parseable one-line ID entries are recovered verbatim, with malformed or
  missing entries counted as incorrect and recorded. No answer retry.
  Agent-visible files
  omit expected values.

## Stage instructions

The one-shot and worker solve the exact JSON-compatible returned value.
The reviewer independently checks a previous answer for correctness and
returns a corrected value or the previous value if correct. The planner
returns concise hints (control-flow order, invariants or likely traps),
without final answers or full traces. All predictions are ID-to-value maps,
and guidance an ID-to-string map. Every stage uses matching case order.
Planner guidance and review inputs are preserved verbatim.

## Scoring

Report per-repeat and pooled counts, paired wins/losses/ties, logical
per-case calls, actual model batch counts, and visible JSON payload
character totals (including handoff input and first-stage output).
Character counts omit hidden reasoning and system/wrapper/tool overhead;
they are not billed-token measurements or monetary estimates. Report
family-clustered illustrative percentile bootstrap intervals (10,000
resamples of the 20 families preserving variants and repeated observations).
The small number of deliberately authored families and shared batch calls
limits generalization and interval interpretation.

## Reproduce the frozen corpus and grading

```sh
node research/round2/capability/replicate.mjs prepare
node research/round2/capability/replicate.mjs aggregate 1 single
node research/round2/capability/replicate.mjs handoff 1 review
node research/round2/capability/replicate.mjs aggregate 1 plan
node research/round2/capability/replicate.mjs handoff 1 worker
# Aggregate each completed condition and repeat; raw model responses already archived.
node research/round2/capability/replicate.mjs aggregate 1 review
node research/round2/capability/replicate.mjs aggregate 1 worker
node research/round2/capability/replicate.mjs score
```

## Live benchmark prerequisites (not performed here)

1. Install pinned Pi/Node dependencies and authenticate a model provider;
   run one benign raw coding problem and one benign repository task to verify
   normal completion, receipts, independent grading, and total usage.
   Pin exact provider/model IDs and effort settings; no keys are stored.
2. Freeze exact LiveCodeBench release and selected task IDs, with
   date/difficulty filters and independent hidden tests. Keep public
   samples identical across matched controls and separate hidden evaluator
   files from agent input and workspace. Fix a source snapshot and task list
   before scoring.
3. Add a **research-only** grader adapter to the programmatic
   `runBenchmark` API. Its `grade(task,candidate,signal)` callback can pass
   the hash-verified frozen solution to the official evaluator in an isolated
   test environment. The existing CLI SHA-256 fixture grader is **not**
   sufficient for general semantic correctness. Preserve official per-task
   pass/fail, evaluator errors, and candidate hashes. Never evaluate generated
   code in the host workspace or expose grading data to the model.
   (Historical: `runBenchmark` was deleted on 2026-12-02. Benchmarks now run
   on the Harbor runner, where each task's own verifier grades.)
4. For repository tasks, freeze a benign issue/task subset, clean exact
   repository commits, evaluator image digests and public test permissions.
   Apply each frozen candidate patch to a clean evaluator checkout, run
   independent official tests in isolation, and retain outcome receipts. Use
   separate raw and repository manifests (the benchmark API requires this).
5. Compare single, matched single + review/repair, pinned paper baseline
   and task-driven conditions with matched tools and public-check access;
   separately label paper-exact versus verification-matched settings.
   Set shared total budgets, report actual token/compute overshoot and
   retries, cache/input/output/reasoning usage and cost from every receipt.
   Paired repeated tasks, intervals and error accounting are essential.

No paid call, provider initialization, third-party benchmark download, or
live grader execution is included in this key-free experiment.
