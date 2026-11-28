import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accountInferenceEvents, asRecord, tokenMetrics } from "./usage.ts";
import type { DispatchObservations, TokenMetric, UsageMetric } from "./usage.ts";

export const liveTokenMetrics = tokenMetrics;
export type LiveTokenMetric = TokenMetric;
export type LiveMetric = UsageMetric;

export interface LiveRunUsage {
  readonly source: "sqlite" | "jsonl";
  readonly dispatches?: DispatchObservations;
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

function roleText(value: unknown): string | undefined {
  // Status is plain text, never interpret an event field as terminal markup.
  return typeof value === "string" && value.length > 0 ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 150) : undefined;
}

function stateText(value: unknown): string | undefined {
  return typeof value === "string" && ["running", "completed", "cancelled", "budget_exhausted", "infra_error", "unsupported"].includes(value) ? value : undefined;
}

/** Render a shared accounting snapshot with advisory status metadata. */
export function liveUsageFromEvents(events: readonly unknown[], source: LiveRunUsage["source"], statusValue?: unknown): LiveRunUsage | null {
  const usage = accountInferenceEvents(events);
  if (!usage || (usage.runEnded && !usage.runEndValid)) return null;
  const { runEndValid: _valid, decisionCostUsd: _decisionCost, role: observedRole, state: observedState,
    elapsedMs: observedElapsed, ...totals } = usage;
  let role = roleText(observedRole) ?? null;
  let state = stateText(observedState) ?? null;
  let elapsedMs = observedElapsed;

  // This status is advisory. Dispatches and receipts come only from the events.
  const status = asRecord(statusValue);
  if (!totals.runEnded) {
    state = stateText(status?.state) ?? state;
    role = roleText(status?.role) ?? role;
    const startedAt = typeof status?.startedAt === "string" ? Date.parse(status.startedAt) : NaN;
    if (Number.isFinite(startedAt)) elapsedMs = Math.max(elapsedMs ?? 0, Date.now() - startedAt);
  }
  return { source, ...totals, role, state, elapsedMs };
}

/** Read committed local events while a native run is active, then its exported JSONL.
 * Never opens a database writable, never waits for a lock, never executes candidate code.
 * An unavailable/invalid snapshot is null (not zero calls/cost/tokens).
 */
export async function readBenchmarkEvents(directory: string): Promise<{ events: unknown[]; source: LiveRunUsage["source"] } | null> {
  try {
    const events = (await readFile(join(directory, "events.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown);
    const usage = accountInferenceEvents(events);
    if (usage && (!usage.runEnded || usage.runEndValid)) return { events, source: "jsonl" };
  } catch { /* Active runs have not exported their final JSONL yet. */ }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(directory, "events.sqlite"), { readOnly: true });
    const rows = db.prepare("SELECT event FROM events ORDER BY seq").all();
    return { events: rows.map(({ event }) => JSON.parse(String(event)) as unknown), source: "sqlite" };
  } catch { return null; }
  finally { try { db?.close(); } catch { /* The read-only observer must not interrupt a run. */ } }
}

export async function readActiveBenchmarkUsage(directory: string): Promise<LiveRunUsage | null> {
  const status: unknown = await readFile(join(directory, "status.json"), "utf8")
    .then(data => JSON.parse(data) as unknown).catch(() => undefined);
  const snapshot = await readBenchmarkEvents(directory);
  return snapshot ? liveUsageFromEvents(snapshot.events, snapshot.source, status) : null;
}
