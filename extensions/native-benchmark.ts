import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { launch } from "../src/application.ts";
import { runBenchmark } from "../src/benchmark.ts";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import { atomicWrite, sha256, sha256File } from "../src/storage/runs.ts";
import type { PiSession } from "../src/pi/session.ts";
import { waitForRun } from "../src/run.ts";
import { preflight } from "../research/round2/benchmark/run.ts";
import type { IndependentGrader } from "../research/round2/benchmark/run.ts";
import { auditSweRebenchCandidate, auditSweRebenchControls, bindSweRebenchProvenance, bindSweRebenchWorkspaceAudit, SWEREBENCH_CONTROL_COHORT_SHA256, SWEREBENCH_STORAGE_BYTES } from "../research/round2/benchmark/swe-rebench-review.ts";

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

/** Discover the Python environment backing the user's already installed Harbor CLI.
 * Do not create another environment or download packages from the plugin. */
async function harborPython() {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const launcher = join(directory, "harbor");
    try { await access(launcher, constants.X_OK); } catch { continue; }
    const target = await realpath(launcher);
    const info = await stat(target);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("Installed Harbor launcher is not a Python console script");
    const first = (await readFile(target, "utf8")).split("\n", 1)[0] ?? "";
    const interpreter = first.startsWith("#!") ? first.slice(2).trim() : "";
    if (!isAbsolute(interpreter) || !/\/python(?:\d+(?:\.\d+)*)?$/.test(interpreter))
      throw new Error("Cannot identify the Python environment of the installed Harbor 0.27.0 CLI");
    await access(interpreter, constants.X_OK);
    return interpreter;
  }
  throw new Error("Harbor is not installed on Pi's PATH");
}

/** Read the actual downloaded release, with no Docker, network or inference. */
export async function inspectSweRebenchInventory(directory: string) {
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
  const snapshot = obj(JSON.parse(stdout), "Harbor inventory");
  if (snapshot.dataset !== "ibragim-badertdinov/swe-rebench-07-2026" || snapshot.revision !== "2026-07-r4" ||
      snapshot.harborVersion !== "0.27.0" || !Array.isArray(snapshot.tasks) || snapshot.tasks.length !== 111 ||
      typeof snapshot.sourceTreeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.sourceTreeSha256))
    throw new Error("Unexpected inspected SWE-rebench release identity");

  const bound = bindSweRebenchProvenance(snapshot, JSON.parse(await readFile(join(root, provenanceFile), "utf8")));
  const workspace = bindSweRebenchWorkspaceAudit(bound.snapshot, await readFile(join(root, workspaceFile)), await readFile(join(root, scopeFile)));
  return { bytes: Buffer.from(JSON.stringify(workspace.snapshot), "utf8"), revision: snapshot.revision, tasks: snapshot.tasks.length,
    workspace: workspace.summary,
    sourceTreeSha256: snapshot.sourceTreeSha256, dateEligible: bound.dateEligible,
    offlineDeclared: snapshot.tasks.filter(task => obj(task, "Harbor task").offlineDeclared === true).length };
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

export async function runSmokePreparation(paths: PreparePaths, output: string, cache: string, signal: AbortSignal, onStage: (line: string) => void): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("python3", [paths.helper, "--repo", paths.root, "--preparer", paths.preparer, "--oci-module", paths.oci,
      "--out", output, "--cache-dir", cache, "--max-cost-usd", String(LCB_SMOKE.maxCostUsd)], {
      cwd: paths.root, env: preparationEnvironment(), stdio: ["ignore", "pipe", "pipe"],
    });
    let latestError = "", stdout = "", stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = (line: string) => { const clean = textLine(line); if (clean) { try { onStage(clean); } catch { /* UI must not affect a benchmark. */ } } };
    const append = (chunk: Buffer, error: boolean) => {
      const data = (error ? stderr : stdout) + chunk.toString("utf8");
      const rows = data.split(/\r\n|\r|\n/);
      const rest = rows.pop()!.slice(-4096);
      if (error) stderr = rest; else stdout = rest;
      for (const row of rows) {
        if (error && textLine(row)) latestError = textLine(row);
        report(row);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => append(chunk, false));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, true));
    const abort = () => {
      // The preparation helper cooperatively cancels its active child/grader and gives OCI cleanup time.
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), 35000).unref();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    let launchError: Error | undefined;
    child.once("error", error => { launchError = error; });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
      if (stdout) report(stdout);
      if (stderr) { latestError = textLine(stderr) || latestError; report(stderr); }
      if (signal.aborted) reject(signal.reason);
      else if (launchError) reject(new Error(`Could not launch benchmark preparation: ${launchError.message}`));
      else if (code !== 0) reject(new Error(`LiveCodeBench preparation failed${latestError ? `: ${latestError}` : ` (exit ${code})`}`));
      else resolvePromise();
    });
  });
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
        const handle = await launch(["--mode", input.condition.mode, "--config", input.condition.configFile,
          "--task-file", input.task.taskFile, "--output", input.output, "--live"], { cwd: paths.root, pi: host });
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

