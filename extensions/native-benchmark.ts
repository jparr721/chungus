import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { launch } from "../src/application.ts";
import { runBenchmark } from "../src/benchmark.ts";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import { atomicWrite, sha256 } from "../src/storage/runs.ts";
import type { PiSession } from "../src/pi/session.ts";
import { waitForRun } from "../src/run.ts";
import { preflight } from "../research/round2/benchmark/run.ts";
import type { IndependentGrader } from "../research/round2/benchmark/run.ts";
import { auditSweRebenchControls, bindSweRebenchProvenance, bindSweRebenchWorkspaceAudit, SWEREBENCH_CONTROL_COHORT_SHA256 } from "../research/round2/benchmark/swe-rebench-review.ts";
import type { AuthContext } from "@earendil-works/pi-ai";

export const LCB_SMOKE = Object.freeze({ tasks: 5, repetitions: 1, conditions: 4, attempts: 20, maxCostUsd: 0.5, nominalUsd: 10 });
const expectedModes = ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"];
const expectedIds = new Set(["abc393_b", "abc394_b", "abc394_c", "abc396_c", "abc399_c"]);
const dataRevision = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505:test6.jsonl:bb4c364f71921c4495a6ad15abe1a927350b720009f4933e2e71f8af0f6fd1f5";
const expectedDataset = "livecodebench/code_generation_lite:v6-smoke-sliced";

export interface NativeBenchmarkHandle {
  readonly directory: string;
  readonly result: Promise<{ output: string; report: Awaited<ReturnType<typeof runBenchmark>>; cancelled: boolean }>;
  cancel(): void;
}

interface PreparePaths { root: string; helper: string; preparer: string; oci: string; }

// Resolve assets relative to this installed extension, never the model's or user's current directory.
function benchmarkRoot(moduleDirectory: string, files: readonly string[]) {
  const root = [resolve(moduleDirectory, "../.."), resolve(moduleDirectory, "..")]
    .find(candidate => files.every(file => existsSync(join(candidate, file))));
  if (!root) throw new Error("Benchmark preparation assets are missing. Rebuild the installed Chungus research plugin.");
  return root;
}

export function benchmarkAssets(moduleDirectory = import.meta.dirname): PreparePaths {
  const files = ["research/round2/benchmark/prepare_lcb_smoke.py", "dist/research/round2/benchmark/prepare.js", "dist/src/verification/oci.js"];
  const root = benchmarkRoot(moduleDirectory, files);
  return { root, helper: join(root, files[0]!), preparer: join(root, files[1]!), oci: join(root, files[2]!) };
}

/** The installed Harbor benchmark runner. It checks its own dependencies. */
export function harborRunner(moduleDirectory = import.meta.dirname) {
  const script = "research/round2/benchmark/harbor_benchmark.py";
  const root = benchmarkRoot(moduleDirectory, [script]);
  return { root, script: join(root, script) };
}

/** Discover the Python environment backing the user's already installed Harbor CLI.
 * Do not create another environment or download packages from the plugin. */
export async function harborPython() {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const launcher = join(directory, "harbor");
    try { await access(launcher, constants.X_OK); } catch { continue; }
    const target = await realpath(launcher);
    const info = await stat(target);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("Installed Harbor launcher is not a Python console script");
    const first = (await readFile(target, "utf8")).split("\n", 1)[0] ?? "";
    const interpreter = first.startsWith("#!") ? first.slice(2).trim() : "";
    if (!isAbsolute(interpreter) || !/\/python(?:\d+(?:\.\d+)*)?$/.test(interpreter))
      throw new Error("Cannot identify the Python environment of the installed Harbor CLI");
    await access(interpreter, constants.X_OK);
    return interpreter;
  }
  throw new Error("Harbor is not installed on Pi's PATH");
}

/** Read the actual downloaded release, with no Docker, network or inference. */
export async function inspectSweRebenchInventory(directory: string, cutoffs: Readonly<Record<string, string>> = {}) {
  const relativeHelper = "research/round2/benchmark/inspect_swe_rebench.py";
  const provenanceFile = "research/round2/benchmark/swe-rebench-2026-07-r4-provenance.json";
  const scopeFile = "research/round2/benchmark/swe-rebench-control-cohort.json";
  const workspaceFile = "research/round2/benchmark/swe-rebench-workspace-audit.json";
  const root = benchmarkRoot(import.meta.dirname, [relativeHelper, provenanceFile, scopeFile, workspaceFile]);
  const helper = join(root, relativeHelper);
  const python = await harborPython();
  const { stdout } = await promisify(execFile)(python, ["-B", helper, directory], {
    env: preparationEnvironment(), timeout: 60_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8",
  });
  const provenance: unknown = JSON.parse(await readFile(join(root, provenanceFile), "utf8"));
  const snapshot = checkReleaseIdentity(JSON.parse(stdout), provenance);
  const tasks = snapshot.tasks as unknown[];

  const bound = bindSweRebenchProvenance(snapshot, provenance, cutoffs);
  const workspace = bindSweRebenchWorkspaceAudit(bound.snapshot, await readFile(join(root, workspaceFile)), await readFile(join(root, scopeFile)));
  return { bytes: Buffer.from(JSON.stringify(workspace.snapshot), "utf8"), revision: snapshot.revision as string, tasks: tasks.length,
    workspace: workspace.summary,
    sourceTreeSha256: snapshot.sourceTreeSha256 as string, dateEligible: bound.dateEligible,
    offlineDeclared: tasks.filter(task => obj(task, "Harbor task").offlineDeclared === true).length };
}

