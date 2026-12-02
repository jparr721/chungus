import assert from "node:assert/strict";
import test from "node:test";
import { accountInferenceEvents, normalizeUsage, priceTokens } from "../src/usage.ts";

test("a receipt keeps its price source, and an unrecognised source is not trusted", () => {
  for (const priceSource of ["provider", "settings", "catalog", "catalog lists no price"])
    assert.equal(normalizeUsage({ inputTokens: 1, priceSource }).priceSource, priceSource);
  assert.equal(normalizeUsage({ inputTokens: 1 }).priceSource, null, "a receipt from before price sources were recorded");
  assert.equal(normalizeUsage({ inputTokens: 1, priceSource: "guess" }).priceSource, null);
  assert.equal(normalizeUsage(undefined).priceSource, null);
});

test("run accounting counts settled receipts by price source without changing the totals", () => {
  const events = [
    { type: "run_start" },
    { type: "inference_start", id: "a", role: "worker" },
    { type: "inference_end", id: "a", usage: { inputTokens: 10, outputTokens: 1, billedUsd: null, estimatedUsd: 0.5, priceSource: "catalog" } },
    { type: "inference_start", id: "b", role: "decision:context_relevance" },
    { type: "inference_end", id: "b", usage: { inputTokens: 100, outputTokens: 0, billedUsd: null, estimatedUsd: null,
      priceSource: "catalog lists no price" } },
    { type: "inference_start", id: "c", role: "decision:context_relevance" },
    { type: "inference_end", id: "c", usage: { inputTokens: 100, billedUsd: null, estimatedUsd: 0.125, priceSource: "settings" } },
    { type: "inference_start", id: "d", role: "worker" },
    { type: "inference_end", id: "d", usage: { inputTokens: 1, billedUsd: 0.25, estimatedUsd: null, priceSource: "provider" } },
    { type: "inference_start", id: "e", role: "worker" },
    { type: "inference_end", id: "e", usage: { inputTokens: 1, billedUsd: null, estimatedUsd: 0.25 } },
    { type: "inference_start", id: "f", role: "worker" },
  ];
  const audit = accountInferenceEvents(events);
  assert.ok(audit);
  assert.deepEqual(audit.priceSources,
    { provider: 1, settings: 1, catalog: 1, "catalog lists no price": 1, unrecorded: 1 }, "settled receipts only");
  assert.equal(audit.billedSubtotalUsd, 0.25);
  assert.equal(audit.estimatedSubtotalUsd, 0.5 + 0.125 + 0.25);
  assert.equal(audit.unknownCostReceipts, 1, "a model the catalog lists no price for is unknown, not free");
  assert.deepEqual(audit.tokens.inputTokens, { known: 212, unknown: 0 }, "its tokens are still reported");
  assert.equal(audit.decisionCostUsd, null);
});

test("a price applies each token category at its rate per million tokens and never fills in a missing count", () => {
  const rates = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 4 };
  const tokens = { inputTokens: 1_000_000, outputTokens: 250_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0 };
  assert.equal(priceTokens(tokens, rates), 2 + 2 + 1);
  assert.equal(priceTokens({ ...tokens, outputTokens: null }, rates), null);
  assert.equal(priceTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, rates), 0);
});
