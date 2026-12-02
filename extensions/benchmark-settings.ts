import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { keys, loadConfig, record, requiredText } from "../src/config.ts";

/**
 * The benchmark settings file. Relative paths are resolved from the file's own folder; `~/` is the home folder.
 *
 *   {
 *     "release": "DIR",                 required: the downloaded benchmark release
 *     "setups": [{ "id": "standard", "mode": "pi-standard", "config": "standard.json" }, ...],
 *                                       required: the Chungus setups to run; `config` is a Chungus settings file
 *     "output": "DIR",                  where benchmark runs are written (default: "runs" next to this file)
 *     "attempts": 3,                    attempts per task and setup (default 3)
 *     "parallel": 12,                   trials at a time (default 12)
 *     "tasks": ["task-id", ...],        optional task filter (default: every task the release provides)
 *     "review": "DIR",                  optional readiness review folder (review.json and its control receipts)
 *     "cutoffs": { "provider/model": "YYYY-MM-DD" }
 *                                       optional known training cutoffs; the readiness review reports a model without one
 *   }
 *
 * `/chungus benchmark swe-rebench full` flags override setups, attempts, parallel, release and tasks.
 */
export const BENCHMARK_DEFAULTS = Object.freeze({ file: ".chungus-benchmark.json", output: "runs", attempts: 3, parallel: 12 });

export interface BenchmarkSetup {
  readonly id: string;
  readonly mode: string;
  /** Absolute path of the setup's Chungus settings file. */
  readonly config?: string;
}

export interface BenchmarkSettings {
  /** Absolute path of the settings file these settings came from. */
  readonly file: string;
  readonly release: string;
  readonly output: string;
  readonly setups: readonly BenchmarkSetup[];
  readonly attempts: number;
  readonly parallel: number;
  readonly tasks?: readonly string[];
  readonly review?: string;
  /** Known training cutoffs by "provider/model". */
  readonly cutoffs?: Readonly<Record<string, string>>;
}

export interface BenchmarkOverrides {
  readonly setups?: readonly string[];
  readonly attempts?: number;
  readonly parallel?: number;
  /** Absolute path. */
  readonly release?: string;
  readonly tasks?: readonly string[];
}

const setupId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const taskId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;

/** A path from the settings file, relative to the file's folder. */
function path(value: unknown, label: string, base: string): string {
  const text = requiredText(value, label);
  if (text.includes("\0")) throw new Error(`Invalid ${label}`);
  return text === "~" || text.startsWith("~/") ? join(homedir(), text.slice(1)) : resolve(base, text);
}

function count(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive whole number`);
  return value;
}

function taskFilter(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error("tasks must list at least one task ID");
  const tasks = value.map(task => {
    const id = requiredText(task, "task ID");
    if (!taskId.test(id)) throw new Error(`Invalid task ID ${id}`);
    return id;
  });
  if (new Set(tasks).size !== tasks.length) throw new Error("Duplicate task ID in the task filter");
  return tasks;
}

function cutoffTable(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value, "cutoffs")).map(([model, cutoff]) => {
    if (!/^[^/\s]+\/\S+$/.test(model)) throw new Error(`cutoffs keys must be provider/model, not ${model}`);
    const day = typeof cutoff === "string" ? cutoff : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
      throw new Error(`The ${model} cutoff must be a YYYY-MM-DD date`);
    return [model, day];
  }));
}

export function parseBenchmarkSettings(raw: unknown, file: string): BenchmarkSettings {
  const row = keys(raw, "benchmark settings", ["release", "output", "setups", "attempts", "parallel", "tasks", "review", "cutoffs"]);
  const base = dirname(file);
  if (!Array.isArray(row.setups) || !row.setups.length) throw new Error("Benchmark settings need at least one entry in setups");
  const setups = row.setups.map(value => {
    const setup = keys(value, "setup", ["id", "mode", "config"]);
    const id = requiredText(setup.id, "setup ID");
    if (!setupId.test(id)) throw new Error(`Invalid setup ID ${id}`);
    return { id, mode: requiredText(setup.mode, `setup ${id} mode`),
      ...(setup.config === undefined ? {} : { config: path(setup.config, `setup ${id} config`, base) }) };
  });
  if (new Set(setups.map(setup => setup.id)).size !== setups.length) throw new Error("Duplicate setup ID in the benchmark settings");
  return {
    file, release: path(row.release, "release", base), output: path(row.output ?? BENCHMARK_DEFAULTS.output, "output", base),
    setups, attempts: count(row.attempts ?? BENCHMARK_DEFAULTS.attempts, "attempts"),
    parallel: count(row.parallel ?? BENCHMARK_DEFAULTS.parallel, "parallel"),
    ...(row.tasks === undefined ? {} : { tasks: taskFilter(row.tasks) }),
    ...(row.review === undefined ? {} : { review: path(row.review, "review", base) }),
    ...(row.cutoffs === undefined ? {} : { cutoffs: cutoffTable(row.cutoffs) }),
  };
}

/** Read the benchmark settings `file` (relative to `cwd`), or the default file in `cwd`. Every benchmark command reads them here. */
export async function loadBenchmarkSettings(cwd: string, file: string = BENCHMARK_DEFAULTS.file): Promise<BenchmarkSettings> {
  file = resolve(cwd, file);
  let text: string;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`No benchmark settings file at ${file}. Create it or pass --settings FILE.`);
    throw error;
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error(`Benchmark settings file ${file} is not valid JSON`); }
  return parseBenchmarkSettings(record(raw, "benchmark settings"), file);
}

/** Apply command flags on top of the settings file. */
export function withOverrides(settings: BenchmarkSettings, overrides: BenchmarkOverrides): BenchmarkSettings {
  let setups = settings.setups;
  if (overrides.setups !== undefined) {
    const chosen = new Set(overrides.setups);
    const unknown = [...chosen].filter(id => !settings.setups.some(setup => setup.id === id));
    if (unknown.length || !chosen.size) throw new Error(`Setup ${unknown.join(", ") || "(none)"} is not in the benchmark settings`);
    setups = settings.setups.filter(setup => chosen.has(setup.id));
  }
  return { ...settings, setups,
    ...(overrides.attempts === undefined ? {} : { attempts: count(overrides.attempts, "attempts") }),
    ...(overrides.parallel === undefined ? {} : { parallel: count(overrides.parallel, "parallel") }),
    ...(overrides.release === undefined ? {} : { release: overrides.release }),
    ...(overrides.tasks === undefined ? {} : { tasks: taskFilter(overrides.tasks) }) };
}

/** A decision model a setup's Chungus settings use. Its provider's key reaches the paid phase only when a chosen setup uses it. */
export interface DecisionModel {
  readonly mode: "native-classifier" | "chat-json";
  readonly provider: string;
  readonly id: string;
}

/** The decision models the chosen setups use, each listed once. */
export async function decisionModels(settings: BenchmarkSettings): Promise<DecisionModel[]> {
  const found = new Map<string, DecisionModel>();
  for (const setup of settings.setups) {
    if (setup.config === undefined) continue;
    let decision;
    try { decision = (await loadConfig(setup.config)).research?.decision; }
    catch (error) { throw new Error(`Setup ${setup.id} settings ${setup.config}: ${error instanceof Error ? error.message : String(error)}`); }
    if (!decision?.model || (decision.mode !== "native-classifier" && decision.mode !== "chat-json")) continue;
    const model = { mode: decision.mode, provider: decision.model.provider, id: decision.model.id };
    found.set(JSON.stringify(model), model);
  }
  return [...found.values()];
}
