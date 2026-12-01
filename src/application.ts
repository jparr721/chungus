import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, parseMode } from "./config.ts";
import type { Mode } from "./config.ts";
import { resolvePiSession } from "./pi/session.ts";
import type { PiSession } from "./pi/session.ts";
import { startReference } from "./run-reference.ts";
import { defaultRepositoryOutput, readStatus } from "./storage/runs.ts";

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
    "task-file": { type: "string" }, live: { type: "boolean" },
    "allow-private-repo": { type: "boolean" },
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
  if (mode === "single-best-of-n") {
    if (values.repo || values["allow-private-repo"] || environment.task) throw new Error("Best-of-N control uses a public programming benchmark task file");
    const { startBestOfN } = await import("./run-best-of-n.ts");
    return startBestOfN(config, { taskFile: fromCwd(values["task-file"]), live: values.live, pi });
  }
  if (mode === "single" || mode === "gvs5h-v2" || mode === "single-budgeted" || mode === "task-driven-raw") {
    if (values.repo || values["allow-private-repo"] || environment.task) throw new Error("Reference modes use --task-file");
    if (mode === "single-budgeted" || mode === "task-driven-raw") {
      const { startRawResearch } = await import("./run-raw.ts");
      return startRawResearch(mode, config, { taskFile: fromCwd(values["task-file"]), live: values.live, pi });
    }
    return startReference(mode, config, { taskFile: fromCwd(values["task-file"]), live: values.live, pi });
  }
  if (!values.live || !values["allow-private-repo"]) throw new Error("Repository workloads require --live and --allow-private-repo");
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
