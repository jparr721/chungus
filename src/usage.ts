import { baseRole } from "./config.ts";

/** Shared receipt accounting for the run budget, live view and final report.
 * A missing measurement is unknown, never zero. Reasoning is part of the
 * provider's output/total accounting, not an extra token charge. */
export const tokenMetrics = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"] as const;
export type TokenMetric = typeof tokenMetrics[number];

export interface DispatchObservations {
  readonly started: number;
  readonly settled: number;
  readonly failed: number;
  readonly unresolved: number;
  readonly byRole: Readonly<Record<string, { started: number; settled: number; failed: number }>>;
}

export interface UsageMetric {
  readonly known: number;
  /** Settled receipts lacking this measurement; excludes pending calls. */
  readonly unknown: number;
}

/** USD per million tokens, the unit of Pi's model catalog. */
export interface PriceRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Where a receipt's cost comes from: the provider's own bill, a price given in settings, or Pi's model
 * catalog. A model whose catalog lists no price (zero or missing) and has no price in settings is never
 * treated as free: its tokens are recorded and its cost is unknown. */
export const priceSources = ["provider", "settings", "catalog", "catalog lists no price"] as const;
export type PriceSource = typeof priceSources[number];

/** Each token category at its rate. Unknown (null) if any category was not measured: a price is applied
 * to measured tokens only, never to a guess. */
export function priceTokens(tokens: Readonly<Record<"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens", number | null>>,
  rates: PriceRates): number | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = tokens;
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null) return null;
  return (inputTokens * rates.input + outputTokens * rates.output + cacheReadTokens * rates.cacheRead +
    cacheWriteTokens * rates.cacheWrite) / 1e6;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function measurement(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function normalizeUsage(value: unknown) {
  const usage = asRecord(value);
  const tokens = Object.fromEntries(tokenMetrics.map(key => [key, measurement(usage?.[key])])) as Record<TokenMetric, number | null>;
  const parts = [tokens.inputTokens, tokens.outputTokens, tokens.cacheReadTokens, tokens.cacheWriteTokens];
  if (tokens.totalTokens === null && parts.every(part => part !== null))
    tokens.totalTokens = parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
  const priceSource = priceSources.find(source => source === usage?.priceSource) ?? null;
  return { tokens, billedUsd: measurement(usage?.billedUsd), estimatedUsd: measurement(usage?.estimatedUsd), priceSource };
}

function observedText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Interpret one event snapshot. Distinguish a valid terminal marker from a
 * partial history and keep known receipts even when a run did not settle.
 * Malformed dispatch identities are not usable accounting evidence. */
export function accountInferenceEvents(events: readonly unknown[]) {
  if (!events.length) return null;
  const starts = new Map<string, string | null>();
  const receipts = new Map<string, ReturnType<typeof normalizeUsage>>();
  const failed = new Set<string>();
  let runEnded = false, runEndValid = false;
  let role: string | null = null, state: string | null = null;
  let elapsedMs: number | null = null;
  for (const value of events) {
    const event = asRecord(value);
    if (!event || typeof event.type !== "string") return null;
    const elapsed = measurement(event.elapsedMs);
    if (elapsed !== null) elapsedMs = Math.max(elapsedMs ?? 0, elapsed);
    if (runEnded && ["run_start", "role", "inference_start", "inference_end", "run_end"].includes(event.type)) return null;
    switch (event.type) {
      case "run_start": state = "running"; break;
      case "role": role = observedText(event.role) ?? role; break;
      case "inference_start": {
        if (typeof event.id !== "string" || starts.has(event.id)) return null;
        const startRole = observedText(event.role);
        starts.set(event.id, startRole);
        role = startRole ?? role;
        break;
      }
      case "inference_end": {
        if (typeof event.id !== "string" || !starts.has(event.id) || receipts.has(event.id)) return null;
        receipts.set(event.id, normalizeUsage(event.usage));
        if (event.transportFailure === true || event.error != null || event.finishReason === "error" || event.finishReason === "aborted") failed.add(event.id);
        break;
      }
      case "run_end":
        runEnded = true;
        runEndValid = Number.isSafeInteger(event.calls) && event.calls === starts.size;
        state = observedText(event.state);
        break;
    }
  }

  const tokens = Object.fromEntries(tokenMetrics.map(key => [key, { known: 0, unknown: 0 }])) as Record<TokenMetric, { known: number; unknown: number }>;
  let billedSubtotalUsd = 0, estimatedSubtotalUsd = 0, billedCalls = 0, estimatedCalls = 0, unknownCostReceipts = 0;
  let decisionCallsStarted = 0, unknownRoleCalls = 0, decisionCostUsd: number | null = 0;
  // Settled receipts by where their cost comes from; "unrecorded" receipts predate price sources or have no usage.
  const priceSourceCounts = Object.fromEntries([...priceSources, "unrecorded"].map(source => [source, 0])) as
    Record<PriceSource | "unrecorded", number>;
  const byRole = new Map<string, { started: number; settled: number; failed: number }>();
  for (const [id, startRole] of starts) {
    const receipt = receipts.get(id);
    const roleName = baseRole(startRole ?? "") || "unknown";
    const counts = byRole.get(roleName) ?? { started: 0, settled: 0, failed: 0 };
    counts.started++;
    if (receipt) counts.settled++;
    if (failed.has(id)) counts.failed++;
    byRole.set(roleName, counts);
    if (startRole === null) unknownRoleCalls++;
    if (startRole?.startsWith("decision:")) {
      decisionCallsStarted++;
      const cost = receipt?.billedUsd ?? receipt?.estimatedUsd ?? null;
      decisionCostUsd = cost === null || decisionCostUsd === null ? null : decisionCostUsd + cost;
    }
    if (!receipt) continue;
    priceSourceCounts[receipt.priceSource ?? "unrecorded"]++;
    if (receipt.billedUsd !== null) { billedCalls++; billedSubtotalUsd += receipt.billedUsd; }
    else if (receipt.estimatedUsd !== null) { estimatedCalls++; estimatedSubtotalUsd += receipt.estimatedUsd; }
    else unknownCostReceipts++;
    for (const key of tokenMetrics) {
      const value = receipt.tokens[key];
      if (value === null) tokens[key].unknown++;
      else tokens[key].known += value;
    }
  }
  const dispatches: DispatchObservations = { started: starts.size, settled: receipts.size, failed: failed.size,
    unresolved: starts.size - receipts.size, byRole: Object.fromEntries(byRole) };
  return { dispatches, callsStarted: starts.size, callsSettled: receipts.size, callsPending: starts.size - receipts.size,
    tokens, billedSubtotalUsd, estimatedSubtotalUsd, billedCalls, estimatedCalls, unknownCostReceipts,
    priceSources: priceSourceCounts, decisionCallsStarted, unknownRoleCalls, decisionCostUsd, role, state, runEnded, runEndValid, elapsedMs };
}
