// Read-only analysis of native Chungus run reports. No model or grader calls.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requirePrimaryLcbCohort } from "./study.mjs";

function metrics({ a, b, n, ca, cb }) {
  return { successDifference: (b - a) / n, costSaving: ca > 0 ? 1 - cb / ca : null,
    costPerSuccessSaving: a && b && ca > 0 ? 1 - (cb / b) / (ca / a) : null };
}

function accumulate(total, row) {
  total.a += row.a; total.b += row.b; total.n += row.n; total.ca += row.ca; total.cb += row.cb;
  return total;
}

const empty = () => ({ a: 0, b: 0, n: 0, ca: 0, cb: 0 });

function intervals(rows, familySize) {
  if (rows.length < 2) return null;
  const tail = 0.05 / (2 * familySize);
  // Keep the Bonferroni-adjusted tails populated as the frozen family grows.
  const draws = Math.max(10000, Math.ceil(25 / tail));
  let seed = 0x8e1b37c9;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const samples = Array.from({ length: draws }, () => {
    const total = empty();
    for (let i = 0; i < rows.length; i++) accumulate(total, rows[Math.floor(random() * rows.length)]);
    return metrics(total);
  });
  return Object.fromEntries(Object.keys(samples[0]).map(key => {
    const numbers = samples.map(s => s[key]);
    if (numbers.some(x => x === null || !Number.isFinite(x))) return [key, null];
    numbers.sort((a, b) => a - b);
    return [key, [numbers[Math.floor(draws * tail)], numbers[Math.min(draws - 1, Math.ceil(draws * (1 - tail)) - 1)]]];
  }));
}

function frozenComparisons(group) {
  const ids = group.conditions.map(c => c.id);
  // Legacy plans explicitly used the first condition as control. Preserve that family;
  // adding newly desired contrasts to historical plans would be a post-hoc change.
  const comparisons = group.comparisons ?? ids.slice(1).map(condition => ({ baseline: ids[0], condition }));
  const seen = new Set();
  if (ids.length < 2 || new Set(ids).size !== ids.length || !Array.isArray(comparisons) || !comparisons.length)
    throw new Error("Invalid frozen comparisons");
  for (const { baseline, condition } of comparisons) {
    const key = JSON.stringify([baseline, condition].sort());
    if (!ids.includes(baseline) || !ids.includes(condition) || baseline === condition || seen.has(key))
      throw new Error("Invalid or duplicate frozen comparison");
    seen.add(key);
  }
  return comparisons;
}

const metricValue = x => typeof x === "number" && Number.isFinite(x) && x >= 0;
const totalMetric = (rows, get) => {
  const values = rows.map(get);
  return values.every(metricValue) ? values.reduce((sum, value) => sum + value, 0) : null;
};

// Dispatch telemetry must reconcile with the run's terminal call count. A
// transport-failed or unresolved request is deliberately not a model failure.
function validDispatches(usage) {
  const counts = usage?.dispatches;
  const integer = n => Number.isSafeInteger(n) && n >= 0;
  if (!counts || ![counts.started, counts.settled, counts.failed, counts.unresolved].every(integer) ||
      counts.started !== usage.calls || counts.started !== counts.settled + counts.unresolved ||
      counts.failed > counts.settled || !counts.byRole || typeof counts.byRole !== "object" || Array.isArray(counts.byRole)) return false;
  const sums = { started: 0, settled: 0, failed: 0 };
  for (const row of Object.values(counts.byRole)) {
    if (!row || ![row.started, row.settled, row.failed].every(integer) || row.failed > row.settled || row.settled > row.started) return false;
    for (const key of Object.keys(sums)) sums[key] += row[key];
  }
  return Object.keys(sums).every(key => sums[key] === counts[key]);
}

