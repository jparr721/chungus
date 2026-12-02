import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, parseMode } from "./config.ts";
import type { Mode } from "./config.ts";
import { resolvePiSession } from "./pi/session.ts";
import type { PiSession } from "./pi/session.ts";
import { startReference } from "./run-reference.ts";
import { defaultRepositoryOutput, readStatus } from "./storage/runs.ts";

/** The mode /chungus and `chungus run` use when no --mode is given. */
export const DEFAULT_MODE: Mode = "pi-gvs5h";

/** The settings file used when no --config is given: $CHUNGUS_CONFIG, else .chungus.json in the directory. */
export function projectSettings(directory: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const project = join(directory, ".chungus.json");
  return env.CHUNGUS_CONFIG ?? (existsSync(project) ? project : undefined);
}

/** The single way into Chungus. The /chungus command and `chungus run` both start here, with the directory
 * Chungus works in as cwd, so the same task gets the same mode, settings, tools and prompts either way. */
export function startChungus(args: readonly string[], environment: {
  readonly cwd: string;
  readonly task?: string;
  readonly pi?: PiSession;
}) {
  return launch(args, { ...environment, defaultMode: DEFAULT_MODE, defaultConfig: projectSettings(environment.cwd) });
}

export async function launch(args: readonly string[], environment: {
  readonly cwd: string;
  readonly defaultMode?: Mode;
  readonly task?: string;
  readonly defaultConfig?: string;
  readonly pi?: PiSession;
  readonly expectedBaseCommit?: string;
}) {
  const { values } = parseArgs({ args: [...args], options: {
    mode: { type: "string" }, config: { type: "string" }, output: { type: "string" }, repo: { type: "string" },
    "task-file": { type: "string" },
  }, strict: true });
  const mode = parseMode(values.mode ?? environment.defaultMode);
  const fromCwd = (path?: string) => path ? resolve(environment.cwd, path) : undefined;
  const configuredPath = fromCwd(values.config ?? environment.defaultConfig);
  const loaded = await loadConfig(configuredPath);
  if (loaded.research?.systemControl?.handoffTokens !== undefined && mode !== "pi-task-driven")
    throw new Error("Joint System Control handoff requires pi-task-driven");
  const output = fromCwd(values.output ?? (loaded.output !== "runs" ? loaded.output : undefined));
  const config = { ...loaded, output: output ?? (mode.startsWith("pi-") ? "runs" : resolve(environment.cwd, "runs")) };
  const pi = environment.pi ? resolvePiSession(environment.pi, loaded.models?.default) : undefined;
  if (pi) for (const spec of Object.values(loaded.models?.roles ?? {})) resolvePiSession(pi, spec);
  // Starting a run is the consent to run the selected model; there is no separate consent flag.
  if (mode === "single-best-of-n") {
    if (values.repo || environment.task) throw new Error("Best-of-N control uses a public programming benchmark task file");
    if (!pi) throw new Error("Select a model in Pi before starting Chungus");
    const { startBestOfN } = await import("./run-best-of-n.ts");
    return startBestOfN(config, { taskFile: fromCwd(values["task-file"]), live: true, pi });
  }
  if (mode === "single" || mode === "gvs5h-v2" || mode === "single-budgeted" || mode === "task-driven-raw") {
    if (values.repo || environment.task) throw new Error("Reference modes use --task-file");
    if (!pi) throw new Error("Select a model in Pi before starting Chungus");
    if (mode === "single-budgeted" || mode === "task-driven-raw") {
      const { startRawResearch } = await import("./run-raw.ts");
      return startRawResearch(mode, config, { taskFile: fromCwd(values["task-file"]), live: true, pi });
    }
    return startReference(mode, config, { taskFile: fromCwd(values["task-file"]), live: true, pi });
  }
  const taskPath = fromCwd(values["task-file"]);
  if (taskPath && environment.task) throw new Error("Choose an inline task or a task file");
  const task = taskPath ? await readFile(taskPath, "utf8") : environment.task;
  if (!task) throw new Error("Provide --task-file or an inline task");
  if (!pi) throw new Error("Select a model in Pi before starting Chungus");
  const { startRepository } = await import("./pi/repository.ts");
  return startRepository(mode, config, { repo: fromCwd(values.repo) ?? environment.cwd, task, pi, expectedBaseCommit: environment.expectedBaseCommit });
}

export async function locateRun(cwd: string, id: string, override?: string): Promise<string> {
  const outputs = override ? [resolve(cwd, override)] : [defaultRepositoryOutput(), join(cwd, "runs")];
  for (const output of outputs) {
    try { await readStatus(output, id); return output; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  throw new Error("Run not found. Supply --output if the run used a custom artifact location.");
}
