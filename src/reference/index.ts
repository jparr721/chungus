import { extractSubmission, trimPython } from "./parse.ts";
import { buildCodePrompt, singleRequest } from "./prompts.ts";
import { classify, readText, runGvs5h } from "./loop.ts";
import type {
  ReferenceCheckpoint,
  ReferenceInput,
  ReferencePorts,
  ReferenceReply,
  ReferenceRequest,
  ReferenceResult,
  ReferenceStatusClass,
} from "./types.ts";

export { buildCodePrompt } from "./prompts.ts";
export { extractSubmission } from "./parse.ts";
export type * from "./types.ts";

function getProblem(input: ReferenceInput): string {
  if (input.problem !== undefined) return input.problem;
  if (input.questionContent !== undefined) {
    return buildCodePrompt({ questionContent: input.questionContent, starterCode: input.starterCode });
  }
  throw new TypeError("Reference input requires problem or questionContent");
}

/** classify, plus the old modes' "infra" class: the provider gave up and no candidate was left. */
function statusClass(submission: string, infraExhausted: boolean, truncatedCalls: number): ReferenceStatusClass {
  return !trimPython(submission) && infraExhausted ? "infra" : classify(submission, truncatedCalls);
}

export async function runReference(input: ReferenceInput, ports: ReferencePorts): Promise<ReferenceResult> {
  const signal = input.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const problem = getProblem(input);
  if (input.maxRounds !== undefined && !Number.isSafeInteger(input.maxRounds)) {
    throw new TypeError("Reference maxRounds must be a safe integer");
  }
  let infraExhausted = false;

  if (input.mode === "single") {
    let finishReason: string | null = null;
    let nCalls = 0;
    let truncatedCalls = 0;

    async function generate(request: ReferenceRequest): Promise<ReferenceReply> {
      signal.throwIfAborted();
      const reply = await ports.generate(request, signal);
      signal.throwIfAborted();
      nCalls += 1;
      finishReason = reply.finishReason ?? null;
      if (finishReason === "length") truncatedCalls += 1;
      if (reply.infraExhausted) infraExhausted = true;
      return reply;
    }

    async function checkpoint(state: ReferenceCheckpoint): Promise<void> {
      signal.throwIfAborted();
      await ports.checkpoint?.(state);
      signal.throwIfAborted();
    }

    const ledger = { "task.md": problem };
    const state = { ledger, rounds: 0, candidateRevision: 0, verification: null };
    await checkpoint({ ...state, phase: "init" });
    const { text: raw } = await generate(singleRequest(problem));
    const submission = extractSubmission(raw);
    const candidateRevision = trimPython(submission) ? 1 : 0;
    await checkpoint({ ...state, phase: "single", candidateRevision });
    await checkpoint({ ...state, phase: "complete", candidateRevision });
    return {
      ...state,
      mode: input.mode,
      reason: "single",
      raw,
      submission,
      candidate: submission,
      candidateRevision,
      finishReason,
      nCalls,
      truncatedCalls,
      statusClass: statusClass(submission, infraExhausted, truncatedCalls),
    };
  }

  let file = "";
  const publicSamples = input.publicSamples ?? [];
  const loop = await runGvs5h({
    problem,
    maxRounds: input.maxRounds,
    model: input.model,
    strictFormat: input.strictFormat,
    // The paper calls its sample runner whenever there are public samples; it reports {ran: false} without stdin ones.
    hasChecks: publicSamples.length > 0,
    signal,
  }, {
    async call(request, callSignal) {
      const reply = await ports.generate(request, callSignal);
      if (reply.infraExhausted) infraExhausted = true;
      return { text: reply.text, finishReason: reply.finishReason ?? null };
    },
    async settle(_role, code) {
      const changed = Boolean(code) && code !== file;
      if (code) file = code;
      return changed;
    },
    async solution() {
      return file;
    },
    verify: (verifySignal) => ports.verify(readText(file), publicSamples, verifySignal),
    checkpoint: (state) => ports.checkpoint?.(state),
  });
  const code = readText(loop.ledger["solution.py"]);
  const raw = code ? "\x60\x60\x60python\n" + code + "\n\x60\x60\x60" : "";
  const submission = extractSubmission(raw);
  return {
    ...loop,
    mode: input.mode,
    raw,
    submission,
    candidate: loop.ledger["solution.py"],
    statusClass: statusClass(submission, !trimPython(code) && infraExhausted, loop.truncatedCalls),
  };
}
