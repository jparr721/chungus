import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseConfig, parseMode, record, requiredText } from "./config.ts";
import type { Mode } from "./config.ts";
import { resolveRepository } from "./pi/workspace.ts";
import type { RunOutcome } from "./run.ts";
import { atomicWrite, sha256 } from "./storage/runs.ts";
import { accountInferenceEvents, tokenMetrics } from "./usage.ts";
import type { DispatchObservations, TokenMetric } from "./usage.ts";
import { readBenchmarkEvents } from "./benchmark-telemetry.ts";

export interface BenchmarkTask {
  readonly id: string;
  readonly taskFile: string;
  readonly repo?: string;
  readonly baseCommit?: string;
  readonly expectedCandidateSha256?: string;
}

export interface BenchmarkCondition {
  readonly id: string;
  readonly mode: Mode;
  readonly configFile: string;
}

export interface BenchmarkManifest {
  readonly schemaVersion: 1;
  readonly repetitions: number;
  readonly graderId: string;
  readonly tasks: readonly BenchmarkTask[];
  readonly conditions: readonly BenchmarkCondition[];
}

type PublicTask = Omit<BenchmarkTask, "expectedCandidateSha256"> & { readonly taskSha256: string };
type FrozenCondition = BenchmarkCondition & { readonly configSha256: string };

export interface BenchmarkExecution {
  readonly task: PublicTask;
  readonly condition: FrozenCondition;
  readonly repetition: number;
  readonly output: string;
  /** Attach the native RunHandle directory for an optional, read-only observer. */
  readonly observeRun: (directory: string) => void;
}

export interface FrozenCandidate {
  readonly path: string;
  readonly sha256: string;
}

type Grade = "pass" | "fail" | "ungraded";
export interface Usage {
  readonly calls: number | null;
  /** Observed dispatch counts, including partial histories; not a billing receipt. */
  readonly dispatches?: DispatchObservations;
  /** Observed lower bounds even when a complete run total cannot be established. */
  readonly observedTokens?: Readonly<Record<TokenMetric, number>>;
  readonly billedSubtotalUsd: number;
  readonly estimatedSubtotalUsd: number;
  readonly billedCalls: number;
  readonly estimatedCalls: number;
  readonly unknownCostCalls: number | null;
  readonly totalCostUsd: number | null;
  readonly decisionCalls: number | null;
  readonly decisionCostUsd: number | null;
  readonly tokens: Readonly<Record<TokenMetric, number | null>>;
}

export interface Attempt {
  readonly id: string;
  readonly taskId: string;
  readonly conditionId: string;
  readonly repetition: number;
  readonly state: RunOutcome["state"] | "executor_error" | "interrupted" | "not_started";
  readonly runId?: string;
  readonly candidate?: FrozenCandidate;
  readonly elapsedMs: number | null;
  /** Generation and grading times are separated; elapsedMs includes both and freezing. */
  readonly executionMs?: number | null;
  readonly gradingMs?: number | null;
  readonly grade: Grade;
  readonly usage: Usage;
  /** Native model-side termination code, when explicitly reported. */
  readonly termination?: string;
  readonly errorStage?: "execute" | "freeze" | "grade";
}

export interface BenchmarkOptions {
  readonly manifestFile: string;
  readonly output: string;
  readonly runnerIdentity: string;
  readonly graderId: string;
  readonly execute: (input: BenchmarkExecution, signal: AbortSignal) => Promise<RunOutcome>;
  // Evaluator-private information is unavailable to execute, and outcomes never feed subsequent calls.
  readonly grade: (task: BenchmarkTask, candidate: FrozenCandidate, signal: AbortSignal) => Promise<Exclude<Grade, "ungraded">>;
  readonly signal?: AbortSignal;
  /** Stop dispatching new attempts after an unresolved infrastructure or grading error.
   * Existing claims/results remain immutable. A model producing no candidate is a graded fail. */
  readonly stopOnInfrastructureError?: boolean;
  /** Receives a detached snapshot. Observer errors cannot affect experiment execution. */
  readonly onProgress?: (progress: BenchmarkProgress) => void;
}

export type BenchmarkReport = ReturnType<typeof summarize>;

export interface BenchmarkActiveAttempt {
  readonly id: string;
  readonly taskId: string;
  readonly conditionId: string;
  readonly repetition: number;
  readonly state: "executing" | "grading";
  readonly runDirectory?: string;
}

