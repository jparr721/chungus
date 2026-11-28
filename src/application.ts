import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, parseMode } from "./config.ts";
import type { Mode } from "./config.ts";
import type { PiSession } from "./pi/session.ts";
import { startReference } from "./run-reference.ts";
import { defaultRepositoryOutput, readStatus } from "./storage/runs.ts";

export async function launch(args: readonly string[], environment: {
  readonly cwd: string;
  readonly defaultMode?: Mode;
  readonly task?: string;
  readonly defaultConfig?: string;
  readonly pi?: PiSession;
}) {
  const { values } = parseArgs({ args: [...args], options: {
    mode: { type: "string" }, config: { type: "string" }, output: { type: "string" }, repo: { type: "string" },
    "task-file": { type: "string" }, replay: { type: "string" }, case: { type: "string" }, live: { type: "boolean" },
    "allow-private-repo": { type: "boolean" },
  }, strict: true });
  const mode = parseMode(values.mode ?? environment.defaultMode);
  const fromCwd = (path?: string) => path ? resolve(environment.cwd, path) : undefined;
  const configuredPath = fromCwd(values.config ?? environment.defaultConfig);
  const loaded = await loadConfig(configuredPath);
  const output = fromCwd(values.output ?? (loaded.output !== "runs" ? loaded.output : undefined));
  const config = { ...loaded, output: output ?? (mode === "pi-standard" || mode === "pi-gvs5h" ? "runs" : resolve(environment.cwd, "runs")) };
  if (mode === "single" || mode === "gvs5h-v2") {
    if (values.repo || values["allow-private-repo"] || environment.task) throw new Error("Reference modes use --task-file or --replay");
    return startReference(mode, config, { taskFile: fromCwd(values["task-file"]), replayFile: fromCwd(values.replay),
      caseId: values.case, live: values.live, pi: environment.pi });
  }
  if (values.replay || values.case) throw new Error("Repository modes use a task file or inline task");
  if (!values.live || !values["allow-private-repo"]) throw new Error("Repository workloads require --live and --allow-private-repo");
  const taskPath = fromCwd(values["task-file"]);
  if (taskPath && environment.task) throw new Error("Choose an inline task or a task file");
  const task = taskPath ? await readFile(taskPath, "utf8") : environment.task;
  if (!task) throw new Error("Provide --task-file or an inline task");
  const { startRepository } = await import("./pi/repository.ts");
  return startRepository(mode, config, { repo: fromCwd(values.repo) ?? environment.cwd, task, live: true,
    privateRepo: true, pi: environment.pi });
}

export async function locateRun(cwd: string, id: string, override?: string): Promise<string> {
  const outputs = override ? [resolve(cwd, override)] : [defaultRepositoryOutput(), join(cwd, "runs")];
  for (const output of outputs) {
    try { await readStatus(output, id); return output; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  throw new Error("Run not found. Supply --output if the run used a custom artifact location.");
}
