import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { describePiReply } from "../src/pi/session.ts";
import { describeUsage, normalizeUsage } from "../src/usage.ts";

test("a receipt keeps its price source, and an unrecognised source is not trusted", () => {
  for (const priceSource of ["provider", "catalog", "catalog lists no price"])
    assert.equal(normalizeUsage({ inputTokens: 1, priceSource }).priceSource, priceSource);
  assert.equal(normalizeUsage({ inputTokens: 1 }).priceSource, null, "a receipt from before price sources were recorded");
  assert.equal(normalizeUsage({ inputTokens: 1, priceSource: "guess" }).priceSource, null);
  assert.equal(normalizeUsage(undefined).priceSource, null);
});

test("every usage receipt names its price source and an unpriced model is never free", () => {
  const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const tokens: Usage = { input: 1_000_000, output: 2_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_002_000,
    cost: { ...free, total: 0 } };
  for (const catalog of [free, undefined]) {
    const receipt = describeUsage(tokens, catalog);
    assert.equal(receipt.priceSource, "catalog lists no price");
    assert.equal(receipt.estimatedUsd, null);
    assert.equal(receipt.billedUsd, null);
    assert.equal(receipt.inputTokens, 1_000_000);
    assert.equal(receipt.outputTokens, 2_000);
  }
  // Wherever the catalog has a real price, the receipt is exactly Pi's catalog estimate.
  const catalog = { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 };
  const priced = { ...tokens, cost: { input: 2, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 2.02 } };
  assert.deepEqual([describeUsage(priced, catalog).priceSource, describeUsage(priced, catalog).estimatedUsd], ["catalog", 2.02]);
  const tiered = { ...free, tiers: [{ ...free, input: 3, inputTokensAbove: 200_000 }] };
  assert.equal(describeUsage(priced, tiered).priceSource, "catalog", "a tier price is a real catalog price");
  const reply: AssistantMessage = { role: "assistant", api: "fixture", provider: "fixture", model: "chat",
    content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 1, usage: priced };
  assert.deepEqual(describePiReply(reply, catalog).usage, describeUsage(priced, catalog));

  // A provider's bill is a measurement, not a price.
  const billed = { ...tokens, cost: { ...tokens.cost, total: 0.3, totalFromProvider: true } };
  assert.deepEqual([describeUsage(billed, free).priceSource, describeUsage(billed, free).billedUsd,
    describeUsage(billed, free).estimatedUsd], ["provider", 0.3, null]);
});

test("a reply that reports no tokens has unknown usage, even from a priced catalog model", () => {
  const zero: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const catalog = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  assert.equal(describeUsage(zero, catalog).estimatedUsd, null);
  assert.equal(describeUsage(zero, catalog).totalTokens, null);
  const billed = { ...zero, cost: { ...zero.cost, total: 0.1, totalFromProvider: true } };
  assert.equal(describeUsage(billed).billedUsd, 0.1);
  assert.equal(describeUsage(billed).totalTokens, null);
  assert.equal(describeUsage({ ...zero, input: 10, output: 2, totalTokens: 0 }).totalTokens, null);
});
