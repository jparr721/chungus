// The first live comparison is deliberately scoped to the reviewed ordinary
// engineering smoke task, not a generic benchmark-agent entry point.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseConfig, record } from "./config.ts";
import { startRepository } from "./pi/repository.ts";
import { createPiSession, resolvePiSession } from "./pi/session.ts";
import { waitForRun } from "./run.ts";
import { atomicWrite, sha256, sha256File } from "./storage/runs.ts";
import { readBenchmarkEvents } from "./benchmark-telemetry.ts";
import { accountInferenceEvents } from "./usage.ts";
import { reviewedWorkspaceProfileByTask } from "./pi/workspace-profile.ts";

export const diagnosticTask = Object.freeze({
  id: "ludo-technologies__pyscn-500",
  baseCommit: "da2236d79042a50fae7f8549791f871fe22af140",
  model: "openai/gpt-6-luna",
  thinking: "medium",
  timeoutMs: 3_000_000,
});
const scopeSha256 = "e5896a29596d4ce412fa22a8aaf057a9ceeab64d29d448fd3c401277b8adaf8d";
const storageBytes = reviewedWorkspaceProfileByTask(diagnosticTask.id, diagnosticTask.baseCommit)!.storageMb * 1024 * 1024;

/** Chungus counts uncached input and both cache categories separately; Harbor
 * counts all of those as input. Reasoning is already part of output. */
export function diagnosticUsage(events: readonly unknown[]) {
  const usage = accountInferenceEvents(events);
  if (!usage?.runEnded || !usage.runEndValid || usage.callsPending) return null;
  const tokens = Object.fromEntries(Object.entries(usage.tokens).map(([key, value]) =>
    [key, value.unknown ? null : value.known])) as Record<string, number | null>;
  const sum = (...values: (number | null | undefined)[]) => values.some(v => v == null) ? null :
    (values as number[]).reduce((a, b) => a + b, 0);
  const costUsd = usage.unknownCostReceipts ? null : usage.billedSubtotalUsd + usage.estimatedSubtotalUsd;
  return { calls: usage.callsStarted, inputTokens: sum(tokens.inputTokens, tokens.cacheReadTokens, tokens.cacheWriteTokens),
    cachedInputTokens: tokens.cacheReadTokens, cacheWriteTokens: tokens.cacheWriteTokens, outputTokens: tokens.outputTokens,
    reasoningTokens: tokens.reasoningTokens, costUsd, costKind: costUsd === null ? "unknown"
      : usage.estimatedCalls && usage.billedCalls ? "mixed" : usage.estimatedCalls ? "estimated" : "billed",
    decisionCalls: usage.decisionCallsStarted, decisionCostUsd: usage.decisionCostUsd, elapsedMs: usage.elapsedMs };
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: "string" }, task: { type: "string" },
    output: { type: "string" }, logs: { type: "string" }, version: { type: "string" },
    calls: { type: "string" }, live: { type: "boolean" } }, strict: true });
  if (!values.live || !values.repo || !values.task || !values.output || !values.logs || !values.version)
    throw new Error("Use the reviewed Harbor diagnostic with explicit live consent");
  const calls = Number(values.calls);
  if (!Number.isSafeInteger(calls) || calls < 1 || calls > 1000) throw new Error("An explicit matched call budget is required");
  const root = resolve(import.meta.dirname, "../..");
  const scopeBytes = await readFile(join(root, "research/round2/benchmark/swe-rebench-control-cohort.json"));
  if (sha256(scopeBytes) !== scopeSha256) throw new Error("Frozen ordinary task scope changed");
  const scope = JSON.parse(scopeBytes.toString("utf8"));
  const expected = scope.tasks.find((row: { id: string }) => row.id === diagnosticTask.id);
  const task = await readFile(values.task, "utf8");
  if (!expected || sha256(task) !== expected.statementSha256) throw new Error("Not the reviewed diagnostic task");
  const logs = resolve(values.logs);
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const config = parseConfig({ ...JSON.parse(await readFile(join(root, "configs/research.json"), "utf8")),
    output: resolve(values.output), maxCalls: calls, timeoutMs: diagnosticTask.timeoutMs,
    // No hidden verifier or model-chosen commands are passed to Chungus.
    // The pilot uses official post-run grading only.
    repo: { allowedPaths: ["internal", "cmd", "pkg"], protectedPaths: [".github"], checks: [], maxToolCallsPerSlot: 80 },
    models: { default: { provider: "openai", id: "gpt-6-luna", thinkingLevel: diagnosticTask.thinking } } });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  const { ModelRuntime, ModelRegistry, VERSION } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal: controller.signal });
  try {
    const registry = new ModelRegistry(runtime);
    const model = registry.find("openai", "gpt-6-luna");
    if (!model || VERSION !== "1.7.0") throw new Error("Expected pinned Pi and Luna model");
    const pi = resolvePiSession(createPiSession(registry, model, "medium"), config.models?.default);
    const result = await waitForRun(startRepository("pi-task-driven", config, { repo: values.repo, task, pi,
      expectedBaseCommit: diagnosticTask.baseCommit, harbor: { storageBytes, timeoutMs: diagnosticTask.timeoutMs } }), controller.signal);
    const events = await readBenchmarkEvents(result.directory);
    const usage = events ? diagnosticUsage(events.events) : null;
    const summary = record(result.summary, "diagnostic outcome");
    const candidateSha256 = typeof summary.candidateSha256 === "string" ? summary.candidateSha256 : null;
    await atomicWrite(join(logs, "chungus-usage.json"), JSON.stringify({ version: values.version, piVersion: VERSION,
      taskId: diagnosticTask.id, baseCommit: diagnosticTask.baseCommit, model: diagnosticTask.model, thinking: diagnosticTask.thinking,
      budgetCalls: calls, state: result.state, candidateSha256, usage }) + "\n");
    if (!["completed", "budget_exhausted"].includes(result.state)) throw new Error("Chungus did not settle a diagnostic attempt");
    if (candidateSha256 !== null) {
      const patch = join(result.directory, "attempts", "initial", "candidate", "change.patch");
      if (await sha256File(patch, storageBytes) !== candidateSha256) throw new Error("Frozen candidate identity changed");
      await copyFile(patch, join(logs, "chungus-candidate.patch"));
    }
  } finally {
    await runtime.settleCredentialWrites();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error => { console.error(error instanceof Error ? error.message : "Diagnostic failed"); process.exitCode = 1; });