export interface BenchmarkProgress {
  readonly phase: "prepared" | "attempt" | "run" | "grading" | "settled" | "finished";
  readonly planned: number;
  /** All examined attempt positions, including unstarted and interrupted ones. */
  readonly settled: number;
  /** Terminal attempt outcomes, excluding interrupted and unstarted positions. */
  readonly completed: number;
  readonly graded: number;
  readonly elapsedMs: number;
  readonly output: string;
  readonly active?: BenchmarkActiveAttempt;
  readonly report: BenchmarkReport;
}

function fields(value: unknown, label: string, known: readonly string[]): Record<string, unknown> {
  const result = record(value, label);
  for (const key of Object.keys(result)) if (!known.includes(key)) throw new Error(`Unknown ${label} field ${key}`);
  return result;
}

function id(value: unknown, label: string): string {
  const result = requiredText(value, label);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(result)) throw new Error(`Invalid ${label}`);
  return result;
}

export function parseBenchmarkManifest(value: unknown): BenchmarkManifest {
  const row = fields(value, "benchmark", ["schemaVersion", "repetitions", "graderId", "tasks", "conditions"]);
  if (row.schemaVersion !== 1 || typeof row.repetitions !== "number" || !Number.isInteger(row.repetitions) || row.repetitions < 1 || row.repetitions > 100) {
    throw new Error("Benchmark requires schemaVersion 1 and repetitions from 1 to 100");
  }
  if (!Array.isArray(row.tasks) || !row.tasks.length || row.tasks.length > 1000 || !Array.isArray(row.conditions) || row.conditions.length < 2 || row.conditions.length > 32 ||
      row.repetitions * row.tasks.length * row.conditions.length > 10_000) throw new Error("Benchmark requires tasks, at least two conditions, and at most 10000 attempts");
  const tasks = row.tasks.map((value: unknown): BenchmarkTask => {
    const task = fields(value, "task", ["id", "taskFile", "repo", "baseCommit", "expectedCandidateSha256"]);
    if ((task.repo === undefined) !== (task.baseCommit === undefined) || (task.baseCommit !== undefined &&
        (typeof task.baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.baseCommit)))) {
      throw new Error("Repository task requires repo and an exact baseCommit");
    }
    if (task.expectedCandidateSha256 !== undefined && (typeof task.expectedCandidateSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(task.expectedCandidateSha256))) throw new Error("Invalid expectedCandidateSha256");
    return { id: id(task.id, "task id"), taskFile: requiredText(task.taskFile, "taskFile"),
      ...(task.repo === undefined ? {} : { repo: requiredText(task.repo, "repo"), baseCommit: task.baseCommit as string }),
      ...(task.expectedCandidateSha256 === undefined ? {} : { expectedCandidateSha256: task.expectedCandidateSha256 }) };
  });
  const conditions = row.conditions.map((value: unknown): BenchmarkCondition => {
    const condition = fields(value, "condition", ["id", "mode", "configFile"]);
    return { id: id(condition.id, "condition id"), mode: parseMode(requiredText(condition.mode, "mode")),
      configFile: requiredText(condition.configFile, "configFile") };
  });
  if (new Set(tasks.map(({ id }) => id)).size !== tasks.length || new Set(conditions.map(({ id }) => id)).size !== conditions.length) {
    throw new Error("Task and condition IDs must be unique");
  }
  const repository = tasks.some(({ repo }) => repo !== undefined);
  if (tasks.some(({ repo }) => (repo !== undefined) !== repository) || conditions.some(({ mode }) => mode.startsWith("pi-") !== repository)) {
    throw new Error("Keep repository and raw-code tasks in separate paired manifests");
  }
  return { schemaVersion: 1, repetitions: row.repetitions, graderId: requiredText(row.graderId, "graderId"), tasks, conditions };
}

export async function loadBenchmarkManifest(path: string): Promise<BenchmarkManifest> {
  return parseBenchmarkManifest(JSON.parse(await readFile(path, "utf8")) as unknown);
}

function sum(values: readonly (number | null)[]): number | null {
  return values.some((value) => value === null) ? null : values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function unknownUsage(): Usage {
  return { calls: null, billedSubtotalUsd: 0, estimatedSubtotalUsd: 0, billedCalls: 0, estimatedCalls: 0,
    unknownCostCalls: null, totalCostUsd: null, decisionCalls: null, decisionCostUsd: null,
    tokens: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: null } };
}

