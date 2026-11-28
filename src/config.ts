import { readFile } from "node:fs/promises";

export const modes = ["single", "gvs5h-v2", "pi-standard", "pi-gvs5h", "pi-task-driven"] as const;
export type Mode = typeof modes[number];

export interface CheckSpec {
  readonly id: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
}

export interface RepoPolicy {
  readonly allowedPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly checks: readonly CheckSpec[];
  readonly maxToolCallsPerRole: number;
  readonly maxToolCallsPerSlot?: number;
  readonly roleTimeoutMs: number;
  readonly instructions: readonly string[];
}

export interface Config {
  readonly sandbox: { readonly image: string; readonly runtime?: string } | undefined;
  readonly repo: RepoPolicy | undefined;
  readonly maxRounds: number;
  readonly maxCalls: number;
  readonly timeoutMs: number;
  readonly output: string;
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function keys(value: unknown, label: string, names: readonly string[]): Record<string, unknown> {
  const row = record(value, label);
  for (const key of Object.keys(row)) if (!names.includes(key)) throw new Error(`Unknown ${label} field ${key}`);
  return row;
}

export function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a nonempty string`);
  return value;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item) => requiredText(item, label));
}

function repositoryPaths(value: unknown, label: string): string[] {
  return strings(value, label).map((path) => {
    if (path.includes("\\") || path.includes("\0") || path.split("/").some((part) => !part || [".", "..", ".git"].includes(part))) {
      throw new Error(`${label} must contain checkout-relative paths without traversal`);
    }
    return path;
  });
}

function parseSandbox(input: unknown): NonNullable<Config["sandbox"]> {
  const row = keys(input, "sandbox", ["image", "runtime"]);
  return { image: requiredText(row.image, "sandbox.image"),
    ...(row.runtime === undefined ? {} : { runtime: requiredText(row.runtime, "sandbox.runtime") }) };
}

function parseRepository(input: unknown): RepoPolicy {
  const row = keys(input, "repo", ["allowedPaths", "protectedPaths", "checks", "maxToolCallsPerRole", "maxToolCallsPerSlot",
    "roleTimeoutMs", "instructions"]);
  const inputs = row.checks ?? [];
  if (!Array.isArray(inputs)) throw new Error("repo.checks must be an array");
  const checks = inputs.map((value) => {
    const check = keys(value, "check", ["id", "argv", "timeoutMs"]);
    const argv = strings(check.argv, "check.argv");
    if (!argv.length || argv.some((part) => part.includes("\0"))) throw new Error("check.argv must contain a command and usable arguments");
    return { id: requiredText(check.id, "check.id"), argv,
      timeoutMs: integer(check.timeoutMs ?? 30_000, "check.timeoutMs", 1, 600_000) };
  });
  if (new Set(checks.map(({ id }) => id)).size !== checks.length) throw new Error("Repository check IDs must be unique");
  return {
    allowedPaths: repositoryPaths(row.allowedPaths, "repo.allowedPaths"),
    protectedPaths: repositoryPaths(row.protectedPaths ?? [], "repo.protectedPaths"),
    instructions: repositoryPaths(row.instructions ?? [], "repo.instructions"),
    checks, maxToolCallsPerRole: integer(row.maxToolCallsPerRole ?? 20, "repo.maxToolCallsPerRole", 1, 100),
    ...(row.maxToolCallsPerSlot === undefined ? {} : {
      maxToolCallsPerSlot: integer(row.maxToolCallsPerSlot, "repo.maxToolCallsPerSlot", 1, 1000),
    }),
    roleTimeoutMs: integer(row.roleTimeoutMs ?? 120_000, "repo.roleTimeoutMs", 1, 3_600_000),
  };
}

export function parseConfig(input: unknown): Config {
  const row = keys(input, "config", ["sandbox", "repo", "maxRounds", "maxCalls", "timeoutMs", "output"]);
  return {
    sandbox: row.sandbox === undefined ? undefined : parseSandbox(row.sandbox),
    repo: row.repo === undefined ? undefined : parseRepository(row.repo),
    maxRounds: integer(row.maxRounds ?? 10, "maxRounds", 1, 100),
    maxCalls: integer(row.maxCalls ?? 34, "maxCalls", 1, 1000),
    timeoutMs: integer(row.timeoutMs ?? 600_000, "timeoutMs", 1, 3_600_000),
    output: requiredText(row.output ?? "runs", "output"),
  };
}

export async function loadConfig(path: string | undefined): Promise<Config> {
  return parseConfig(path ? JSON.parse(await readFile(path, "utf8")) as unknown : {});
}

export function parseMode(value: string | undefined): Mode {
  const mode = modes.find((candidate) => candidate === value);
  if (!mode) throw new Error(`Choose --mode ${modes.join(" | ")}`);
  return mode;
}
