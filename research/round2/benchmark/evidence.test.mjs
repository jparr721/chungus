import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { evaluate, evaluateCapabilityFrontier, verifyFrozenIndex, verifyFrozenManifest } from "./evidence.mjs";

const dispatches = () => ({ started: 2, settled: 2, failed: 0, unresolved: 0,
  byRole: { worker: { started: 2, settled: 2, failed: 0 } } });

const make = (n = 12) => {
  const tasks = Array.from({ length: n }, (_, i) => ({ id: `task-${i}` }));
  const conditions = [{ id: "full" }, { id: "treatment" }];
  const t = { minCostSaving: 0.10, maxQualityLoss: 0.03, minQualityGain: 0.05, minDistinctTasks: 10, minRepetitions: 3 };
  const plan = { phase: "confirmatory", tasks, repetitions: 3, budgets: { maxCostUsd: 2, maxTokens: 100, maxCalls: 10 },
    studies: [{ id: "context", primary: "efficiency", conditions, thresholds: t }] };
  const attempts = tasks.flatMap(task => [1, 2, 3].flatMap(repetition => conditions.map(condition => ({
    taskId: task.id, conditionId: condition.id, repetition, grade: "pass", usage: { totalCostUsd: condition.id === "full" ? 1 : 0.7,
      calls: 2, billedCalls: 2, estimatedCalls: 0, dispatches: dispatches(), tokens: { totalTokens: 50 } } }))));
  return { plan, report: { conditions, attempts } };
};

test("requires both meaningful savings and no quality loss, independent tasks and complete receipts", () => {
  const { plan, report } = make();
  const result = evaluate(plan, "context", report)[0];
  assert.equal(result.verdict, "positive");
  assert.ok(Math.abs(result.point.costSaving - 0.3) < 1e-9);
  assert.equal(result.plannedPairs, 36);
  report.attempts.filter(a => a.conditionId === "treatment").forEach(a => { a.grade = "fail"; });
  assert.equal(evaluate(plan, "context", report)[0].verdict, "negative");
  report.attempts[0].grade = "ungraded";
  assert.equal(evaluate(plan, "context", report)[0].verdict, "inconclusive");
});

test("a study without a model-call ceiling is evaluated on its dollar ceiling", () => {
  const { plan, report } = make();
  delete plan.budgets.maxCalls;
  Object.assign(report.attempts[0].usage, { calls: 500, billedCalls: 500,
    dispatches: { started: 500, settled: 500, failed: 0, unresolved: 0, byRole: { worker: { started: 500, settled: 500, failed: 0 } } } });
  assert.equal(evaluate(plan, "context", report)[0].verdict, "positive");
});

test("a study without a token ceiling is evaluated on its call and dollar ceilings", () => {
  const { plan, report } = make();
  delete plan.budgets.maxTokens;
  report.attempts[0].usage.tokens.totalTokens = 1_000_000;
  assert.equal(evaluate(plan, "context", report)[0].verdict, "positive");
});

test("does not turn small runs, missing budget receipts or estimates into confirmed evidence", () => {
  const smaller = make(3);
  assert.equal(evaluate(smaller.plan, "context", smaller.report)[0].verdict, "inconclusive");
  const { plan, report } = make();
  report.attempts[1].usage = { ...report.attempts[1].usage, estimatedCalls: 2, billedCalls: 0 };
  assert.equal(evaluate(plan, "context", report)[0].verdict, "positive-at-metered-prices");
  plan.phase = "screening";
  assert.equal(evaluate(plan, "context", report)[0].verdict, "screening-positive-at-metered-prices");
  report.attempts[1].usage.tokens.totalTokens = 101;
  assert.equal(evaluate(plan, "context", report)[0].verdict, "inconclusive");
});

test("retrieval is not a standalone efficiency win", () => {
  const { plan, report } = make();
  plan.studies[0].primary = "retrieval";
  assert.equal(evaluate(plan, "context", report)[0].verdict, "mechanism-only");
});

