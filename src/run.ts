import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Mode, Config } from "./config.ts";
import { atomicWrite, RunStore, sha256 } from "./storage/runs.ts";
import type { RunState } from "./storage/runs.ts";
import { normalizeUsage } from "./usage.ts";

export interface CandidateSubmission {
  readonly candidateSha256: string;
  readonly changedFiles: readonly string[];
  readonly verification: "pass" | "fail" | "unverified";
}

export class BudgetExhausted extends Error {
  readonly submission: CandidateSubmission | undefined;

  constructor(message: string, submission?: CandidateSubmission) {
    super(message);
    this.submission = submission;
  }
}
export class UnsupportedRun extends Error {}
/** A model call failed after its retries ran out on a temporary provider error (throttling, overload, a 5xx or a
 * dropped connection). A 401, a 400 or a context overflow is not one: retrying cannot fix those. */
export class ProviderFailure extends Error {}

export function isBudgetStop(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted ? signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" : error instanceof BudgetExhausted;
}

export interface RunOutcome {
  readonly state: Exclude<RunState, "running">;
  readonly id: string;
  readonly mode: Mode;
  readonly directory: string;
  readonly summary: unknown;
}

export interface RunHandle {
  readonly id: string;
  readonly directory: string;
  readonly output: string;
  readonly result: Promise<RunOutcome>;
  cancel(): void;
}

/** Await the acknowledged run and propagate cancellation to it. */
export async function waitForRun(start: RunHandle | Promise<RunHandle>, signal: AbortSignal): Promise<RunOutcome> {
  const handle = await start;
  const cancel = () => handle.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try { return await handle.result; }
  finally { signal.removeEventListener("abort", cancel); }
}

export interface RunContext {
  readonly signal: AbortSignal;
  readonly store: RunStore;
  phase(role: string): Promise<void>;
  dispatch<T>(role: string, invoke: () => Promise<T>, receipt: (reply: T) => Record<string, unknown>): Promise<T>;
  artifact(text: string): Promise<string>;
  ledger(files: Readonly<Record<string, string>>, metadata: Record<string, unknown>): Promise<void>;
}

