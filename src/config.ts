import { readFile } from "node:fs/promises";
import { refuseUnusedSettings } from "./modes.ts";

export const modes = ["pi-standard", "chungus-gorilla"] as const;
export type Mode = typeof modes[number];
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = typeof thinkingLevels[number];

export interface CheckSpec {
  readonly id: string;
  readonly argv: readonly string[];
  /** Optional; a check runs until it finishes unless a deadline is configured. */
  readonly timeoutMs?: number;
  /** Output check: passes when the program's stdout, trimmed like Python's str.strip(), equals this, trimmed. */
  readonly stdout?: string;
  /** Output check: sent to the program's stdin. Default empty. */
  readonly stdin?: string;
  /** Output check: pass on matching output whatever the exit code (the GVS5H paper's sample rule). Default false. */
  readonly ignoreExitCode?: boolean;
}

export interface RepoPolicy {
  readonly allowedPaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly checks: readonly CheckSpec[];
  /** Optional tool-call budgets for one role session and for the whole run, all roles together. Unset means none. */
  readonly maxToolCallsPerRole?: number;
  readonly maxToolCalls?: number;
  readonly roleTimeoutMs?: number;
  readonly instructions: readonly string[];
}

/** The repository policy without a settings file, and the defaults for fields a settings file leaves out:
 * edit any file in the repository, protect nothing and run no checks. */
export const defaultRepoPolicy: RepoPolicy = Object.freeze({ allowedPaths: ["*"], protectedPaths: [], checks: [], instructions: [] });

export interface ModelSpec {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ThinkingLevel;
}

export interface ModelPolicy {
  readonly default?: ModelSpec;
  readonly roles?: Readonly<Record<string, ModelSpec>>;
}

export interface RoleSettings {
  /** false: the role runs without file tools. A role that writes then writes the code in its reply to replyFile.
   * Set per role, never per instance. */
  readonly tools?: boolean;
  /** Sampling temperature sent to the provider. null sends none, overriding a mode default such as the paper's. */
  readonly temperature?: number | null;
  /** Replaces the mode's system prompt for this role. */
  readonly systemPrompt?: string;
}

/** A role key: a role (`worker`) or one role instance (`worker:2`). Shared by models.roles and roles. */
const ROLE_KEY = /^[a-z][a-z0-9_-]*(?::[a-z0-9_-]+)?$/;

/** The role an instance belongs to: `worker` for `worker:2`, and a role itself for a role. */
export function baseRole(role: string): string {
  return role.split(":", 1)[0]!;
}

/** A role's entry in a table keyed by role keys: the exact key, else the base role's. Only the table's own keys
 * count, so a role named like a built-in property (`constructor`) finds nothing. */
export function forRole<T>(table: Readonly<Record<string, T>> | undefined, role: string): T | undefined {
  for (const key of [role, baseRole(role)]) if (table && Object.hasOwn(table, key)) return table[key];
  return undefined;
}

/** Per-role settings, combined field by field: an instance's own fields over its role's. */
export function settingsForRole(roles: Config["roles"], role: string): RoleSettings | undefined {
  const base = forRole(roles, baseRole(role)), own = forRole(roles, role);
  // Without an entry of its own, forRole gives the instance its role's entry (or nothing): use that as it is.
  return own === base ? base : { ...base, ...own };
}