/** The inspected release must be the one its shipped provenance data describes: the same dataset, revision and
 * number of tasks, with an exact source tree digest. No Harbor version or task count is fixed in code. */
export function checkReleaseIdentity(rawSnapshot: unknown, rawProvenance: unknown): Record<string, unknown> {
  const snapshot = obj(rawSnapshot, "Harbor inventory"), provenance = obj(rawProvenance, "release provenance");
  if (typeof snapshot.dataset !== "string" || snapshot.dataset !== provenance.dataset ||
      typeof snapshot.revision !== "string" || snapshot.revision !== provenance.revision ||
      !Array.isArray(snapshot.tasks) || !Array.isArray(provenance.tasks) || snapshot.tasks.length !== provenance.tasks.length ||
      typeof snapshot.sourceTreeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.sourceTreeSha256))
    throw new Error("Unexpected inspected SWE-rebench release identity");
  return snapshot;
}

/** Pass no model keys, authentication material or arbitrary environment secrets to the preparation child. */
export function preparationEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST",
    "DOCKER_CERT_PATH", "DOCKER_TLS", "DOCKER_TLS_VERIFY"]) {
    if (source[name] !== undefined) result[name] = source[name];
  }
  return result;
}

function textLine(value: string): string {
  // Terminal escape codes and other control data from subprocesses must not become Pi UI instructions.
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 220);
}

export interface HelperExit { readonly code: number | null; readonly lastLine: string; readonly stderrTail: string }

/** Run a helper process to completion, delivering stdout and stderr line by line. Cancellation sends SIGTERM
 * so the helper can stop its own children and containers, then SIGKILL after 35 s. Rejects when the process
 * cannot start, and (unless `rejectOnAbort` is false) when `signal` aborted; otherwise resolves with its exit. */
export function runHelper(command: string, args: readonly string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; launchMessage: string;
  onStdout?: (line: string) => void; onStderr?: (line: string) => void; rejectOnAbort?: boolean;
  isolatedProcessGroup?: boolean;
}): Promise<HelperExit> {
  const { signal } = options;
  return new Promise((resolvePromise, reject) => {
    if (options.rejectOnAbort !== false && signal.aborted) { reject(signal.reason); return; }
    const isolated = options.isolatedProcessGroup === true && process.platform !== "win32";
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: isolated,
      stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", stderrTail = "", lastLine = "", launchError: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deliver = (line: string, error: boolean) => {
      if (!error && line.trim()) lastLine = line.trim();
      // Progress reaches the Pi UI, and the UI must never affect a benchmark: a failing display is ignored.
      try { (error ? options.onStderr : options.onStdout)?.(line); } catch { /* ignored */ }
    };
    const split = (pending: string, chunk: Buffer, error: boolean) => {
      const rows = (pending + chunk.toString("utf8")).split(/\r\n|\r|\n/);
      const rest = rows.pop()!.slice(-65536);
      for (const row of rows) deliver(row, error);
      return rest;
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = split(stdout, chunk, false); });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
      stderr = split(stderr, chunk, true);
    });
    const forceStop = () => {
      if (isolated && child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* The group may have exited. */ }
      }
      child.kill("SIGKILL");
    };
    const cancel = () => { child.kill("SIGTERM"); timer = setTimeout(forceStop, 35000).unref(); };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.once("error", error => { launchError = error; });
    child.once("close", code => {
      signal.removeEventListener("abort", cancel);
      if (timer) clearTimeout(timer);
      if (timer && isolated) forceStop();
      if (stdout) deliver(stdout, false);
      if (stderr) deliver(stderr, true);
      if (launchError) reject(new Error(`${options.launchMessage}: ${launchError.message}`, { cause: launchError }));
      else if (options.rejectOnAbort !== false && signal.aborted) reject(signal.reason);
      else resolvePromise({ code, lastLine, stderrTail });
    });
  });
}

/** Supervise a Harbor phase independently of trial progress. Two failed probes interrupt the phase. */
export async function runWithHarborDockerWatch<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>,
  probe: (signal: AbortSignal) => Promise<unknown>, intervalMs = 15_000): Promise<T> {
  const outage = new AbortController();
  const finished = new AbortController();
  const runSignal = AbortSignal.any([signal, outage.signal]);
  const watchSignal = AbortSignal.any([runSignal, finished.signal]);
  const watch = async () => {
    let failures = 0;
    try {
      while (!watchSignal.aborted) {
        await delay(intervalMs, undefined, { signal: watchSignal });
        try {
          await probe(watchSignal);
          failures = 0;
        } catch {
          if (watchSignal.aborted) return;
          if (++failures === 2) {
            outage.abort(new Error("Benchmark paused because Docker stopped responding. After Docker recovers, use /chungus benchmark swe-rebench resume."));
          }
        }
      }
    } catch (error) {
      if (!watchSignal.aborted) outage.abort(error);
    }
  };
  const watcher = watch();
  try {
    runSignal.throwIfAborted();
    const result = await run(runSignal);
    runSignal.throwIfAborted();
    return result;
  } finally {
    finished.abort();
    await watcher;
  }
}

const DOCKER_UNAVAILABLE = "Docker is not accessible to the Pi process";

