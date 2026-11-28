import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Mode, Config } from "./config.ts";
import { atomicWrite, RunStore, sha256 } from "./storage/runs.ts";
import type { RunState } from "./storage/runs.ts";

interface VerifiedCandidate {
  readonly candidateSha256: string;
  readonly changedFiles: readonly string[];
  readonly verification: "pass";
}

export class BudgetExhausted extends Error {
  readonly verifiedCandidate: VerifiedCandidate | undefined;

  constructor(message: string, verifiedCandidate?: VerifiedCandidate) {
    super(message);
    this.verifiedCandidate = verifiedCandidate;
  }
}
export class UnsupportedRun extends Error {}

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

export interface RunContext {
  readonly signal: AbortSignal;
  readonly store: RunStore;
  phase(role: string): Promise<void>;
  dispatch<T>(role: string, invoke: () => Promise<T>, receipt: (reply: T) => Record<string, unknown>): Promise<T>;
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
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
  const stopped = () => controller.abort(new DOMException("Run was cancelled", "AbortError"));
  const cancelCheck = setInterval(() => { if (store.cancelRequested) stopped(); }, 100).unref();
  let checkpoint = 0;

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
      if (store.status.calls >= config.maxCalls) throw new BudgetExhausted("Model call ceiling reached");
      await store.update({ role, calls: store.status.calls + 1 });
      if (store.cancelRequested) stopped();
      signal.throwIfAborted();
      const id = store.beginDispatch(role);
      let reply;
      try {
        reply = await invoke();
      } catch (error) {
        store.endDispatch(id, { error: error instanceof Error ? error.name : "unknown" }, false);
        throw error;
      }
      store.endDispatch(id, receipt(reply), true);
      signal.throwIfAborted();
      return reply;
    },
    async ledger(files, metadata) {
      const hashes: Record<string, string> = {};
      for (const [name, data] of Object.entries(files)) {
        if (!["task.md", "plan.md", "notes.md", "tasks.json", "solution.py", "answer.md"].includes(name)) {
          throw new Error("Unexpected ledger filename");
        }
        const hash = sha256(data);
        hashes[name] = hash;
        // Snapshots refer to immutable content, even after the live ledger is replaced.
        const artifact = join(store.attempt, "artifacts", "ledger", hash);
        if (!existsSync(artifact)) await atomicWrite(artifact, data);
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
        : "infra_error";
      message = error instanceof Error ? error.message : "Unexpected run error";
      const verifiedCandidate = state === "budget_exhausted" && error instanceof BudgetExhausted ? error.verifiedCandidate : undefined;
      summary = { state, reason: message, ...(verifiedCandidate ? { verifiedCandidate } : {}) };
    } finally {
      clearInterval(cancelCheck);
    }
    await store.finish(state, summary, message);
    return { state, summary, id: store.status.id, mode, directory: store.directory };
  })();
  return { id: store.status.id, directory: store.directory, output: config.output, result, cancel: stopped };
}
