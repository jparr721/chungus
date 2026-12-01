// The first live comparison is deliberately scoped to the reviewed ordinary
// engineering smoke task, not a generic benchmark-agent entry point.
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseConfig, parseMode, record } from "./config.ts";
import { startRepository } from "./pi/repository.ts";
import type { RepositoryMode } from "./pi/repository.ts";
import { WHOLE_REPOSITORY } from "./pi/workspace.ts";
import { createPiSession, resolvePiSession } from "./pi/session.ts";
import { waitForRun } from "./run.ts";
import { atomicWrite, sha256, sha256File } from "./storage/runs.ts";
import { readBenchmarkEvents } from "./benchmark-telemetry.ts";
import { modelParts } from "./system-control/paths.ts";
import { accountInferenceEvents } from "./usage.ts";

// No wall-clock deadline: the model-call budget bounds the run, the same as native Pi's turn budget.
export const diagnosticTask = Object.freeze({
  id: "ludo-technologies__pyscn-500",
  baseCommit: "da2236d79042a50fae7f8549791f871fe22af140",
  model: "openai/gpt-6-luna",
  thinking: "medium",
});
export const scopeSha256 = "bde5dbaa38d029b52547a3a52e5b67e4254094c0728b3a98eb136a89c6b2c995";

/** Harbor passes the agent `Task.instruction`, which reads instruction.md as text (CRLF arrives as LF),
 * so check that text's reviewed hash, not the raw file's `statementSha256`. */
export function requireReviewedInstruction(scope: { tasks: readonly { id: string; instructionSha256: string }[] },
    taskId: string, instruction: string): void {
  const expected = scope.tasks.find(row => row.id === taskId);
  if (!expected || sha256(instruction) !== expected.instructionSha256) throw new Error("Task statement differs from the reviewed cohort");
}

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

/** How each decision was made (model, cache, or a recorded fallback reason), so a decision configuration
 * that mostly fell back cannot pass for one that used the decision model. */
export function decisionOutcomes(events: readonly unknown[]) {
  const decisions: Record<string, number> = {};
  const decisionsByPurpose: Record<string, Record<string, number>> = {};
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const { type, reason, purpose } = event as Record<string, unknown>;
    if (type !== "decision" || typeof reason !== "string") continue;
    decisions[reason] = (decisions[reason] ?? 0) + 1;
    if (typeof purpose === "string") {
      const counts = decisionsByPurpose[purpose] ??= {};
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
  }
  return { decisions, decisionsByPurpose };
}

/** Copy evidence out of the run store before Harbor deletes the trial container. */
export async function preserveRunEvidence(runDirectory: string, logs: string): Promise<void> {
  for (const [from, to] of [
    ["events.jsonl", "chungus-events.jsonl"],
    ["attempts/initial/ledger/task-map.json", "chungus-task-map.json"],
    ["attempts/initial/system-control/base-map.jsonl", "chungus-repository-map.jsonl"],
  ] as const) {
    const source = join(runDirectory, from);
    if (existsSync(source)) await copyFile(source, join(logs, to));
  }
}

/** Plain Chungus orchestration for the paired comparison: the research scheduler settings, but no
 * context-selection or tool-output-masking treatment, and no call, round or time cap unless --calls is given. */
export function diagnosticConfig(research: Record<string, unknown>, output: string, calls?: number) {
  const { maxCalls: _calls, maxRounds: _rounds, timeoutMs: _timeout, research: policy, ...base } = research;
  const { context: _context, ...withoutContext } = record(policy ?? {}, "research policy");
  return parseConfig({ ...base, research: withoutContext, output, ...(calls === undefined ? {} : { maxCalls: calls }),
    repo: WHOLE_REPOSITORY_POLICY, models: { default: LUNA } });
}

// No hidden verifier or model-chosen commands are passed to Chungus; the official verifier grades.
// Like native Pi, Chungus may edit anything in the repository.
const WHOLE_REPOSITORY_POLICY = { allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [], checks: [] };
const LUNA = { provider: "openai", id: "gpt-6-luna", thinkingLevel: diagnosticTask.thinking };

/** One benchmark configuration (from benchmarkConditions) on a Harbor task: its own research settings,
 * the whole repository, Luna as the main model, and no call cap unless --calls is given. */