export async function startRun(
  mode: Mode,
  config: Config,
  identity: Record<string, unknown>,
  execute: (context: RunContext) => Promise<unknown>,
): Promise<RunHandle> {
  const store = await RunStore.create(config.output, mode, { mode, config, ...identity });
  const controller = new AbortController();
  const signal = config.timeoutMs === undefined ? controller.signal
    : AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
  const stopped = () => controller.abort(new DOMException("Run was cancelled", "AbortError"));
  const cancelCheck = setInterval(() => { if (store.cancelRequested) stopped(); }, 100).unref();
  let checkpoint = 0;
  let tokens = 0, billedUsd = 0, estimatedUsd = 0, unknownTokens = 0, unknownCost = 0;

  function settleUsage(receipt: Record<string, unknown>) {
    const { tokens: { totalTokens: total }, billedUsd: billed, estimatedUsd: estimated } = normalizeUsage(receipt.usage);
    if (total === null) unknownTokens++; else tokens += total;
    if (billed !== null) billedUsd += billed;
    else if (estimated !== null) estimatedUsd += estimated;
    else unknownCost++;
  }

  function enforceUsage(before: boolean) {
    const reaches = (value: number, limit: number) => before ? value >= limit : value > limit;
    if (config.maxTokens !== undefined && (unknownTokens || reaches(tokens, config.maxTokens))) {
      throw new BudgetExhausted(unknownTokens ? "Token usage is unknown; cannot enforce token limit" : "Settled token limit reached");
    }
    if (config.maxCostUsd !== undefined && (unknownCost || reaches(billedUsd + estimatedUsd, config.maxCostUsd))) {
      throw new BudgetExhausted(unknownCost ? "Inference cost is unknown; cannot enforce cost limit" : "Settled cost limit reached");
    }
  }

  const context: RunContext = {
    signal, store,
    async phase(role) {
      signal.throwIfAborted();
      store.event("role", { role });
      await store.update({ role });
    },
    async dispatch(role, invoke, receipt) {
      if (store.cancelRequested) stopped();
      signal.throwIfAborted();
      if (config.maxCalls !== undefined && store.status.calls >= config.maxCalls) throw new BudgetExhausted("Model call ceiling reached");
      enforceUsage(true);
      await store.update({ role, calls: store.status.calls + 1 });
      let id: string;
      try {
        if (store.cancelRequested) stopped();
        signal.throwIfAborted();
        id = store.beginDispatch(role);
      } catch (error) {
        await store.update({ calls: store.status.calls - 1 });
        throw error;
      }
      let reply;
      let result;
      try {
        reply = await invoke();
        result = receipt(reply);
        settleUsage(result);
      } catch (error) {
        settleUsage({});
        store.endDispatch(id, { error: error instanceof Error ? error.name : "unknown" }, false);
        throw error;
      }
      store.endDispatch(id, result, true);
      signal.throwIfAborted();
      // Provider errors are infrastructure failures, not a model budget outcome.
      // Unknown cost still prevents any *subsequent* dispatch through the admission gate.
      if (result.transportFailure !== true) enforceUsage(false);
      return reply;
    },
    async artifact(data) {
      const hash = sha256(data);
      const artifact = join(store.attempt, "artifacts", "ledger", hash);
      if (!existsSync(artifact)) await atomicWrite(artifact, data);
      return hash;
    },
    async ledger(files, metadata) {
      const hashes: Record<string, string> = {};
      for (const [name, data] of Object.entries(files)) {
        if (!["task.md", "plan.md", "notes.md", "tasks.json", "solution.py", "answer.md"].includes(name)) {
          throw new Error("Unexpected ledger filename");
        }
        // Snapshots refer to immutable content, even after the live ledger is replaced.
        hashes[name] = await context.artifact(data);
        const target = join(store.attempt, "ledger", name);
        const previous = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (previous !== data) await atomicWrite(target, data);
      }
      const snapshot = { ...metadata, hashes };
      await atomicWrite(join(store.attempt, "snapshots", `${++checkpoint}.json`), JSON.stringify(snapshot) + "\n");
      store.event("checkpoint", snapshot);
    },
  };

  const result = (async (): Promise<RunOutcome> => {
    let state: RunOutcome["state"] = "completed";
    let summary: unknown;
    let message: string | undefined;
    try {
      summary = await execute(context);
      signal.throwIfAborted();
    } catch (error) {
      state = controller.signal.aborted ? "cancelled"
        : signal.aborted || error instanceof BudgetExhausted ? "budget_exhausted"
        : error instanceof UnsupportedRun ? "unsupported"
        : error instanceof ProviderFailure ? "provider_error"
        : "infra_error";
      message = error instanceof Error ? error.message : "Unexpected run error";
      const submission = state === "budget_exhausted" && error instanceof BudgetExhausted ? error.submission : undefined;
      // The deadline may fire just after execute returns its already-frozen submission.
      const finished = state === "budget_exhausted" && summary && typeof summary === "object" ? summary : {};
      summary = { ...finished, state, reason: message, ...(submission ?? {}) };
    } finally {
      clearInterval(cancelCheck);
    }
    await atomicWrite(join(store.directory, "usage.json"), JSON.stringify({
      calls: store.status.calls, totalTokens: unknownTokens ? null : tokens, knownTokens: tokens,
      billedUsd, estimatedUsd, totalCostUsd: unknownCost ? null : billedUsd + estimatedUsd,
      unknownTokens, unknownCost,
    }, null, 2) + "\n");
    await store.finish(state, summary, message);
    return { state, summary, id: store.status.id, mode, directory: store.directory };
  })();
  return { id: store.status.id, directory: store.directory, output: config.output, result, cancel: stopped };
}
