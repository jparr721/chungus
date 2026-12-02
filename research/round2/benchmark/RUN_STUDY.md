# Live Chungus research studies

Run the experiment through native Chungus/Pi on your own machine. Codex is not a solver, manager or model proxy. The preparation and analysis scripts make no model calls. The native study runner (`run.ts`) is the only live execution path for these studies. The Harbor SWE-rebench benchmark has its own runner, `harbor_benchmark.py`; see “Full Harbor benchmark” in [README.md](README.md).

## Before spending anything

1. Install the pinned Chungus dependencies (`bun install --frozen-lockfile --ignore-scripts`, with the Bun version in `package.json`'s `packageManager` and Node >=22.19) and configure Pi's normal model access. Do not put API credentials in manifests or result archives.
2. Prepare a **reviewed set of ordinary software engineering tasks**: real feature/maintenance/regression tasks, no security/exploit tasks. Pin task IDs, repository base commits, dataset revision, public checks and the independent grader. Keep grading data and hidden tests outside agent workspaces. For screening, start with a small separate corpus; for confirmation, freeze a separate unseen corpus and choose sample size based on screening variance and the minimum useful effect.
3. Follow [README.md](README.md) to prepare the isolated grader and the pinned sandbox image. Test the grader against known-good and known-bad implementations; validate the public check commands in the clean base environment. The SWE-bench and LiveCodeBench inputs/official grader images are **not bundled**. Do not assume public benchmark data is uncontaminated or that its tests are valid without review.
4. Create the local `spec.json` and base config described in that README. Set an explicit positive `maxCostUsd`; `maxCalls` and `maxTokens` ceilings are optional (it counts cached input, so multi-call arms hit it first). Wall-clock deadlines and tool-call budgets are unset unless you configure them. For repository studies, use a reviewed `repo` policy with at least one relevant public check and a sandbox image pinned by digest. Group tasks sharing the same check/edit policy; do not loosen it to fit unrelated tasks. For raw coding, choose compatible public stdin tests.

## Prepare once

From the research-branch checkout:

```sh
node --experimental-strip-types --test research/round2/benchmark/prepare.test.ts research/round2/benchmark/study.test.mjs research/round2/benchmark/native-study.test.ts research/round2/benchmark/evidence.test.mjs
node --experimental-strip-types research/round2/benchmark/prepare.ts /path/to/spec.json /path/to/prepared
node research/round2/benchmark/study.mjs /path/to/prepared /path/to/study /path/to/settings.json
```

The settings file is optional. Start with screening settings, for example:

```json
{
  "phase": "screening",
  "minDistinctTasks": 30,
  "minRepetitions": 3,
  "minCostSaving": 0.10,
  "maxQualityLoss": 0.03,
  "minQualityGain": 0.05,
  "contextMaxChars": 1000000,
  "observationChars": 1000,
  "recentObservations": 2,
  "retrievalLimit": 3,
  "notesChars": 600,
  "summaryChars": 300
}
```

These defaults are proposed decision thresholds, not proof that 30 tasks are sufficient. The default minimum without settings is 100 distinct tasks and 3 repetitions. Set `phase` to `confirmatory` only for a new frozen held-out study, with a predeclared sample size and thresholds. Confirmatory raw-code LCB studies additionally require a reviewed primary cohort with post-cutoff release dates, declared difficulty/task floors, and complete independently audited private-test coverage. This metadata makes a cohort eligible; it does not prove absence of contamination. Historical datasets may be used for labelled screening/replication only. Never lower the sample floor or thresholds after seeing outcomes.

For the capability cost–quality frontier, freeze `capabilityCostCeilingsUsd` (for example `[0.10, 0.25]` if the base ceiling exceeds $0.25) before running. The base ceiling remains the top tier; each additional tier runs the same tasks, repetitions, conditions, model and declared call/token ceilings at its named dollar limit. Raw-code tiers include `single-best-of-n` (default `capabilityBestOfN: 4`, fixed before inference). Candidate selection uses public checks only, never private grades. `costEquivalenceMargin` defaults to 5% of the comparator's observed spend, and the analysis distinguishes equivalent spend, lower spend, higher spend and unresolved spend.

To prepare paid decision studies, add `decisionModel` (a real configured Pi model object with `provider`, `id` and optionally `thinkingLevel`), `decisionMode` (`chat-json` or `native-classifier`), `threshold`, and optionally `decisionMaxCalls` (by default there is no cap: every decision goes to the model, and a decision larger than the model's context window is split across several requests). To test manager replacement separately, add `managerModel` with an available alternate chat model. Choose a model whose prices are genuinely lower; do not infer price from model size. For effort allocation, specify `effortLevels` supported by the selected provider and role models.

The script prints the attempt counts and nominal per-study settled-cost ceilings and freezes `study-plan.json`, the manifests, task bytes, config bytes, and grading-index identity. Run only the studies you intend to pay for. The full matrix duplicates some controls across studies to maintain paired comparisons; their charges count separately. The prepared directory and study directory must be new directories.

## Run

Verify the independent grader, frozen candidates and usage accounting against known-answer fixtures before authorizing real model inference. A few diagnostic tasks, if used, are infrastructure validation only and never substitute for the frozen real benchmark cohort.

For every chosen study, use the relevant manifest, a trusted local grader module from the original benchmark README, and your actual model provider and ID. Replace the capitalized values with your own:

```sh
node --experimental-strip-types research/round2/benchmark/run.ts \
  --manifest /path/to/study/capability.json \
  --index /path/to/study/grader-index.json \
  --output /path/to/results/capability \
  --provider PROVIDER --model MODEL --thinking LEVEL \
  --grader-module /path/to/trusted/grader.ts \
  --max-attempts APPROVED_ATTEMPTS --approve-nominal-usd APPROVED_USD \
  --allow-private-repo --live
```

Omit `--allow-private-repo` in raw-code studies. No study dispatches a request until you explicitly run the live command. Use the printed per-study counts and cost ceiling as the approval amounts, and check the provider's actual spend limit separately. The native runner's usage gates are settled limits, not guarantees against the final in-flight request overshooting. On interruption, use the same manifest and output directory to resume unclaimed attempts; do not selectively rerun to replace unfavorable observations.

| Manifest | Primary comparison |
|---|---|
| `capability.json` | Standard Pi, bounded single-role review, GVS5H, task-driven Chungus, all same main model and declared ceilings. Raw mode equivalents for LCB. |
| `capability-cost-1.json`, etc. | Predeclared additional dollar tiers, with direct paired comparisons; raw-code tiers include independent best-of-N control. |
| `context.json` | Full active context versus selection, selection and retrieval, and (on repository mode) masking combinations. |
| `compaction.json` | Identical selected handoffs with vs without masking old tool observations (repository only). |
| `retrieval.json` | Same reduced-context configuration with vs without retrieval. An enabling mechanism, not a standalone efficiency claim. |
| `handoffs.json` | Base handoffs vs concise evidence-first prompt guidance; inspect actual generated output, not advertised target sizes. |
| `scheduler.json` | Ordered control vs unblock order, no manager, no finalizer, separately. |
| `context-decision.json` | Lexical policies vs paid model-ranked selection/retention, including the decision overhead. |
| `routing.json` | Fixed execution vs entry routing and early stopping, independently. |
| `decision-order.json` | Deterministic order, heuristic ranking, model ranking. |
| `manager-model.json` | Identical worker/planner/finalizer models, only the manager changes (repository only). |
| `effort.json` | Fixed reasoning effort vs adaptive supported levels. |

Some effects depend on opportunities during an actual run (e.g. manager invoked, public checks fail, context really compacted). Inspect the native events and exposure rates before interpreting a small or absent effect. Model-based summarization vs masking is not implemented by the existing context policy and is deliberately not represented as a runnable treatment. A combined optimized configuration and cost–performance frontier should be frozen **after** the screening results, then tested on held-out tasks across multiple budgets. No claim of equal actual spend follows just from an equal configured ceiling.

## Analyze a finished study

```sh
node research/round2/benchmark/evidence.mjs /path/to/study/study-plan.json capability /path/to/results/capability/report.json
```

Replace the study ID and report path for each run. Keep the matching frozen `manifest.json` next to `report.json` and `grader-index.json` beside the study plan. Analysis checks task/config hashes, grading-index identity and primary cohort provenance. It resamples distinct tasks with all repetitions together; simultaneous intervals correct for the frozen contrast/metric family, including all capability budget tiers. An efficiency result needs both a confidence interval supporting the predeclared cost saving and a non-inferior quality result. It reports provider-billed costs apart from catalog-estimated/mixed costs (reconcile estimates with actual billing). Missing grades, missing usage or budget receipts, overshot ceilings, or failing the minimum sample size make the verdict inconclusive. Capability results refer to declared ceilings; separate observed-spend verdicts identify quality gains that consume more dollars versus those that do not. Aggregate equal spend is not equal physical compute. Retrieval alone receives a mechanism-only verdict. Screening results are explicitly labelled as such and are not confirmatory evidence.

After all predeclared capability tiers finish, compare them together:

```sh
node research/round2/benchmark/evidence.mjs /path/to/study/study-plan.json capability-frontier /path/to/results
```

This reads each `results/<tier>/report.json` and its corresponding frozen manifest. It reports every tier and every predeclared direct contrast, including task-driven versus budgeted-single, GVS5H and best-of-N; it does not choose a favorable tier or match attempts post hoc on outcome-dependent spend.

To share results for review, retain the study plan and native report, frozen execution manifest, and redacted usage/event metadata. Never share provider credentials, private source code, candidate patches, or grader-private data unless separately authorized. The study does not assert that any hypothesis is supported until real native runs have finished and been independently graded.
