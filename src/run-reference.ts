import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { record, requiredText } from "./config.ts";
import { parseConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { loadReferenceReplay } from "./inference/reference-replay.ts";
import type { PiSession } from "./pi/session.ts";
import { describePiReply } from "./pi/session.ts";
import { runReference } from "./reference/index.ts";
import type { ReferenceInput, ReferenceMode, ReferencePorts } from "./reference/index.ts";
import { startRun, UnsupportedRun } from "./run.ts";
import { atomicWrite, readStatus, sha256 } from "./storage/runs.ts";
import { createPublicSampleVerifier } from "./verification/public-samples.ts";

export interface ReferenceOptions {
  readonly taskFile?: string;
  readonly replayFile?: string;
  readonly caseId?: string;
  readonly live?: boolean;
  readonly pi?: PiSession;
  readonly resumedFrom?: string;
  readonly expectedReplayDigest?: string;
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
  let input: ReferenceInput;
  let identity: Record<string, unknown>;
  let generate: ReferencePorts["generate"];
  let verify: ReferencePorts["verify"];
  let verifyConsumption: (() => void) | undefined;
  if (options.replayFile) {
    if (options.live || options.taskFile) throw new Error("Replay supplies its own task and runs offline");
    const replay = await loadReferenceReplay(options.replayFile, mode, options.caseId);
    if (options.expectedReplayDigest && replay.digest !== options.expectedReplayDigest) {
      throw new Error("Replay fixture changed since the original run");
    }
    input = replay.input;
    identity = { offline: true, caseId: replay.id, replaySha256: replay.digest, model: input.model };
    generate = replay.ports.generate;
    verify = replay.ports.verify;
    verifyConsumption = replay.verifyConsumption;
  } else {
    if (options.caseId) throw new Error("--case requires --replay");
    const pi = options.pi;
    if (!options.live || !pi) throw new Error("Live reference work requires --live and an active Pi model");
    if (!options.taskFile) throw new Error("Provide --task-file for live reference work");
    const bytes = await readFile(options.taskFile, "utf8");
    input = { ...parseTask(mode, options.taskFile, bytes), model: pi.model.id, maxRounds: config.maxRounds };
    if (mode === "gvs5h-v2" && input.publicSamples?.some(({ testtype }) => testtype.toLowerCase().includes("stdin")) && !config.sandbox) {
      throw new UnsupportedRun("Supported stdin samples require a configured OCI sandbox");
    }
    generate = async (request, signal) => {
      signal.throwIfAborted();
      const timestamp = Date.now();
      const message = await pi.stream(pi.model, { messages: request.messages.map((part) => ({ ...part, timestamp })) },
        { signal, temperature: request.temperature, reasoning: pi.thinkingLevel === "off" ? undefined : pi.thinkingLevel,
          maxRetries: 0 }).result();
      signal.throwIfAborted();
      if (message.stopReason !== "stop" && message.stopReason !== "length") {
        throw new Error("Pi returned no settled reference response");
      }
      return { ...describePiReply(message),
        text: message.content.filter((part) => part.type === "text").map(({ text }) => text).join(""),
        finishReason: message.stopReason };
    };
    identity = { offline: false, taskSha256: sha256(bytes), model: pi.model.id,
      provider: pi.model.provider, thinkingLevel: pi.thinkingLevel };
    verify = config.sandbox ? createPublicSampleVerifier(config.sandbox) : async () => ({ ran: false });
  }

  return startRun(mode, config, identity, async (context) => {
    if (options.replayFile) await atomicWrite(join(context.store.directory, "replay-resume.json"), JSON.stringify({
      path: resolve(options.replayFile), digest: identity.replaySha256, caseId: identity.caseId, resumedFrom: options.resumedFrom,
    }) + "\n");
    const result = await runReference({ ...input, signal: context.signal }, {
      async generate(request, signal) {
        return context.dispatch(request.role, () => generate(request, signal), (reply) => ({
          finishReason: reply.finishReason ?? null,
          ...(Object.hasOwn(reply, "usage") ? Object.fromEntries(Object.entries(reply)
            .filter(([key]) => ["usage", "provider", "model", "responseModel", "responseId", "nativeFinishReason",
              "elapsedMs", "reasoningAvailable"].includes(key))) : {}),
        }));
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
    verifyConsumption?.();
    if (result.submission) await atomicWrite(join(context.store.attempt, "candidate", "solution.py"), result.submission);
    const verification = result.verification?.candidateRevision === result.candidateRevision ? result.verification : null;
    return { reason: result.reason, status: result.submission ? "not_graded" : "no_candidate", rounds: result.rounds,
      calls: result.nCalls, truncatedCalls: result.truncatedCalls, finishReason: result.finishReason,
      candidateSha256: result.submission ? sha256(result.submission) : null, verification };
  });
}

export async function restartReplay(output: string, id: string) {
  const status = await readStatus(output, id);
  if ((status.mode !== "single" && status.mode !== "gvs5h-v2") ||
      (status.state !== "cancelled" && status.state !== "infra_error")) {
    throw new Error("Only interrupted offline reference replays can restart safely");
  }
  const directory = join(output, id);
  const bytes = await readFile(join(directory, "replay-resume.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("This run has no safe replay checkpoint");
    throw error;
  });
  const resume = record(JSON.parse(bytes) as unknown, "replay checkpoint");
  const path = requiredText(resume.path, "replay path");
  const before = record(JSON.parse(await readFile(join(directory, "config.resolved.json"), "utf8")) as unknown, "resolved config");
  const config = { ...parseConfig(before.config), output };
  return startReference(status.mode, config, { replayFile: path, caseId: requiredText(resume.caseId, "case ID"),
    expectedReplayDigest: requiredText(resume.digest, "replay digest"), resumedFrom: id });
}
