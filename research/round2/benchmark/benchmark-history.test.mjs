import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectHistory, measurement, summarizeSlots } from "./benchmark-history.mjs";

const usage = (costUsd, fields = {}) => ({ costUsd, costComplete: costUsd !== null, costSources: costUsd === null ? ["unpriced"] : ["catalog"],
  unpricedCalls: costUsd === null ? 1 : 0, decisionCostUsd: 0, calls: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, ...fields });
const row = (task, setup, outcome, costUsd = 0.01, fields = {}) => ({ task, setup, attempt: 1, outcome, error: outcome === "harness failure" ? "E" : null,
  agentSec: 120, overDeclaredLimit: false, usage: usage(costUsd), ...fields });

test("a trial's measurements come from the runner's own accounting, with no built-in price", () => {
  const solved = measurement(row("a", "pi", "solved", 0.25, { usage: usage(0.25, { decisionCostUsd: 0.05 }) }));
  assert.deepEqual([solved.grade, solved.outcome, solved.usd, solved.complete, solved.decisionUsd, solved.minutes], [1, "solved", 0.25, true, 0.05, 2]);
  const unpriced = measurement(row("a", "pi", "model failure", null));
  assert.deepEqual([unpriced.grade, unpriced.usd, unpriced.complete, unpriced.input], [0, null, false, 100]);
  assert.equal(measurement(row("a", "pi", "harness failure")).grade, 0, "an errored trial counts as Harbor graded it");
  assert.equal(measurement(row("a", "pi", "provider failure")).grade, 0, "a provider failure is unsolved until it runs again");
});

test("each setup counts model, harness and provider failures and keeps the spend of attempts run again apart", () => {
  const settled = [measurement(row("a", "x", "solved", 0.5)), measurement(row("b", "x", "model failure", 0.25)),
    measurement(row("c", "x", "harness failure", null)), measurement(row("d", "x", "provider failure", 0))];
  const interrupted = { ...measurement({ usage: usage(1) }, "interrupted") };
  const result = summarizeSlots([{ effective: settled[0], records: [interrupted, settled[0]] }, { effective: settled[1], records: [settled[1]] },
    { effective: settled[2], records: [settled[2]] }, { effective: settled[3], records: [settled[3]] }, { effective: null, records: [] }]);
  assert.deepEqual([result.planned, result.settled, result.solved, result.modelFailures, result.harnessFailures, result.providerFailures],
    [5, 4, 1, 1, 1, 1]);
  assert.equal(result.harnessErrors, undefined);
  assert.deepEqual([result.settledUsd, result.allUsd, result.partial, result.priced], [0.75, 1.75, 1, 3]);
});

test("history reads runs prepared by the runner and lists the runs it cannot read", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = join(root, "run-1");
  await mkdir(run);
  const setups = [{ id: "pi", agent: "pi", mode: null, settingsSha256: null }, { id: "pi-standard", agent: "chungus", mode: "pi-standard", settingsSha256: null }];
  const tasks = ["a", "b"].map(id => ({ id, taskChecksum: "sum-" + id }));
  await writeFile(join(run, "plan.json"), JSON.stringify({ schemaVersion: 3, version: "v1", source: { dataset: "d", revision: "r" }, model: "acme/big",
    thinking: "high", piVersion: "1.2.3", taskTimeLimits: false, attempts: 1, implementationSha256: "i", prices: {}, decisionModels: [], tasks, setups }));
  await writeFile(join(run, "controls.json"), JSON.stringify({ a: { nop: 0, oracle: 1, eligible: true }, b: { nop: 0, oracle: 0, eligible: false } }));
  await writeFile(join(run, "trials.json"), JSON.stringify({ trials: [row("a", "pi", "solved"), row("a", "pi-standard", "harness failure", null)],
    archived: [{ task: "a", setup: "pi", attempt: 1, reason: "interrupted", usage: usage(0.5) },
      { task: "a", setup: "pi", attempt: 1, reason: "provider failure", outcome: "provider failure", usage: usage(0.25) }] }));
  const old = join(root, "old");
  await mkdir(old);
  await writeFile(join(old, "plan.json"), JSON.stringify({ schemaVersion: 2 }));
  const older = join(root, "older");
  await mkdir(older);
  await writeFile(join(older, "plan.json"), JSON.stringify({ schemaVersion: 1 }));
  for (const [name, plan] of [["newer", { schemaVersion: 4 }], ["unknown", {}]]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "plan.json"), JSON.stringify(plan));
  }
  const history = await collectHistory(root);
  assert.equal(history.runs.length, 1);
  assert.deepEqual(history.skipped, [
    { directory: "newer", reason: "not prepared by this version of harbor_benchmark.py" },
    { directory: "old", reason: "prepared before failures were classified three ways (plan schema 2); see snapshots/2026-12-01" },
    { directory: "older", reason: "prepared before failures were classified three ways (plan schema 1); see snapshots/2026-12-01" },
    { directory: "unknown", reason: "not prepared by this version of harbor_benchmark.py" }]);
  const [loaded] = history.runs;
  assert.deepEqual([loaded.dataset, loaded.revision], ["d", "r"], "the plan records its source under source");
  assert.deepEqual(loaded.setups.map(s => [s.id, s.solved, s.harnessFailures, s.providerFailures, s.allUsd]),
    [["pi", 1, 0, 0, 0.76], ["pi-standard", 0, 1, 0, 0]]);
  const slot = loaded.slots.find(s => s.task === "a" && s.setup === "pi");
  assert.deepEqual(slot.records.map(r => [r.source, r.outcome]), [["interrupted", null], ["provider failure", "provider failure"],
    ["final", "solved"]], "each attempt run again keeps its reason and outcome");
  assert.deepEqual(Object.keys(loaded.taskIdentities), ["a"], "only tasks whose controls pass");
  assert.equal(history.jevUsdPerMillion, undefined);
  const source = await readFile(new URL("./benchmark-history.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /0\.042|jev|typesafe|retr(y|ies)/i);
});
