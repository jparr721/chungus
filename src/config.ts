import { readFile } from "node:fs/promises";
import type { ContextPolicy } from "./context.ts";

export const modes = ["single", "gvs5h-v2", "single-budgeted", "single-best-of-n", "task-driven-raw", "pi-standard", "pi-gvs5h", "pi-task-driven", "pi-single-budgeted"] as const;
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
  /** Optional tool-call budgets. Without them only the model-call budget bounds a run. */
  readonly maxToolCallsPerRole?: number;
  readonly maxToolCallsPerSlot?: number;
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

export interface DecisionPolicy {
  readonly mode: "disabled" | "heuristic" | "native-classifier" | "chat-json";
  readonly model?: ModelSpec;
  /** Opt-in cap on decision-model requests; when absent every decision goes to the model. */
  readonly maxCalls?: number;
  readonly threshold: number;
  /** Extra HTTP headers sent with every decision-model request, such as a provider's opt-in or routing header.
   * Run configurations are recorded with each run, so never put credentials here. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Native classifiers only. When the classifier rejects a single candidate as too long for its context, retry
   * that request once with these headers added to `headers` (for example a provider's long-context opt-in).
   * Unset: that rejection is a provider failure. */
  readonly overflowRetryHeaders?: Readonly<Record<string, string>>;
  /** The decision model's price in USD per million tokens (Pi's catalog unit), used instead of the catalog's.
   * All four rates are required; none is assumed. Unset, and with no price in the catalog, the model's
   * receipts report tokens with an unknown cost ("catalog lists no price"). */
  readonly price?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
}

export interface SchedulerPolicy {
  readonly order: "ordered" | "unblock" | "decision";
  readonly manager: "blocked" | "never";
  readonly managerRetries: number;
  readonly finalizer: boolean;
  readonly earlyStop: boolean;
  readonly entryRouting: boolean;
  readonly effort: "fixed" | "decision";
  readonly effortLevels: readonly ThinkingLevel[];
}

export interface ResearchPolicy {
  readonly rollback: boolean;
  readonly scheduler: SchedulerPolicy;
  readonly context?: ContextPolicy;
  readonly decision: DecisionPolicy;
  readonly roleGuidance?: Readonly<Partial<Record<"planner" | "worker" | "manager" | "finalizer", string>>>;
}

export const defaultScheduler: SchedulerPolicy = {
  order: "ordered", manager: "blocked", managerRetries: 1, finalizer: true, earlyStop: false, entryRouting: false,
  effort: "fixed", effortLevels: ["low", "medium", "high"],
};

