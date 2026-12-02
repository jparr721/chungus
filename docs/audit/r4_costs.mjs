// Recorded spend and agent time for the published six-setup run (R4), original attempts only.
// Uses the unmodified receipt accounting in research/round2/benchmark/benchmark-history.mjs.
// Retries are never counted in the totals; their spend is printed separately on the last line.
// Grades come from docs/audit/r4_grades.py, not from this file.
//
// Usage: node docs/audit/r4_costs.mjs [benchmarks folder]
import { homedir } from "node:os";
import { join } from "node:path";
import { collectHistory } from "../../research/round2/benchmark/benchmark-history.mjs";

const root = process.argv[2] ?? join(homedir(), ".cache/chungus/benchmarks/swe-rebench-july-2026/benchmarks");
const run = (await collectHistory(root)).runs.find(r => r.directory === "chungus-2026-11-30T03-04-45-448Z-77531bd2");
if (!run) throw new Error("R4 not found under " + root);
const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] ?? 0), 0);
const bySetup = new Map();
for (const slot of run.slots) {
  const original = slot.records.find(r => r.source === "original");
  if (!original) throw new Error(`No original attempt for ${slot.task} ${slot.condition}`);
  bySetup.set(slot.condition, [...(bySetup.get(slot.condition) ?? []), original]);
}
const pi = sum(bySetup.get("native-pi"), "usd");
console.log("setup                        runs  cost        mean/run   vs Pi     map build  mean minutes");
for (const [setup, rows] of bySetup) {
  const atLeast = rows.some(r => !r.complete) ? ">=" : "  ";
  const usd = sum(rows, "usd");
  const minutes = rows.filter(r => r.minutes != null);
  console.log(`${setup.padEnd(28)} ${String(rows.length).padStart(4)}  ${atLeast}$${usd.toFixed(4).padEnd(8)} ${atLeast}$${(usd / rows.length).toFixed(4)}  ` +
    `${atLeast}${(usd / pi).toFixed(1).padStart(5)}x  $${sum(rows, "mapUsd").toFixed(2).padStart(6)}  ${(sum(minutes, "minutes") / minutes.length).toFixed(1).padStart(6)}`);
}
const records = run.slots.flatMap(s => s.records);
for (const source of ["original", "interrupted", "retry"]) {
  const rows = records.filter(r => r.source === source);
  const atLeast = rows.some(r => !r.complete) ? ">=" : "";
  console.log(`${source.padEnd(12)} ${String(rows.length).padStart(3)} records  ${atLeast}$${sum(rows, "usd").toFixed(2)}`);
}
