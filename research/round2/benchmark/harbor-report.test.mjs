import test from "node:test";
import assert from "node:assert/strict";
import { piUsage, renderReport, versionResult } from "./harbor-report.mjs";

const plan = { schemaVersion: 1, phase: "diagnostic", dataset: "fixture", revision: "r1", sourceTreeSha256: "a".repeat(64),
  taskId: "task", taskName: "fixture/task", baseCommit: "b".repeat(40), taskChecksum: "c".repeat(64),
  verifierSha256: "d".repeat(64), version: "v1", implementationSha256: "e".repeat(64), model: "openai/gpt-6-luna",
  thinking: "medium", piVersion: "1.7.0", budgetCalls: 20, timeoutSec: 3000 };
function receipt(arm, reward, fields = {}) {
  return { task_name: plan.taskName, task_checksum: plan.taskChecksum, agent_info: { name: arm },
    exception_info: null, reward_valid: true, verifier_result: { rewards: { reward } }, ...fields };
}
const controls = { nop: receipt("nop", 0), oracle: receipt("oracle", 1) };

test("Pi cost and cache-inclusive input are cross-checked against native receipts", () => {
  const events = JSON.stringify({ type: "message_end", message: { role: "assistant",
    usage: { input: 10, cacheRead: 20, cacheWrite: 3, output: 6, reasoning: 2, cost: { total: 0.025 } } } });
  const harbor = { n_input_tokens: 33, n_cache_tokens: 20, n_output_tokens: 6, cost_usd: 0.025 };
  assert.equal(piUsage(events, harbor).inputTokens, 33);
  assert.equal(piUsage(events, harbor).costKind, "estimated");
  assert.equal(piUsage(events, { ...harbor, n_input_tokens: 32 }).inputTokens, null);
  assert.equal(piUsage(events + "\n" + JSON.stringify({ type: "message_end", message: { role: "assistant" } }), harbor).costUsd, null);
});

test("version report never treats unavailable or unvalidated grades as failing attempts", () => {
  const pending = versionResult(plan, {}, null);
  assert.equal(pending.arms[0].grade, null);
  assert.equal(pending.arms[0].state, "pending");
  const unvalidated = versionResult(plan, { pi: receipt("pi", 1) }, null);
  assert.equal(unvalidated.arms[0].grade, null);
  const ready = versionResult(plan, { ...controls, pi: receipt("pi", 0), chungus: receipt("chungus-pi-diagnostic", 1) }, null);
  assert.deepEqual(ready.arms.map(a => a.grade), [0, 1]);
  const report = renderReport([ready, versionResult({ ...plan, version: "v2" }, {}, null)]);
  assert.match(report, /Official task result/);
  assert.match(report, /Input tokens/);
  assert.match(report, /Inference cost/);
  assert.match(report, /v2/);
  assert.match(report, /not validated/);
});

test("version plots reject unmatched research conditions and escape labels", () => {
  const a = versionResult(plan, controls, null);
  const b = versionResult({ ...plan, version: "v2", budgetCalls: 30 }, controls, null);
  assert.throws(() => renderReport([a, b]), /different tasks/);
  assert.throws(() => versionResult(plan, { pi: { ...receipt("pi", 1), task_checksum: "wrong" } }, null), /identity/);
  const strange = versionResult({ ...plan, version: "<script>alert(1)</script>" }, {}, null);
  assert.doesNotMatch(renderReport([strange]), /<script>alert/);
});
