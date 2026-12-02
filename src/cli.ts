import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry, SettingsManager } from "@earendil-works/pi-coding-agent";
import { loadBenchmarkManifest, runBenchmark } from "./benchmark.ts";
import { parseMode, requiredText, thinkingLevels } from "./config.ts";
import { waitForRun } from "./run.ts";
import { sha256 } from "./storage/runs.ts";

const graderId = "candidate-sha256-v1";
const help = `Chungus headless runner
  run --provider ID --model ID [--thinking LEVEL] [--mode MODE] --task-file FILE [--repo DIR] [--config FILE] [--output DIR]
  benchmark --provider ID --model ID [--thinking LEVEL] --manifest FILE --output DIR

run starts the same run as /chungus inside DIR (default: the current directory). The default mode is pi-gvs5h.
Without --config it reads $CHUNGUS_CONFIG or DIR/.chungus.json; with no settings file Chungus may edit any file
and runs no checks. Without --thinking it uses the level a new Pi session would use for the model.
Each run writes OUTPUT/RUN_ID/ (default OUTPUT: ~/.cache/chungus/runs): events.jsonl, usage.json and
attempts/initial/candidate/change.patch. The run's outcome, including its directory, is printed as JSON.

The provider/model is the Pi host fallback; config.models overrides it per condition or role. Benchmark CLI grading uses independent exact candidate SHA-256 fixtures, not general SWE-bench grading. The programmatic benchmark runner accepts a separate grader callback.`;

/** Pi's DEFAULT_THINKING_LEVEL (core/defaults), which the package does not export. */
const PI_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

type ThinkingSettings = Pick<SettingsManager, "getModelThinkingLevel" | "getDefaultThinkingLevel">;

/** The thinking level a new Pi session starts with for a model, so `chungus run` matches /chungus in a fresh
 * session: the per-model setting, else the default setting, else Pi's default, clamped to what the model supports. */
export function piThinkingLevel(model: Model<Api>, settings: ThinkingSettings): ThinkingLevel {
  return clampThinkingLevel(model, settings.getModelThinkingLevel(model.provider, model.id)
    ?? settings.getDefaultThinkingLevel() ?? PI_DEFAULT_THINKING_LEVEL);
}

export interface CliHost {
  /** Pi's model registry. Without one the CLI opens Pi's own model runtime and stored logins. */
  readonly registry?: ModelRegistry;
  /** Pi's settings. Without them the CLI reads Pi's global settings.json in Pi's agent directory. */
  readonly settings?: ThinkingSettings;
}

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

