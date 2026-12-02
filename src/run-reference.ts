import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { record, requiredText } from "./config.ts";
import type { Config } from "./config.ts";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ProviderResponse } from "@earendil-works/pi-ai";
import type { PiSession } from "./pi/session.ts";
import { describePiReply, resolvePiSession, sessionForRole } from "./pi/session.ts";
import { extractSubmission, runReference } from "./reference/index.ts";
import { trimPython } from "./reference/parse.ts";
import type { ReferenceInput, ReferenceMode, ReferencePorts, ReferenceReply, ReferenceRequest } from "./reference/index.ts";
import { BudgetExhausted, isBudgetStop, startRun, UnsupportedRun } from "./run.ts";
import type { CandidateSubmission } from "./run.ts";
import type { RunContext } from "./run.ts";
import { atomicWrite, sha256 } from "./storage/runs.ts";
import { createPublicSampleVerifier } from "./verification/public-samples.ts";

export interface ReferenceOptions {
  readonly taskFile?: string;
  readonly live?: boolean;
  readonly pi?: PiSession;
}

export function parseTask(mode: ReferenceMode, path: string, raw: string): ReferenceInput {
  if (extname(path) !== ".json") return { mode, problem: requiredText(raw, "task") };
  const value = record(JSON.parse(raw) as unknown, "task");
  const questionContent = requiredText(value.questionContent, "task.questionContent");
  const starterCode = value.starterCode ?? "";
  if (typeof starterCode !== "string") throw new Error("task.starterCode must be text");
  const samples = value.publicSamples ?? [];
  if (!Array.isArray(samples)) throw new Error("task.publicSamples must be an array");
  const publicSamples = samples.map((entry) => {
    const row = record(entry, "sample");
    if (typeof row.input !== "string" || typeof row.output !== "string") throw new Error("Sample input and output must be text");
    return { testtype: requiredText(row.testtype, "sample.testtype"), input: row.input, output: row.output };
  });
  return { mode, questionContent, starterCode, publicSamples };
}

export type RawGenerationRequest = Omit<ReferenceRequest, "role"> & { readonly role: string };

// Retry only explicit HTTP rejections at the direct OpenAI API, not an accepted
// stream whose work or billing may be ambiguous. A terminal quota error is not transient.
export function rejectionDelay(message: AssistantMessage, responses: readonly ProviderResponse[], retry: number): number | undefined {
  if (responses.length !== 1 || message.stopReason !== "error" || message.responseId || message.content.length ||
      message.usage.totalTokens !== 0 || message.usage.input !== 0 || message.usage.output !== 0 ||
      message.usage.cacheRead !== 0 || message.usage.cacheWrite !== 0 || (message.usage.reasoning ?? 0) !== 0 ||
      message.usage.cost.total !== 0 || message.usage.cost.totalFromProvider === true) return;
  const { status, headers } = responses[0]!;
  if (![429, 503].includes(status) || headers["x-should-retry"] === "false" ||
      /insufficient.quota|billing.hard.limit|usage.limit.reached|subscription.sharing|exceeded your current quota/i.test(message.errorMessage ?? "")) return;
  let ms = 500 * 2 ** retry;
  if (headers["retry-after-ms"] !== undefined) ms = Number(headers["retry-after-ms"]);
  else if (headers["retry-after"] !== undefined) {
    const seconds = Number(headers["retry-after"]);
    ms = Number.isFinite(seconds) ? seconds * 1000 : Math.max(0, Date.parse(headers["retry-after"]) - Date.now());
  }
  // Do not shorten the server's required wait. Long outages are infrastructure failures.
  return Number.isFinite(ms) && ms >= 0 && ms <= 30_000 ? ms : undefined;
}