export async function runSmokePreparation(paths: PreparePaths, output: string, cache: string, signal: AbortSignal, onStage: (line: string) => void): Promise<void> {
  signal.throwIfAborted();
  let latestError = "";
  const report = (line: string) => { const clean = textLine(line); if (clean) { try { onStage(clean); } catch { /* UI must not affect a benchmark. */ } } };
  // The preparation helper cooperatively cancels its active child/grader and gives OCI cleanup time.
  const { code } = await runHelper("python3", [paths.helper, "--repo", paths.root, "--preparer", paths.preparer, "--oci-module", paths.oci,
    "--out", output, "--cache-dir", cache, "--max-cost-usd", String(LCB_SMOKE.maxCostUsd)], {
    cwd: paths.root, env: preparationEnvironment(), signal, launchMessage: "Could not launch benchmark preparation",
    onStdout: report, onStderr: line => { if (textLine(line)) latestError = textLine(line); report(line); },
  });
  if (code !== 0) throw new Error(`LiveCodeBench preparation failed${latestError ? `: ${latestError}` : ` (exit ${code})`}`);
}

function obj(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${what}`);
  return value as Record<string, unknown>;
}

async function exactHash(directory: string, file: string, expected: unknown) {
  const path = join(directory, file);
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || await realpath(path) !== path || sha256(await readFile(path)) !== expected)
    throw new Error(`Prepared benchmark artifact changed: ${file}`);
}

/** Validate the fixed benchmark and its successful preflight before any provider dispatch. */
export async function validatePreparedSmoke(directory: string) {
  const readyBytes = await readFile(join(directory, "ready.json"));
  const ready = obj(JSON.parse(readyBytes.toString("utf8")), "smoke readiness marker");
  if (ready.schemaVersion !== 1 || ready.kind !== "lcb-smoke" || ready.dataset !== expectedDataset || ready.datasetRevision !== dataRevision ||
      ready.tasks !== LCB_SMOKE.tasks || ready.conditions !== LCB_SMOKE.conditions || ready.repetitions !== LCB_SMOKE.repetitions ||
      ready.attempts !== LCB_SMOKE.attempts || ready.maxCostUsd !== LCB_SMOKE.maxCostUsd || ready.nominalMaxCostUsd !== LCB_SMOKE.nominalUsd || ready.controlChecks !== 10 ||
      ready.graderId !== `lcb-v6-stdin-smoke-v1:${ready.privateTestsSha256}` || typeof ready.image !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(ready.image))
    throw new Error("LiveCodeBench smoke readiness marker does not match the approved study");
  await Promise.all([
    exactHash(directory, "prepared/manifest.json", ready.manifestSha256),
    exactHash(directory, "prepared/grader-index.json", ready.graderIndexSha256),
    exactHash(directory, "prepared/conditions.json", ready.conditionsSha256),
    exactHash(directory, "grader.mjs", ready.graderSha256),
    exactHash(directory, "private-tests.json", ready.privateTestsSha256),
  ]);
  const manifestFile = join(directory, "prepared/manifest.json"), indexFile = join(directory, "prepared/grader-index.json");
  const plan = await preflight(manifestFile, indexFile);
  if (plan.manifest.graderId !== ready.graderId || plan.attempts !== LCB_SMOKE.attempts || plan.nominalUsd !== LCB_SMOKE.nominalUsd || plan.managerComparison ||
      plan.manifest.repetitions !== 1 || plan.manifest.tasks.length !== LCB_SMOKE.tasks ||
      JSON.stringify(plan.manifest.conditions.map(c => c.mode)) !== JSON.stringify(expectedModes) || plan.manifest.conditions.some(c => c.configFile !== "conditions.json") ||
      plan.configs.some(config => config.sandbox?.image !== ready.image || config.models?.default !== undefined || config.repo !== undefined ||
        config.maxCostUsd !== LCB_SMOKE.maxCostUsd || config.maxCalls !== 20 || config.maxTokens !== 100000 || config.maxRounds !== 4))
    throw new Error("Prepared benchmark conditions differ from the approved smoke study");
  const taskHashes = obj(ready.taskSha256s, "frozen task hashes");
  if (Object.keys(taskHashes).length !== LCB_SMOKE.tasks) throw new Error("Unexpected frozen smoke tasks");
  const actualIds = new Set<string>();
  for (const task of plan.manifest.tasks) {
    if (task.repo !== undefined || !/^case-[a-f0-9]{20}$/.test(task.id) || task.taskFile !== `tasks/${task.id}.json`)
      throw new Error("Unexpected task in the fixed smoke benchmark");
    await exactHash(directory, `prepared/${task.taskFile}`, taskHashes[`prepared/${task.taskFile}`]);
    const request = plan.request(task.id, { path: "not-executed", sha256: "" });
    if (request.kind !== "lcb" || request.dataset !== expectedDataset || request.datasetRevision !== dataRevision ||
        !expectedIds.has(request.vendorId) || actualIds.has(request.vendorId)) throw new Error("Unknown smoke benchmark problem");
    actualIds.add(request.vendorId);
  }
  if (actualIds.size !== expectedIds.size) throw new Error("Incomplete smoke benchmark cohort");
  const grader = await import(pathToFileURL(join(directory, "grader.mjs")).href) as IndependentGrader;
  if (grader.graderId !== ready.graderId || typeof grader.grade !== "function") throw new Error("Independent grader identity mismatch");
  return { plan, grader, manifestFile, readySha256: sha256(readyBytes), graderSha256: ready.graderSha256, image: ready.image };
}

async function fingerprint(paths: PreparePaths) {
  const entries: [string, string][] = [];
  async function walk(path: string) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = join(path, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile() && entry.name.endsWith(".js")) entries.push([relative(paths.root, absolute), sha256(await readFile(absolute))]);
    }
  }
  for (const dir of ["dist/src", "dist/extensions", "dist/research/round2/benchmark"]) await walk(join(paths.root, dir));
  entries.push([relative(paths.root, paths.helper), sha256(await readFile(paths.helper))]);
  return sha256(JSON.stringify(entries));
}

/** Only the fixed non-repository LiveCodeBench smoke cohort can be started here. */
export function startNativeSmokeBenchmark(host: PiSession, options: {
  onStage: (line: string) => void;
  onProgress: (progress: BenchmarkProgress) => void;
}): NativeBenchmarkHandle {
  const paths = benchmarkAssets();
  const directory = join(homedir(), ".cache", "chungus", "benchmarks", "livecodebench-smoke", randomUUID());
  const setup = join(directory, "setup"), output = join(directory, "runs");
  const cache = join(homedir(), ".cache", "chungus", "benchmarks", "datasets");
  const controller = new AbortController();
  const signal = controller.signal;
  const result = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(cache, { recursive: true, mode: 0o700 });
    await runSmokePreparation(paths, setup, cache, signal, options.onStage);
    signal.throwIfAborted();
    const prepared = await validatePreparedSmoke(await realpath(setup));
    const identity = JSON.stringify({ entrypoint: "native-pi-lcb-smoke-v1", piVersion: VERSION,
      implementationSha256: await fingerprint(paths), provider: host.model.provider, model: host.model.id, api: host.model.api,
      thinkingLevel: host.thinkingLevel, maxTokens: host.model.maxTokens, contextWindow: host.model.contextWindow, cost: host.model.cost,
      datasetRevision: dataRevision, graderSha256: prepared.graderSha256, indexSha256: prepared.plan.indexHash,
      readinessSha256: prepared.readySha256, sandboxImage: prepared.image });
    signal.throwIfAborted();
    try { options.onStage("Preflight passed. Starting native model attempts."); } catch { /* UI observation is advisory. */ }
    const report = await runBenchmark({ manifestFile: prepared.manifestFile, output, runnerIdentity: identity,
      // This fixed, tool-free diagnostic can retain independent subsequent observations. A transport
      // error remains ungraded and cannot establish a research verdict.
      graderId: prepared.grader.graderId, signal, onProgress: options.onProgress,
      async execute(input, attemptSignal) {
        attemptSignal.throwIfAborted();
        // The same entry `/chungus` and `chungus run` use; Pi's confirmation above is the consent.
        const handle = await launch(["--mode", input.condition.mode, "--config", input.condition.configFile,
          "--task-file", input.task.taskFile, "--output", input.output], { cwd: paths.root, pi: host });
        input.observeRun(handle.directory);
        return waitForRun(handle, attemptSignal);
      },
      async grade(task, candidate, attemptSignal) { return prepared.grader.grade(prepared.plan.request(task.id, candidate), attemptSignal); },
    });
    return { output, report, cancelled: signal.aborted };
  })();
  return { directory, result, cancel: () => controller.abort(new DOMException("Benchmark cancelled", "AbortError")) };
}

export interface SweRebenchControlHandle {
  readonly directory: string;
  readonly result: Promise<{ audit: Awaited<ReturnType<typeof auditSweRebenchControls>>; cancelled: boolean; interrupted: boolean }>;
  cancel(): void;
}

/** A run label safe in file names, Docker names and reports. */
export function isVersionLabel(version: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(version);
}

export interface HarborBenchmarkHandle {
  readonly directory: string;
  readonly result: Promise<{ report: string }>;
  cancel(): void;
}

/** The benchmark settings file in Pi's folder that a command uses when no `--settings FILE` is given. */
export const BENCHMARK_SETTINGS_FILE = ".chungus-benchmark.json";

/** The benchmark settings file a command passes to the runner: `file` (relative to `cwd`), else the default file in
 * `cwd` if there is one, else none (the runner's own defaults). Only the runner reads it. */
export function benchmarkSettingsFile(cwd: string, file?: string): string | undefined {
  if (file !== undefined) return resolve(cwd, file);
  const found = join(cwd, BENCHMARK_SETTINGS_FILE);
  return existsSync(found) ? found : undefined;
}

/** A decision model a setup uses; its mode says where it is in Pi's catalog. */
export interface DecisionModel {
  readonly mode: "native-classifier" | "chat-json";
  readonly provider: string;
  readonly id: string;
}

/** What the runner says a benchmark settings file runs (`harbor_benchmark.py setups`). */
export interface BenchmarkDescription {
  /** The file the runner read: the user's, or its own defaults. */
  readonly settings: string;
  readonly release: string;
  /** Where the Pi commands create runs. */
  readonly runs: string;
  /** The readiness review's folder, if the settings name one. */
  readonly review: string | null;
  /** Known training cutoffs by provider/id, for the readiness review. */
  readonly cutoffs: Readonly<Record<string, string>>;
  readonly setups: readonly { readonly id: string; readonly decisionModel: DecisionModel | null }[];
  readonly tasks: number; readonly attempts: number; readonly parallel: number; readonly trials: number;
}

const modelName = /^[^/\s]+\/\S+$/;
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function splitModel(name: string): { provider: string; id: string } {
  const slash = name.indexOf("/");
  return { provider: name.slice(0, slash), id: name.slice(slash + 1) };
}

function reply(value: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { parsed = undefined; }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** Check the runner's `setups` reply. */
export function benchmarkDescription(value: string): BenchmarkDescription {
  const row = reply(value);
  const setups = Array.isArray(row.setups) ? row.setups.map(raw => {
    const setup = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const mode = setup.decisionMode, model = setup.decisionModel;
    const decisionModel = mode === null && model === null ? null
      : (mode === "native-classifier" || mode === "chat-json") && typeof model === "string" && modelName.test(model)
        ? { mode, ...splitModel(model) } : undefined;
    return text(setup.id) && decisionModel !== undefined ? { id: setup.id, decisionModel } : undefined;
  }) : [];
  const cutoffs = row.cutoffs && typeof row.cutoffs === "object" && !Array.isArray(row.cutoffs) ? row.cutoffs as Record<string, unknown> : undefined;
  const counts = [row.tasks, row.attempts, row.parallel, row.trials];
  if (!text(row.settings) || !text(row.release) || !text(row.runs) || !(row.review === null || text(row.review)) ||
      !cutoffs || !Object.entries(cutoffs).every(([model, day]) => modelName.test(model) && text(day)) ||
      !setups.length || setups.some(setup => setup === undefined) || !counts.every(positive) ||
      row.trials !== (row.tasks as number) * setups.length * (row.attempts as number))
    throw new Error("The benchmark runner did not describe the benchmark settings. Nothing started.");
  const [tasks, attempts, parallel, trials] = counts as number[];
  return { settings: row.settings as string, release: row.release as string, runs: row.runs as string,
    review: row.review as string | null, cutoffs: cutoffs as Record<string, string>,
    setups: setups as { id: string; decisionModel: DecisionModel | null }[],
    tasks: tasks!, attempts: attempts!, parallel: parallel!, trials: trials! };
}

/** Ask the runner what a benchmark settings file runs; `settings` undefined means the runner's defaults. The runner
 * is the one reader of benchmark settings. It makes no model calls and writes nothing. */
export async function describeHarborBenchmark(settings?: string): Promise<BenchmarkDescription> {
  const { root, script } = harborRunner();
  const python = await harborPython();
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(python, ["-B", script, "setups", ...(settings === undefined ? [] : ["--settings", settings])],
      { cwd: root, env: preparationEnvironment(), timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }));
  } catch (error) {
    const last = String((error as { stderr?: unknown }).stderr ?? "").split("\n").filter(line => line.trim()).at(-1);
    throw new Error(`The benchmark settings were refused: ${textLine(last ?? (error instanceof Error ? error.message : String(error)))}`);
  }
  return benchmarkDescription(stdout);
}

/** Each decision model the setups use, listed once. */
export function decisionModelsOf(description: BenchmarkDescription): DecisionModel[] {
  const found = new Map<string, DecisionModel>();
  for (const { decisionModel } of description.setups) if (decisionModel) found.set(JSON.stringify(decisionModel), decisionModel);
  return [...found.values()];
}

/** What the benchmark runs: the model and thinking level selected in Pi, the hosts its trials may reach, and the
 * environment variables Pi reads the provider keys from. `keys` reaches only the paid phase's environment. */
export interface HarborSelection {
  readonly model: string;
  readonly thinking: string;
  readonly hosts: readonly string[];
  readonly keyEnv: string;
  readonly decisionKeyEnv?: string;
  readonly decisionModels: readonly DecisionModel[];
  readonly keys: Readonly<Record<string, string>>;
}

/** The parts of Pi's model registry the benchmark selection reads. */
export interface SelectionRegistry {
  find(provider: string, id: string): { readonly baseUrl?: string } | undefined;
  findOfType(type: "classifier", provider: string, id: string): { readonly baseUrl?: string } | undefined;
  getProvider(provider: string): { readonly auth: { readonly apiKey?: {
    resolve(input: { ctx: AuthContext; signal: AbortSignal }): Promise<unknown>;
  } } } | undefined;
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

/** The runner's prepare flags for a selection. Keys are never flags. */
export function selectionArgs(selection: HarborSelection): string[] {
  return ["--model", selection.model, "--thinking", selection.thinking,
    ...selection.hosts.flatMap(host => ["--allow-host", host]), "--key-env", selection.keyEnv,
    ...(selection.decisionKeyEnv === undefined ? [] : ["--decision-key-env", selection.decisionKeyEnv])];
}

function modelHost(baseUrl: string | undefined, name: string): string {
  try {
    const host = new URL(baseUrl ?? "").host;
    if (host) return host;
  } catch { /* Reported below. */ }
  throw new Error(`${name} has no base URL in Pi's catalog. Nothing started.`);
}

