import { keys, requiredText } from "../config.ts";
import { OBJECT_ID, repositoryPath } from "../pi/workspace.ts";
import { tokenMetrics } from "../usage.ts";
import type { TokenMetric } from "../usage.ts";
import { fileCategories } from "./tree.ts";
import type { FileCategory } from "./tree.ts";

export interface MapUsage {
  readonly calls: number;
  readonly tokens: Readonly<Record<TokenMetric, number | null>>;
  readonly billedSubtotalUsd: number;
  readonly estimatedSubtotalUsd: number;
  readonly unknownCostCalls: number;
}

export interface MapBatchReceipt {
  readonly id: string;
  readonly usage: MapUsage;
}

export interface MapHeader {
  readonly kind: "chungus-system-map";
  readonly version: 1;
  readonly repository: string;
  readonly commit: string;
  readonly builder: string;
  readonly categories?: readonly FileCategory[];
  readonly promptSha256: string;
  readonly files: number;
  readonly usage: MapUsage | null;
  readonly batchReceipts?: readonly MapBatchReceipt[];
}

interface MapFile {
  readonly path: string;
  readonly blob: string;
}

type Criticality = { readonly level: "low" | "medium" | "high"; readonly why: string };

export type MapEntry = MapFile & (
  | { readonly status: "described"; readonly purpose: string; readonly behavior: readonly string[];
      readonly criticality: Criticality | null; readonly assumptions: readonly string[]; readonly symbols: readonly string[];
      readonly dependsOn: readonly string[]; readonly usedBy: readonly string[] }
  | { readonly status: "binary" | "too_large" | "excluded" | "description_failed"; readonly usedBy?: readonly string[] }
);

export interface SystemMap {
  readonly header: MapHeader;
  readonly entries: readonly MapEntry[];
}

export type MapLineVariant = "plain" | "criticality";

function matched(value: unknown, label: string, pattern: RegExp): string {
  const text = requiredText(value, label);
  if (!pattern.test(text)) throw new Error(`Invalid ${label}`);
  return text;
}

