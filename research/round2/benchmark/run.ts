/**
 * Research-only adapter: use Chungus's existing paired benchmark runner and
 * an explicitly selected, trusted independent grader. No model calls until
 * live consent, dataset/manifest validation and a declared budget check.
 */
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadBenchmarkManifest, runBenchmark } from "../../../src/benchmark.ts";
import type { FrozenCandidate } from "../../../src/benchmark.ts";
import { parseConfig, record, requiredText } from "../../../src/config.ts";
import { sha256 } from "../../../src/storage/runs.ts";
import type { RunHandle } from "../../../src/run.ts";

export interface GradeRequest {
  kind: "lcb" | "swe";
  dataset: string;
  datasetRevision: string;
  vendorId: string;
  candidate: FrozenCandidate;
}
export interface IndependentGrader {
  graderId: string;
  grade(request: GradeRequest, signal: AbortSignal): Promise<"pass" | "fail">;
}
const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

export async function preflight(manifestFile: string, indexFile: string) {
  const manifest = await loadBenchmarkManifest(manifestFile);
  const indexBytes = await readFile(indexFile);
  const index = record(JSON.parse(indexBytes.toString("utf8")), "grading index");
  if (index.graderId !== manifest.graderId || (index.kind !== "lcb" && index.kind !== "swe") ||
      !Array.isArray(index.tasks)) throw new Error("Grading index does not match manifest");
  const dataset = requiredText(index.dataset, "dataset");
  const datasetRevision = requiredText(index.datasetRevision, "datasetRevision");
  const vendorIds = new Map<string, string>();
  for (const value of index.tasks) {
    const item = record(value, "grading index task");
    const id = requiredText(item.id, "task id");
    const vendorId = requiredText(item.vendorId, "vendorId");
    if (vendorIds.has(id) || [...vendorIds.values()].includes(vendorId)) throw new Error("Duplicate grading index ID");
    vendorIds.set(id, vendorId);
  }
  if (vendorIds.size !== manifest.tasks.length || manifest.tasks.some(task => !vendorIds.has(task.id) ||
    (task.repo !== undefined) !== (index.kind === "swe"))) throw new Error("Grading index task set does not match");
  const configs = await Promise.all(manifest.conditions.map(async condition =>
    parseConfig(await readJson(resolve(dirname(manifestFile), condition.configFile)))));
  if (configs.some(config => config.maxCostUsd === undefined))
    throw new Error("Live benchmark requires an explicit maxCostUsd per condition");
  if (configs.some(config => config.models?.roles && Object.keys(config.models.roles).length))
    throw new Error("Capability controls cannot override models per role");
  const attempts = manifest.tasks.length * manifest.repetitions * manifest.conditions.length;
  const nominalUsd = configs.reduce((sum, config) => sum + config.maxCostUsd!, 0) *
    manifest.tasks.length * manifest.repetitions;
  const request = (taskId: string, candidate: FrozenCandidate): GradeRequest => ({
    kind: index.kind as GradeRequest["kind"], dataset, datasetRevision, vendorId: vendorIds.get(taskId)!, candidate });
  return { manifest, attempts, nominalUsd, indexHash: sha256(indexBytes), request, configs };
}

async function fingerprint(root: string) {
  const entries: [string, string][] = [];
  async function walk(path: string) {
    for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, item.name);
      if (item.isDirectory()) await walk(full);
      else if (item.isFile() && /\.ts$/.test(item.name)) entries.push([relative(root, full), sha256(await readFile(full))]);
    }
  }
  await walk(root);
  return sha256(JSON.stringify(entries));
}

async function waitForRun(start: Promise<RunHandle>, signal: AbortSignal) {
  const handle = await start;
  const cancel = () => handle.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try { return await handle.result; }
  finally { signal.removeEventListener("abort", cancel); }
}

const help = `Run a prepared external benchmark (research branch only)
  node --experimental-strip-types research/round2/benchmark/run.ts
    --manifest FILE --index FILE --output DIR --provider ID --model ID
    --thinking LEVEL --grader-module TRUSTED_MODULE --max-attempts N
    --approve-nominal-usd N --live [--allow-private-repo]

The trusted grader module exports graderId and async grade(request, signal).
It must use isolated, independently pinned tests. No generated solution is
executed by this driver. The nominal settled cap is not a hard spending cap;
one dispatched request can exceed it. Do not use a broad benchmark budget
until small live and grader smoke tests succeed.`;

