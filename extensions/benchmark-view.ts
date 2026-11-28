import { join } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import type { LiveRunUsage } from "../src/benchmark-telemetry.ts";
import { tokenMetrics } from "../src/usage.ts";
import type { TokenMetric } from "../src/usage.ts";

// A pure view over native runner receipts. No model, grader, benchmark, or IO
// operations belong here: progress rendering must never cause another dispatch.
const widgetKey = "chungus-benchmark";
type TokenSubtotal = { known: number; missingAttempts: number; missingReceipts: number };
type ObservedUsage = {
  calls: number;
  pendingCalls: number;
  unresolvedCalls: number;
  unknownCallAttempts: number;
  decisionCalls: number;
  unknownDecisionAttempts: number;
  unknownRoleCalls: number;
  unknownActiveRun: boolean;
  billed: number;
  estimated: number;
  billedCalls: number;
  estimatedCalls: number;
  missingCostReceipts: number;
  missingCostAttempts: number;
  tokens: Record<TokenMetric, TokenSubtotal>;
};

function label(value: string): string {
  // Never let persisted task/role names introduce new lines or escape sequences.
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

function quantity(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

function usd(value: number): string {
  if (value > 0 && value < 0.000001) return "<$0.000001";
  return `$${value.toFixed(value > 0 && value < 0.01 ? 6 : 4)}`;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60).toString().padStart(2, "0");
  const remainder = (seconds % 60).toString().padStart(2, "0");
  return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
}

function observedUsage(progress: BenchmarkProgress, live?: LiveRunUsage | null): ObservedUsage {
  const tokens = Object.fromEntries(tokenMetrics.map(metric => [metric, { known: 0, missingAttempts: 0, missingReceipts: 0 }])) as Record<TokenMetric, TokenSubtotal>;
  const result: ObservedUsage = {
    calls: 0, pendingCalls: 0, unresolvedCalls: 0, unknownCallAttempts: 0,
    decisionCalls: 0, unknownDecisionAttempts: 0, unknownRoleCalls: 0, unknownActiveRun: false,
    billed: 0, estimated: 0, billedCalls: 0, estimatedCalls: 0,
    missingCostReceipts: 0, missingCostAttempts: 0, tokens,
  };
  let activeAlreadySettled = false;
  for (const attempt of progress.report.attempts) {
    if (attempt.id === progress.active?.id) activeAlreadySettled = true;
    if (attempt.state === "not_started") continue;
    const usage = attempt.usage;
    if (usage.calls === null) {
      result.unknownCallAttempts++;
      result.calls += usage.dispatches?.started ?? 0;
    } else result.calls += usage.calls;
    if (usage.decisionCalls === null) result.unknownDecisionAttempts++;
    else result.decisionCalls += usage.decisionCalls;
    result.billed += usage.billedSubtotalUsd;
    result.estimated += usage.estimatedSubtotalUsd;
    result.billedCalls += usage.billedCalls;
    result.estimatedCalls += usage.estimatedCalls;
    if (usage.unknownCostCalls === null) result.missingCostAttempts++;
    else result.missingCostReceipts += usage.unknownCostCalls;
    for (const metric of tokenMetrics) {
      const value = usage.tokens[metric];
      if (value === null) {
        tokens[metric].missingAttempts++;
        tokens[metric].known += usage.observedTokens?.[metric] ?? 0;
      } else tokens[metric].known += value;
    }
  }
  // The monitor is polled asynchronously; never double-count a run after its
  // attempt has appeared in the persisted partial/final report.
  if (progress.active?.runDirectory && !activeAlreadySettled) {
    if (!live) result.unknownActiveRun = true;
    else {
      result.calls += live.callsStarted;
      if (live.runEnded) result.unresolvedCalls += live.callsPending;
      else result.pendingCalls += live.callsPending;
      result.decisionCalls += live.decisionCallsStarted;
      result.unknownRoleCalls += live.unknownRoleCalls;
      result.billed += live.billedSubtotalUsd;
      result.estimated += live.estimatedSubtotalUsd;
      result.billedCalls += live.billedCalls;
      result.estimatedCalls += live.estimatedCalls;
      result.missingCostReceipts += live.unknownCostReceipts;
      for (const metric of tokenMetrics) {
        tokens[metric].known += live.tokens[metric].known;
        tokens[metric].missingReceipts += live.tokens[metric].unknown;
      }
    }
  }
  return result;
}

function token(value: TokenSubtotal): string {
  const partial = value.missingAttempts !== 0 || value.missingReceipts !== 0;
  return `${quantity(value.known)}${partial ? "+?" : ""}`;
}

function gradeLine(condition: BenchmarkProgress["report"]["conditions"][number]): string {
  const accuracy = condition.graded ? `${(condition.successes / condition.graded * 100).toFixed(1)}% of graded` : "not graded yet";
  const protocol = condition.modelProtocolFailures ? ` · ${condition.modelProtocolFailures} protocol failures` : "";
  return `  ${label(condition.id)}: ${condition.successes} pass / ${condition.failures} fail / ${condition.ungraded} ungraded · ${condition.attempted}/${condition.planned} attempted · ${accuracy}${protocol}`;
}

/** Condition-level observed receipts (partial attempts remain marked incomplete). */
function conditionUsage(progress: BenchmarkProgress, condition: BenchmarkProgress["report"]["conditions"][number], live?: LiveRunUsage | null) {
  const active = progress.active?.conditionId === condition.id && !progress.report.attempts.some(a => a.id === progress.active?.id)
    ? progress.active : undefined;
  const scoped = { ...progress, active, report: { ...progress.report,
    attempts: progress.report.attempts.filter(a => a.conditionId === condition.id) } };
  const usage = observedUsage(scoped, active ? live : null);
  const activeAlreadySettled = scoped.report.attempts.some(a => a.id === active?.id);
  const extra = active?.runDirectory && !activeAlreadySettled ? live?.dispatches : undefined;
  const observed = condition.dispatches;
  const failed = (observed?.failed ?? 0) + (extra?.failed ?? 0);
  const roles = new Map<string, number>();
  for (const counts of [observed?.byRole, extra?.byRole]) for (const [role, row] of Object.entries(counts ?? {}))
    roles.set(role, (roles.get(role) ?? 0) + row.started);
  const observedCalls = usage.calls;
  const incomplete = usage.unknownActiveRun || usage.missingCostAttempts || usage.missingCostReceipts || usage.pendingCalls || usage.unresolvedCalls;
  return `    calls ${quantity(observedCalls)}${usage.unknownCallAttempts ? "+?" : ""} · cost ${usd(usage.billed + usage.estimated)}${incomplete ? "+?" : ""} · total tokens ${token(usage.tokens.totalTokens)}` +
    (failed ? ` · ${failed} failed request${failed === 1 ? "" : "s"}` : "") +
    (roles.size ? ` · roles ${[...roles].map(([role, count]) => `${label(role)} ${count}`).join(", ")}` : "");
}

function phaseLabel(phase: BenchmarkProgress["phase"]): string {
  switch (phase) {
    case "prepared": return "Prepared";
    case "attempt": return "Starting attempt";
    case "run": return "Executing";
    case "grading": return "Grading";
    case "settled": return "Attempt settled";
    case "finished": return "Finished";
  }
}

export function renderBenchmarkView(progress: BenchmarkProgress, live?: LiveRunUsage | null): { status: string; lines: string[] } {
  const usage = observedUsage(progress, live);
  const stopped = progress.report.stoppedAfterInfrastructureError;
  const phase = stopped ? "Stopped on infrastructure error" : phaseLabel(progress.phase);
  const title = `Chungus benchmark · ${phase} · ${duration(progress.elapsedMs)}`;
  const counts = `${progress.completed}/${progress.planned} completed · ${progress.graded} graded · ${progress.settled} accounted for`;
  const lines = [title, counts];
  if (stopped) {
    const failed = progress.report.attempts.find(a => a.id === stopped);
    if (failed) lines.push(`  Stopped at ${label(failed.conditionId)} / ${label(failed.taskId)} · ${label(failed.errorStage ?? failed.state)} · no new attempts dispatched`);
    else lines.push("  No new attempts dispatched. Inspect the partial report.");
  }
  if (progress.active) {
    const active = progress.active;
    const role = active.state === "grading" ? "independent grader" : live?.role ? label(live.role) : "awaiting runner";
    lines.push(`  ${label(active.conditionId)} / ${label(active.taskId)} · repeat ${active.repetition} · ${role}`);
  }
  for (const condition of progress.report.conditions) {
    lines.push(gradeLine(condition), conditionUsage(progress, condition, live));
  }
  const callCaveat = usage.unknownCallAttempts ? ` · ${usage.unknownCallAttempts} attempts with unknown calls` : "";
  lines.push(`Calls observed: ${quantity(usage.calls)} · ${quantity(usage.pendingCalls)} in flight${callCaveat}`);
  if (usage.decisionCalls || usage.unknownDecisionAttempts || usage.unknownRoleCalls) {
    const caveat = usage.unknownDecisionAttempts || usage.unknownRoleCalls ? ` · unknown roles in ${usage.unknownDecisionAttempts} attempts and ${usage.unknownRoleCalls} live calls` : "";
    lines.push(`Decision calls observed: ${quantity(usage.decisionCalls)}${caveat}`);
  }
  lines.push(`Tokens observed: in ${token(usage.tokens.inputTokens)} · out ${token(usage.tokens.outputTokens)} · reasoning ${token(usage.tokens.reasoningTokens)}`);
  lines.push(`Cache: read ${token(usage.tokens.cacheReadTokens)} · write ${token(usage.tokens.cacheWriteTokens)} · total ${token(usage.tokens.totalTokens)}`);
  lines.push(`Cost receipts: billed ${usd(usage.billed)} (${usage.billedCalls}) · est ${usd(usage.estimated)} (${usage.estimatedCalls})`);
  if (usage.missingCostReceipts || usage.missingCostAttempts) {
    lines.push(`Cost incomplete: ${usage.missingCostReceipts} missing receipts · ${usage.missingCostAttempts} unknown attempts`);
  }
  if (tokenMetrics.some(metric => usage.tokens[metric].missingAttempts || usage.tokens[metric].missingReceipts)) {
    lines.push("+? = unknown token totals; shown counts are lower bounds.");
  }
  if (usage.unknownActiveRun) lines.push("Active-run telemetry unavailable; counts omit its receipts.");
  else if (usage.pendingCalls) lines.push("In-flight calls have no settled token/cost receipt yet.");
  if (usage.unresolvedCalls) lines.push(`${usage.unresolvedCalls} ended-run dispatches lack an end event; unresolved usage is not counted.`);
  return { status: `Chungus ${progress.completed}/${progress.planned} · ${phase}`, lines };
}

export function renderBenchmarkFinal(progress: BenchmarkProgress): string {
  const view = renderBenchmarkView(progress);
  const lines = [...view.lines];
  for (const condition of progress.report.conditions) {
    const cost = condition.totalCostUsd === null ? "unknown" : usd(condition.totalCostUsd);
    const perPass = condition.costPerSuccessUsd === null ? "unknown" : usd(condition.costPerSuccessUsd);
    lines.push(`${label(condition.id)} observed total cost: ${cost} · cost/pass: ${perPass}`);
    const shown = (n: number | null | undefined) => n == null ? "unknown" : quantity(n);
    lines.push(`  calls ${shown(condition.calls)} · tokens in ${shown(condition.tokens.inputTokens)} / out ${shown(condition.tokens.outputTokens)} / reasoning ${shown(condition.tokens.reasoningTokens)} · elapsed ${condition.elapsedMs === null ? "unknown" : duration(condition.elapsedMs)}`);
    lines.push(`  execution ${condition.executionMs == null ? "unknown" : duration(condition.executionMs)} · grading ${condition.gradingMs == null ? "unknown" : duration(condition.gradingMs)}`);
  }
  for (const comparison of progress.report.comparisons) {
    const delta = comparison.successRateDifference === null ? "unavailable" : `${(comparison.successRateDifference * 100).toFixed(1)} pp`;
    lines.push(`${label(comparison.condition)} vs ${label(comparison.baseline)}: ${delta} · W/L/T ${comparison.wins}/${comparison.losses}/${comparison.ties} · missing ${comparison.missing}`);
  }
  lines.push(`Report: ${label(join(progress.output, "report.json"))}`);
  return lines.join("\n");
}

type BenchmarkUI = Pick<ExtensionUIContext, "setStatus" | "setWidget">;

export function showBenchmarkView(ui: BenchmarkUI, progress: BenchmarkProgress, live?: LiveRunUsage | null): void {
  const view = renderBenchmarkView(progress, live);
  ui.setStatus(widgetKey, view.status);
  ui.setWidget(widgetKey, view.lines, { placement: "aboveEditor" });
}

export function clearBenchmarkView(ui: BenchmarkUI): void {
  ui.setStatus(widgetKey, undefined);
  ui.setWidget(widgetKey, undefined);
}