function count(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} must be a nonnegative integer`);
  return value;
}

function dollars(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`${label} must be a nonnegative number`);
  return value;
}

export function parseMapUsage(value: unknown): MapUsage | null {
  if (value === null) return null;
  const row = keys(value, "map usage", ["calls", "tokens", "billedSubtotalUsd", "estimatedSubtotalUsd", "unknownCostCalls"]);
  const tokens = keys(row.tokens, "map usage tokens", tokenMetrics);
  const calls = count(row.calls, "map usage calls");
  const unknownCostCalls = count(row.unknownCostCalls, "map usage unknown cost calls");
  if (unknownCostCalls > calls) throw new Error("Map usage has more unknown costs than calls");
  return { calls, unknownCostCalls, tokens: Object.fromEntries(tokenMetrics.map(key =>
    [key, tokens[key] === null ? null : count(tokens[key], key)])) as Record<TokenMetric, number | null>,
  billedSubtotalUsd: dollars(row.billedSubtotalUsd, "billed subtotal"),
  estimatedSubtotalUsd: dollars(row.estimatedSubtotalUsd, "estimated subtotal") };
}

export function mapReceiptId(value: unknown): string {
  return matched(value, "map batch receipt ID", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
}

function parseBatchReceipts(value: unknown, usage: MapUsage | null): MapBatchReceipt[] {
  if (!Array.isArray(value) || usage === null) throw new Error("Map batch receipts require build usage");
  const ids = new Set<string>();
  let calls = 0, unknown = 0;
  const receipts = value.map(item => {
    const row = keys(item, "map batch receipt", ["id", "usage"]);
    const id = mapReceiptId(row.id);
    if (ids.has(id)) throw new Error("Duplicate map batch receipt ID");
    ids.add(id);
    const usage = parseMapUsage(row.usage);
    if (!usage?.calls) throw new Error("Map batch receipt has no calls");
    calls += usage.calls;
    unknown += usage.unknownCostCalls;
    return { id, usage };
  });
  if (calls !== usage.calls || unknown !== usage.unknownCostCalls)
    throw new Error("Map batch receipts do not match the reported build usage");
  return receipts;
}

function parseHeader(value: unknown): MapHeader {
  const row = keys(value, "map header", ["kind", "version", "repository", "commit", "builder", "promptSha256", "files", "usage", "categories", "batchReceipts"]);
  if (row.kind !== "chungus-system-map" || row.version !== 1) throw new Error("Unrecognized System Control map format");
  const categories = row.categories === undefined ? undefined : texts(row.categories, "map categories");
  if (categories && (new Set(categories).size !== categories.length ||
      !categories.every(category => fileCategories.includes(category as FileCategory)))) throw new Error("Invalid map file categories");
  const usage = parseMapUsage(row.usage);
  const batchReceipts = row.batchReceipts === undefined ? undefined : parseBatchReceipts(row.batchReceipts, usage);
  return { kind: row.kind, version: row.version, repository: requiredText(row.repository, "map repository"),
    ...(categories === undefined ? {} : { categories: categories as FileCategory[] }),
    commit: matched(row.commit, "map commit", OBJECT_ID), builder: requiredText(row.builder, "map builder"),
    promptSha256: matched(row.promptSha256, "map prompt hash", /^[0-9a-f]{64}$/),
    files: count(row.files, "map file count"), usage, ...(batchReceipts === undefined ? {} : { batchReceipts }) };
}

function texts(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map(item => requiredText(item, label));
}

function paths(value: unknown, label: string): string[] {
  return texts(value, label).map(repositoryPath);
}

function criticality(value: unknown, floor: boolean): Criticality | null {
  if (value === null && floor) return null;
  const row = keys(value, "map criticality", ["level", "why"]);
  if (row.level !== "low" && row.level !== "medium" && row.level !== "high") throw new Error("Invalid map criticality level");
  return { level: row.level, why: requiredText(row.why, "map criticality reason") };
}

export function parseMapEntry(value: unknown, floor = false): MapEntry {
  const basic = ["path", "blob", "status", "usedBy"];
  const row = keys(value, "map entry", [...basic, "purpose", "behavior", "criticality", "assumptions", "symbols", "dependsOn"]);
  const path = repositoryPath(requiredText(row.path, "map file path"));
  const blob = matched(row.blob, `blob for ${path}`, OBJECT_ID);
  const status = row.status;
  if (status === "binary" || status === "too_large" || status === "excluded" || status === "description_failed") {
    keys(row, `${status} map entry`, basic);
    return { path, blob, status, ...(row.usedBy === undefined ? {} : { usedBy: paths(row.usedBy, "usedBy") }) };
  }
  if (status !== "described") throw new Error(`Invalid map status for ${path}`);
  return { path, blob, status, purpose: row.purpose === "" && floor ? "" : requiredText(row.purpose, "map purpose"),
    behavior: texts(row.behavior, "behavior"), criticality: criticality(row.criticality, floor),
    assumptions: texts(row.assumptions, "assumptions"), symbols: texts(row.symbols, "symbols"),
    dependsOn: paths(row.dependsOn, "dependsOn"), usedBy: paths(row.usedBy, "usedBy") };
}

export function parseMap(text: string): SystemMap {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) throw new Error("System Control map is empty");
  const rows = lines.map((line, index) => {
    try { return JSON.parse(line) as unknown; }
    catch { throw new Error(`Invalid JSON on System Control map line ${index + 1}`); }
  });
  const header = parseHeader(rows[0]);
  const entries = rows.slice(1).map(row => parseMapEntry(row, header.builder === "none"));
  if (entries.length !== header.files) throw new Error("System Control map file count differs from the header");
  if (new Set(entries.map(entry => entry.path)).size !== entries.length) throw new Error("Duplicate map file path");
  return { header, entries };
}

export function serializeMap(header: MapHeader, entries: readonly MapEntry[]): string {
  const ordered = entries.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return [header, ...ordered].map(row => JSON.stringify(row)).join("\n") + "\n";
}

export function linkEntries(input: readonly MapEntry[]): { entries: MapEntry[]; droppedLinks: number } {
  const reverse = new Map<string, string[]>(input.map(entry => [entry.path, []]));
  let droppedLinks = 0;
  const linked = input.map(entry => {
    if (entry.status !== "described") return { path: entry.path, blob: entry.blob, status: entry.status };
    const dependsOn = [...new Set(entry.dependsOn.filter(path => {
      if (path !== entry.path && reverse.has(path)) return true;
      droppedLinks++;
      return false;
    }))].sort();
    for (const path of dependsOn) reverse.get(path)!.push(entry.path);
    return { ...entry, dependsOn };
  });
  return { droppedLinks, entries: linked.map(entry => {
    const usedBy = reverse.get(entry.path)!.sort();
    return entry.status === "described" || usedBy.length ? { ...entry, usedBy } : entry;
  }) };
}

export function jevLine(entry: MapEntry, variant: MapLineVariant): string {
  if (entry.status === "excluded" || entry.status === "description_failed") return entry.path;
  if (entry.status !== "described")
    return `${entry.path} — ${entry.status === "binary" ? "(binary)" : "(too large to describe)"}`;
  const fields = [entry.purpose, variant === "criticality" ? entry.criticality?.level : undefined, entry.symbols.join(", ")]
    .map(text => text?.replace(/\s+/gu, " ").trim()).filter(Boolean);
  return fields.length ? `${entry.path} — ${fields.join(" · ")}` : entry.path;
}
