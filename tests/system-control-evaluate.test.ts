import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionRanker } from "../src/decision.ts";
import { evaluateBuilder } from "../src/system-control/evaluate.ts";
import type { SystemMap } from "../src/system-control/map.ts";

const map: SystemMap = { header: { kind: "chungus-system-map", version: 1, repository: "o/r", commit: "a".repeat(40),
  builder: "o/model", promptSha256: "b".repeat(64), files: 2,
  usage: { calls: 1, tokens: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 130 },
    billedSubtotalUsd: 1, estimatedSubtotalUsd: 0.25, unknownCostCalls: 0 } },
  entries: ["a.ts", "b.ts"].map(path => ({ path, blob: "c".repeat(40), status: "excluded" })) };

test("evaluation sends no gold paths, reports recall and counts reused map builds once", async () => {
  const inputs: unknown[] = [];
  const rank: DecisionRanker = async (_purpose, query, candidates, _signal, _scope, observer) => {
    inputs.push({ query, candidates });
    observer?.onRequest();
    return { f0: 0.8, f1: query === "second" ? 0.7 : 0.2 };
  };
  const tasks = [
    { id: "a", repository: "o/r", baseCommit: "a".repeat(40), statement: "first", goldFiles: ["a.ts", "invisible-gold"] },
    { id: "b", repository: "o/r", baseCommit: "a".repeat(40), statement: "second", goldFiles: ["b.ts"] },
    { id: "c", repository: "o/r", baseCommit: "a".repeat(40), statement: "third", goldFiles: ["only-absent"] },
  ];
  const result = await evaluateBuilder(rank, tasks, async () => map, {}, new AbortController().signal);
  assert.doesNotMatch(JSON.stringify(inputs), /invisible-gold|only-absent/);
  assert.deepEqual(result.tasks.map(row => [row.recall, row.selected, row.missingGold, row.requests]), [
    [1, 1, ["invisible-gold"], 1], [1, 2, [], 1], [null, 1, ["only-absent"], 1],
  ]);
  assert.equal(result.summary.meanRecall, 1);
  assert.equal(result.summary.fullRecallShare, 1);
  assert.equal(result.summary.gradableTasks, 2);
  assert.equal(result.summary.medianSelected, 1);
  assert.equal(result.summary.mapBuildCostUsd, 1.25);
});

test("maintenance evaluation compares two maps over the same patched task", async () => {
  const { evaluateMaintenance } = await import("../src/system-control/evaluate.ts");
  const seen: string[] = [];
  const rank: DecisionRanker = async (_purpose, statement, _candidates, _signal, _scope, observer) => {
    seen.push(statement);
    observer?.onRequest();
    return seen.length === 1 ? { f0: 0.9, f1: 0.2 } : { f0: 0.2, f1: 0.9 };
  };
  const task = { id: "a", repository: "o/r", baseCommit: map.header.commit, statement: "fixture statement", goldFiles: ["b.ts"] };
  const result = await evaluateMaintenance(rank, [task], async () => ({ maintained: map, fresh: map }), {}, new AbortController().signal);
  assert.deepEqual(seen, ["fixture statement", "fixture statement"]);
  assert.deepEqual(result.tasks.map(row => [row.maintained.recall, row.fresh.recall]), [[0, 1]]);
  assert.equal(result.summary.meanRecallChange, -1);
});


test("evaluation deduplicates batch charges across snapshots and keeps known subtotals for unknown charges", async () => {
  const rank: DecisionRanker = async () => ({ f0: 0.8, f1: 0.2 });
  const usage = map.header.usage!;
  const shared = { id: "00000000-0000-4000-8000-000000000001", usage };
  const independent = { id: "00000000-0000-4000-8000-000000000002", usage };
  const snapshots = ["a", "b", "c", "d"].map(id => ({ id, repository: "o/r", baseCommit: id.repeat(40),
    statement: "fixture statement", goldFiles: ["a.ts"] }));
  const load = (unknownCostCalls: number) => async ({ baseCommit }: { baseCommit: string }) => ({
    ...map, header: { ...map.header, commit: baseCommit, ...(baseCommit.startsWith("d") ? {} : {
      batchReceipts: [baseCommit.startsWith("c") ? { ...independent, usage: { ...usage, unknownCostCalls } } : shared],
    }) },
  });
  const signal = new AbortController().signal;
  const known = await evaluateBuilder(rank, snapshots, load(0), {}, signal);
  assert.equal(known.summary.mapBuildCostUsd, 3.75, "one cache hit is shared, a separate rebuild and a legacy map are charged");
  const incomplete = await evaluateBuilder(rank, snapshots, load(1), {}, signal);
  assert.equal(incomplete.summary.mapBuildCostUsd, null);
  assert.equal(incomplete.summary.knownMapBuildUsd, 3.75);
  assert.equal(incomplete.summary.mapsWithUnknownCost, 1);
});