/** Ask Pi's own auth resolver which environment variable it reads the provider's API key from. The resolver sees a
 * stand-in environment that answers one variable at a time with a marker, never a real value. */
async function providerKeyEnv(registry: SelectionRegistry, provider: string): Promise<string> {
  const auth = registry.getProvider(provider)?.auth.apiKey;
  const asked: string[] = [];
  const marker = (name: string) => `chungus-key-probe:${name}`;
  const probe = async (answer?: string) => {
    const ctx: AuthContext = { fileExists: async () => false, env: async name => {
      if (!asked.includes(name)) asked.push(name);
      return name === answer ? marker(name) : undefined;
    } };
    try {
      const result = await auth!.resolve({ ctx, signal: AbortSignal.timeout(5000) });
      const key = result && typeof result === "object" ? (result as { auth?: { apiKey?: unknown } }).auth?.apiKey : undefined;
      return answer !== undefined && key === marker(answer);
    } catch { return false; }
  };
  if (auth) {
    await probe();
    for (let index = 0; index < asked.length; index++) if (await probe(asked[index])) return asked[index]!;
  }
  throw new Error(`Pi does not name an API key environment variable for ${provider}. Nothing started.`);
}

/** Each provider's key from Pi's logins, under the environment variable the live phase reads it from. */
async function providerKeys(registry: SelectionRegistry, wanted: readonly { provider: string; keyEnv: string }[]) {
  const keys: Record<string, string> = {}, owners: Record<string, string> = {};
  const fetched = new Map<string, string>();
  for (const { provider, keyEnv } of wanted) {
    let key = fetched.get(provider);
    if (key === undefined) {
      key = await registry.getApiKeyForProvider(provider);
      if (!key?.trim()) throw new Error(`No API key for ${provider}: log in with /login in Pi or set ${keyEnv}. Nothing started.`);
      fetched.set(provider, key);
    }
    if (keys[keyEnv] !== undefined && keys[keyEnv] !== key)
      throw new Error(`${owners[keyEnv]} and ${provider} read different keys from ${keyEnv}. Nothing started.`);
    keys[keyEnv] = key;
    owners[keyEnv] = provider;
  }
  return keys;
}

