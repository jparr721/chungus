import assert from "node:assert/strict";
import test from "node:test";
import { normalizeUsage, priceTokens } from "../src/usage.ts";

test("a receipt keeps its price source, and an unrecognised source is not trusted", () => {
  for (const priceSource of ["provider", "settings", "catalog", "catalog lists no price"])
    assert.equal(normalizeUsage({ inputTokens: 1, priceSource }).priceSource, priceSource);
  assert.equal(normalizeUsage({ inputTokens: 1 }).priceSource, null, "a receipt from before price sources were recorded");
  assert.equal(normalizeUsage({ inputTokens: 1, priceSource: "guess" }).priceSource, null);
  assert.equal(normalizeUsage(undefined).priceSource, null);
});

test("a price applies each token category at its rate per million tokens and never fills in a missing count", () => {
  const rates = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 4 };
  const tokens = { inputTokens: 1_000_000, outputTokens: 250_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0 };
  assert.equal(priceTokens(tokens, rates), 2 + 2 + 1);
  assert.equal(priceTokens({ ...tokens, outputTokens: null }, rates), null);
  assert.equal(priceTokens({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, rates), 0);
});