function actualSpend(attempts, budgets) {
  const totalCostUsd = totalMetric(attempts, a => a?.usage?.totalCostUsd);
  const calls = totalMetric(attempts, a => a?.usage?.calls);
  const successes = attempts.filter(a => a?.grade === "pass").length;
  const complete = attempts.every(a => a && ["pass", "fail"].includes(a.grade));
  const tokens = Object.fromEntries(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"]
    .map(key => [key, totalMetric(attempts, a => a?.usage?.tokens?.[key])]));
  return { successes, plannedAttempts: attempts.length,
    modelProtocolFailures: attempts.filter(a => a?.termination === "protocol_error").length,
    failedDispatches: totalMetric(attempts, a => a?.usage?.dispatches?.failed),
    unresolvedDispatches: totalMetric(attempts, a => a?.usage?.dispatches?.unresolved),
    executionMs: totalMetric(attempts, a => a?.executionMs), gradingMs: totalMetric(attempts, a => a?.gradingMs),
    elapsedMs: totalMetric(attempts, a => a?.elapsedMs),
    successRate: complete ? successes / attempts.length : null,
    totalCostUsd, meanCostPerAttemptUsd: totalCostUsd === null ? null : totalCostUsd / attempts.length,
    fractionOfNominalCostCeiling: totalCostUsd === null ? null : totalCostUsd / (budgets.maxCostUsd * attempts.length),
    billedSubtotalUsd: totalMetric(attempts, a => a?.usage?.billedSubtotalUsd),
    estimatedSubtotalUsd: totalMetric(attempts, a => a?.usage?.estimatedSubtotalUsd),
    billedCalls: totalMetric(attempts, a => a?.usage?.billedCalls),
    estimatedCalls: totalMetric(attempts, a => a?.usage?.estimatedCalls),
    costPerSuccessUsd: complete && successes && totalCostUsd !== null ? totalCostUsd / successes : null,
    calls, tokens };
}

