import type { ModelCost, Usage } from "@earendil-works/pi-ai";

/** Shared receipt accounting for the run budget, live view and final report.
 * A missing measurement is unknown, never zero. Reasoning is part of the
 * provider's output/total accounting, not an extra token charge. */
const tokenMetrics = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"] as const;
type TokenMetric = typeof tokenMetrics[number];

/** Where a receipt's cost comes from: the provider's own bill or Pi's model catalog. A model whose catalog lists no
 * price (zero or missing) is never treated as free: its tokens are recorded and its cost is unknown. */
const priceSources = ["provider", "catalog", "catalog lists no price"] as const;
type PriceSource = typeof priceSources[number];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function measurement(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function normalizeUsage(value: unknown) {
  const usage = asRecord(value);
  const tokens = Object.fromEntries(tokenMetrics.map(key => [key, measurement(usage?.[key])])) as Record<TokenMetric, number | null>;
  const parts = [tokens.inputTokens, tokens.outputTokens, tokens.cacheReadTokens, tokens.cacheWriteTokens];
  if (tokens.totalTokens === null && parts.every(part => part !== null))
    tokens.totalTokens = parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
  const priceSource = priceSources.find(source => source === usage?.priceSource) ?? null;
  return { tokens, billedUsd: measurement(usage?.billedUsd), estimatedUsd: measurement(usage?.estimatedUsd), priceSource };
}

function catalogHasPrice(cost?: ModelCost): boolean {
  return !!cost && [cost, ...(cost.tiers ?? [])].some(({ input, output, cacheRead, cacheWrite }) =>
    [input, output, cacheRead, cacheWrite].some((rate) => rate > 0));
}

/** One call's usage receipt. Unknown usage is explicit, and the receipt names its price source:
 * - "provider": the provider reported the billed amount (`billedUsd`);
 * - "catalog": Pi's estimate from the model catalog's price, unchanged;
 * - "catalog lists no price": the catalog price is zero or missing. The tokens are reported and the cost is
 *   unknown (null), never assumed free. */
export function describeUsage(usage?: Usage, catalog?: ModelCost) {
  const hasUsage = [usage?.totalTokens, usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite, usage?.reasoning]
    .some((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  const known = (value: number | undefined) => hasUsage && typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value : null;
  const billed = usage?.cost.totalFromProvider === true;
  const rawCost = usage?.cost.total;
  const cost = (hasUsage || billed) && typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  const tokens = {
    inputTokens: known(usage?.input), outputTokens: known(usage?.output),
    cacheReadTokens: known(usage?.cacheRead), cacheWriteTokens: known(usage?.cacheWrite),
    reasoningTokens: known(usage?.reasoning), totalTokens: usage?.totalTokens === 0 ? null : known(usage?.totalTokens),
  };
  const priceSource: PriceSource = billed ? "provider" : catalogHasPrice(catalog) ? "catalog" : "catalog lists no price";
  return { ...tokens, billedUsd: billed ? cost : null, estimatedUsd: priceSource === "catalog" ? cost : null, priceSource };
}
