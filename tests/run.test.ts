import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfig } from "../src/config.ts";
import { BudgetExhausted, ProviderFailure, startRun, waitForRun } from "../src/run.ts";
import type { RunHandle, RunOutcome } from "../src/run.ts";
import { sha256 } from "../src/storage/runs.ts";

test("a run without a configured model-call budget is not stopped by a default cap", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-unbounded-calls-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) => {
    for (let i = 0; i < 60; i++) await context.dispatch("worker", async () => ({}), () => ({}));
    return "done";
  });
  const result = await run.result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
});

test("benchmark wait helper propagates an early cancellation and removes settled listeners", async () => {
  let cancelled = 0;
  const outcome: RunOutcome = { state: "completed", id: "fixture", mode: "pi-standard", directory: "/fixture", summary: {} };
  const handle: RunHandle = { id: "fixture", directory: "/fixture", output: "/fixture",
    result: Promise.resolve(outcome), cancel() { cancelled++; } };
  const controller = new AbortController();
  let acknowledge!: (value: RunHandle) => void;
  const pending = new Promise<RunHandle>(resolve => { acknowledge = resolve; });
  const awaited = waitForRun(pending, controller.signal);
  controller.abort();
  acknowledge(handle);
  assert.equal(await awaited, outcome);
  assert.equal(cancelled, 1);

  const live = new AbortController();
  assert.equal(await waitForRun(handle, live.signal), outcome);
  live.abort();
  assert.equal(cancelled, 1); // no listener retained after settlement
});

test("ledger snapshots preserve replaced contents without duplicating identical artifacts", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-ledger-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) => {
    await context.ledger({ "task.md": "task", "notes.md": "first" }, { phase: "one" });
    await context.ledger({ "task.md": "task", "notes.md": "second" }, { phase: "two" });
    return {};
  });
  assert.equal((await handle.result).state, "completed");
  const attempt = join(handle.directory, "attempts", "initial");
  const first = JSON.parse(await readFile(join(attempt, "snapshots", "1.json"), "utf8"));
  const second = JSON.parse(await readFile(join(attempt, "snapshots", "2.json"), "utf8"));
  assert.equal(first.hashes["notes.md"], sha256("first"));
  assert.equal(second.hashes["notes.md"], sha256("second"));
  const artifacts = join(attempt, "artifacts", "ledger");
  assert.equal(await readFile(join(artifacts, first.hashes["notes.md"]), "utf8"), "first");
  assert.equal(await readFile(join(artifacts, second.hashes["notes.md"]), "utf8"), "second");
  assert.equal(await readFile(join(attempt, "ledger", "notes.md"), "utf8"), "second");
  assert.equal((await readdir(artifacts)).length, 3);
});

test("existing shared dispatch ceiling refuses a call before invoking the provider", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-budget-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  let dispatched = 0;
  const invoke = async () => ++dispatched;
  const handle = await startRun("pi-task-driven", parseConfig({ output, maxCalls: 1 }), {}, async (context) => {
    await context.dispatch("planner", invoke, (value) => ({ value }));
    await context.dispatch("worker:1", invoke, (value) => ({ value }));
  });
  assert.equal((await handle.result).state, "budget_exhausted");
  assert.equal(dispatched, 1);
  const events = (await readFile(join(handle.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 1);
});

test("settled token and cost accounting includes auxiliary calls and does not double-count reasoning", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-usage-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  let calls = 0;
  const handle = await startRun("pi-task-driven", parseConfig({ output, maxTokens: 12, maxCostUsd: 1 }), {}, async (context) => {
    await context.dispatch("worker:1", async () => ++calls, () => ({ usage: { inputTokens: 5, outputTokens: 3,
      cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 2, billedUsd: 0.4 } }));
    await context.dispatch("decision:context_relevance", async () => ++calls, () => ({ usage: { totalTokens: 2, estimatedUsd: 0.1 } }));
    await context.dispatch("worker:2", async () => ++calls, () => ({}));
  });
  assert.equal((await handle.result).state, "budget_exhausted");
  assert.equal(calls, 2);
  const usage = JSON.parse(await readFile(join(handle.directory, "usage.json"), "utf8"));
  assert.equal(usage.totalTokens, 12);
  assert.equal(usage.totalCostUsd, 0.5);
  assert.equal(usage.unknownCost, 0);
});

test("unknown usage cannot be treated as free under a configured budget", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-unknown-usage-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-task-driven", parseConfig({ output, maxCostUsd: 1 }), {}, async (context) => {
    await context.dispatch("decision:continue", async () => 1, () => ({ usage: { totalTokens: 10 } }));
    assert.fail("Unknown billed or estimated cost must stop the run");
  });
  assert.equal((await handle.result).state, "budget_exhausted");
  const usage = JSON.parse(await readFile(join(handle.directory, "usage.json"), "utf8"));
  assert.equal(usage.totalCostUsd, null);
  assert.equal(usage.unknownCost, 1);
});

test("a malformed receipt remains an ambiguous paid attempt rather than known zero usage", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-bad-receipt-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) => {
    await context.dispatch("worker", async () => 1, () => { throw new Error("malformed receipt"); });
  });
  assert.equal((await handle.result).state, "infra_error");
  const usage = JSON.parse(await readFile(join(handle.directory, "usage.json"), "utf8"));
  assert.equal(usage.totalCostUsd, null);
  assert.equal(usage.totalTokens, null);
  assert.equal(usage.calls, 1);
  const events = (await readFile(join(handle.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter(({ type }) => type === "inference_end").length, 1);
});

test("a thrown ProviderFailure ends the run as provider_error, in status.json too, with its message as the reason", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-provider-failure-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-standard", parseConfig({ output }), {}, async () => { throw new ProviderFailure("x"); });
  const result = await handle.result;
  assert.equal(result.state, "provider_error");
  assert.equal((result.summary as { reason?: unknown }).reason, "x");
  const status = JSON.parse(await readFile(join(handle.directory, "status.json"), "utf8"));
  assert.equal(status.state, "provider_error");
});

test("a budget stop can declare a frozen candidate without claiming public verification", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-budget-submission-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-standard", parseConfig({ output }), {}, async () => {
    throw new BudgetExhausted("cap", { candidateSha256: sha256("patch"), changedFiles: ["src/a"], verification: "unverified" });
  });
  const result = await handle.result;
  assert.equal(result.state, "budget_exhausted");
  assert.deepEqual(result.summary, { state: "budget_exhausted", reason: "cap", candidateSha256: sha256("patch"),
    changedFiles: ["src/a"], verification: "unverified" });
});
