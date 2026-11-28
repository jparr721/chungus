import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { buildCodePrompt, extractSubmission } from "./reference/index.ts";
import { singleRequest } from "./reference/prompts.ts";
import { trimPython } from "./reference/parse.ts";
import type { PublicSample, ReferencePorts } from "./reference/types.ts";
import { generateReferenceReply, parseTask } from "./run-reference.ts";
import type { ReferenceOptions } from "./run-reference.ts";
import { BudgetExhausted, isBudgetStop, startRun } from "./run.ts";
import { atomicWrite, sha256 } from "./storage/runs.ts";
import { createPublicSampleVerifier } from "./verification/public-samples.ts";

export interface BestOfNChoice {
  readonly code: string;
  readonly sample: number;
  readonly passed: number;
  readonly total: number;
}

/** Identical independent one-shot prompts. Selection never observes evaluator-private tests. */
export async function chooseBestOfN(problem: string, publicSamples: readonly PublicSample[], n: number,
  ports: Pick<ReferencePorts, "generate" | "verify">, signal: AbortSignal,
  onSample: (sample: number, code: string, choice: BestOfNChoice | undefined, best: BestOfNChoice | undefined) => Promise<void>) {
  let best: BestOfNChoice | undefined;
  for (let sample = 1; sample <= n; sample++) {
    signal.throwIfAborted();
    const reply = await ports.generate(singleRequest(problem), signal);
    const code = extractSubmission(reply.text);
    let choice: BestOfNChoice | undefined;
    if (trimPython(code)) {
      const verified = await ports.verify(code, publicSamples, signal);
      if (!verified.ran || verified.total !== publicSamples.length || verified.passed < 0 || verified.passed > verified.total)
        throw new Error("Best-of-N requires comparable public verifier results");
      choice = { code, sample, passed: verified.passed, total: verified.total };
      // Stable first-sample tie break; no additional model or hidden-test oracle.
      if (!best || choice.passed > best.passed) best = choice;
    }
    await onSample(sample, code, choice, best);
  }
  return best;
}

/** Fixed research control for stdin-only algorithmic problems, not repository agents. */
export async function startBestOfN(config: Config, options: ReferenceOptions) {
  const pi = options.pi;
  if (!options.live || !pi || !options.taskFile || !config.bestOfN || !config.sandbox ||
      config.publicSamplePolicy !== "strict" || config.maxCostUsd === undefined)
    throw new Error("Best-of-N requires live consent, explicit N and cost ceiling, a strict sandbox, and a public task file");
  const task = await readFile(options.taskFile, "utf8");
  const input = parseTask("single", options.taskFile, task);
  const samples = input.publicSamples ?? [];
  if (!samples.length || samples.some(sample => sample.testtype !== "stdin"))
    throw new Error("Best-of-N requires ordinary stdin public samples");
  const problem = buildCodePrompt({ questionContent: input.questionContent!, starterCode: input.starterCode });
  const n = config.bestOfN;
  const verify = createPublicSampleVerifier(config.sandbox, "strict");
  return startRun("single-best-of-n", config, { taskSha256: sha256(task), model: pi.model.id,
    provider: pi.model.provider, thinkingLevel: pi.thinkingLevel, selection: "public-pass-count-first-tie-v1", n }, async context => {
    let latest: BestOfNChoice | undefined;
    let completed = 0;
    const candidatePath = join(context.store.attempt, "candidate", "solution.py");
    try {
      await chooseBestOfN(problem, samples, n, {
        generate: (request, signal) => generateReferenceReply(pi, config, context, request, signal),
        verify,
      }, context.signal, async (sample, code, choice, best) => {
        completed = sample;
        latest = best;
        context.store.event("best_of_n_sample", { sample, candidateSha256: trimPython(code) ? await context.artifact(code) : null,
          passed: choice?.passed ?? null, total: choice?.total ?? null, selected: best?.sample ?? null });
      });
    } catch (error) {
      if (!isBudgetStop(error, context.signal) || !latest) throw error;
      await atomicWrite(candidatePath, latest.code);
      throw new BudgetExhausted(error instanceof Error ? error.message : "Budget exhausted", {
        candidateSha256: sha256(latest.code), changedFiles: ["solution.py"],
        verification: latest.passed === latest.total ? "pass" : "fail" });
    }
    if (latest) await atomicWrite(candidatePath, latest.code);
    return { reason: "best_of_n", samplesRequested: n, samplesCompleted: completed, selected: latest?.sample ?? null,
      candidateSha256: latest ? sha256(latest.code) : null,
      verification: latest ? { passed: latest.passed, total: latest.total } : null };
  });
}
