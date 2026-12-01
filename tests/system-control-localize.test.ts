import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionRanker } from "../src/decision.ts";
import { localize } from "../src/system-control/localize.ts";
import type { MapEntry } from "../src/system-control/map.ts";

const entry = (path: string): MapEntry => ({ path, blob: "a".repeat(40), status: "described",
  purpose: `explains ${path}`, criticality: { level: "low", why: "fixture" }, behavior: [],
  assumptions: [], symbols: ["name"], dependsOn: [], usedBy: [] });
const files: MapEntry[] = [entry("a.ts"), entry("b.ts"), { path: "c.ts", blob: "b".repeat(40), status: "excluded" }];
const signal = new AbortController().signal;

test("Jev receives stable file IDs and returns every file over the threshold in score order", async () => {
  const rank: DecisionRanker = async (purpose, query, candidates, receivedSignal, _scope, observer) => {
    assert.equal(purpose, "file_relevance");
    assert.equal(query, "locate the fixture");
    assert.equal(receivedSignal, signal);
    assert.deepEqual(candidates, [{ id: "f0", text: "a.ts — explains a.ts · low · name" },
      { id: "f1", text: "b.ts — explains b.ts · low · name" }, { id: "f2", text: "c.ts" }]);
    observer?.onRequest();
    observer?.onRequest();
    return { f0: 0.6, f1: 0.5, f2: 0.9 };
  };
  const result = await localize(rank, "locate the fixture", files, { threshold: 0.6, variant: "criticality" }, signal);
  assert.deepEqual(result.selected.map(file => file.path), ["c.ts", "a.ts"]);
  assert.deepEqual(result.scores, { f0: 0.6, f1: 0.5, f2: 0.9 });
  assert.equal(result.requests, 2);
});

test("localization rejects missing scores rather than treating them as irrelevance", async () => {
  await assert.rejects(localize(async () => ({ f0: 0.7 }), "locate", files, {}, signal), /missing.*f1/i);
});