/** Resolve the selected model, plus the decision models the setups use: their hosts in Pi's catalog, the variables
 * Pi reads their keys from, and the keys. The runner allows one decision-model provider. */
export async function resolveHarborSelection(registry: SelectionRegistry, model: { readonly provider: string; readonly id: string; readonly baseUrl?: string },
  thinking: string, decisionModels: readonly DecisionModel[]): Promise<HarborSelection> {
  const name = `${model.provider}/${model.id}`;
  const hosts = new Set([modelHost(model.baseUrl, name)]);
  for (const decision of decisionModels) {
    const label = `${decision.provider}/${decision.id}`;
    const entry = decision.mode === "native-classifier" ? registry.findOfType("classifier", decision.provider, decision.id)
      : registry.find(decision.provider, decision.id);
    if (!entry) throw new Error(`Decision model ${label} is not in Pi's catalog. Nothing started.`);
    hosts.add(modelHost(entry.baseUrl, `Decision model ${label}`));
  }
  const decisionProvider = decisionModels[0]?.provider;
  const keyEnv = await providerKeyEnv(registry, model.provider);
  const decisionKeyEnv = decisionProvider === undefined ? undefined
    : decisionProvider === model.provider ? keyEnv : await providerKeyEnv(registry, decisionProvider);
  const keys = await providerKeys(registry, [{ provider: model.provider, keyEnv },
    ...(decisionProvider === undefined ? [] : [{ provider: decisionProvider, keyEnv: decisionKeyEnv! }])]);
  return { model: name, thinking, hosts: [...hosts], keyEnv, ...(decisionKeyEnv === undefined ? {} : { decisionKeyEnv }),
    decisionModels: [...decisionModels], keys };
}

