import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import type { LiveRunUsage } from "../src/benchmark-telemetry.ts";
import { clearBenchmarkView, renderBenchmarkFinal, renderBenchmarkView, showBenchmarkView } from "../extensions/benchmark-view.ts";

type Attempt = BenchmarkProgress["report"]["attempts"][number];
type Condition = BenchmarkProgress["report"]["conditions"][number];

const known: Attempt["usage"] = {
  calls: 2, billedSubtotalUsd: 0.1, estimatedSubtotalUsd: 0.03, billedCalls: 1, estimatedCalls: 1,
  unknownCostCalls: 0, totalCostUsd: 0.13, decisionCalls: 0, decisionCostUsd: 0,
  tokens: { inputTokens: 100, outputTokens: 200, reasoningTokens: 50, cacheReadTokens: 12, cacheWriteTokens: 4, totalTokens: 316 },
};
const unknown: Attempt["usage"] = {
  calls: null, billedSubtotalUsd: 0, estimatedSubtotalUsd: 0, billedCalls: 0, estimatedCalls: 0,
  unknownCostCalls: null, totalCostUsd: null, decisionCalls: null, decisionCostUsd: null,
  tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null },
};

function attempt(id: string, state: Attempt["state"], usage: Attempt["usage"], grade: Attempt["grade"]): Attempt {
  return { id, state, usage, grade, taskId: "case-1", conditionId: "single", repetition: 1, elapsedMs: 500 };
}

const condition: Condition = {
  id: "single", planned: 2, attempted: 2, graded: 1, successes: 1, failures: 0, ungraded: 1, interrupted: 0,
  modelProtocolFailures: 0, billedCalls: 1, estimatedCalls: 1, unknownCostCalls: null,
  successRateAmongGraded: 1, successRateLowerBound: 0.5, totalCostUsd: null, billedSubtotalUsd: 0.1,
  estimatedSubtotalUsd: 0.03, costPerSuccessUsd: null, calls: null, decisionCalls: null, decisionCostUsd: null,
  tokens: unknown.tokens, elapsedMs: null, executionMs: null, gradingMs: null,
  dispatches: { started: 2, settled: 2, failed: 0, unresolved: 0, unknownAttempts: 1, byRole: { worker: { started: 2, settled: 2, failed: 0 } } },
};

const live: LiveRunUsage = {
  source: "sqlite", callsStarted: 4, callsSettled: 3, callsPending: 1,
  dispatches: { started: 4, settled: 3, failed: 1, unresolved: 1, byRole: { worker: { started: 4, settled: 3, failed: 1 } } },
  billedSubtotalUsd: 0.02, estimatedSubtotalUsd: 0.003, billedCalls: 1, estimatedCalls: 1, unknownCostReceipts: 1,
  decisionCallsStarted: 0, unknownRoleCalls: 0, role: "worker:2", state: "running", runEnded: false, elapsedMs: 12345,
  tokens: {
    inputTokens: { known: 80, unknown: 0 }, outputTokens: { known: 50, unknown: 1 },
    reasoningTokens: { known: 10, unknown: 1 }, cacheReadTokens: { known: 0, unknown: 1 },
    cacheWriteTokens: { known: 0, unknown: 0 }, totalTokens: { known: 130, unknown: 1 },
  },
};

function sampleProgress(): BenchmarkProgress {
  return {
    phase: "run", planned: 6, settled: 2, completed: 2, graded: 1, elapsedMs: 61_234, output: "/tmp/research/run",
    active: { id: "active", conditionId: "single-budgeted", taskId: "case-2", repetition: 1, state: "executing", runDirectory: "/tmp/research/run/live" },
    report: {
      attempts: [attempt("complete", "completed", known, "pass"), attempt("error", "executor_error", unknown, "ungraded")],
      conditions: [condition, { ...condition, id: "single-budgeted", attempted: 0, graded: 0, successes: 0, ungraded: 0, dispatches: { started: 0, settled: 0, failed: 0, unresolved: 0, unknownAttempts: 0, byRole: {} } }],
      comparisons: [],
    },
  };
}

