import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { record, requiredText } from "./config.ts";
import type { Config } from "./config.ts";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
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

/** Shared direct Pi dispatch, preserving the original reference request bytes and role model. */
export async function generateReferenceReply(pi: PiSession, config: Config, context: RunContext,
  request: RawGenerationRequest, signal: AbortSignal, thinkingLevel?: ThinkingLevel): Promise<ReferenceReply> {
  const roleSession = sessionForRole(pi, config.models, request.role);
  const selected = thinkingLevel === undefined ? roleSession : resolvePiSession(roleSession,
    { provider: roleSession.model.provider, id: roleSession.model.id, thinkingLevel });
  const message = await context.dispatch(request.role, async () => {
    signal.throwIfAborted();
    const timestamp = Date.now();
    return selected.stream(selected.model, { messages: request.messages.map((part) => ({ ...part, timestamp })) },
      { signal, temperature: request.temperature, reasoning: selected.thinkingLevel === "off" ? undefined : selected.thinkingLevel,
        maxRetries: 0 }).result();
  }, (message) => ({ ...describePiReply(message, selected.model.cost), requestedThinkingLevel: selected.thinkingLevel }));
  signal.throwIfAborted();
  if (message.stopReason !== "stop" && message.stopReason !== "length") throw new Error("Pi returned no settled reference response");
  return { text: message.content.filter((part) => part.type === "text").map(({ text }) => text).join(""), finishReason: message.stopReason };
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
    return { reason: result.reason, status: result.submission ? "not_graded" : "no_candidate", rounds: result.rounds,
      calls: result.nCalls, truncatedCalls: result.truncatedCalls, finishReason: result.finishReason,
      candidateSha256: result.submission ? sha256(result.submission) : null, verification };
  });
}