/** What preparation froze (`harbor_benchmark.py prepare`). */
export interface HarborBenchmarkPlan {
  readonly tasks: number; readonly setups: number; readonly attempts: number; readonly parallel: number; readonly trials: number;
}
/** What a run would still do and its frozen selection (`harbor_benchmark.py resume`). */
export interface HarborBenchmarkResume {
  readonly version: string; readonly parallel: number; readonly remaining: number; readonly controlsPending?: true;
  readonly model: string; readonly thinking: string; readonly decisionModels: readonly string[];
  /** The variables the live phase reads the model's and the decision model's keys from. */
  readonly keyEnv: string; readonly decisionKeyEnv: string | null;
}

/** The keys a prepared run's live phase reads, from Pi's logins, under the variable names its plan froze. */
export function frozenKeys(registry: SelectionRegistry, plan: HarborBenchmarkResume): Promise<Record<string, string>> {
  const decision = plan.decisionModels[0];
  return providerKeys(registry, [{ provider: splitModel(plan.model).provider, keyEnv: plan.keyEnv },
    ...(decision === undefined ? [] : [{ provider: splitModel(decision).provider, keyEnv: plan.decisionKeyEnv! }])]);
}

type BenchmarkPhaseRunner = (phase: "prepare" | "controls" | "live" | "resume" | "report" | "cleanup", args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<string>;

/** The trial count the user confirms must be exactly what preparation froze. */
function benchmarkPlan(value: string): HarborBenchmarkPlan {
  const plan = reply(value);
  const counts = [plan.tasks, plan.setups, plan.attempts, plan.parallel, plan.trials];
  if (!counts.every(positive) || plan.trials !== (plan.tasks as number) * (plan.setups as number) * (plan.attempts as number))
    throw new Error("Benchmark preparation did not report a valid plan. No paid attempts started.");
  const [tasks, setups, attempts, parallel, trials] = counts as number[];
  return { tasks: tasks!, setups: setups!, attempts: attempts!, parallel: parallel!, trials: trials! };
}

function resumePlan(value: string): HarborBenchmarkResume {
  const plan = reply(value);
  const models = Array.isArray(plan.decisionModels) ? plan.decisionModels : undefined;
  if (!text(plan.version) || !isVersionLabel(plan.version) || !positive(plan.parallel) ||
      !Number.isSafeInteger(plan.remaining) || (plan.remaining as number) < 0 ||
      (plan.controlsPending !== undefined && plan.controlsPending !== true) ||
      !text(plan.model) || !modelName.test(plan.model) || !text(plan.thinking) || !text(plan.keyEnv) ||
      !models || !models.every(model => typeof model === "string" && modelName.test(model)) ||
      !(plan.decisionKeyEnv === null || text(plan.decisionKeyEnv)) || (models.length > 0 && !text(plan.decisionKeyEnv)))
    throw new Error("Benchmark resumption did not report a valid plan. No paid attempts started.");
  return { version: plan.version, parallel: plan.parallel as number, remaining: plan.remaining as number,
    ...(plan.controlsPending ? { controlsPending: true as const } : {}), model: plan.model, thinking: plan.thinking as string,
    decisionModels: models as string[], keyEnv: plan.keyEnv as string, decisionKeyEnv: plan.decisionKeyEnv as string | null };
}

type BenchmarkStart =
  | { resume?: false;
      /** The user's benchmark settings file; undefined runs the runner's defaults. */
      settings?: string; version: string; parallel?: number; selection: HarborSelection;
      confirm: (plan: HarborBenchmarkPlan) => Promise<boolean> }
  | { resume: true; parallel?: number;
      /** The model and thinking level selected in Pi now; a run prepared with others is not resumed. */
      selected: { readonly model: string; readonly thinking: string };
      /** The keys the run's live phase reads, under the names its plan froze. */
      keys: (plan: HarborBenchmarkResume) => Promise<Readonly<Record<string, string>>>;
      confirm: (plan: HarborBenchmarkResume) => Promise<boolean> };

/** Both fresh and resumed runs forward provider keys only to the live phase. */
export async function runHarborBenchmarkPhases(options: BenchmarkStart & {
  directory: string; environment: NodeJS.ProcessEnv;
  signal: AbortSignal; onStage: (line: string) => void;
  run: BenchmarkPhaseRunner;
}): Promise<"declined" | "finished"> {
  const { directory, signal, onStage, run } = options;
  const output = ["--output", directory];
  const env = preparationEnvironment(options.environment);
  signal.throwIfAborted();

  async function runTrials(phase: "controls" | "live", args: readonly string[], phaseEnv: NodeJS.ProcessEnv) {
    try {
      await run(phase, args, phaseEnv, signal);
    } catch (error) {
      // The trial helper and its process group have exited. Harbor can leave
      // Compose resources after an interrupted shutdown.
      try {
        await run("cleanup", output, env, new AbortController().signal);
      } catch {
        onStage("Docker cleanup could not finish. Resume after Docker recovers.");
      }
      throw error;
    }
  }

  let parallel: number;
  let keys: Readonly<Record<string, string>>;
  if (options.resume) {
    onStage("Checking the frozen benchmark and counting its remaining trials (no model calls)");
    const plan = resumePlan(await run("resume", output, env, signal));
    signal.throwIfAborted();
    // One benchmark runs one model: resume only with the model and thinking level it was prepared with.
    if (plan.model !== options.selected.model || plan.thinking !== options.selected.thinking)
      throw new Error(`This benchmark was prepared with ${plan.model} · ${plan.thinking}. Select that model and thinking level in Pi ` +
        "to resume it. No paid attempts started.");
    parallel = options.parallel ?? plan.parallel;
    if (plan.remaining === 0 && !plan.controlsPending) {
      await run("report", output, env, signal);
      return "finished";
    }
    keys = await options.keys(plan);
    signal.throwIfAborted();
    if (!await options.confirm({ ...plan, parallel })) return "declined";
    signal.throwIfAborted();
    if (plan.controlsPending) {
      onStage("Resuming the official controls (no model calls)");
      await runTrials("controls", [...output, "--parallel", String(parallel)], env);
    }
    onStage(plan.controlsPending ? "Controls finished. Starting the paid benchmark trials."
      : `Resuming ${plan.remaining} pending benchmark trials.`);
  } else {
    onStage("Preparing every task and setup (no model calls)");
    const plan = benchmarkPlan(await run("prepare", [...output, ...(options.settings === undefined ? [] : ["--settings", options.settings]),
      "--version", options.version, ...selectionArgs(options.selection)], env, signal));
    signal.throwIfAborted();
    parallel = options.parallel ?? plan.parallel;
    if (!await options.confirm({ ...plan, parallel })) return "declined";
    signal.throwIfAborted();
    keys = options.selection.keys;
    onStage(`Running the official controls: ${plan.tasks} tasks × 2 = ${plan.tasks * 2} no-model trials`);
    await runTrials("controls", [...output, "--parallel", String(parallel)], env);
    onStage("Controls finished. Starting the paid benchmark trials.");
  }
  signal.throwIfAborted();
  await runTrials("live", [...output, "--parallel", String(parallel), "--confirm-live"], { ...env, ...keys });
  return "finished";
}

type BenchmarkCredentials = { onStage: (line: string) => void };

function launchHarborBenchmark(directory: string, options: BenchmarkStart & BenchmarkCredentials): HarborBenchmarkHandle {
  const { root, script } = harborRunner();
  const controller = new AbortController();
  const result = (async () => {
    const python = await harborPython();
    const outcome = await runHarborBenchmarkPhases({ ...options, directory, environment: process.env,
      signal: controller.signal,
      async run(phase, args, env, signal) {
        const run = (phaseSignal: AbortSignal) => runHelper(python, ["-B", script, phase, ...args], {
          cwd: root, env, signal: phaseSignal, isolatedProcessGroup: true, launchMessage: "Could not start the Harbor benchmark", onStdout(line) {
            if (/^(control |controls: |trial \d+\/\d+ |trial \S+ could not run|report: )/.test(line.trim())) options.onStage(textLine(line));
          } });
        const exit = phase === "controls" || phase === "live"
          ? await runWithHarborDockerWatch(signal, run, probeSignal => promisify(execFile)(
            "docker", ["info", "--format", "{{.ServerVersion}}"],
            { env: preparationEnvironment(env), signal: probeSignal, timeout: 15_000, killSignal: "SIGKILL" }))
          : await run(signal);
        if (exit.stderrTail.includes(DOCKER_UNAVAILABLE)) throw new Error("Docker is not accessible to Pi. No paid attempts started.");
        if (exit.code !== 0)
          throw new Error(`Harbor benchmark ${phase} failed: ${textLine(exit.stderrTail.split("\n").filter(Boolean).at(-1) ?? "see the run directory")}`);
        return exit.lastLine;
      },
    });
    if (outcome === "declined") throw new Error("Benchmark not started. No paid attempts ran.");
    const report = join(directory, "report.html");
    if (!existsSync(report)) throw new Error("Harbor finished without a benchmark report");
    return { report };
  })();
  return { directory, result, cancel: () => controller.abort(new DOMException("Benchmark cancelled", "AbortError")) };
}

/** Every task × every setup × attempts, through Harbor with the official grader, in a new folder in `runs`. */
export function startNativeHarborBenchmark(options: BenchmarkCredentials & {
  settings?: string; runs: string; version: string; parallel?: number; selection: HarborSelection;
  confirm: (plan: HarborBenchmarkPlan) => Promise<boolean>;
}): HarborBenchmarkHandle {
  if (!isVersionLabel(options.version)) throw new Error("Invalid version label");
  if (options.parallel !== undefined && !positive(options.parallel)) throw new Error("Invalid parallelism");
  return launchHarborBenchmark(join(options.runs, options.version + "-" + randomUUID().slice(0, 8)), options);
}

/** The most recently prepared benchmark run in `runs`, if any. */
export async function latestHarborRun(runs: string): Promise<string | undefined> {
  const entries = existsSync(runs) ? await readdir(runs, { withFileTypes: true }) : [];
  const candidates = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
    const path = join(runs, entry.name);
    const plan = await stat(join(path, "plan.json")).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    return plan?.isFile() ? [{ path, mtime: plan.mtimeMs }] : [];
  }));
  return candidates.flat().sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))[0]?.path;
}