test("capability evidence compares task-driven directly with every control and accounts for all frozen contrasts and dollar tiers", () => {
  const { plan } = make();
  const ids = ["single", "single-budgeted", "single-best-of-n", "gvs5h-v2", "task-driven-raw"];
  const conditions = ids.map(id => ({ id }));
  const comparisons = ids.flatMap((baseline, i) => ids.slice(i + 1).map(condition => ({ baseline, condition })));
  const top = { ...plan.studies[0], id: "capability", primary: "capability", inferenceFamily: "capability-frontier", conditions, comparisons,
    budgets: plan.budgets };
  const low = { ...top, id: "capability-cost-1", budgets: { ...plan.budgets, maxCostUsd: 0.5 } };
  plan.studies = [top, low];
  const prices = { single: 0.1, "single-budgeted": 0.2, "single-best-of-n": 0.3, "gvs5h-v2": 0.4, "task-driven-raw": 0.3 };
  const report = { conditions, attempts: plan.tasks.flatMap(task => [1, 2, 3].flatMap(repetition => conditions.map(condition => ({
    taskId: task.id, conditionId: condition.id, repetition, grade: condition.id === "task-driven-raw" ? "pass" : "fail",
    ...(condition.id === "gvs5h-v2" ? { termination: "protocol_error" } : {}),
    usage: { totalCostUsd: prices[condition.id], calls: 2, billedCalls: 2, estimatedCalls: 0, dispatches: dispatches(), billedSubtotalUsd: prices[condition.id],
      estimatedSubtotalUsd: 0, tokens: { inputTokens: 45, outputTokens: 5, totalTokens: 50 } } })))) };
  const results = evaluate(plan, "capability", report);
  assert.equal(results.length, 10);
  assert.ok(results.every(r => r.familySize === 60 && r.inferenceFamily === "capability-frontier"));
  const versus = baseline => results.find(r => r.baseline === baseline && r.condition === "task-driven-raw");
  assert.equal(versus("single-budgeted").costQualityVerdict, "quality-gain-at-higher-spend");
  assert.equal(versus("single-best-of-n").costQualityVerdict, "quality-gain-without-extra-spend");
  assert.equal(versus("single-best-of-n").spend.equivalentWithinMarginEstablished, true);
  const gvs = versus("gvs5h-v2");
  assert.equal(gvs.verdict, "positive-at-declared-ceilings");
  assert.equal(gvs.costQualityVerdict, "quality-gain-without-extra-spend");
  assert.equal(gvs.point.successDifference, 1);
  assert.ok(Math.abs(gvs.observedSpend.condition.meanCostPerAttemptUsd - 0.3) < 1e-9);
  assert.equal(gvs.observedSpend.condition.tokens.inputTokens, 36 * 45);
  assert.equal(gvs.observedSpend.baseline.modelProtocolFailures, 36);
  const frontier = evaluateCapabilityFrontier(plan, { capability: report, "capability-cost-1": report });
  assert.deepEqual(frontier.map(f => f.declaredCeilings.maxCostUsd), [0.5, 2]);
  assert.equal(frontier[0].conditions.length, 5);
  assert.throws(() => evaluateCapabilityFrontier(plan, { capability: report }), /Missing predeclared/);
  report.attempts[0].usage.totalCostUsd = 0.6;
  const lowerContrast = evaluate(plan, "capability-cost-1", report).find(r => r.baseline === "single" && r.condition === "task-driven-raw");
  assert.equal(lowerContrast.budgetViolations, 1);
  assert.equal(lowerContrast.verdict, "inconclusive");
});

test("rejects repeated contrasts and malformed usage instead of counting an ambiguous call as free", () => {
  const { plan, report } = make();
  plan.studies[0].comparisons = [{ baseline: "full", condition: "treatment" }, { baseline: "treatment", condition: "full" }];
  assert.throws(() => evaluate(plan, "context", report), /duplicate frozen comparison/);
  plan.studies[0].comparisons.pop();
  report.attempts[0].usage.billedCalls--;
  const result = evaluate(plan, "context", report)[0];
  assert.equal(result.missingBudgetReceipts, 1);
  assert.equal(result.verdict, "inconclusive");
});

test("analysis rejects changed task, configuration and grading-index identities", () => {
  const { plan } = make();
  plan.graderId = "independent"; plan.gradingIndexSha256 = "index";
  plan.tasks.forEach(t => { t.sha256 = "task-hash"; });
  plan.studies[0].conditions.forEach(c => { c.mode = "pi-task-driven"; c.configSha256 = "config-hash"; });
  const manifest = { schemaVersion: 1, graderId: plan.graderId, repetitions: plan.repetitions,
    tasks: plan.tasks.map(({ id, sha256 }) => ({ id, taskSha256: sha256 })),
    conditions: structuredClone(plan.studies[0].conditions), runnerIdentity: JSON.stringify({ indexSha256: "index" }) };
  verifyFrozenManifest(plan, "context", manifest);
  manifest.conditions[1].configSha256 = "changed";
  assert.throws(() => verifyFrozenManifest(plan, "context", manifest), /config differs/);
});