/** Final totals require a valid terminal event and all corresponding receipts. */
export function usageFromEvents(events: readonly unknown[]): Usage {
  const usage = accountInferenceEvents(events);
  if (!usage) return unknownUsage();
  const { runEndValid, callsStarted, callsPending, billedSubtotalUsd, estimatedSubtotalUsd, billedCalls,
    estimatedCalls, unknownCostReceipts, decisionCallsStarted, unknownRoleCalls, decisionCostUsd } = usage;
  const unknownCostCalls = runEndValid ? callsPending + unknownCostReceipts : null;
  const rolesKnown = runEndValid && unknownRoleCalls === 0;
  return {
    calls: runEndValid ? callsStarted : null,
    dispatches: usage.dispatches,
    observedTokens: Object.fromEntries(tokenMetrics.map(key => [key, usage.tokens[key].known])) as Record<TokenMetric, number>,
    billedSubtotalUsd, estimatedSubtotalUsd, billedCalls, estimatedCalls, unknownCostCalls,
    totalCostUsd: unknownCostCalls === 0 ? billedSubtotalUsd + estimatedSubtotalUsd : null,
    decisionCalls: rolesKnown ? decisionCallsStarted : null,
    decisionCostUsd: rolesKnown ? decisionCostUsd : null,
    tokens: Object.fromEntries(tokenMetrics.map(key => [key,
      runEndValid && callsPending === 0 && usage.tokens[key].unknown === 0 ? usage.tokens[key].known : null])) as Record<TokenMetric, number | null>,
  };
}

async function readUsage(directory: string): Promise<Usage> {
  try {
    const snapshot = await readBenchmarkEvents(directory);
    return snapshot ? usageFromEvents(snapshot.events) : unknownUsage();
  } catch { return unknownUsage(); }
}

function json(value: unknown): string { return JSON.stringify(value, null, 2) + "\n"; }

async function immutableWrite(path: string, contents: Buffer | string): Promise<void> {
  const bytes = typeof contents === "string" ? Buffer.from(contents) : contents;
  try { await writeFile(path, bytes, { flag: "wx", mode: 0o600, flush: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await readFile(path)).equals(bytes)) throw new Error(`Frozen benchmark input changed: ${path}. Use a new output directory.`);
  }
}

async function ensureOutsideRepo(output: string, repo: string): Promise<void> {
  let existing = output;
  for (;;) {
    const actual = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (actual !== undefined) {
      const path = relative(repo, resolve(actual, relative(existing, output)));
      if (!isAbsolute(path) && path !== ".." && !path.startsWith("../") && !path.startsWith("..\\")) {
        throw new Error("Benchmark output must be outside the source repository");
      }
      return;
    }
    existing = dirname(existing);
  }
}

async function prepare(options: BenchmarkOptions) {
  const manifest = await loadBenchmarkManifest(options.manifestFile);
  if (manifest.graderId !== options.graderId) throw new Error("Benchmark grader identity does not match manifest");
  requiredText(options.runnerIdentity, "runnerIdentity");
  const fromManifest = (path: string) => resolve(dirname(options.manifestFile), path);
  const output = resolve(options.output);
  const inputs = join(output, "inputs");
  const tasks: { task: PublicTask; content: Buffer; privateTask: BenchmarkTask }[] = [];
  for (const item of manifest.tasks) {
    const content = await readFile(fromManifest(item.taskFile));
    if (!Buffer.from(content.toString("utf8")).equals(content)) throw new Error(`Task ${item.id} is not UTF-8`);
    const taskSha256 = sha256(content);
    const taskFile = join(inputs, `task-${taskSha256}${item.taskFile.endsWith(".json") ? ".json" : ".txt"}`);
    const repo = item.repo === undefined ? undefined : await resolveRepository(fromManifest(item.repo));
    if (repo) {
      if (repo.base !== item.baseCommit) throw new Error(`Repository base changed for ${item.id}`);
      await ensureOutsideRepo(output, repo.root);
    }
    const task: PublicTask = { id: item.id, taskFile, taskSha256, ...(repo ? { repo: repo.root, baseCommit: repo.base } : {}) };
    tasks.push({ task, content, privateTask: { ...task, expectedCandidateSha256: item.expectedCandidateSha256 } });
  }
  const conditions = await Promise.all(manifest.conditions.map(async (item) => {
    const content = await readFile(fromManifest(item.configFile));
    parseConfig(JSON.parse(content.toString("utf8")) as unknown);
    const configSha256 = sha256(content);
    const condition: FrozenCondition = { ...item, configFile: join(inputs, `config-${configSha256}.json`), configSha256 };
    return { condition, content };
  }));
  const frozen = json({ schemaVersion: 1, repetitions: manifest.repetitions, graderId: options.graderId,
    runnerIdentity: options.runnerIdentity, tasks: tasks.map(({ privateTask }) => privateTask), conditions: conditions.map(({ condition }) => condition) });
  await mkdir(output, { recursive: true, mode: 0o700 });
  await immutableWrite(join(output, "manifest.json"), frozen);
  await mkdir(inputs, { recursive: true, mode: 0o700 });
  for (const { task, content } of tasks) await immutableWrite(task.taskFile, content);
  for (const { condition, content } of conditions) await immutableWrite(condition.configFile, content);
  await mkdir(join(output, "attempts"), { recursive: true, mode: 0o700 });
  return { output, manifest, tasks, conditions, manifestHash: sha256(frozen) };
}