test("benchmark widget aggregates known active + completed receipts and labels unknowns", () => {
  const view = renderBenchmarkView(sampleProgress(), live);
  const text = view.lines.join("\n");
  assert.equal(view.status, "Chungus 2/6 · Executing");
  assert.match(text, /01:01/);
  assert.match(text, /single-budgeted \/ case-2 · repeat 1 · worker:2/);
  assert.match(text, /single: 1 pass \/ 0 fail \/ 1 ungraded · 2\/2 attempted · 100.0% of graded/);
  assert.match(text, /1 failed request/);
  assert.match(text, /roles worker 4/);
  assert.match(text, /Calls observed: 6 · 1 in flight · 1 attempts with unknown calls/);
  assert.match(text, /in 180\+\? · out 250\+\? · reasoning 60\+\?/);
  assert.match(text, /Cache: read 12\+\? · write 4\+\? · total 446\+\?/);
  assert.match(text, /billed \$0.1200 \(2\) · est \$0.0330 \(2\)/);
  assert.match(text, /Cost incomplete: 1 missing receipts · 1 unknown attempts/);
  assert.match(text, /In-flight calls have no settled token\/cost receipt yet/);
});

test("not-started slots do not create false unknowns and a settled run cannot be counted twice", () => {
  const previous = sampleProgress();
  const progress: BenchmarkProgress = {
    ...previous, report: { ...previous.report, attempts: [attempt("active", "completed", known, "pass"), attempt("pending", "not_started", unknown, "ungraded")] },
  };
  const text = renderBenchmarkView(progress, live).lines.join("\n");
  assert.match(text, /Calls observed: 2 · 0 in flight/);
  assert.match(text, /in 100 · out 200 · reasoning 50/);
  assert.doesNotMatch(text, /\+\?/);
  assert.doesNotMatch(text, /Cost incomplete/);
});

test("unavailable active telemetry is not silently reported as zero usage", () => {
  const text = renderBenchmarkView(sampleProgress(), null).lines.join("\n");
  assert.match(text, /Active-run telemetry unavailable/);
});

test("dispatches without an end event after run termination are unresolved, not in flight", () => {
  const text = renderBenchmarkView(sampleProgress(), { ...live, runEnded: true }).lines.join("\n");
  assert.match(text, /Calls observed: 6 · 0 in flight/);
  assert.match(text, /1 ended-run dispatches lack an end event/);
  assert.doesNotMatch(text, /In-flight calls have no settled token\/cost receipt yet/);
});

test("final summary includes results, comparative delta, cost/pass and artifact path", () => {
  const previous = sampleProgress();
  const { active: _active, ...base } = previous;
  const progress: BenchmarkProgress = {
    ...base, phase: "finished", settled: 6, completed: 6, graded: 5,
    report: { ...base.report,
      conditions: [{ ...condition, totalCostUsd: 0.13, costPerSuccessUsd: 0.13 }],
      comparisons: [{ baseline: "single", condition: "gvs5h-v2", paired: 2, missing: 1, wins: 1, losses: 0, ties: 1, successRateDifference: 0.5 }],
    },
  };
  const text = renderBenchmarkFinal(progress);
  assert.match(text, /Finished/);
  assert.match(text, /single observed total cost: \$0.1300 · cost\/pass: \$0.1300/);
  assert.match(text, /gvs5h-v2 vs single: 50.0 pp · W\/L\/T 1\/0\/1 · missing 1/);
  assert.match(text, /Report: \/tmp\/research\/run\/report.json/);
});

test("partial benchmark is clearly marked stopped and model protocol failures remain graded failures", () => {
  const previous = sampleProgress();
  const progress: BenchmarkProgress = { ...previous, phase: "finished", report: { ...previous.report,
    stoppedAfterInfrastructureError: "error", conditions: [{ ...condition, failures: 1, modelProtocolFailures: 1 }] } };
  const view = renderBenchmarkView(progress);
  assert.match(view.status, /Stopped on infrastructure error/);
  assert.match(view.lines.join("\n"), /no new attempts dispatched/);
  assert.match(view.lines.join("\n"), /1 protocol failures/);
});

test("Pi footer and widget helpers set and clear their own stable slot", () => {
  const seen: unknown[] = [];
  const ui: Pick<ExtensionUIContext, "setStatus" | "setWidget"> = {
    setStatus: (key, text) => { seen.push([key, text]); },
    setWidget: (key, content) => { seen.push([key, content]); },
  };
  showBenchmarkView(ui, sampleProgress(), live);
  clearBenchmarkView(ui);
  assert.deepEqual(seen[0], ["chungus-benchmark", "Chungus 2/6 · Executing"]);
  assert.equal(Array.isArray((seen[1] as unknown[])[1]), true);
  assert.deepEqual(seen.slice(2), [["chungus-benchmark", undefined], ["chungus-benchmark", undefined]]);
});
