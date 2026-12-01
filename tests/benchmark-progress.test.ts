import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runBenchmark, usageFromEvents } from "../src/benchmark.ts";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import { liveUsageFromEvents, readActiveBenchmarkUsage } from "../src/benchmark-telemetry.ts";
import { RunStore, sha256 } from "../src/storage/runs.ts";

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 1,
  billedUsd: 0.1, estimatedUsd: 1000 };

test("live usage separates known settled usage, unknown receipts, and pending calls", () => {
  const events = [
    { type: "run_start", elapsedMs: 0 },
    { type: "inference_start", id: "a", role: "worker" },
    { type: "inference_end", id: "a", usage },
    { type: "inference_start", id: "b", role: "decision:context_relevance" },
    { type: "inference_end", id: "b", usage: { inputTokens: 3, estimatedUsd: 0.2, totalTokens: 4 } },
    { type: "inference_start", id: "c", role: "worker" },
    { type: "inference_end", id: "c", error: "ambiguous" },
    { type: "inference_start", id: "d", role: "verifier", elapsedMs: 40 },
  ];
  const partial = liveUsageFromEvents(events, "sqlite");
  assert.ok(partial);
  assert.equal(partial.callsStarted, 4);
  assert.equal(partial.callsSettled, 3);
  assert.equal(partial.callsPending, 1);
  assert.deepEqual(partial.tokens.inputTokens, { known: 13, unknown: 1 });
  assert.deepEqual(partial.tokens.outputTokens, { known: 5, unknown: 2 });
  assert.deepEqual(partial.tokens.totalTokens, { known: 21, unknown: 1 });
  assert.deepEqual(partial.tokens.reasoningTokens, { known: 1, unknown: 2 });
  assert.equal(partial.billedSubtotalUsd, 0.1);
  assert.equal(partial.estimatedSubtotalUsd, 0.2);
  assert.equal(partial.billedCalls, 1);
  assert.equal(partial.estimatedCalls, 1);
  assert.equal(partial.unknownCostReceipts, 1);
  assert.equal(partial.decisionCallsStarted, 1);
  assert.equal(partial.role, "verifier");
  assert.equal(partial.state, "running");
  assert.equal(partial.elapsedMs, 40);
  assert.equal(partial.runEnded, false);

  const ended = liveUsageFromEvents([...events, { type: "run_end", calls: 4, state: "infra_error", elapsedMs: 50 }], "jsonl");
  assert.ok(ended);
  assert.equal(ended.runEnded, true);
  assert.equal(ended.callsPending, 1); // unresolved; not necessarily still running
  assert.equal(ended.state, "infra_error");
  assert.equal(ended.elapsedMs, 50);
  assert.equal(liveUsageFromEvents([...events, { type: "run_end", calls: 3 }], "jsonl"), null);
  assert.equal(liveUsageFromEvents([...events, events[1]], "sqlite"), null);
  assert.equal(liveUsageFromEvents([], "sqlite"), null);
});

test("live and final accounting use the same receipts and distinguish unresolved dispatches", () => {
  const events = [
    { type: "run_start" },
    { type: "inference_start", id: "worker", role: "worker" },
    { type: "inference_end", id: "worker", usage },
    { type: "inference_start", id: "decision", role: "decision:context_relevance" },
    { type: "inference_end", id: "decision", usage: { ...usage, billedUsd: null, estimatedUsd: 0.2, totalTokens: 18 } },
    { type: "inference_start", id: "pending", role: "worker" },
  ];
  const completed = [...events, { type: "inference_end", id: "pending", usage },
    { type: "run_end", calls: 3, state: "completed" }];
  const live = liveUsageFromEvents(completed, "jsonl");
  assert.ok(live);
  const final = usageFromEvents(completed);
  assert.equal(final.calls, live.callsStarted);
  assert.equal(final.billedSubtotalUsd, live.billedSubtotalUsd);
  assert.equal(final.estimatedSubtotalUsd, live.estimatedSubtotalUsd);
  assert.equal(final.decisionCalls, live.decisionCallsStarted);
  assert.equal(final.decisionCostUsd, 0.2);
  assert.equal(final.tokens.totalTokens, live.tokens.totalTokens.known);

  const unresolved = [...events, { type: "run_end", calls: 3, state: "infra_error" }];
  assert.equal(usageFromEvents(unresolved).unknownCostCalls, 1);
  assert.equal(usageFromEvents(unresolved).totalCostUsd, null);
  assert.equal(usageFromEvents(unresolved).tokens.totalTokens, null);
  assert.equal(liveUsageFromEvents(unresolved, "jsonl")?.callsPending, 1);
  assert.equal(usageFromEvents(events).calls, null);
  assert.equal(liveUsageFromEvents(events, "sqlite")?.callsStarted, 3);
  const malformed = [...events, events[1]];
  assert.equal(liveUsageFromEvents(malformed, "sqlite"), null);
  assert.equal(usageFromEvents(malformed).calls, null);
});