export const HARBOR_DIAGNOSTIC = Object.freeze({
  provider: "openai", model: "gpt-6-luna", thinking: "medium",
  // No default model-turn limit: both arms run until they finish unless --calls is given.
  calls: undefined as number | undefined,
  task: "ludo-technologies__pyscn-500",
});
export interface HarborDiagnosticHandle {
  readonly directory: string;
  readonly result: Promise<{ report: string }>;
  cancel(): void;
}

type DiagnosticPhase = "prepare" | "controls" | "live";
type PhaseRunner = (phase: DiagnosticPhase, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<void>;

/** No credential is passed to either preparation or the no-model controls. */
export async function runHarborDiagnosticPhases(options: {
  directory: string; release: string; version: string; calls?: number; environment: NodeJS.ProcessEnv;
  signal: AbortSignal; onStage: (line: string) => void; run: PhaseRunner;
}): Promise<void> {
  const { directory, release, version, calls, signal, onStage, run, environment } = options;
  const key = environment.OPENAI_API_KEY;
  if (!key?.trim()) throw new Error("No OpenAI API key: log in to OpenAI in Pi (/login) or set OPENAI_API_KEY. No paid attempts started.");
  const env = preparationEnvironment(environment);
  signal.throwIfAborted();
  onStage("Preparing the reviewed SWE-rebench diagnostic");
  await run("prepare", ["--release", release, "--output", directory, "--version", version,
    ...(calls === undefined ? [] : ["--calls", String(calls)])], env, signal);
  signal.throwIfAborted();
  onStage("Validating the official no-model controls");
  await run("controls", ["--output", directory], env, signal);
  signal.throwIfAborted();
  onStage("Controls passed. Starting the paired native model trials.");
  await run("live", ["--output", directory, "--confirm-live"], { ...env, OPENAI_API_KEY: key }, signal);
}

/** The interactive extension starts the same frozen Harbor diagnostic that
 * the standalone driver supports. Harbor, not the active Pi conversation,
 * owns the two independent trials and the official grader. */
export function startNativeHarborDiagnostic(options: {
  version: string; calls?: number; onStage: (line: string) => void;
  /** The OpenAI key Pi resolved from its own login; falls back to OPENAI_API_KEY. */
  apiKey?: string;
}): HarborDiagnosticHandle {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(options.version) ||
      (options.calls !== undefined && (!Number.isSafeInteger(options.calls) || options.calls < 1)))
    throw new Error("Invalid diagnostic version or model-turn budget");
  const helper = "research/round2/benchmark/harbor_pair.py";
  const root = benchmarkRoot(import.meta.dirname, [helper, "research/round2/benchmark/harbor_agent.py",
    "research/round2/benchmark/harbor-report.mjs", "dist/src/harbor-diagnostic.js", "dist/src/harbor-bun.lock"]);
  const cache = join(homedir(), ".cache", "chungus", "benchmarks");
  const directory = join(cache, "swe-rebench-july-2026", "diagnostics", randomUUID());
  const controller = new AbortController();
  const result = (async () => {
    const python = await harborPython();
    await runHarborDiagnosticPhases({ directory, release: join(cache, "swe-rebench-07-2026"),
      version: options.version, calls: options.calls,
      environment: options.apiKey?.trim() ? { ...process.env, OPENAI_API_KEY: options.apiKey } : process.env,
      signal: controller.signal, onStage: options.onStage,
      async run(phase, args, env, signal) {
        await new Promise<void>((resolvePromise, reject) => {
          signal.throwIfAborted();
          const child = spawn(python, ["-B", join(root, helper), phase, ...args],
            { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
          let buffer = "", stderr = "", launchError: Error | undefined;
          let timer: ReturnType<typeof setTimeout> | undefined;
          child.stdout.on("data", (chunk: Buffer) => {
            const lines = (buffer + chunk.toString("utf8")).split("\n");
            buffer = lines.pop()!.slice(-4096);
            for (const line of lines) {
              if (/^Starting Harbor (nop|oracle|pi|chungus)$/.test(line.trim()) ||
                  /^(nop|oracle|pi|chungus): reward (0|1|None)(?:\.0)?$/.test(line.trim()))
                options.onStage(textLine(line));
            }
          });
          child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
          const cancel = () => {
            child.kill("SIGTERM");
            timer = setTimeout(() => child.kill("SIGKILL"), 35000).unref();
          };
          signal.addEventListener("abort", cancel, { once: true });
          if (signal.aborted) cancel();
          child.once("error", error => { launchError = error; });
          child.once("close", code => {
            signal.removeEventListener("abort", cancel);
            if (timer) clearTimeout(timer);
            if (signal.aborted) { reject(signal.reason); return; }
            if (launchError) { reject(new Error("Could not start the Harbor diagnostic")); return; }
            if (stderr.includes("Docker is not accessible to the Pi process")) {
              reject(new Error("Docker is not accessible to Pi. No paid attempts started.")); return;
            }
            if (code !== 0) { reject(new Error(`Harbor diagnostic ${phase} failed. Inspect the local trial artifacts.`)); return; }
            resolvePromise();
          });
        });
      },
    });
    const report = join(directory, "report.html");
    if (!existsSync(report)) throw new Error("Harbor finished without a diagnostic report");
    return { report };
  })();
  return { directory, result, cancel: () => controller.abort(new DOMException("Diagnostic cancelled", "AbortError")) };
}

/** The full benchmark's chosen defaults; `--attempts` and `--parallel` override them. */
export const HARBOR_BENCHMARK = Object.freeze({ attempts: 3, parallel: 4 });

export interface HarborBenchmarkPlan { readonly tasks: number; readonly conditions: number; readonly attempts: number; readonly trials: number }
type BenchmarkPhaseRunner = (phase: DiagnosticPhase, args: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<string>;

/** Full benchmark: prepare (no model calls), confirm the exact trial count, run the official controls
 * (no model calls), then the paid trials. Only the live phase receives the provider keys. */
export async function runHarborBenchmarkPhases(options: {
  directory: string; release: string; version: string; attempts: number; parallel: number; environment: NodeJS.ProcessEnv;
  openaiKey?: string; decisionKey?: string; signal: AbortSignal; onStage: (line: string) => void;
  confirm: (plan: HarborBenchmarkPlan) => Promise<boolean>; run: BenchmarkPhaseRunner;
}): Promise<"declined" | "finished"> {
  const { directory, release, version, attempts, parallel, signal, onStage, run } = options;
  if (!options.openaiKey?.trim()) throw new Error("No OpenAI API key: log in to OpenAI in Pi (/login). No paid attempts started.");
  if (!options.decisionKey?.trim()) throw new Error("No TypeSafe API key: log in to TypeSafe in Pi (/login typesafe). No paid attempts started.");
  const env = preparationEnvironment(options.environment);
  onStage("Preparing every reviewed task and configuration (no model calls)");
  const plan = JSON.parse(await run("prepare", ["--release", release, "--output", directory, "--version", version,
    "--attempts", String(attempts)], env, signal)) as HarborBenchmarkPlan;
  signal.throwIfAborted();
  if (!await options.confirm(plan)) return "declined";
  onStage("Running the official controls for every task (no model calls)");
  await run("controls", ["--output", directory, "--parallel", String(parallel)], env, signal);
  signal.throwIfAborted();
  onStage("Controls finished. Starting the paid benchmark trials.");
  await run("live", ["--output", directory, "--parallel", String(parallel), "--confirm-live"],
    { ...env, OPENAI_API_KEY: options.openaiKey, TYPESAFE_API_KEY: options.decisionKey }, signal);
  return "finished";
}

/** Every reviewed task × every configuration × attempts, through Harbor with the official grader. */
export function startNativeHarborBenchmark(options: {
  version: string; attempts: number; parallel: number; apiKey?: string; decisionKey?: string;
  onStage: (line: string) => void; confirm: (plan: HarborBenchmarkPlan) => Promise<boolean>;
}): HarborDiagnosticHandle {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(options.version) || !Number.isSafeInteger(options.attempts) || options.attempts < 1 ||
      !Number.isSafeInteger(options.parallel) || options.parallel < 1) throw new Error("Invalid version, attempts or parallelism");
  const helper = "research/round2/benchmark/harbor_benchmark.py";
  const root = benchmarkRoot(import.meta.dirname, [helper, "research/round2/benchmark/harbor_agent.py", "research/round2/benchmark/harbor-conditions.mjs",
    "dist/src/harbor-diagnostic.js", "dist/src/harbor-bun.lock"]);
  const cache = join(homedir(), ".cache", "chungus", "benchmarks");
  const directory = join(cache, "swe-rebench-july-2026", "benchmarks", options.version + "-" + randomUUID().slice(0, 8));
  const controller = new AbortController();
  const result = (async () => {
    const python = await harborPython();
    const outcome = await runHarborBenchmarkPhases({ directory, release: join(cache, "swe-rebench-07-2026"), version: options.version,
      attempts: options.attempts, parallel: options.parallel, environment: process.env, openaiKey: options.apiKey,
      decisionKey: options.decisionKey, signal: controller.signal, onStage: options.onStage, confirm: options.confirm,
      run: (phase, args, env, signal) => new Promise<string>((resolvePromise, reject) => {
        signal.throwIfAborted();
        const child = spawn(python, ["-B", join(root, helper), phase, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let buffer = "", last = "", stderr = "", launchError: Error | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        child.stdout.on("data", (chunk: Buffer) => {
          const lines = (buffer + chunk.toString("utf8")).split("\n");
          buffer = lines.pop()!.slice(-65536);
          for (const line of lines) {
            if (line.trim()) last = line.trim();
            if (/^(control |controls: |trial \d+\/\d+ |trial \S+ could not run|report: )/.test(line.trim())) options.onStage(textLine(line));
          }
        });
        child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
        const cancel = () => { child.kill("SIGTERM"); timer = setTimeout(() => child.kill("SIGKILL"), 35000).unref(); };
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        child.once("error", error => { launchError = error; });
        child.once("close", code => {
          signal.removeEventListener("abort", cancel);
          if (timer) clearTimeout(timer);
          if (signal.aborted) { reject(signal.reason); return; }
          if (launchError) { reject(new Error("Could not start the Harbor benchmark")); return; }
          if (code !== 0) { reject(new Error(`Harbor benchmark ${phase} failed: ${textLine(stderr.split("\n").filter(Boolean).at(-1) ?? "see the run directory")}`)); return; }
          resolvePromise(buffer.trim() || last);
        });
      }),
    });
    if (outcome === "declined") throw new Error("Benchmark not started. No paid attempts ran.");
    const report = join(directory, "report.html");
    if (!existsSync(report)) throw new Error("Harbor finished without a benchmark report");
    return { report };
  })();
  return { directory, result, cancel: () => controller.abort(new DOMException("Benchmark cancelled", "AbortError")) };
}

/** Run only the fixed, reviewed no-model Harbor controls. No inference keys,
 * model selection or arbitrary task/agent configuration are accepted here. */
export function startSweRebenchControls(options: { onStage: (line: string) => void }): SweRebenchControlHandle {
  const helper = "research/round2/benchmark/run_swe_rebench_controls.py";
  const scope = "research/round2/benchmark/swe-rebench-control-cohort.json";
  const root = benchmarkRoot(import.meta.dirname, [helper, scope, "research/round2/benchmark/inspect_swe_rebench.py"]);
  const dataRoot = join(homedir(), ".cache", "chungus", "benchmarks");
  const directory = join(dataRoot, "swe-rebench-july-2026", "controls", randomUUID());
  const controller = new AbortController();
  const result = (async () => {
    const scopeBytes = await readFile(join(root, scope));
    if (sha256(scopeBytes) !== SWEREBENCH_CONTROL_COHORT_SHA256) throw new Error("Installed control cohort changed");
    const python = await harborPython();
    controller.signal.throwIfAborted();
    const exit = await new Promise<number | null>((resolvePromise, reject) => {
      const child = spawn(python, ["-B", join(root, helper), join(dataRoot, "swe-rebench-07-2026"), directory, join(root, scope)],
        { cwd: root, env: preparationEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let buffer = "", stderr = "", launchError: Error | undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        const lines = (buffer + chunk.toString("utf8")).split("\n");
        buffer = lines.pop()!.slice(-4096);
        for (const line of lines) {
          if (!line.startsWith("CHUNGUS_CONTROL ")) continue;
          try {
            const row = obj(JSON.parse(line.slice("CHUNGUS_CONTROL ".length)), "control progress");
            if (Number.isInteger(row.done) && row.total === 48 && typeof row.task === "string" &&
                typeof row.kind === "string" && typeof row.state === "string") {
              options.onStage(textLine(`${row.done}/48 · ${row.task} · ${row.kind} · ${row.state}`));
            }
          } catch { /* Ignore malformed or private grader output. */ }
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
      const cancel = () => {
        child.kill("SIGTERM");
        timer = setTimeout(() => child.kill("SIGKILL"), 35000).unref();
      };
      controller.signal.addEventListener("abort", cancel, { once: true });
      if (controller.signal.aborted) cancel();
      child.once("error", error => { launchError = error; });
      child.once("close", code => {
        controller.signal.removeEventListener("abort", cancel);
        if (timer) clearTimeout(timer);
        if (launchError) { reject(new Error("Could not start Harbor control validation")); return; }
        if (stderr.includes("Docker is not accessible to the Pi process")) {
          reject(new Error("Docker is not accessible to Pi. No trials or paid calls started.")); return;
        }
        resolvePromise(code);
      });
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

/** Independently grade an existing frozen candidate for a reviewed ordinary
 * SWE-rebench task. This does not generate model requests, grant repository
 * tools, inspect the candidate's hidden test results, or launch a study. */
export async function gradeSweRebenchCandidate(task: { id: string; baseCommit: string },
  candidate: { path: string; sha256: string }, signal: AbortSignal) {
  const helper = "research/round2/benchmark/grade_swe_rebench_candidate.py";
  const scope = "research/round2/benchmark/swe-rebench-control-cohort.json";
  const root = benchmarkRoot(import.meta.dirname, [helper, scope, "research/round2/benchmark/run_swe_rebench_controls.py"]);
  const scopeBytes = await readFile(join(root, scope));
  if (sha256(scopeBytes) !== SWEREBENCH_CONTROL_COHORT_SHA256) throw new Error("Installed control cohort changed");
  const manifest = obj(JSON.parse(scopeBytes.toString("utf8")), "control cohort");
  if (!Array.isArray(manifest.tasks) || !manifest.tasks.some(row => obj(row, "control task").id === task.id))
    throw new Error("Candidate task outside the frozen ordinary-engineering cohort");
  const candidateInfo = await stat(candidate.path);
  if (!/^[a-f0-9]{40}$/.test(task.baseCommit) || !/^[a-f0-9]{64}$/.test(candidate.sha256) ||
      !candidateInfo.isFile() || candidateInfo.size > SWEREBENCH_STORAGE_BYTES || await realpath(candidate.path) !== resolve(candidate.path) ||
      await sha256File(candidate.path, SWEREBENCH_STORAGE_BYTES) !== candidate.sha256) throw new Error("Candidate identity or frozen digest changed");
  const dataRoot = join(homedir(), ".cache", "chungus", "benchmarks");
  const directory = join(dataRoot, "swe-rebench-july-2026", "candidate-grades", randomUUID());
  const python = await harborPython();
  signal.throwIfAborted();
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(python, ["-B", join(root, helper), join(dataRoot, "swe-rebench-07-2026"),
      join(root, scope), task.id, candidate.path, candidate.sha256, directory],
      { cwd: root, env: preparationEnvironment(), stdio: ["ignore", "ignore", "ignore"] });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), 35000).unref();
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.once("error", () => reject(new Error("Could not launch independent Harbor candidate grader")));
    child.once("close", code => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(`Harbor candidate grader did not settle. Artifacts: ${directory}`));
      else resolvePromise();
    });
  });
  const receipt = await auditSweRebenchCandidate(directory, scopeBytes, {
    taskId: task.id, baseCommit: task.baseCommit, candidateSha256: candidate.sha256,
  });
  if (sha256(await readFile(candidate.path)) !== candidate.sha256) throw new Error("Frozen candidate changed during grading");
  await atomicWrite(join(directory, "candidate-audit.json"), JSON.stringify(receipt, null, 2) + "\n");
  return { ...receipt, directory };
}
