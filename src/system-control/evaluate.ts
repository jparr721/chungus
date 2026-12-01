import type { DecisionRanker } from "../decision.ts";
import { localize } from "./localize.ts";
import type { LocalizationOptions } from "./localize.ts";
import type { MapUsage, SystemMap } from "./map.ts";

export interface DevelopmentTask {
  readonly id: string;
  readonly repository: string;
  readonly baseCommit: string;
  readonly statement: string;
  readonly goldFiles: readonly string[];
}

export interface LocalizationResult {
  readonly id: string;
  readonly recall: number | null;
  readonly selected: number;
  readonly missingGold: readonly string[];
  readonly requests: number;
}

export function evaluateSelection(task: DevelopmentTask, map: SystemMap, selected: ReadonlySet<string>,
  requests: number, eligiblePaths?: ReadonlySet<string>): LocalizationResult {
  const available = eligiblePaths ?? new Set(map.entries.map(entry => entry.path));
  const gold = [...new Set(task.goldFiles)];
  const missingGold = gold.filter(path => !available.has(path));
  const present = gold.length - missingGold.length;
  const found = gold.filter(path => available.has(path) && selected.has(path)).length;
  return { id: task.id, recall: present ? found / present : null, selected: selected.size, missingGold, requests };
}

export async function evaluateBuilder(rank: DecisionRanker, tasks: readonly DevelopmentTask[], load: (source: {
  repository: string; baseCommit: string;
}) => Promise<SystemMap>, options: LocalizationOptions, signal: AbortSignal) {
  const groups = new Map<string, { task: DevelopmentTask; index: number }[]>();
  for (const [index, task] of tasks.entries()) {
    const key = `${task.repository}@${task.baseCommit}`;
    const group = groups.get(key) ?? [];
    group.push({ task, index });
    groups.set(key, group);
  }
  const results: LocalizationResult[] = [];
  const accounted = new Map<string, MapUsage>();
  let knownMapBuildUsd = 0, mapsWithUnknownCost = 0;
  for (const group of groups.values()) {
    signal.throwIfAborted();
    const { repository, baseCommit } = group[0]!.task;
    const map = await load({ repository, baseCommit });
    if (map.header.repository !== repository || map.header.commit !== baseCommit)
      throw new Error(`Map does not match development snapshot ${repository}@${baseCommit}`);
    if (map.header.batchReceipts) {
      if (map.header.batchReceipts.some(receipt => receipt.usage.unknownCostCalls > 0)) mapsWithUnknownCost++;
      for (const { id, usage } of map.header.batchReceipts) {
        const previous = accounted.get(id);
        if (previous) {
          if (previous.billedSubtotalUsd !== usage.billedSubtotalUsd || previous.estimatedSubtotalUsd !== usage.estimatedSubtotalUsd ||
              previous.unknownCostCalls !== usage.unknownCostCalls) throw new Error(`Inconsistent System Control batch receipt ${id}`);
          continue;
        }
        accounted.set(id, usage);
        knownMapBuildUsd += usage.billedSubtotalUsd + usage.estimatedSubtotalUsd;
      }
    } else if (map.header.usage) {
      const { billedSubtotalUsd, estimatedSubtotalUsd, unknownCostCalls } = map.header.usage;
      knownMapBuildUsd += billedSubtotalUsd + estimatedSubtotalUsd;
      if (unknownCostCalls) mapsWithUnknownCost++;
    } else if (map.header.builder !== "none") mapsWithUnknownCost++;
    const paths = new Set(map.entries.map(entry => entry.path));
    for (const { task, index } of group) {
      const response = await localize(rank, task.statement, map.entries, options, signal);
      results[index] = evaluateSelection(task, map, new Set(response.selected.map(entry => entry.path)), response.requests, paths);
    }
  }
  const recall = results.flatMap(row => row.recall === null ? [] : [row.recall]);
  const selected = results.map(row => row.selected).sort((a, b) => a - b);
  const halfway = Math.floor(selected.length / 2);
  const medianSelected = !selected.length ? null : selected.length % 2 ? selected[halfway]!
    : (selected[halfway - 1]! + selected[halfway]!) / 2;
  const meanRecall = recall.length ? recall.reduce((a, b) => a + b, 0) / recall.length : null;
  const mapBuildCostUsd = mapsWithUnknownCost ? null : knownMapBuildUsd;
  return { tasks: results, summary: { tasks: results.length, gradableTasks: recall.length, snapshots: groups.size,
    meanRecall, fullRecallShare: recall.length ? recall.filter(value => value === 1).length / recall.length : null,
    medianSelected, requests: results.reduce((sum, row) => sum + row.requests, 0), mapBuildCostUsd, knownMapBuildUsd, mapsWithUnknownCost,
    costPerRecallPointUsd: mapBuildCostUsd !== null && meanRecall ? mapBuildCostUsd / (meanRecall * 100) : null } };
}

export async function evaluateMaintenance(rank: DecisionRanker, tasks: readonly DevelopmentTask[],
  prepare: (task: DevelopmentTask) => Promise<{ maintained: SystemMap; fresh: SystemMap }>,
  options: LocalizationOptions, signal: AbortSignal) {
  const results = [];
  let change = 0, gradable = 0;
  for (const task of tasks) {
    signal.throwIfAborted();
    const { maintained, fresh } = await prepare(task);
    const versions = new Map(fresh.entries.map(file => [file.path, file.blob]));
    if (maintained.entries.length !== versions.size || maintained.entries.some(file => versions.get(file.path) !== file.blob))
      throw new Error(`Maintenance and fresh maps do not cover the same patched tree for ${task.id}`);
    const measure = async (map: SystemMap) => {
      const scored = await localize(rank, task.statement, map.entries, options, signal);
      return evaluateSelection(task, map, new Set(scored.selected.map(file => file.path)), scored.requests);
    };
    const a = await measure(maintained);
    const b = await measure(fresh);
    if (a.recall !== null && b.recall !== null) { change += a.recall - b.recall; gradable++; }
    results.push({ id: task.id, maintained: a, fresh: b });
  }
  return { tasks: results, summary: { tasks: results.length, gradableTasks: gradable, meanRecallChange: gradable ? change / gradable : null } };
}
