import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { loadBenchmarkManifest, runBenchmark } from "./benchmark.ts";
import { parseMode, requiredText } from "./config.ts";
import type { RunHandle } from "./run.ts";
import { sha256 } from "./storage/runs.ts";

const graderId = "candidate-sha256-v1";
const help = `Chungus headless runner
  run --provider ID --model ID [--thinking LEVEL] --mode MODE --task-file FILE --live [--repo DIR --allow-private-repo] [--config FILE] [--output DIR]
  benchmark --provider ID --model ID [--thinking LEVEL] --manifest FILE --output DIR --live [--allow-private-repo]

The provider/model is the Pi host fallback; config.models overrides it per condition or role. Both commands require explicit live consent. Benchmark CLI grading uses independent exact candidate SHA-256 fixtures, not general SWE-bench grading. The programmatic benchmark runner accepts a separate grader callback.`;

async function implementationFingerprint(): Promise<string> {
  const directory = dirname(fileURLToPath(import.meta.url));
  const hashes: [string, string][] = [];
  const walk = async (path: string) => {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name === b.name ? 0 : a.name < b.name ? -1 : 1)) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && /\.(?:js|ts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        hashes.push([relative(directory, file), sha256(await readFile(file))]);
      }
    }
  };
  await walk(directory);
  return sha256(JSON.stringify(hashes));
}

async function waitForRun(start: Promise<RunHandle>, signal: AbortSignal) {
  const handle = await start;
  const cancel = () => handle.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try { return await handle.result; }
  finally { signal.removeEventListener("abort", cancel); }
}

async function main(args: readonly string[]) {
  const [command, ...rest] = args;
  if (!command || command === "--help" || rest.includes("--help")) { console.log(help); return; }
  if (command !== "run" && command !== "benchmark") throw new Error("Choose run or benchmark; see --help");
  const { values } = parseArgs({ args: rest, options: {
    provider: { type: "string" }, model: { type: "string" }, thinking: { type: "string" },
    mode: { type: "string" }, config: { type: "string" }, output: { type: "string" }, repo: { type: "string" },
    "task-file": { type: "string" }, manifest: { type: "string" }, live: { type: "boolean" },
    "allow-private-repo": { type: "boolean" },
  }, strict: true });
  if (!values.live) throw new Error("Model inference requires explicit --live consent");
  const provider = requiredText(values.provider, "--provider"), id = requiredText(values.model, "--model");
  const level = values.thinking ?? "off";
  if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) throw new Error("Invalid --thinking level");
  const thinkingLevel = level as ThinkingLevel;
  const manifestPath = command === "benchmark" ? resolve(requiredText(values.manifest, "--manifest")) : undefined;
  if (manifestPath) {
    if (values.mode || values.config || values.repo || values["task-file"]) throw new Error("Benchmark inputs and conditions are specified in its manifest");
    requiredText(values.output, "--output");
    const manifest = await loadBenchmarkManifest(manifestPath);
    if (manifest.graderId !== graderId || manifest.tasks.some(({ expectedCandidateSha256 }) => !expectedCandidateSha256)) {
      throw new Error(`CLI benchmark requires graderId ${graderId} and an expectedCandidateSha256 per task`);
    }
    if (manifest.tasks.some(({ repo }) => repo !== undefined) && !values["allow-private-repo"]) throw new Error("Repository benchmark requires --allow-private-repo");
  } else {
    if (values.manifest) throw new Error("--manifest is only for benchmark");
    const mode = parseMode(values.mode);
    requiredText(values["task-file"], "--task-file");
    if (mode.startsWith("pi-") && !values["allow-private-repo"]) throw new Error("Repository run requires --allow-private-repo");
  }

  const controller = new AbortController();
  const stop = () => controller.abort(new DOMException("Cancelled", "AbortError"));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    // Use Pi's real model/auth runtime only after live consent. No separate inference runtime.
    const { ModelRuntime, ModelRegistry, VERSION } = await import("@earendil-works/pi-coding-agent");
    const { createPiSession, resolvePiSession } = await import("./pi/session.ts");
    const { launch } = await import("./application.ts");
    const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal: controller.signal });
    try {
      const registry = new ModelRegistry(runtime);
      const model = registry.find(provider, id);
      if (!model) throw new Error(`Chat model ${provider}/${id} not found in Pi's model catalog`);
      const pi = resolvePiSession(createPiSession(registry, model, thinkingLevel), { provider, id,
        ...(values.thinking === undefined ? {} : { thinkingLevel }) });
      const signal = controller.signal;
      signal.throwIfAborted();
      if (manifestPath) {
        const runnerIdentity = JSON.stringify({ implementationSha256: await implementationFingerprint(), piVersion: VERSION, provider, model: model.id, api: model.api,
          thinkingLevel: pi.thinkingLevel, contextWindow: model.contextWindow, maxTokens: model.maxTokens, pricing: model.cost });
        const report = await runBenchmark({ manifestFile: manifestPath, output: resolve(values.output!), runnerIdentity, graderId, signal,
          async execute({ task, condition, output }, signal) {
            signal.throwIfAborted();
            const opts = ["--mode", condition.mode, "--config", condition.configFile, "--task-file", task.taskFile, "--output", output, "--live"];
            if (task.repo) opts.push("--repo", task.repo, "--allow-private-repo");
            return waitForRun(launch(opts, { cwd: process.cwd(), pi, expectedBaseCommit: task.baseCommit }), signal);
          },
          async grade(task, candidate) { return candidate.sha256 === task.expectedCandidateSha256 ? "pass" : "fail"; },
        });
        console.log(JSON.stringify({ output: resolve(values.output!), conditions: report.conditions, comparisons: report.comparisons }, null, 2));
        if (report.attempts.some(({ grade }) => grade === "ungraded")) process.exitCode = 2;
      } else {
        const opts = ["--mode", values.mode!, "--task-file", values["task-file"]!, "--live"];
        for (const key of ["repo", "config", "output"] as const) if (values[key] !== undefined) opts.push(`--${key}`, values[key]!);
        if (values["allow-private-repo"]) opts.push("--allow-private-repo");
        const outcome = await waitForRun(launch(opts, { cwd: process.cwd(), pi }), signal);
        console.log(JSON.stringify(outcome, null, 2));
        if (outcome.state !== "completed") process.exitCode = 2;
      }
    } finally { await runtime.settleCredentialWrites(); }
  } finally {
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Chungus failed");
  process.exitCode = 1;
});