function candidateFilename(mode: Mode): string { return mode.startsWith("pi-") ? "change.patch" : "solution.py"; }

async function freezeCandidate(outcome: RunOutcome, attemptDirectory: string): Promise<FrozenCandidate | undefined> {
  if (outcome.state !== "completed" && outcome.state !== "budget_exhausted") return;
  const summary = outcome.summary && typeof outcome.summary === "object" ? outcome.summary as Record<string, unknown> : {};
  const declared = summary.candidateSha256;
  const filename = candidateFilename(outcome.mode);
  const bytes = await readFile(join(outcome.directory, "attempts", "initial", "candidate", filename)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (declared === undefined || declared === null) {
    if (bytes?.length) throw new Error("Candidate artifact has no declared submission digest");
    return;
  }
  if (typeof declared !== "string" || !bytes?.length || sha256(bytes) !== declared) throw new Error("Candidate submission digest does not match its artifact");
  const path = join(attemptDirectory, filename);
  await immutableWrite(path, bytes);
  return { path, sha256: declared };
}

function observedDispatches(attempts: readonly Attempt[]) {
  const byRole = new Map<string, { started: number; settled: number; failed: number }>();
  let started = 0, settled = 0, failed = 0, unresolved = 0, unknownAttempts = 0;
  for (const attempt of attempts) {
    const counts = attempt.usage.dispatches;
    if (!counts) { unknownAttempts++; continue; }
    started += counts.started; settled += counts.settled; failed += counts.failed; unresolved += counts.unresolved;
    for (const [role, row] of Object.entries(counts.byRole)) {
      const sum = byRole.get(role) ?? { started: 0, settled: 0, failed: 0 };
      sum.started += row.started; sum.settled += row.settled; sum.failed += row.failed;
      byRole.set(role, sum);
    }
  }
  return { started, settled, failed, unresolved, unknownAttempts, byRole: Object.fromEntries(byRole) };
}

function summarize(attempts: readonly Attempt[], conditionIds: readonly string[], plannedPerCondition?: number, stoppedAfterInfrastructureError?: string) {
  const conditions = conditionIds.map((id) => {
    const rows = attempts.filter(({ conditionId }) => conditionId === id);
    const attempted = rows.filter(({ state }) => state !== "not_started");
    const successes = rows.filter(({ grade }) => grade === "pass").length;
    const failures = rows.filter(({ grade }) => grade === "fail").length;
    const totalCostUsd = sum(attempted.map(({ usage }) => usage.totalCostUsd));
    const planned = plannedPerCondition ?? rows.length;
    return { id, planned, attempted: attempted.length, graded: successes + failures, successes, failures,
      ungraded: attempted.length - successes - failures, interrupted: rows.filter(({ state }) => state === "interrupted").length,
      modelProtocolFailures: rows.filter(({ termination }) => termination === "protocol_error").length,
      successRateAmongGraded: successes + failures ? successes / (successes + failures) : null,
      successRateLowerBound: successes / planned, totalCostUsd,
      billedSubtotalUsd: attempted.reduce((total, { usage }) => total + usage.billedSubtotalUsd, 0),
      estimatedSubtotalUsd: attempted.reduce((total, { usage }) => total + usage.estimatedSubtotalUsd, 0),
      billedCalls: attempted.reduce((total, { usage }) => total + usage.billedCalls, 0),
      estimatedCalls: attempted.reduce((total, { usage }) => total + usage.estimatedCalls, 0),
      unknownCostCalls: sum(attempted.map(({ usage }) => usage.unknownCostCalls)),
      costPerSuccessUsd: totalCostUsd !== null && successes > 0 && successes + failures === planned ? totalCostUsd / successes : null,
      calls: sum(attempted.map(({ usage }) => usage.calls)),
      decisionCalls: sum(attempted.map(({ usage }) => usage.decisionCalls)), decisionCostUsd: sum(attempted.map(({ usage }) => usage.decisionCostUsd)),
      tokens: Object.fromEntries(tokenMetrics.map((key) => [key, sum(attempted.map(({ usage }) => usage.tokens[key]))])),
      elapsedMs: sum(attempted.map(({ elapsedMs }) => elapsedMs)),
      executionMs: sum(attempted.map(({ executionMs }) => executionMs ?? null)),
      gradingMs: sum(attempted.map(({ gradingMs }) => gradingMs ?? null)),
      dispatches: observedDispatches(attempted) };
  });
  const key = (task: string, condition: string, repetition: number) => JSON.stringify([task, condition, repetition]);
  const byKey = new Map(attempts.map((attempt) => [key(attempt.taskId, attempt.conditionId, attempt.repetition), attempt]));
  // All ordered, nonduplicated pairwise contrasts; the earlier arm is the control.
  const comparisons = conditionIds.flatMap((baseline, index) => conditionIds.slice(index + 1).map((condition) => {
    let wins = 0, losses = 0, ties = 0, missing = 0;
    for (const control of attempts.filter(({ conditionId }) => conditionId === baseline)) {
      const candidate = byKey.get(key(control.taskId, condition, control.repetition));
      if (!candidate || control.grade === "ungraded" || candidate.grade === "ungraded") missing++;
      else if (candidate.grade === control.grade) ties++;
      else if (candidate.grade === "pass") wins++;
      else losses++;
    }
    const paired = wins + losses + ties;
    return { baseline, condition, paired, missing: plannedPerCondition === undefined ? missing : plannedPerCondition - paired,
      wins, losses, ties, successRateDifference: paired ? (wins - losses) / paired : null };
  }));
  return { attempts, conditions, comparisons, ...(stoppedAfterInfrastructureError ? { stoppedAfterInfrastructureError } : {}) };
}

/** Sequential paired execution. Never silently re-run an already claimed or interrupted attempt. */
export async function runBenchmark(options: BenchmarkOptions) {
  const startedAt = performance.now();
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const { output, manifest, tasks, conditions, manifestHash } = await prepare(options);
  const attempts: Attempt[] = [];
  const conditionIds = conditions.map(({ condition }) => condition.id);
  const plannedPerCondition = tasks.length * manifest.repetitions;
  const planned = plannedPerCondition * conditions.length;
  let stoppedAfterInfrastructureError: string | undefined;
  function progress(phase: BenchmarkProgress["phase"], active?: BenchmarkActiveAttempt) {
    if (!options.onProgress) return;
    try {
      options.onProgress(structuredClone({ phase, planned, settled: attempts.length,
        completed: attempts.filter(({ state }) => state !== "not_started" && state !== "interrupted").length,
        graded: attempts.filter(({ grade }) => grade !== "ungraded").length,
        elapsedMs: performance.now() - startedAt, output, active,
        report: summarize(attempts, conditionIds, plannedPerCondition, stoppedAfterInfrastructureError) }));
    } catch { /* Telemetry must not alter the experiment or its persisted observations. */ }
  }
  function settle(result: Attempt) {
    attempts.push(result);
    if (options.stopOnInfrastructureError && (result.errorStage !== undefined ||
      result.state === "infra_error" || result.state === "unsupported" || result.state === "executor_error"))
      stoppedAfterInfrastructureError ??= result.id;
    progress("settled");
  }
  progress("prepared");
  for (let repetition = 1; repetition <= manifest.repetitions; repetition++) {
    for (const [taskIndex, { task, privateTask }] of tasks.entries()) {
      // Alternate ordering to avoid systematically putting one condition first.
      const order = (repetition + taskIndex) % 2 ? conditions : [...conditions].reverse();
      for (const { condition } of order) {
        const id = sha256(JSON.stringify([manifestHash, task.id, condition.id, repetition]));
        const directory = join(output, "attempts", id), resultPath = join(directory, "result.json");
        const entry = { id, taskId: task.id, conditionId: condition.id, repetition };
        const pending = (state: "interrupted" | "not_started"): Attempt => ({ ...entry, state, grade: "ungraded", elapsedMs: null, usage: unknownUsage() });
        const previous = await readFile(resultPath, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (previous !== undefined) {
          const result = JSON.parse(previous) as Attempt;
          if (result.id !== id || result.taskId !== task.id || result.conditionId !== condition.id || result.repetition !== repetition) throw new Error("Mismatched persisted attempt");
          if (result.candidate && (result.candidate.path !== join(directory, candidateFilename(condition.mode)) ||
            sha256(await readFile(result.candidate.path)) !== result.candidate.sha256)) throw new Error("Frozen benchmark candidate changed");
          settle(result);
          continue;
        }
        if (signal.aborted || stoppedAfterInfrastructureError !== undefined) {
          const claimed = await realpath(directory).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          });
          settle(pending(claimed ? "interrupted" : "not_started"));
          continue;
        }
        if (task.repo && (await resolveRepository(task.repo)).base !== task.baseCommit) throw new Error(`Repository base changed for ${task.id}`);
        if (sha256(await readFile(task.taskFile)) !== task.taskSha256 || sha256(await readFile(condition.configFile)) !== condition.configSha256) {
          throw new Error("Frozen task or condition changed");
        }
        const claimed = await mkdir(directory, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") return false;
          throw error;
        });
        if (!claimed) { settle(pending("interrupted")); continue; }
        await atomicWrite(join(directory, "started.json"), json(entry));
        let active: BenchmarkActiveAttempt = { ...entry, state: "executing" };
        let observing = true;
        progress("attempt", active);
        const runsOutput = join(directory, "runs");
        function observeRun(runDirectory: string) {
          if (!observing || active.state !== "executing" || active.runDirectory) return;
          const normalized = resolve(runDirectory);
          const path = relative(runsOutput, normalized);
          if (!path || isAbsolute(path) || path === ".." || path.startsWith("../") || path.startsWith("..\\")) return;
          active = { ...active, runDirectory: normalized };
          progress("run", active);
        }
        let result: Attempt = { ...pending("interrupted"), state: "executor_error" };
        const start = performance.now();
        let stage: NonNullable<Attempt["errorStage"]> = "execute";
        let gradingStarted: number | undefined;
        try {
          signal.throwIfAborted();
          // Explicit projection: no grading fields or manifest are handed to the workload.
          const outcome = await options.execute({ task, condition, repetition, output: runsOutput, observeRun }, signal);
          if (!active.runDirectory) observeRun(outcome.directory);
          const summary = outcome.summary && typeof outcome.summary === "object" ? outcome.summary as Record<string, unknown> : {};
          const termination = typeof summary.termination === "string" && /^[a-z_]{1,80}$/.test(summary.termination) ? summary.termination : undefined;
          result = { ...result, state: outcome.state, runId: outcome.id, executionMs: performance.now() - start, usage: await readUsage(outcome.directory),
            ...(termination ? { termination } : {}) };
          if (outcome.mode !== condition.mode) throw new Error("Executor returned the wrong condition");
          stage = "freeze";
          const candidate = await freezeCandidate(outcome, directory);
          if (candidate) {
            result = { ...result, candidate };
            if (!signal.aborted) {
              stage = "grade";
              gradingStarted = performance.now();
              active = { ...active, state: "grading" };
              progress("grading", active);
              const grade = await options.grade(privateTask, candidate, signal);
              if (grade !== "pass" && grade !== "fail") throw new Error("Invalid grader result");
              if (sha256(await readFile(candidate.path)) !== candidate.sha256) throw new Error("Grader modified the frozen candidate");
              result = { ...result, grade };
            }
          } else if (outcome.state === "completed" || outcome.state === "budget_exhausted") result = { ...result, grade: "fail" };
        } catch {
          // The call may have incurred cost. Keep its claim and any known run/usage, without claiming success.
          result = { ...result, errorStage: stage };
          if (stage === "execute") {
            result = { ...result, executionMs: result.executionMs ?? performance.now() - start,
              usage: active.runDirectory ? await readUsage(active.runDirectory) : result.usage };
          }
        }
        observing = false;
        const ended = performance.now();
        result = { ...result, elapsedMs: ended - start,
          gradingMs: gradingStarted === undefined ? 0 : ended - gradingStarted };
        await atomicWrite(resultPath, json(result));
        settle(result);
      }
    }
  }
  const report = summarize(attempts, conditionIds, plannedPerCondition, stoppedAfterInfrastructureError);
  await atomicWrite(join(output, "report.json"), json(report));
  progress("finished");
  return report;
}