export function evaluate(plan, studyId, report) {
  const group = plan.studies.find(x => x.id === studyId);
  if (!group) throw new Error("Unknown study");
  if (plan.benchmarkKind === "lcb" && plan.phase === "confirmatory") requirePrimaryLcbCohort(plan.cohort, plan.tasks.length);
  const ids = group.conditions.map(c => c.id), attempts = report.attempts;
  const comparisons = frozenComparisons(group);
  const family = group.inferenceFamily ?? group.id;
  // Three metrics per contrast. Capability's entire predeclared budget ladder is
  // one family, not separate uncorrected opportunities to claim a win.
  const familySize = plan.studies.filter(s => (s.inferenceFamily ?? s.id) === family)
    .reduce((n, s) => n + frozenComparisons(s).length * 3, 0);
  const budgets = group.budgets ?? plan.budgets;
  // The dollar ceiling is required; call and token ceilings are optional.
  const tokenCeiling = budgets.maxTokens !== undefined, callCeiling = budgets.maxCalls !== undefined;
  if (![budgets.maxCostUsd, ...(callCeiling ? [budgets.maxCalls] : []), ...(tokenCeiling ? [budgets.maxTokens] : [])].every(x => metricValue(x) && x > 0))
    throw new Error("Missing frozen positive budget ceilings");
  if (!Array.isArray(attempts) || !Array.isArray(report.conditions) || JSON.stringify(report.conditions.map(c => c.id)) !== JSON.stringify(ids))
    throw new Error("Report conditions differ from the frozen plan");
  const tasks = new Set(plan.tasks.map(t => t.id));
  if (!tasks.size || tasks.size !== plan.tasks.length || !Number.isSafeInteger(plan.repetitions) || plan.repetitions < 1)
    throw new Error("Invalid frozen task set or repetitions");
  const key = (task, rep, condition) => JSON.stringify([task, rep, condition]);
  const cells = new Map();
  for (const row of attempts) {
    if (!tasks.has(row.taskId) || !ids.includes(row.conditionId) || !Number.isInteger(row.repetition) || row.repetition < 1 || row.repetition > plan.repetitions ||
        !["pass", "fail", "ungraded"].includes(row.grade))
      throw new Error("Report contains an unexpected attempt");
    const k = key(row.taskId, row.repetition, row.conditionId);
    if (cells.has(k)) throw new Error("Duplicate attempt");
    cells.set(k, row);
  }
  const validCost = a => a && metricValue(a.usage?.totalCostUsd);
  const results = [];
  for (const { baseline, condition: id } of comparisons) {
    const rows = [], baselineAttempts = [], conditionAttempts = [];
    let incomplete = 0, missingCost = 0, estimated = 0, budgetViolations = 0, missingBudgetReceipts = 0, missingDispatchReceipts = 0, failedDispatches = 0, unresolvedDispatches = 0;
    for (const task of tasks) {
      const summary = { a: 0, b: 0, n: plan.repetitions, ca: 0, cb: 0 };
      for (let rep = 1; rep <= plan.repetitions; rep++) {
        const a = cells.get(key(task, rep, baseline)), b = cells.get(key(task, rep, id));
        baselineAttempts.push(a); conditionAttempts.push(b);
        if (![a, b].every(r => r && ["pass", "fail"].includes(r.grade))) incomplete++;
        summary.a += Number(a?.grade === "pass"); summary.b += Number(b?.grade === "pass");
        if (![a, b].every(validCost)) missingCost++;
        summary.ca += validCost(a) ? a.usage.totalCostUsd : 0;
        summary.cb += validCost(b) ? b.usage.totalCostUsd : 0;
        for (const attempt of [a, b]) {
          const u = attempt?.usage;
          if (!validDispatches(u)) missingDispatchReceipts++;
          else { failedDispatches += u.dispatches.failed; unresolvedDispatches += u.dispatches.unresolved; }
          if (u?.estimatedCalls > 0 || u?.billedCalls !== u?.calls) estimated++;
          if (!metricValue(u?.totalCostUsd) || (tokenCeiling && !metricValue(u?.tokens?.totalTokens)) || !Number.isSafeInteger(u?.calls) || u.calls < 0 ||
              !Number.isSafeInteger(u.billedCalls) || u.billedCalls < 0 || !Number.isSafeInteger(u.estimatedCalls) || u.estimatedCalls < 0 ||
              u.billedCalls + u.estimatedCalls !== u.calls) missingBudgetReceipts++;
          if (u && ((u.totalCostUsd ?? 0) > budgets.maxCostUsd + 1e-9 ||
              (tokenCeiling && (u.tokens?.totalTokens ?? 0) > budgets.maxTokens) || (callCeiling && (u.calls ?? 0) > budgets.maxCalls))) budgetViolations++;
        }
      }
      rows.push(summary);
    }
    const point = metrics(rows.reduce(accumulate, empty())), ci = intervals(rows, familySize);
    if (missingCost) { point.costSaving = point.costPerSuccessSaving = null; if (ci) ci.costSaving = ci.costPerSuccessSaving = null; }
    if (incomplete) { point.successDifference = point.costPerSuccessSaving = null; if (ci) ci.successDifference = ci.costPerSuccessSaving = null; }
    const t = group.thresholds;
    const costMargin = t.costEquivalenceMargin ?? 0.05;
    if (!Number.isFinite(costMargin) || costMargin < 0 || costMargin > 1) throw new Error("Invalid frozen cost equivalence margin");
    const observedSpend = { baseline: actualSpend(baselineAttempts, budgets), condition: actualSpend(conditionAttempts, budgets) };
    const validInference = !incomplete && !missingCost && !missingBudgetReceipts && !missingDispatchReceipts && !failedDispatches && !unresolvedDispatches && !budgetViolations && !!ci?.successDifference && !!ci.costSaving &&
      tasks.size >= t.minDistinctTasks && plan.repetitions >= t.minRepetitions;
    const spend = { equivalenceMargin: costMargin, equivalentWithinMarginEstablished: validInference && ci.costSaving[0] >= -costMargin && ci.costSaving[1] <= costMargin,
      noExtraSpendEstablished: validInference && ci.costSaving[0] >= 0,
      higherSpendEstablished: validInference && ci.costSaving[1] < 0,
      costSavingTargetEstablished: validInference && ci.costSaving[0] >= t.minCostSaving };
    let costQualityVerdict = "inconclusive";
    let verdict = "inconclusive", reason = "The uncertainty interval does not establish the predeclared target.";
    if (tasks.size < t.minDistinctTasks || plan.repetitions < t.minRepetitions) {
      reason = "The predeclared minimum task count or repetition count was not reached.";
    } else if (incomplete || missingCost || missingBudgetReceipts || missingDispatchReceipts || failedDispatches || unresolvedDispatches || budgetViolations || !ci?.successDifference || !ci.costSaving) {
      reason = "Incomplete grades or dispatch receipts, transport failures, unresolved calls, missing usage, overshot ceilings, or insufficient distinct tasks; do not assign a research verdict.";
    } else if (group.primary === "retrieval") {
      verdict = "mechanism-only";
      reason = "Retrieval is an enabling comparison. Judge net efficiency against full context in the context study.";
    } else if (group.primary === "capability") {
      if (ci.successDifference[0] >= t.minQualityGain) {
        verdict = "positive-at-declared-ceilings";
        costQualityVerdict = spend.noExtraSpendEstablished ? "quality-gain-without-extra-spend"
          : spend.higherSpendEstablished ? "quality-gain-at-higher-spend"
          : spend.equivalentWithinMarginEstablished ? "quality-gain-at-spend-equivalent-within-margin" : "quality-gain-spend-unresolved";
        reason = "Quality gain established under the same declared ceilings. The separate spend verdict concerns aggregate observed dollars; it is not an orchestration-at-matched-compute experiment.";
      } else if (ci.successDifference[1] < t.minQualityGain) {
        verdict = "negative-at-declared-ceilings";
        costQualityVerdict = "worthwhile-quality-gain-excluded";
        reason = "The interval excludes the predeclared worthwhile quality gain.";
      }
      if (ci.successDifference[0] < t.minQualityGain && ci.successDifference[0] >= -t.maxQualityLoss && spend.costSavingTargetEstablished)
        costQualityVerdict = "quality-preserved-at-lower-spend";
    } else if (ci.successDifference[0] >= -t.maxQualityLoss && ci.costSaving[0] >= t.minCostSaving) {
      verdict = estimated ? "positive-at-metered-prices" : "positive";
      reason = "Both quality noninferiority and the cost-saving threshold are supported; estimated prices require billing reconciliation.";
    } else if (ci.successDifference[1] < -t.maxQualityLoss || ci.costSaving[1] < t.minCostSaving) {
      verdict = estimated ? "negative-at-metered-prices" : "negative";
      reason = "The interval excludes at least one predeclared efficiency target.";
    }
    if (plan.phase !== "confirmatory" && /^(positive|negative)/.test(verdict)) verdict = `screening-${verdict}`;
    if (plan.phase !== "confirmatory" && costQualityVerdict !== "inconclusive") costQualityVerdict = `screening-${costQualityVerdict}`;
    results.push({ baseline, condition: id, phase: plan.phase, distinctTasks: tasks.size, plannedPairs: tasks.size * plan.repetitions,
      incompletePairs: incomplete, missingCostPairs: missingCost, budgetViolations, missingBudgetReceipts,
      missingDispatchReceipts, failedDispatches, unresolvedDispatches,
      declaredCeilings: budgets, observedSpend, spend,
      ...(plan.benchmarkKind === "lcb" ? { datasetEligibility: plan.cohort?.purpose === "primary"
        ? "reviewed-post-cutoff-provenance-not-proof-of-no-contamination" : "historical-or-unverified-dates" } : {}),
      ...(group.primary === "capability" ? { costQualityVerdict } : {}),
      costBasis: missingCost ? "unknown" : estimated ? "metered-catalog-estimates-or-mixed" : "provider-billed",
      inferenceFamily: family, familySize, point, simultaneous95TaskBootstrap: ci, thresholds: t, verdict, reason });
  }
  return results;
}