export async function resumeNativeHarborBenchmark(options: BenchmarkCredentials & {
  /** The run to resume, or else the latest prepared run in `runs`. */
  directory?: string; runs?: string; parallel?: number;
  selected: { readonly model: string; readonly thinking: string };
  keys: (plan: HarborBenchmarkResume) => Promise<Readonly<Record<string, string>>>;
  confirm: (plan: HarborBenchmarkResume) => Promise<boolean>;
}): Promise<HarborBenchmarkHandle> {
  if (options.parallel !== undefined && !positive(options.parallel)) throw new Error("Invalid parallelism");
  const directory = options.directory ?? (options.runs === undefined ? undefined : await latestHarborRun(options.runs));
  if (!directory) throw new Error(`No prepared SWE-rebench benchmark was found${options.runs ? ` in ${options.runs}` : ""}.`);
  return launchHarborBenchmark(directory, { ...options, resume: true });
}

/** One progress line from the controls helper, with the total the helper reports. */
export function controlProgress(line: string): string | undefined {
  if (!line.startsWith("CHUNGUS_CONTROL ")) return undefined;
  try {
    const row = obj(JSON.parse(line.slice("CHUNGUS_CONTROL ".length)), "control progress");
    if (Number.isSafeInteger(row.done) && Number.isSafeInteger(row.total) && (row.total as number) > 0 &&
        typeof row.task === "string" && typeof row.kind === "string" && typeof row.state === "string")
      return textLine(`${row.done}/${row.total} · ${row.task} · ${row.kind} · ${row.state}`);
  } catch { /* Ignore malformed or private grader output. */ }
  return undefined;
}

