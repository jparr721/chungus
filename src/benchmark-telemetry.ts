import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const liveTokenMetrics = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"] as const;
export type LiveTokenMetric = typeof liveTokenMetrics[number];

export interface LiveMetric {
  /** Subtotal from known receipts only. Zero is not a claim about missing receipts. */
  readonly known: number;
  /** Number of ended calls for which the metric was unknown. Excludes pending calls. */
  readonly unknown: number;
}

export interface LiveRunUsage {
  readonly source: "sqlite" | "jsonl";
  readonly callsStarted: number;
  /** Dispatches with an inference_end event; receipts themselves may still be unknown. */
  readonly callsSettled: number;
  /** Started calls without an end event; if runEnded, these are unresolved, not in flight. */
  readonly callsPending: number;
  readonly tokens: Readonly<Record<LiveTokenMetric, LiveMetric>>;
  readonly billedSubtotalUsd: number;
  readonly estimatedSubtotalUsd: number;
  readonly billedCalls: number;
  readonly estimatedCalls: number;
  readonly unknownCostReceipts: number;
  readonly decisionCallsStarted: number;
  readonly unknownRoleCalls: number;
  readonly role: string | null;
  readonly state: string | null;
  readonly runEnded: boolean;
  readonly elapsedMs: number | null;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function metric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function roleText(value: unknown): string | undefined {
  // Status is plain text, never interpret an event field as terminal markup.
  return typeof value === "string" && value.length > 0 ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 150) : undefined;
}

function stateText(value: unknown): string | undefined {
  return typeof value === "string" && ["running", "completed", "cancelled", "budget_exhausted", "infra_error", "unsupported"].includes(value) ? value : undefined;
}

function tokensFromReceipt(usage: Record<string, unknown> | undefined, key: LiveTokenMetric): number | null {
  const value = metric(usage?.[key]);
  if (value !== null || key !== "totalTokens") return value;
  const parts = [usage?.inputTokens, usage?.outputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens].map(metric);
  return parts.every(part => part !== null) ? parts.reduce<number>((total, part) => total + (part ?? 0), 0) : null;
}

/** Parse a single observed event snapshot without altering final usage accounting. */
export function liveUsageFromEvents(events: readonly unknown[], source: LiveRunUsage["source"], statusValue?: unknown): LiveRunUsage | null {
  if (!events.length) return null;
  const starts = new Map<string, string | undefined>();
  const ended = new Map<string, Record<string, unknown> | undefined>();
  let runEnded = false;
  let role: string | null = null;
  let state: string | null = null;
  let elapsedMs: number | null = null;
  for (const value of events) {
    const event = object(value);
    if (!event || typeof event.type !== "string") return null;
    const eventElapsed = metric(event.elapsedMs);
    if (eventElapsed !== null) elapsedMs = Math.max(elapsedMs ?? 0, eventElapsed);
    if (runEnded && ["run_start", "role", "inference_start", "inference_end", "run_end"].includes(event.type)) return null;
    if (event.type === "run_start") state = "running";
    if (event.type === "role") role = roleText(event.role) ?? role;
    if (event.type === "inference_start") {
      if (typeof event.id !== "string" || starts.has(event.id)) return null;
      const startRole = roleText(event.role);
      starts.set(event.id, startRole);
      role = startRole ?? role;
    }
    if (event.type === "inference_end") {
      if (typeof event.id !== "string" || !starts.has(event.id) || ended.has(event.id)) return null;
      ended.set(event.id, object(event.usage));
    }
    if (event.type === "run_end") {
      // A mismatch means the snapshot cannot account for the run. Do not fabricate totals.
      if (!Number.isSafeInteger(event.calls) || event.calls !== starts.size) return null;
      runEnded = true;
      state = stateText(event.state) ?? null;
    }
  }

  const tokens = Object.fromEntries(liveTokenMetrics.map(key => [key, { known: 0, unknown: 0 }])) as Record<LiveTokenMetric, { known: number; unknown: number }>;
  let billedSubtotalUsd = 0, estimatedSubtotalUsd = 0, billedCalls = 0, estimatedCalls = 0, unknownCostReceipts = 0;
  for (const usage of ended.values()) {
    const billed = metric(usage?.billedUsd), estimated = metric(usage?.estimatedUsd);
    if (billed !== null) { billedCalls++; billedSubtotalUsd += billed; }
    else if (estimated !== null) { estimatedCalls++; estimatedSubtotalUsd += estimated; }
    else unknownCostReceipts++;
    for (const key of liveTokenMetrics) {
      const value = tokensFromReceipt(usage, key);
      if (value === null) tokens[key].unknown++;
      else tokens[key].known += value;
    }
  }

  // status.json is an atomically replaced, advisory snapshot. Calls and usage
  // come exclusively from the observed event transactions, not from status.
  const status = object(statusValue);
  if (!runEnded) {
    state = stateText(status?.state) ?? state;
    role = roleText(status?.role) ?? role;
    const startedAt = typeof status?.startedAt === "string" ? Date.parse(status.startedAt) : NaN;
    if (Number.isFinite(startedAt)) elapsedMs = Math.max(elapsedMs ?? 0, Date.now() - startedAt);
  }
  const roles = [...starts.values()];
  return { source, callsStarted: starts.size, callsSettled: ended.size, callsPending: starts.size - ended.size,
    tokens, billedSubtotalUsd, estimatedSubtotalUsd, billedCalls, estimatedCalls, unknownCostReceipts,
    decisionCallsStarted: roles.filter(value => value?.startsWith("decision:")).length,
    unknownRoleCalls: roles.filter(value => value === undefined).length,
    role, state, runEnded, elapsedMs };
}

/** Read committed local events while a native run is active, then its exported JSONL.
 * Never opens a database writable, never waits for a lock, never executes candidate code.
 * An unavailable/invalid snapshot is null (not zero calls/cost/tokens).
 */
export async function readActiveBenchmarkUsage(directory: string): Promise<LiveRunUsage | null> {
  const status: unknown = await readFile(join(directory, "status.json"), "utf8")
    .then(data => JSON.parse(data) as unknown).catch(() => undefined);
  try {
    const events = (await readFile(join(directory, "events.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown);
    const snapshot = liveUsageFromEvents(events, "jsonl", status);
    if (snapshot) return snapshot;
  } catch { /* Active runs have not exported their final JSONL yet. */ }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(directory, "events.sqlite"), { readOnly: true });
    const rows = db.prepare("SELECT event FROM events ORDER BY seq").all();
    return liveUsageFromEvents(rows.map(({ event }) => JSON.parse(String(event)) as unknown), "sqlite", status);
  } catch { return null; }
  finally { try { db?.close(); } catch { /* The read-only observer must not interrupt a run. */ } }
}