async function main(args: string[]) {
  if (!args.length || args.includes("--help")) { console.log(help); return; }
  const { values } = parseArgs({ args, options: {
    manifest: { type: "string" }, index: { type: "string" }, output: { type: "string" },
    provider: { type: "string" }, model: { type: "string" }, thinking: { type: "string" },
    "grader-module": { type: "string" }, "max-attempts": { type: "string" },
    "approve-nominal-usd": { type: "string" }, live: { type: "boolean" },
    "allow-private-repo": { type: "boolean" },
  }, strict: true });
  if (!values.live) throw new Error("Explicit --live consent is required");
  const manifestFile = resolve(requiredText(values.manifest, "--manifest"));
  const indexFile = resolve(requiredText(values.index, "--index"));
  const output = resolve(requiredText(values.output, "--output"));
  const graderPath = resolve(requiredText(values["grader-module"], "--grader-module"));
  const plan = await preflight(manifestFile, indexFile);
  const maxAttempts = Number(values["max-attempts"]), approved = Number(values["approve-nominal-usd"]);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < plan.attempts ||
      !Number.isFinite(approved) || approved < plan.nominalUsd)
    throw new Error(`Benchmark requires approval for ${plan.attempts} attempts and nominal settled cap $${plan.nominalUsd}`);
  if (plan.manifest.tasks.some(task => task.repo) && !values["allow-private-repo"])
    throw new Error("Repository benchmarks require --allow-private-repo");
  const provider = requiredText(values.provider, "--provider"), id = requiredText(values.model, "--model");
  const thinking = values.thinking ?? "off";
  if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)) throw new Error("Invalid thinking level");

  // The operator explicitly selects a trusted evaluator. Its implementation
  // and private dataset must be pinned and isolated, outside model-visible inputs.
  const grader = await import(pathToFileURL(graderPath).href) as IndependentGrader;
  if (grader.graderId !== plan.manifest.graderId || typeof grader.grade !== "function")
    throw new Error("Independent grader module identity mismatch");
  const [{ ModelRuntime, ModelRegistry, VERSION }, { createPiSession, resolvePiSession }, { launch }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"), import("../../../src/pi/session.ts"), import("../../../src/application.ts")]);
  const controller = new AbortController();
  const stop = () => controller.abort(new DOMException("Cancelled", "AbortError"));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal: controller.signal });
  try {
    const registry = new ModelRegistry(runtime);
    const model = registry.find(provider, id);
    if (!model) throw new Error("Selected chat model is not in Pi's registry");
    const host = createPiSession(registry, model, thinking as Parameters<typeof createPiSession>[2]);
    const effectiveModels = plan.configs.map(config => {
      const pi = resolvePiSession(host, config.models?.default);
      return { provider: pi.model.provider, model: pi.model.id, api: pi.model.api,
        thinkingLevel: pi.thinkingLevel, maxTokens: pi.model.maxTokens, contextWindow: pi.model.contextWindow, cost: pi.model.cost };
    });
    if (new Set(effectiveModels.map(model => JSON.stringify(model))).size !== 1)
      throw new Error("Capability controls require the same effective model and reasoning level");
    const runnerIdentity = JSON.stringify({ piVersion: VERSION, effectiveModels,
      implementationSha256: await fingerprint(resolve(import.meta.dirname, "../../../src")),
      adapterSha256: sha256(await readFile(new URL(import.meta.url))),
      indexSha256: plan.indexHash, graderSha256: sha256(await readFile(graderPath)) });
    console.log(JSON.stringify({ plannedAttempts: plan.attempts, nominalSettledCapUsd: plan.nominalUsd, runnerIdentity }));
    const report = await runBenchmark({ manifestFile, output, runnerIdentity,
      graderId: grader.graderId, signal: controller.signal,
      async execute({ task, condition, output }, signal) {
        const options = ["--mode", condition.mode, "--config", condition.configFile,
          "--task-file", task.taskFile, "--output", output, "--live"];
        if (task.repo) options.push("--repo", task.repo, "--allow-private-repo");
        return waitForRun(launch(options, { cwd: process.cwd(), pi: host, expectedBaseCommit: task.baseCommit }), signal);
      },
      async grade(task, candidate, signal) { return grader.grade(plan.request(task.id, candidate), signal); },
    });
    console.log(JSON.stringify({ conditions: report.conditions, comparisons: report.comparisons }, null, 2));
    if (report.attempts.some(attempt => attempt.grade === "ungraded")) process.exitCode = 2;
  } finally {
    await runtime.settleCredentialWrites();
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv.slice(2));
