// Paired task-level analysis for actual Chungus benchmark reports.
// Never treats repeated runs of the same task as independent tasks.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
function interval(values, resamples = 10000) {
  if (values.length < 2) return null;
  let state = 0x4b2c19d3;
  const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const draws = Array.from({ length: resamples }, () =>
    mean(Array.from({ length: values.length }, () => values[Math.floor(random() * values.length)])));
  draws.sort((a, b) => a - b);
  return [draws[Math.floor(resamples * 0.025)], draws[Math.floor(resamples * 0.975)]];
}

export function analyze(report) {
  if (!Array.isArray(report.attempts) || !Array.isArray(report.conditions) || report.conditions.length < 2)
    throw new Error("Expected a paired Chungus benchmark report");
  const conditions = report.conditions.map(c => c.id);
  if (new Set(conditions).size !== conditions.length) throw new Error("Duplicate condition");
  const cells = new Map();
  const key = (task, repetition, condition) => JSON.stringify([task, repetition, condition]);
  const pairs = new Map();
  for (const a of report.attempts) {
    if (typeof a.taskId !== "string" || !Number.isSafeInteger(a.repetition) ||
        !conditions.includes(a.conditionId) || !["pass", "fail", "ungraded"].includes(a.grade))
      throw new Error("Unexpected benchmark result");
    const id = key(a.taskId, a.repetition, a.conditionId);
    if (cells.has(id)) throw new Error("Duplicate benchmark attempt");
    cells.set(id, a);
    pairs.set(JSON.stringify([a.taskId, a.repetition]), [a.taskId, a.repetition]);
  }
  if (report.conditions.some(c => typeof c.planned === "number" && c.planned !== pairs.size))
    throw new Error("Benchmark report omits planned task/repetition pairs");
  return conditions.flatMap((baseline, i) => conditions.slice(i + 1).map(condition => {
    const tasks = new Map();
    let wins = 0, losses = 0, ties = 0, incomplete = 0;
    let lower = 0, upper = 0;
    for (const [task, rep] of pairs.values()) {
      const left = cells.get(key(task, rep, baseline))?.grade ?? "ungraded";
      const right = cells.get(key(task, rep, condition))?.grade ?? "ungraded";
      const difference = Number(right === "pass") - Number(left === "pass");
      const differences = tasks.get(task) ?? [];
      differences.push(difference); tasks.set(task, differences);
      lower += difference - Number(left === "ungraded");
      upper += difference + Number(right === "ungraded");
      if (left === "ungraded" || right === "ungraded") incomplete++;
      else if (difference > 0) wins++;
      else if (difference < 0) losses++;
      else ties++;
    }
    const total = pairs.size;
    if (!total) throw new Error("No benchmark attempts to analyze");
    const byTask = [...tasks.values()].map(mean);
    const paired = wins + losses + ties;
    const a = report.conditions.find(c => c.id === baseline);
    const b = report.conditions.find(c => c.id === condition);
    const costA = a?.costPerSuccessUsd, costB = b?.costPerSuccessUsd;
    return {
      baseline, condition, distinctTasks: tasks.size, plannedPairs: total,
      gradedPairs: paired, incompletePairs: incomplete, wins, losses, ties,
      completeCaseDifference: paired ? (wins - losses) / paired : null,
      // An unknown grading outcome counts as not-yet-successful for this
      // conservative estimator; the separate bounds show what is unresolved.
      conservativePairedDifference: mean(byTask),
      descriptiveTaskBootstrap95: interval(byTask),
      missingOutcomeBounds: [lower / total, upper / total],
      costPerSuccessUsd: { baseline: costA ?? null, intervention: costB ?? null,
        ratio: typeof costA === "number" && costA > 0 && typeof costB === "number" ? costB / costA : null },
    };
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error("Usage: node analyze.mjs /path/to/report.json");
  console.log(JSON.stringify(analyze(JSON.parse(readFileSync(process.argv[2], "utf8"))), null, 2));
}