/** Shared direct Pi dispatch, preserving the original reference request bytes and role model. */
export async function generateReferenceReply(pi: PiSession, config: Config, context: RunContext,
  request: RawGenerationRequest, signal: AbortSignal, thinkingLevel?: ThinkingLevel): Promise<ReferenceReply> {
  const roleSession = sessionForRole(pi, config.models, request.role);
  const selected = thinkingLevel === undefined ? roleSession : resolvePiSession(roleSession,
    { provider: roleSession.model.provider, id: roleSession.model.id, thinkingLevel });
  const strict = config.publicSamplePolicy === "strict";
  const canRetry = strict && selected.model.provider === "openai" && selected.model.api === "openai-responses";
  const requestSha256 = strict ? await context.artifact(JSON.stringify({ role: request.role, messages: request.messages,
    model: selected.model.id, provider: selected.model.provider, thinkingLevel: selected.thinkingLevel,
    temperature: request.temperature })) : undefined;
  for (let retry = 0; ; retry++) {
    let result;
    try {
      result = await context.dispatch(request.role, async () => {
        signal.throwIfAborted();
        const timestamp = Date.now(), responses: ProviderResponse[] = [];
        const message = await selected.stream(selected.model, { messages: request.messages.map((part) => ({ ...part, timestamp })) },
          { signal, temperature: request.temperature, reasoning: selected.thinkingLevel === "off" ? undefined : selected.thinkingLevel,
            maxRetries: 0, onResponse: response => { responses.push(response); } }).result();
        const text = message.content.filter((part) => part.type === "text").map(({ text }) => text).join("");
        const replySha256 = strict ? await context.artifact(text) : undefined;
        const wait = canRetry ? rejectionDelay(message, responses, retry) : undefined;
        return { message, text, replySha256, wait, statuses: responses.map(({ status }) => status) };
      }, ({ message, wait, replySha256, statuses }) => ({
        ...describePiReply(message, selected.model.cost), requestedThinkingLevel: selected.thinkingLevel,
        ...(strict ? { requestSha256, replySha256, transportAttempt: retry + 1, httpStatuses: statuses,
          transportFailure: message.stopReason === "error" || message.stopReason === "aborted" } : {}),
        // Explicit rejection with no generation: zero *estimated* inference,
        // never a claim of a provider-confirmed zero bill.
        ...(wait === undefined ? {} : { requestRejected: true, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
          cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, billedUsd: null, estimatedUsd: 0 } }),
      }));
    } catch (error) {
      if (retry > 0 && error instanceof BudgetExhausted && !signal.aborted)
        throw new Error("Provider retries exhausted the dispatch allowance");
      throw error;
    }
    signal.throwIfAborted();
    if (result.message.stopReason === "stop" || result.message.stopReason === "length")
      return { text: result.text, finishReason: result.message.stopReason };
    if (result.wait === undefined || retry >= 2) throw new Error("Pi returned no settled reference response");
    context.store.event("provider_retry", { role: request.role, nextAttempt: retry + 2,
      httpStatus: result.statuses[0], delayMs: result.wait });
    await delay(result.wait, undefined, { signal });
  }
}

export async function startReference(mode: ReferenceMode, config: Config, options: ReferenceOptions) {
  const pi = options.pi;
  if (!options.live || !pi) throw new Error("Reference work requires --live and an active Pi model");
  if (!options.taskFile) throw new Error("Provide --task-file for reference work");
  const task = await readFile(options.taskFile, "utf8");
  const input = { ...parseTask(mode, options.taskFile, task), model: pi.model.id, maxRounds: config.maxRounds };
  if (mode === "gvs5h-v2" && input.publicSamples?.some(({ testtype }) => testtype.toLowerCase().includes("stdin")) && !config.sandbox) {
    throw new UnsupportedRun("Supported stdin samples require a configured OCI sandbox");
  }
  const identity = { taskSha256: sha256(task), model: pi.model.id,
    provider: pi.model.provider, thinkingLevel: pi.thinkingLevel };
  const verify: ReferencePorts["verify"] = config.sandbox ? createPublicSampleVerifier(config.sandbox, config.publicSamplePolicy ?? "reference") : async () => ({ ran: false });
  return startRun(mode, config, identity, async (context) => {
    const candidatePath = join(context.store.attempt, "candidate", "solution.py");
    let latest: { code: string; verification: CandidateSubmission["verification"] } | undefined;
    const result = await runReference({ ...input, signal: context.signal }, {
      generate: (request, signal) => generateReferenceReply(pi, config, context, request, signal),
      verify,
      async checkpoint(checkpoint) {
        await context.ledger({ ...checkpoint.ledger }, { phase: checkpoint.phase, rounds: checkpoint.rounds,
          candidateRevision: checkpoint.candidateRevision });
        if ("solution.py" in checkpoint.ledger) {
          const code = extractSubmission("\x60\x60\x60python\n" + checkpoint.ledger["solution.py"].replace(/\r\n?/g, "\n") + "\n\x60\x60\x60");
          const verified = checkpoint.verification?.candidateRevision === checkpoint.candidateRevision ? checkpoint.verification.result : undefined;
          latest = trimPython(code) ? { code, verification: verified?.ran ? verified.passed === verified.total ? "pass" : "fail" : "unverified" } : undefined;
        }
        if (checkpoint.phase === "verify" && checkpoint.verification) {
          const { candidateRevision, result } = checkpoint.verification;
          context.store.event("verification", { candidateRevision, result });
        }
      },
    }).catch(async (error: unknown) => {
      if (isBudgetStop(error, context.signal) && latest) {
        await atomicWrite(candidatePath, latest.code);
        throw new BudgetExhausted(error instanceof Error ? error.message : "Budget exhausted", {
          candidateSha256: sha256(latest.code), changedFiles: ["solution.py"], verification: latest.verification });
      }
      throw error;
    });
    if (result.submission) await atomicWrite(candidatePath, result.submission);
    const verification = result.verification?.candidateRevision === result.candidateRevision ? result.verification : null;
    // statusClass is upstream run_bench.py _classify_status, the paper's per-problem status (Appendix A).
    return { reason: result.reason, status: result.submission ? "not_graded" : "no_candidate", statusClass: result.statusClass,
      rounds: result.rounds, calls: result.nCalls, truncatedCalls: result.truncatedCalls, finishReason: result.finishReason,
      candidateSha256: result.submission ? sha256(result.submission) : null, verification };
  });
}
