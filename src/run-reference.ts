import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { record, requiredText } from "./config.ts";
import type { Config } from "./config.ts";
import type { PiSession } from "./pi/session.ts";
import { describePiReply } from "./pi/session.ts";
import { runReference } from "./reference/index.ts";
import type { ReferenceInput, ReferenceMode, ReferencePorts } from "./reference/index.ts";
import { startRun, UnsupportedRun } from "./run.ts";
import { atomicWrite, sha256 } from "./storage/runs.ts";
import { createPublicSampleVerifier } from "./verification/public-samples.ts";

export interface ReferenceOptions {
  readonly taskFile?: string;
  readonly live?: boolean;
  readonly pi?: PiSession;
}

function parseTask(mode: ReferenceMode, path: string, raw: string): ReferenceInput {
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
  const verify: ReferencePorts["verify"] = config.sandbox ? createPublicSampleVerifier(config.sandbox) : async () => ({ ran: false });
  return startRun(mode, config, identity, async (context) => {
    const result = await runReference({ ...input, signal: context.signal }, {
      async generate(request, signal) {
        const message = await context.dispatch(request.role, async () => {
          signal.throwIfAborted();
          const timestamp = Date.now();
          const response = await pi.stream(pi.model, { messages: request.messages.map((part) => ({ ...part, timestamp })) },
            { signal, temperature: request.temperature, reasoning: pi.thinkingLevel === "off" ? undefined : pi.thinkingLevel,
              maxRetries: 0 }).result();
          signal.throwIfAborted();
          if (response.stopReason !== "stop" && response.stopReason !== "length") {
            throw new Error("Pi returned no settled reference response");
          }
          return response;
        }, describePiReply);
        return {
          text: message.content.filter((part) => part.type === "text").map(({ text }) => text).join(""),
          finishReason: message.stopReason,
        };
      },
      verify,
      async checkpoint(checkpoint) {
        await context.ledger({ ...checkpoint.ledger }, { phase: checkpoint.phase, rounds: checkpoint.rounds,
          candidateRevision: checkpoint.candidateRevision });
        if (checkpoint.phase === "verify" && checkpoint.verification) {
          const { candidateRevision, result } = checkpoint.verification;
          context.store.event("verification", { candidateRevision, result });
        }
      },
    });
    if (result.submission) await atomicWrite(join(context.store.attempt, "candidate", "solution.py"), result.submission);
    const verification = result.verification?.candidateRevision === result.candidateRevision ? result.verification : null;
    return { reason: result.reason, status: result.submission ? "not_graded" : "no_candidate", rounds: result.rounds,
      calls: result.nCalls, truncatedCalls: result.truncatedCalls, finishReason: result.finishReason,
      candidateSha256: result.submission ? sha256(result.submission) : null, verification };
  });
}