/** Run the CLI and return its exit code: 0 when the run completed, 2 when it settled any other way. */
export async function main(args: readonly string[], host: CliHost = {}): Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === "--help" || rest.includes("--help")) { console.log(help); return 0; }
  if (command !== "run" && command !== "benchmark") throw new Error("Choose run or benchmark; see --help");
  const { values } = parseArgs({ args: rest, options: {
    provider: { type: "string" }, model: { type: "string" }, thinking: { type: "string" },
    mode: { type: "string" }, config: { type: "string" }, output: { type: "string" }, repo: { type: "string" },
    "task-file": { type: "string" }, manifest: { type: "string" },
  }, strict: true });
  const provider = requiredText(values.provider, "--provider"), id = requiredText(values.model, "--model");
  const thinking = values.thinking;
  if (thinking !== undefined && !(thinkingLevels as readonly string[]).includes(thinking)) throw new Error("Invalid --thinking level");
  const manifestPath = command === "benchmark" ? resolve(requiredText(values.manifest, "--manifest")) : undefined;
  if (manifestPath) {
    if (values.mode || values.config || values.repo || values["task-file"]) throw new Error("Benchmark inputs and conditions are specified in its manifest");
    requiredText(values.output, "--output");
    const manifest = await loadBenchmarkManifest(manifestPath);
    if (manifest.graderId !== graderId || manifest.tasks.some(({ expectedCandidateSha256 }) => !expectedCandidateSha256)) {
      throw new Error(`CLI benchmark requires graderId ${graderId} and an expectedCandidateSha256 per task`);
    }
  } else {
    if (values.manifest) throw new Error("--manifest is only for benchmark");
    if (values.mode !== undefined) parseMode(values.mode);
    requiredText(values["task-file"], "--task-file");
  }

  const controller = new AbortController();
  const stop = () => controller.abort(new DOMException("Cancelled", "AbortError"));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    // Use Pi's real model/auth runtime. No separate inference runtime.
    const { ModelRuntime, ModelRegistry, SettingsManager, getAgentDir, VERSION } = await import("@earendil-works/pi-coding-agent");
    const { createPiSession, resolvePiSession } = await import("./pi/session.ts");
    const { launch, startChungus } = await import("./application.ts");
    const runtime = host.registry ? undefined : await ModelRuntime.create({ allowModelNetwork: false, signal: controller.signal });
    try {
      const registry = host.registry ?? new ModelRegistry(runtime!);
      const model = registry.find(provider, id);
      if (!model) throw new Error(`Chat model ${provider}/${id} not found in Pi's model catalog`);
      const directory = resolve(values.repo ?? process.cwd());
      // Like /chungus, Chungus gets the session's thinking level. An explicit level must be one the model supports.
      // Pi reads a project's .pi/settings.json only once the project is trusted, so only global settings apply here.
      const pi = thinking === undefined
        ? createPiSession(registry, model, piThinkingLevel(model,
          host.settings ?? SettingsManager.create(directory, getAgentDir(), { projectTrusted: false })))
        : resolvePiSession(createPiSession(registry, model, thinking as ThinkingLevel), { provider, id, thinkingLevel: thinking as ThinkingLevel });
      const signal = controller.signal;
      signal.throwIfAborted();
      if (manifestPath) {
        const runnerIdentity = JSON.stringify({ implementationSha256: await implementationFingerprint(), piVersion: VERSION, provider, model: model.id, api: model.api,
          thinkingLevel: pi.thinkingLevel, contextWindow: model.contextWindow, maxTokens: model.maxTokens, pricing: model.cost });
        const report = await runBenchmark({ manifestFile: manifestPath, output: resolve(values.output!), runnerIdentity, graderId, signal,
          async execute({ task, condition, output }, signal) {
            signal.throwIfAborted();
            const opts = ["--mode", condition.mode, "--config", condition.configFile, "--task-file", task.taskFile, "--output", output];
            if (task.repo) opts.push("--repo", task.repo);
            return waitForRun(launch(opts, { cwd: process.cwd(), pi, expectedBaseCommit: task.baseCommit }), signal);
          },
          async grade(task, candidate) { return candidate.sha256 === task.expectedCandidateSha256 ? "pass" : "fail"; },
        });
        console.log(JSON.stringify({ output: resolve(values.output!), conditions: report.conditions, comparisons: report.comparisons }, null, 2));
        return report.attempts.some(({ grade }) => grade === "ungraded") ? 2 : 0;
      }
      // The same entry as /chungus, as if it were typed inside the repository.
      const opts: string[] = [];
      if (values.mode !== undefined) opts.push("--mode", values.mode);
      for (const key of ["repo", "task-file", "config", "output"] as const) {
        if (values[key] !== undefined) opts.push(`--${key}`, resolve(values[key]!));
      }
      const outcome = await waitForRun(startChungus(opts, { cwd: directory, pi }), signal);
      console.log(JSON.stringify(outcome, null, 2));
      return outcome.state === "completed" ? 0 : 2;
    } finally { await runtime?.settleCredentialWrites(); }
  } finally {
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
  }
}

function invokedDirectly(): boolean {
  try { return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    console.error(error instanceof Error ? error.message : "Chungus failed");
    process.exitCode = 1;
  });
}