/** Compare each method within every predeclared dollar ceiling, without selecting
 * thresholds after observing grades or matching on outcome-dependent realized spend. */
export function evaluateCapabilityFrontier(plan, reports) {
  const tiers = plan.studies.filter(s => s.inferenceFamily === "capability-frontier").sort((a, b) => a.budgets.maxCostUsd - b.budgets.maxCostUsd);
  if (tiers.length < 2) throw new Error("No predeclared multi-budget capability frontier");
  return tiers.map(tier => {
    const report = reports[tier.id];
    if (!report) throw new Error(`Missing predeclared capability tier ${tier.id}`);
    const comparisons = evaluate(plan, tier.id, report);
    const arms = new Map();
    for (const c of comparisons) {
      arms.set(c.baseline, c.observedSpend.baseline);
      arms.set(c.condition, c.observedSpend.condition);
    }
    return { study: tier.id, declaredCeilings: tier.budgets,
      conditions: [...arms].map(([id, spend]) => ({ id, ...spend })), comparisons };
  });
}

export function verifyFrozenManifest(plan, id, manifest) {
  const study = plan.studies.find(s => s.id === id);
  if (!study || manifest.schemaVersion !== 1 || manifest.graderId !== plan.graderId || manifest.repetitions !== plan.repetitions ||
      manifest.tasks?.length !== plan.tasks.length || manifest.conditions?.length !== study.conditions.length)
    throw new Error("Frozen execution manifest differs from study plan");
  for (const [i, task] of plan.tasks.entries()) {
    const actual = manifest.tasks[i];
    if (actual.id !== task.id || actual.taskSha256 !== task.sha256 || actual.baseCommit !== task.baseCommit)
      throw new Error("Frozen execution task differs from study plan");
  }
  for (const [i, condition] of study.conditions.entries()) {
    const actual = manifest.conditions[i];
    if (actual.id !== condition.id || actual.mode !== condition.mode || actual.configSha256 !== condition.configSha256)
      throw new Error("Frozen execution config differs from study plan");
  }
  const identity = JSON.parse(manifest.runnerIdentity);
  if (identity.indexSha256 !== plan.gradingIndexSha256) throw new Error("Frozen grading index differs from study plan");
  if (plan.benchmarkKind === "lcb" && plan.cohort?.purpose === "primary") {
    requirePrimaryLcbCohort(plan.cohort, plan.tasks.length);
    const models = identity.effectiveModels ?? [identity];
    if (!Array.isArray(models) || !models.length || !models.every(m => m.provider === plan.cohort.modelProvider && m.model === plan.cohort.modelId))
      throw new Error("Executed model differs from the primary cohort's reviewed cutoff identity");
  }
}

