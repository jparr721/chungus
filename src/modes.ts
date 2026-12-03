import { baseRole } from "./config.ts";
import type { Mode } from "./config.ts";

/** Settings every mode reads. A trailing ".*" covers everything below it. */
const shared = ["repo.*", "output", "models.default.*", "models.roles.*", "roles.*",
  "maxCalls", "timeoutMs", "maxCostUsd", "maxTokens"];

/** The settings each mode reads. Anything else in a settings file stops Chungus before it starts. */
const modeSettings: Readonly<Record<Mode, readonly string[]>> = {
  "pi-standard": [...shared, "replyFile"],
  "chungus-gorilla": [...shared, "replyFile", "maxRounds"],
};

/** The roles each mode runs. Keys under models.roles and roles must name one of them, or one instance of it the mode creates
 * (modeInstances). */
export const modeRoles: Readonly<Record<Mode, readonly string[]>> = {
  "pi-standard": ["standard"],
  "chungus-gorilla": ["primary_plan", "ideation", "primary_manage", "worker", "finalize", "cutoff_summary"],
};

/** The instances each mode creates, by the suffix after "role:": chungus-gorilla's workers (src/gorilla/prompts.ts). */
const modeInstances: Partial<Readonly<Record<Mode, Readonly<Record<string, RegExp>>>>> = {
  "chungus-gorilla": { worker: /^\d+$/ },
};

/** chungus-gorilla runs the paper's loop: its advisors never get tools, so roles.<advisor>.tools is not read. */
const advisorsWithoutTools: Partial<Record<Mode, readonly string[]>> = {
  "chungus-gorilla": ["primary_plan", "ideation", "primary_manage", "cutoff_summary"],
};

/** Each setting in a settings file: a value, or an object with nothing in it (empty). */
function leaves(value: unknown, path: readonly string[] = []): { path: readonly string[]; empty: boolean }[] {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined;
  if (entries?.length) return entries.flatMap(([key, child]) => leaves(child, [...path, key]));
  return path.length ? [{ path, empty: entries !== undefined }] : [];
}

/** An empty object is also read when it is on the way to a setting the pattern names (models: {} for models.default). */
function covers(pattern: string, path: readonly string[], empty: boolean): boolean {
  const parts = pattern.split(".");
  const wide = parts.at(-1) === "*";
  const fixed = wide ? parts.slice(0, -1) : parts;
  if (empty && path.length <= fixed.length && path.every((part, index) => fixed[index] === part)) return true;
  return fixed.every((part, index) => path[index] === part) && (wide ? path.length > fixed.length : path.length === fixed.length);
}

/** Refuse any setting the mode does not read, naming the setting and the mode. Reads the raw file, before defaults. */
export function refuseUnusedSettings(mode: Mode, settings: unknown): void {
  const refuse = (path: readonly string[]): never => { throw new Error(`Setting ${path.join(".")} is not used by mode ${mode}`); };
  for (const { path, empty } of leaves(settings)) {
    if (!modeSettings[mode].some((pattern) => covers(pattern, path, empty))) refuse(path);
    const at = path[0] === "roles" ? 1 : path[0] === "models" && path[1] === "roles" ? 2 : -1;
    if (at < 0 || path.length <= at) continue;
    const key = path[at]!, role = baseRole(key);
    const created = key === role || modeInstances[mode]?.[role]?.test(key.slice(role.length + 1)) === true;
    if (!modeRoles[mode].includes(role) || !created) refuse(path.slice(0, at + 1));
    if (path[0] === "roles" && path[2] === "tools" && advisorsWithoutTools[mode]?.includes(role)) refuse(path);
  }
}