test("analysis refuses confirmatory LCB without matching primary provenance and model identity", () => {
  const { plan, report } = make();
  plan.benchmarkKind = "lcb";
  assert.throws(() => evaluate(plan, "context", report), /primary cohort/);
  plan.phase = "screening";
  assert.equal(evaluate(plan, "context", report)[0].datasetEligibility, "historical-or-unverified-dates");
  plan.phase = "confirmatory";
  const cohort = { purpose: "primary", modelProvider: "openai", modelId: "gpt-6-luna", modelCutoff: "2026-05-18", datasetAsOf: "2026-11-27",
    minimumTasks: 12, minimumMediumOrHardFraction: 0.5, selectionRule: "Synthetic fixtures", sourceUrl: "https://example.invalid/fixture",
    judgeAuditSha256: "f".repeat(64), tasks: plan.tasks.map(({ id }) => ({ vendorId: id, releaseDate: "2026-06-01", difficulty: "hard", officialPrivateCases: 10, gradedPrivateCases: 10 })) };
  Object.assign(plan, { graderId: "independent", dataset: "fixture", datasetRevision: "pinned", cohort });
  plan.tasks.forEach(t => { t.sha256 = "task-hash"; });
  plan.studies[0].conditions.forEach(c => { c.mode = "task-driven-raw"; c.configSha256 = "config-hash"; });
  const index = { kind: "lcb", dataset: plan.dataset, datasetRevision: plan.datasetRevision, graderId: plan.graderId, cohort,
    tasks: plan.tasks.map(({ id }) => ({ id, vendorId: id })) };
  const bytes = Buffer.from(JSON.stringify(index));
  plan.gradingIndexSha256 = createHash("sha256").update(bytes).digest("hex");
  verifyFrozenIndex(plan, bytes);
  assert.equal(evaluate(plan, "context", report)[0].datasetEligibility, "reviewed-post-cutoff-provenance-not-proof-of-no-contamination");
  const changed = { ...plan, cohort: { ...cohort, selectionRule: "Changed" } };
  assert.throws(() => verifyFrozenIndex(changed, bytes), /cohort or dataset metadata/);
  const manifest = { schemaVersion: 1, graderId: plan.graderId, repetitions: plan.repetitions,
    tasks: plan.tasks.map(({ id, sha256 }) => ({ id, taskSha256: sha256 })), conditions: structuredClone(plan.studies[0].conditions),
    runnerIdentity: JSON.stringify({ indexSha256: plan.gradingIndexSha256, effectiveModels: [{ provider: "openai", model: "wrong" }] }) };
  assert.throws(() => verifyFrozenManifest(plan, "context", manifest), /model differs/);
  manifest.runnerIdentity = JSON.stringify({ indexSha256: plan.gradingIndexSha256, effectiveModels: [{ provider: "openai", model: "gpt-6-luna" }] });
  verifyFrozenManifest(plan, "context", manifest);
});

test("transport failures, unresolved requests and incomplete dispatch identities cannot establish research evidence", () => {
  const { plan, report } = make();
  const u = report.attempts[0].usage;
  u.dispatches.failed = u.dispatches.byRole.worker.failed = 1;
  let result = evaluate(plan, "context", report)[0];
  assert.equal(result.failedDispatches, 1);
  assert.equal(result.observedSpend.baseline.failedDispatches, 1);
  assert.equal(result.verdict, "inconclusive");
  u.dispatches = { started: 2, settled: 1, failed: 0, unresolved: 1, byRole: { worker: { started: 2, settled: 1, failed: 0 } } };
  result = evaluate(plan, "context", report)[0];
  assert.equal(result.unresolvedDispatches, 1);
  assert.equal(result.verdict, "inconclusive");
  delete u.dispatches;
  result = evaluate(plan, "context", report)[0];
  assert.equal(result.missingDispatchReceipts, 1);
  assert.equal(result.verdict, "inconclusive");
});