export interface Config {
  readonly repo: RepoPolicy | undefined;
  /** Optional round cap for chungus-gorilla. Unset: the paper's protocol.maxRounds. */
  readonly maxRounds?: number;
  /** Optional model-call budget. Unset means the run continues until the agents finish. */
  readonly maxCalls?: number;
  /** Optional wall-clock deadline for a whole run. */
  readonly timeoutMs?: number;
  readonly output: string;
  readonly models?: ModelPolicy;
  readonly roles?: Readonly<Record<string, RoleSettings>>;
  /** Checkout-relative file that a role without tools writes the code in its reply to.
   * chungus-gorilla also shows it to its roles as the current solution. */
  readonly replyFile?: string;
  // Settled-usage limits stop subsequent dispatches; maxCalls, when set, is the hard dispatch cap.
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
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

// Node timers fire almost immediately for longer delays, so this is the only deadline ceiling.
const MAX_TIMER_MS = 2_147_483_647;
function optionalDeadline(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : integer(value, label, 1, MAX_TIMER_MS);
}
function optionalCount(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : integer(value, label, 1, Number.MAX_SAFE_INTEGER);
}

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item) => requiredText(item, label));
}

function choice<T extends string>(value: unknown, label: string, options: readonly T[]): T {
  const selected = options.find((item) => item === value);
  if (selected === undefined) throw new Error(`${label} must be one of ${options.join(", ")}`);
  return selected;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function number(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number from ${min} through ${max}`);
  }
  return value;
}

function parseModel(input: unknown, label: string): ModelSpec {
  const row = keys(input, label, ["provider", "id", "thinkingLevel"]);
  return { provider: requiredText(row.provider, `${label}.provider`), id: requiredText(row.id, `${label}.id`),
    ...(row.thinkingLevel === undefined ? {} : { thinkingLevel: choice(row.thinkingLevel, `${label}.thinkingLevel`, thinkingLevels) }) };
}

function parseModels(input: unknown): ModelPolicy {
  const row = keys(input, "models", ["default", "roles"]);
  const roles = row.roles === undefined ? undefined : Object.fromEntries(Object.entries(record(row.roles, "models.roles"))
    .map(([role, value]) => {
      if (!ROLE_KEY.test(role)) throw new Error(`Invalid model role ${role}`);
      return [role, parseModel(value, `models.roles.${role}`)];
    }));
  return { ...(row.default === undefined ? {} : { default: parseModel(row.default, "models.default") }),
    ...(roles === undefined ? {} : { roles }) };
}

function parseRoles(input: unknown): Readonly<Record<string, RoleSettings>> {
  return Object.fromEntries(Object.entries(record(input, "roles")).map(([role, value]) => {
    if (!ROLE_KEY.test(role)) throw new Error(`Invalid role ${role}`);
    const row = keys(value, `roles.${role}`, ["tools", "temperature", "systemPrompt"]);
    // Tools decide where a role's code is written, so every instance of a role has the same tools.
    if (row.tools !== undefined && baseRole(role) !== role) {
      throw new Error(`roles.${role}.tools cannot be set for one instance; set roles.${baseRole(role)}.tools`);
    }
    return [role, {
      ...(row.tools === undefined ? {} : { tools: boolean(row.tools, `roles.${role}.tools`) }),
      ...(row.temperature === undefined ? {} : { temperature: row.temperature === null ? null : number(row.temperature, `roles.${role}.temperature`, 0, 2) }),
      ...(row.systemPrompt === undefined ? {} : { systemPrompt: requiredText(row.systemPrompt, `roles.${role}.systemPrompt`) }),
    } satisfies RoleSettings];
  }));
}

function anyText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function repositoryPaths(value: unknown, label: string): string[] {
  return strings(value, label).map((path) => {
    if (path.includes("\\") || path.includes("\0") || path.split("/").some((part) => !part || [".", "..", ".git"].includes(part))) {
      throw new Error(`${label} must contain checkout-relative paths without traversal`);
    }
    return path;
  });
}

function parseRepository(input: unknown): RepoPolicy {
  const row = keys(input, "repo", ["allowedPaths", "protectedPaths", "checks", "maxToolCallsPerRole", "maxToolCalls",
    "roleTimeoutMs", "instructions"]);
  const inputs = row.checks ?? [];
  if (!Array.isArray(inputs)) throw new Error("repo.checks must be an array");
  const checks = inputs.map((value) => {
    const check = keys(value, "check", ["id", "argv", "timeoutMs", "stdin", "stdout", "ignoreExitCode"]);
    const argv = strings(check.argv, "check.argv");
    if (!argv.length || argv.some((part) => part.includes("\0"))) throw new Error("check.argv must contain a command and usable arguments");
    const timeoutMs = optionalDeadline(check.timeoutMs, "check.timeoutMs");
    const stdout = check.stdout === undefined ? undefined : anyText(check.stdout, "check.stdout");
    if (stdout === undefined && check.stdin !== undefined) throw new Error("check.stdin requires check.stdout");
    if (stdout === undefined && check.ignoreExitCode !== undefined) throw new Error("check.ignoreExitCode requires check.stdout");
    return { id: requiredText(check.id, "check.id"), argv, ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(stdout === undefined ? {} : { stdout,
        ...(check.stdin === undefined ? {} : { stdin: anyText(check.stdin, "check.stdin") }),
        ...(check.ignoreExitCode === undefined ? {} : { ignoreExitCode: boolean(check.ignoreExitCode, "check.ignoreExitCode") }) }) };
  });
  if (new Set(checks.map(({ id }) => id)).size !== checks.length) throw new Error("Repository check IDs must be unique");
  const maxToolCallsPerRole = optionalCount(row.maxToolCallsPerRole, "repo.maxToolCallsPerRole");
  const maxToolCalls = optionalCount(row.maxToolCalls, "repo.maxToolCalls");
  const roleTimeoutMs = optionalDeadline(row.roleTimeoutMs, "repo.roleTimeoutMs");
  return {
    allowedPaths: row.allowedPaths === undefined ? [...defaultRepoPolicy.allowedPaths] : repositoryPaths(row.allowedPaths, "repo.allowedPaths"),
    protectedPaths: repositoryPaths(row.protectedPaths ?? [], "repo.protectedPaths"),
    instructions: repositoryPaths(row.instructions ?? [], "repo.instructions"),
    checks,
    ...(maxToolCallsPerRole === undefined ? {} : { maxToolCallsPerRole }),
    ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
    ...(roleTimeoutMs === undefined ? {} : { roleTimeoutMs }),
  };
}

export function parseConfig(input: unknown): Config {
  const row = keys(input, "config", ["repo", "maxRounds", "maxCalls", "timeoutMs", "output", "models", "roles", "replyFile", "maxCostUsd", "maxTokens"]);
  const timeoutMs = optionalDeadline(row.timeoutMs, "timeoutMs");
  const maxCalls = optionalCount(row.maxCalls, "maxCalls");
  const maxRounds = optionalCount(row.maxRounds, "maxRounds");
  return {
    repo: row.repo === undefined ? undefined : parseRepository(row.repo),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    output: requiredText(row.output ?? "runs", "output"),
    ...(row.models === undefined ? {} : { models: parseModels(row.models) }),
    ...(row.roles === undefined ? {} : { roles: parseRoles(row.roles) }),
    ...(row.replyFile === undefined ? {} : { replyFile: repositoryPaths([requiredText(row.replyFile, "replyFile")], "replyFile")[0]! }),
    ...(row.maxCostUsd === undefined ? {} : { maxCostUsd: number(row.maxCostUsd, "maxCostUsd", 0, 1_000_000) }),
    ...(row.maxTokens === undefined ? {} : { maxTokens: integer(row.maxTokens, "maxTokens", 0, 1_000_000_000) }),
  };
}

export async function loadConfig(path: string | undefined, mode?: Mode): Promise<Config> {
  const settings: unknown = path ? JSON.parse(await readFile(path, "utf8")) : {};
  const config = parseConfig(settings);
  if (mode) refuseUnusedSettings(mode, settings);
  return config;
}

export function parseMode(value: string | undefined): Mode {
  const mode = modes.find((candidate) => candidate === value);
  if (!mode) throw new Error(`Choose --mode ${modes.join(" | ")}`);
  return mode;
}