test("read-only telemetry reads active SQLite transactions and final JSONL export", async t => {
  const dir = await mkdtemp(join(tmpdir(), "chungus-progress-sqlite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await readActiveBenchmarkUsage(join(dir, "absent")), null);
  const store = await RunStore.create(dir, "single", {});
  try {
    await store.update({ role: "worker", calls: 1 });
    const id = store.beginDispatch("worker");
    const before = await readFile(join(store.directory, "events.sqlite"));
    const pending = await readActiveBenchmarkUsage(store.directory);
    assert.equal(pending?.source, "sqlite");
    assert.equal(pending?.callsStarted, 1);
    assert.equal(pending?.callsPending, 1);
    assert.equal(pending?.callsSettled, 0);
    assert.deepEqual(await readFile(join(store.directory, "events.sqlite")), before);
    store.endDispatch(id, { usage }, true);
    const settled = await readActiveBenchmarkUsage(store.directory);
    assert.equal(settled?.callsSettled, 1);
    assert.equal(settled?.callsPending, 0);
    assert.deepEqual(settled?.tokens.totalTokens, { known: 17, unknown: 0 });
  } finally {
    await store.finish("completed", {});
  }
  const exported = await readActiveBenchmarkUsage(store.directory);
  assert.equal(exported?.source, "jsonl");
  assert.equal(exported?.runEnded, true);
  assert.equal(exported?.state, "completed");
  assert.equal(exported?.callsSettled, 1);
  assert.equal(exported?.billedSubtotalUsd, 0.1);
  await writeFile(join(store.directory, "events.jsonl"), "malformed");
  assert.equal((await readActiveBenchmarkUsage(store.directory))?.source, "sqlite");
});

test("benchmark progress snapshots cover active work and grading without changing results", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestFile = join(root, "manifest.json"), output = join(root, "experiment");
  const expected = "print(1)\n";
  await writeFile(join(root, "task.txt"), "Print 1");
  await writeFile(join(root, "config.json"), "{}");
  await writeFile(manifestFile, JSON.stringify({ schemaVersion: 1, repetitions: 1, graderId: "fixture",
    tasks: [{ id: "alpha", taskFile: "task.txt", expectedCandidateSha256: sha256(expected) }],
    conditions: ["control", "variant"].map(id => ({ id, configFile: "config.json", mode: "single" })) }));
  const snapshots: BenchmarkProgress[] = [];
  const report = await runBenchmark({ manifestFile, output, runnerIdentity: "fixture", graderId: "fixture",
    onProgress(p) {
      snapshots.push(p);
      // UI errors must not stop attempts. Tampering with a detached observation can never affect saved data.
      if (p.phase === "settled" && p.report.attempts.length === 1) {
        (p.report.attempts[0] as { grade: string }).grade = "fail";
        throw new Error("observer failure");
      }
    },
    async execute({ output, condition, observeRun }) {
      const directory = join(output, "run"), candidate = join(directory, "attempts", "initial", "candidate");
      await mkdir(candidate, { recursive: true });
      observeRun(root); // outside this attempt; must not be reported
      observeRun(directory);
      observeRun(join(output, "unexpected")); // don't replace an attached directory
      await writeFile(join(candidate, "solution.py"), expected);
      await writeFile(join(directory, "events.jsonl"), [
        { type: "run_start" }, { type: "inference_start", id: "a", role: "worker" },
        { type: "inference_end", id: "a", usage }, { type: "run_end", calls: 1 },
      ].map(e => JSON.stringify(e)).join("\n"));
      return { id: "fixture", mode: condition.mode, state: "completed", directory, summary: { candidateSha256: sha256(expected) } };
    },
    async grade(task, candidate) {
      assert.equal(task.expectedCandidateSha256, candidate.sha256);
      assert.equal(snapshots.at(-1)?.phase, "grading");
      return "pass";
    },
  });
  assert.deepEqual(snapshots.map(p => p.phase), ["prepared", "attempt", "run", "grading", "settled", "attempt", "run", "grading", "settled", "finished"]);
  assert.equal(snapshots[0]?.planned, 2);
  assert.equal(snapshots[0]?.completed, 0);
  assert.equal(snapshots[0]?.report.conditions[0]?.planned, 1);
  assert.equal(snapshots[0]?.report.comparisons[0]?.missing, 1);
  assert.equal(snapshots[1]?.active?.state, "executing");
  assert.ok(snapshots[2]?.active?.runDirectory?.endsWith("/runs/run"));
  assert.equal(snapshots[3]?.active?.state, "grading");
  assert.equal(snapshots[4]?.active, undefined);
  assert.equal(snapshots.at(-1)?.completed, 2);
  assert.equal(snapshots.at(-1)?.graded, 2);
  assert.equal(snapshots.at(-1)?.settled, 2);
  assert.deepEqual(snapshots.at(-1)?.report, report);
  assert.deepEqual(report.attempts.map(a => a.grade), ["pass", "pass"]);
});