export interface Config {
  readonly sandbox: { readonly image: string; readonly runtime?: string } | undefined;
  readonly repo: RepoPolicy | undefined;
  /** Optional round cap. Unset: the task-driven modes run until every task is settled; the GVS5H and
   * budgeted single-role modes use the paper's protocol.maxRounds. */
  readonly maxRounds?: number;
  /** Optional model-call budget. Unset means the run continues until the agents finish. */
  readonly maxCalls?: number;
  /** Optional wall-clock deadline for a whole run. */
  readonly timeoutMs?: number;
  readonly output: string;
  readonly models?: ModelPolicy;
  readonly roles?: Readonly<Record<string, RoleSettings>>;
  /** Checkout-relative file that a role without tools writes the code in its reply to.
   * pi-gvs5h also shows it to its roles as the current solution. */
  readonly replyFile?: string;
  readonly research?: ResearchPolicy;
  // Settled-usage limits stop subsequent dispatches; maxCalls, when set, is the hard dispatch cap.
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly singleReview?: boolean;
  /** Number of independent samples in the preregistered raw-code best-of-N control. */
  readonly bestOfN?: number;
  readonly publicSamplePolicy?: "reference" | "strict";
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function keys(value: unknown, label: string, names: readonly string[]): Record<string, unknown> {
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

function parseResearch(input: unknown): ResearchPolicy {
  const row = keys(input, "research", ["rollback", "scheduler", "context", "decision", "roleGuidance"]);
  const s = keys(row.scheduler ?? {}, "research.scheduler", ["order", "manager", "managerRetries", "finalizer", "earlyStop", "entryRouting", "effort", "effortLevels"]);
  const effortLevels = s.effortLevels === undefined ? defaultScheduler.effortLevels :
    strings(s.effortLevels, "scheduler.effortLevels").map((level) => choice(level, "scheduler.effortLevels", thinkingLevels));
  if (!effortLevels.length || new Set(effortLevels).size !== effortLevels.length) throw new Error("scheduler.effortLevels must be nonempty and unique");
  const scheduler: SchedulerPolicy = {
    order: choice(s.order ?? defaultScheduler.order, "scheduler.order", ["ordered", "unblock", "decision"]),
    manager: choice(s.manager ?? defaultScheduler.manager, "scheduler.manager", ["blocked", "never"]),
    managerRetries: integer(s.managerRetries ?? defaultScheduler.managerRetries, "scheduler.managerRetries", 0, 5),
    finalizer: boolean(s.finalizer ?? defaultScheduler.finalizer, "scheduler.finalizer"),
    earlyStop: boolean(s.earlyStop ?? defaultScheduler.earlyStop, "scheduler.earlyStop"),
    entryRouting: boolean(s.entryRouting ?? defaultScheduler.entryRouting, "scheduler.entryRouting"),
    effort: choice(s.effort ?? defaultScheduler.effort, "scheduler.effort", ["fixed", "decision"]), effortLevels,
  };
  const d = keys(row.decision ?? {}, "research.decision", ["mode", "model", "maxCalls", "threshold", "headers", "overflowRetryHeaders", "price"]);
  const mode = choice(d.mode ?? "disabled", "decision.mode", ["disabled", "heuristic", "native-classifier", "chat-json"]);
  // Request headers are an RFC 9110 token name and a single-line value.
  const headerSet = (value: unknown, label: string) => Object.fromEntries(Object.entries(record(value, label)).map(([name, text]) => {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`${label} has an invalid header name "${name}"`);
    if (typeof text !== "string" || /[\0\r\n]/.test(text)) throw new Error(`${label}.${name} must be a single-line string`);
    return [name, text];
  }));
  const priceRates = (value: unknown, label: string) => {
    const rates = keys(value, label, ["input", "output", "cacheRead", "cacheWrite"]);
    const rate = (name: "input" | "output" | "cacheRead" | "cacheWrite") => number(rates[name], `${label}.${name}`, 0, Number.MAX_SAFE_INTEGER);
    return { input: rate("input"), output: rate("output"), cacheRead: rate("cacheRead"), cacheWrite: rate("cacheWrite") };
  };
  const decision: DecisionPolicy = { mode,
    ...(d.maxCalls === undefined ? {} : { maxCalls: integer(d.maxCalls, "decision.maxCalls", 0, Number.MAX_SAFE_INTEGER) }),
    threshold: number(d.threshold ?? 0.5, "decision.threshold", 0, 1),
    ...(d.model === undefined ? {} : { model: parseModel(d.model, "decision.model") }),
    ...(d.headers === undefined ? {} : { headers: headerSet(d.headers, "decision.headers") }),
    ...(d.overflowRetryHeaders === undefined ? {} : { overflowRetryHeaders: headerSet(d.overflowRetryHeaders, "decision.overflowRetryHeaders") }),
    ...(d.price === undefined ? {} : { price: priceRates(d.price, "decision.price") }) };
  if ((mode === "native-classifier" || mode === "chat-json") && !decision.model) throw new Error("Model-backed decisions require decision.model");
  if (mode === "native-classifier" && decision.model?.thinkingLevel !== undefined) throw new Error("A native classifier does not accept a thinking level");
  if ((decision.headers || decision.price) && mode !== "native-classifier" && mode !== "chat-json")
    throw new Error("decision.headers and decision.price require a model-backed decision mode");
  if (decision.overflowRetryHeaders && mode !== "native-classifier") throw new Error("decision.overflowRetryHeaders applies only to a native classifier");
  const c = row.context === undefined ? undefined : keys(row.context, "research.context", ["selection", "maxChars", "compaction",
    "observationChars", "recentObservations", "retrieve", "retrievalLimit", "minScore"]);
  const context: ContextPolicy | undefined = c === undefined ? undefined : {
    selection: choice(c.selection ?? "full", "context.selection", ["full", "heuristic", "decision"]),
    maxChars: integer(c.maxChars ?? 32000, "context.maxChars", 1, Number.MAX_SAFE_INTEGER),
    compaction: choice(c.compaction ?? "off", "context.compaction", ["off", "mask", "decision"]),
    observationChars: integer(c.observationChars ?? 1000, "context.observationChars", 160, 100_000),
    recentObservations: integer(c.recentObservations ?? 2, "context.recentObservations", 0, 100),
    retrieve: boolean(c.retrieve ?? false, "context.retrieve"),
    retrievalLimit: integer(c.retrievalLimit ?? 3, "context.retrievalLimit", 0, 16),
    minScore: number(c.minScore ?? decision.threshold, "context.minScore", 0, 1),
  };
  if (mode === "disabled" && (scheduler.order === "decision" || scheduler.earlyStop || scheduler.entryRouting || scheduler.effort === "decision" ||
      context?.selection === "decision" || context?.compaction === "decision")) {
    throw new Error("Decision-backed policies require a non-disabled decision mode");
  }
  const guidance = row.roleGuidance === undefined ? undefined : keys(row.roleGuidance, "research.roleGuidance", ["planner", "worker", "manager", "finalizer"]);
  const roleGuidance = guidance === undefined ? undefined : Object.fromEntries(Object.entries(guidance).map(([role, value]) => {
    const text = requiredText(value, `roleGuidance.${role}`);
    if (text.length > 4000) throw new Error(`roleGuidance.${role} exceeds 4000 characters`);
    return [role, text];
  }));
  return { rollback: boolean(row.rollback ?? true, "research.rollback"), scheduler, decision, ...(context === undefined ? {} : { context }),
    ...(roleGuidance === undefined ? {} : { roleGuidance }) };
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
  const maxToolCallsPerSlot = optionalCount(row.maxToolCallsPerSlot, "repo.maxToolCallsPerSlot");
  const roleTimeoutMs = optionalDeadline(row.roleTimeoutMs, "repo.roleTimeoutMs");
  return {
    allowedPaths: row.allowedPaths === undefined ? [...defaultRepoPolicy.allowedPaths] : repositoryPaths(row.allowedPaths, "repo.allowedPaths"),
    protectedPaths: repositoryPaths(row.protectedPaths ?? [], "repo.protectedPaths"),
    instructions: repositoryPaths(row.instructions ?? [], "repo.instructions"),
    checks,
    ...(maxToolCallsPerRole === undefined ? {} : { maxToolCallsPerRole }),
    ...(maxToolCallsPerSlot === undefined ? {} : { maxToolCallsPerSlot }),
    ...(roleTimeoutMs === undefined ? {} : { roleTimeoutMs }),
  };
}

export function parseConfig(input: unknown): Config {
  const row = keys(input, "config", ["sandbox", "repo", "maxRounds", "maxCalls", "timeoutMs", "output", "models", "roles", "replyFile", "research", "maxCostUsd", "maxTokens", "singleReview", "bestOfN", "publicSamplePolicy"]);
  const timeoutMs = optionalDeadline(row.timeoutMs, "timeoutMs");
  const maxCalls = optionalCount(row.maxCalls, "maxCalls");
  const maxRounds = optionalCount(row.maxRounds, "maxRounds");
  return {
    sandbox: row.sandbox === undefined ? undefined : parseSandbox(row.sandbox),
    repo: row.repo === undefined ? undefined : parseRepository(row.repo),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    output: requiredText(row.output ?? "runs", "output"),
    ...(row.models === undefined ? {} : { models: parseModels(row.models) }),
    ...(row.roles === undefined ? {} : { roles: parseRoles(row.roles) }),
    ...(row.replyFile === undefined ? {} : { replyFile: repositoryPaths([requiredText(row.replyFile, "replyFile")], "replyFile")[0]! }),
    ...(row.research === undefined ? {} : { research: parseResearch(row.research) }),
    ...(row.maxCostUsd === undefined ? {} : { maxCostUsd: number(row.maxCostUsd, "maxCostUsd", 0, 1_000_000) }),
    ...(row.maxTokens === undefined ? {} : { maxTokens: integer(row.maxTokens, "maxTokens", 0, 1_000_000_000) }),
    ...(row.singleReview === undefined ? {} : { singleReview: boolean(row.singleReview, "singleReview") }),
    ...(row.bestOfN === undefined ? {} : { bestOfN: integer(row.bestOfN, "bestOfN", 1, 20) }),
    ...(row.publicSamplePolicy === undefined ? {} : { publicSamplePolicy: choice(row.publicSamplePolicy, "publicSamplePolicy", ["reference", "strict"] as const) }),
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
