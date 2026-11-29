import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS, isContextOverflow, isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Standalone Pi's default recovery from transient provider failures (pi-coding-agent settings defaults:
 * retry enabled, three retries, 2 s exponential backoff capped at 60 s). Chungus drives the low-level Agent
 * and Pi's classifier directly, which have none, so its requests get the same policy to keep the comparison
 * with standalone Pi even. Each retry is its own dispatched request with its own receipt. */
export interface ProviderRecovery { readonly maxRetries: number; readonly baseDelayMs: number; readonly maxAgentDelayMs: number }
export const PI_RECOVERY: ProviderRecovery = Object.freeze({ maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS });

/** As in Pi's AgentSession: a retryable provider error (throttling, overload, 5xx, dropped connection),
 * but never a context overflow, which is not transient. */
export function isTransientFailure(message: Pick<AssistantMessage, "stopReason" | "errorMessage">, contextWindow?: number): boolean {
  const reply = message as AssistantMessage;
  return isRetryableAssistantError(reply) && !isContextOverflow(reply, contextWindow ?? 0);
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolvePromise(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export type ProviderAttempt<T> =
  | { kind: "success"; value: T }
  | { kind: "failed"; stopReason: "error"; errorMessage?: string };

/** Retry provider error replies. A thrown dispatch gate, cancellation or protocol failure still ends immediately. */
export async function withRecovery<T>(attempt: () => Promise<ProviderAttempt<T>>, recovery: ProviderRecovery,
  contextWindow: number | undefined, signal: AbortSignal,
  onRetry: (attempt: number, delayMs: number, errorMessage?: string) => void): Promise<ProviderAttempt<T>> {
  for (let failures = 0; ; failures++) {
    const outcome = await attempt();
    if (outcome.kind === "success" || failures >= recovery.maxRetries || !isTransientFailure(outcome, contextWindow)) return outcome;
    const delayMs = retryDelayMs(recovery, failures + 1);
    onRetry(failures + 1, delayMs, outcome.errorMessage);
    await abortableDelay(delayMs, signal);
  }
}