/** Verify the original evaluator-private index, including the provenance metadata
 * copied into the plan. A modified plan cannot turn old tasks into a primary cohort. */
export function verifyFrozenIndex(plan, indexBytes) {
  if (createHash("sha256").update(indexBytes).digest("hex") !== plan.gradingIndexSha256) throw new Error("Frozen grading index differs from study plan");
  const index = JSON.parse(indexBytes.toString());
  if (index.graderId !== plan.graderId || index.dataset !== plan.dataset || index.datasetRevision !== plan.datasetRevision ||
      (plan.benchmarkKind !== undefined && plan.benchmarkKind !== index.kind) || JSON.stringify(plan.cohort ?? null) !== JSON.stringify(index.cohort ?? null))
    throw new Error("Frozen cohort or dataset metadata differs from study plan");
  if (index.kind === "lcb" && (plan.phase === "confirmatory" || index.cohort?.purpose === "primary"))
    requirePrimaryLcbCohort(index.cohort, index.tasks);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [plan, study, report] = process.argv.slice(2);
  if (!plan || !study || !report) throw new Error("Usage: node evidence.mjs STUDY_PLAN.json STUDY_ID REPORT.json | STUDY_PLAN.json capability-frontier RESULTS_ROOT");
  const frozenPlan = JSON.parse(readFileSync(plan, "utf8"));
  verifyFrozenIndex(frozenPlan, readFileSync(join(dirname(resolve(plan)), "grader-index.json")));
  function readReport(studyId, reportPath) {
    verifyFrozenManifest(frozenPlan, studyId, JSON.parse(readFileSync(join(dirname(resolve(reportPath)), "manifest.json"), "utf8")));
    return JSON.parse(readFileSync(reportPath, "utf8"));
  }
  const output = study === "capability-frontier" ? evaluateCapabilityFrontier(frozenPlan, Object.fromEntries(frozenPlan.studies
    .filter(s => s.inferenceFamily === "capability-frontier").map(s => [s.id, readReport(s.id, join(report, s.id, "report.json"))])))
    : evaluate(frozenPlan, study, readReport(study, report));
  console.log(JSON.stringify(output, null, 2));
}