export function benchmarkConfig(condition: Record<string, unknown>, output: string, calls?: number,
  map?: { repository: string; builder: string }) {
  const research = record(condition.research ?? {}, "research policy");
  const systemControl = research.systemControl;
  if ((systemControl !== undefined) !== (map !== undefined))
    throw new Error("A mapped benchmark condition requires an in-trial builder");
  let configured = condition;
  if (map) {
    const [provider, id] = map.builder === "none" ? [] : modelParts(map.builder);
    if (provider !== undefined && provider !== "openai") throw new Error("Harbor map building uses the trial's OpenAI provider");
    const builder = map.builder === "none" ? "none" : { provider, id };
    configured = { ...condition, research: { ...research, systemControl: { ...record(systemControl, "System Control policy"),
      build: { repository: map.repository, builder } } } };
  }
  const config = parseConfig({ ...configured, output, ...(calls === undefined ? {} : { maxCalls: calls }),
    repo: WHOLE_REPOSITORY_POLICY, models: { default: LUNA } });
  if (config.research?.scheduler.earlyStop) throw new Error("Harbor early stopping requires reviewed public checks during the trial");
  return config;
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: "string" }, task: { type: "string" },
    output: { type: "string" }, logs: { type: "string" }, version: { type: "string" },
    calls: { type: "string" }, live: { type: "boolean" },
    // Benchmark runs name the task, mode and configuration; the paired diagnostic uses its defaults.
    "task-id": { type: "string" }, base: { type: "string" }, mode: { type: "string" },
    condition: { type: "string" }, config: { type: "string" },
    "map-builder": { type: "string" }, repository: { type: "string" } }, strict: true });
  if (!values.live || !values.repo || !values.task || !values.output || !values.logs || !values.version)
    throw new Error("Use the reviewed Harbor run with explicit live consent");
  // Optional: without --calls there is no model-turn limit.
  const calls = values.calls === undefined ? undefined : Number(values.calls);
  if (calls !== undefined && (!Number.isSafeInteger(calls) || calls < 1)) throw new Error("--calls must be a positive integer");
  const taskId = values["task-id"] ?? diagnosticTask.id, baseCommit = values.base ?? diagnosticTask.baseCommit;
  const mode = parseMode(values.mode ?? "pi-task-driven");
  if (!mode.startsWith("pi-")) throw new Error("Harbor runs a repository mode");
  const condition = values.condition ?? mode;
  const root = resolve(import.meta.dirname, "../..");
  const scopeBytes = await readFile(join(root, "research/round2/benchmark/swe-rebench-control-cohort.json"));
  if (sha256(scopeBytes) !== scopeSha256) throw new Error("Frozen ordinary task scope changed");
  const task = await readFile(values.task, "utf8");
  requireReviewedInstruction(JSON.parse(scopeBytes.toString("utf8")), taskId, task);
  const logs = resolve(values.logs);
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const builder = values["map-builder"], repository = values.repository;
  if ((builder !== undefined || repository !== undefined) && (!builder || !repository || !values.config))
    throw new Error("An in-trial map requires --map-builder, --repository, and --config");
  const config = values.config
    ? benchmarkConfig(record(JSON.parse(await readFile(values.config, "utf8")), "benchmark condition"), resolve(values.output), calls,
      builder && repository ? { builder, repository } : undefined)
    : diagnosticConfig(JSON.parse(await readFile(join(root, "configs/research.json"), "utf8")), resolve(values.output), calls);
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
    const result = await waitForRun(startRepository(mode as RepositoryMode, config, { repo: values.repo, task, pi,
      expectedBaseCommit: baseCommit, harbor: true }), controller.signal);
    await preserveRunEvidence(result.directory, logs);
    const events = await readBenchmarkEvents(result.directory);
    const usage = events ? diagnosticUsage(events.events) : null;
    const decisions = events ? decisionOutcomes(events.events) : { decisions: null, decisionsByPurpose: null };
    const mapEvent = events?.events.find(event => event && typeof event === "object" &&
      (event as Record<string, unknown>).type === "system_control_trial_map");
    const mapBuild = mapEvent ? record(mapEvent, "map build event").mapBuild : undefined;
    const summary = record(result.summary, "diagnostic outcome");
    const candidateSha256 = typeof summary.candidateSha256 === "string" ? summary.candidateSha256 : null;
    // The run store lives in the trial container; keep the failure reason in the mounted logs.
    const reason = typeof summary.reason === "string" ? summary.reason : null;
    await atomicWrite(join(logs, "chungus-usage.json"), JSON.stringify({ version: values.version, piVersion: VERSION,
      taskId, baseCommit, condition, mode, model: diagnosticTask.model, thinking: diagnosticTask.thinking,
      budgetCalls: calls ?? null, ...(mapBuild === undefined ? {} : { mapBuild }),
      state: result.state, reason, candidateSha256, usage, ...decisions }) + "\n");
    if (!["completed", "budget_exhausted"].includes(result.state))
      throw new Error(`Chungus did not settle a diagnostic attempt (${result.state}${reason ? `: ${reason}` : ""})`);
    if (candidateSha256 !== null) {
      const patch = join(result.directory, "attempts", "initial", "candidate", "change.patch");
      if (await sha256File(patch) !== candidateSha256) throw new Error("Frozen candidate identity changed");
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