/** Run only the fixed, reviewed no-model Harbor controls on the `release` from the benchmark settings, writing to a
 * new folder in `runs`. No inference keys, model selection or arbitrary task/agent configuration are accepted here. */
export function startSweRebenchControls(options: { release: string; runs: string; onStage: (line: string) => void }): SweRebenchControlHandle {
  const helper = "research/round2/benchmark/run_swe_rebench_controls.py";
  const scope = "research/round2/benchmark/swe-rebench-control-cohort.json";
  const root = benchmarkRoot(import.meta.dirname, [helper, scope, "research/round2/benchmark/inspect_swe_rebench.py"]);
  const directory = join(options.runs, "controls", randomUUID());
  const controller = new AbortController();
  const result = (async () => {
    const scopeBytes = await readFile(join(root, scope));
    if (sha256(scopeBytes) !== SWEREBENCH_CONTROL_COHORT_SHA256) throw new Error("Installed control cohort changed");
    const python = await harborPython();
    controller.signal.throwIfAborted();
    const exit = await runHelper(python, ["-B", join(root, helper), options.release, directory, join(root, scope)], {
      cwd: root, env: preparationEnvironment(), signal: controller.signal, launchMessage: "Could not start Harbor control validation",
      // A cancelled run still audits the controls that settled.
      rejectOnAbort: false,
      onStdout(line) {
        const progress = controlProgress(line);
        if (progress) options.onStage(progress);
      },
    }).then(({ code, stderrTail }) => {
      if (stderrTail.includes(DOCKER_UNAVAILABLE)) throw new Error("Docker is not accessible to Pi. No trials or paid calls started.");
      return code;
    });
    if (!existsSync(join(directory, "control-index.json"))) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw new Error("Harbor controls stopped before a result was recorded");
    }
    const audit = await auditSweRebenchControls(directory, scopeBytes);
    await atomicWrite(join(directory, "control-audit.json"), JSON.stringify(audit, null, 2) + "\n");
    return { audit, cancelled: controller.signal.aborted, interrupted: exit !== 0 || !audit.complete };
  })();
  return { directory, result, cancel: () => controller.abort(new DOMException("Harbor controls cancelled", "AbortError")) };
}
