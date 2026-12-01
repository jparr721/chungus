import test from "node:test";
import assert from "node:assert/strict";
import { eventCosts, summarizeSlots } from "./benchmark-history.mjs";

test("prices only observed Jev input and preserves unknown requests and map spend", () => {
  const events = [{ type: "run_start" }];
  function call(id, role, provider, model, usage) {
    events.push({ type: "inference_start", id, role }, { type: "inference_end", id, provider, model, usage });
  }
  call("1", "system-control:build", "openai", "luna", { estimatedUsd: 1.5 });
  call("2", "decision:file", "typesafe", "jev-latest", { inputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 });
  call("3", "decision:file", "typesafe", "jev-latest", {});
  events.push({ type: "run_end", calls: 3 });
  assert.deepEqual(eventCosts(events), { usd: 1.542, mapUsd: 1.5, jevUsd: 0.042, unpriced: 1, complete: false, calls: 3 });
});

test("effective performance counts one official grade while spend retains the replaced error", () => {
  const original = { grade: null, usd: 2, complete: true, source: "original" };
  const retry = { grade: 1, usd: 3, complete: true, source: "retry", minutes: 5 };
  const nativeMiss = { grade: 0, usd: 1, complete: true, source: "original", minutes: 3 };
  const result = summarizeSlots([{ effective: retry, records: [original, retry] },
    { effective: nativeMiss, records: [nativeMiss] }, { effective: null, records: [] }]);
  assert.equal(result.graded, 2);
  assert.equal(result.solved, 1);
  assert.equal(result.gradedUsd, 4);
  assert.equal(result.allUsd, 6);
  assert.equal(result.minutes, 4);
  assert.equal(result.planned, 3);
});
