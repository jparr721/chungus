/** Shared receipt accounting for the run budget, live view and final report.
 * A missing measurement is unknown, never zero. Reasoning is part of the
 * provider's output/total accounting, not an extra token charge. */
export const tokenMetrics = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"] as const;
export type TokenMetric = typeof tokenMetrics[number];

/** USD per million tokens, the unit of Pi's model catalog. */
export interface PriceRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Where a receipt's cost comes from: the provider's own bill, a price given in settings, or Pi's model
 * catalog. A model whose catalog lists no price (zero or missing) and has no price in settings is never
 * treated as free: its tokens are recorded and its cost is unknown. */
export const priceSources = ["provider", "settings", "catalog", "catalog lists no price"] as const;
export type PriceSource = typeof priceSources[number];

/** Each token category at its rate. Unknown (null) if any category was not measured: a price is applied
 * to measured tokens only, never to a guess. */
export function priceTokens(tokens: Readonly<Record<"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens", number | null>>,
  rates: PriceRates): number | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = tokens;
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null) return null;
  return (inputTokens * rates.input + outputTokens * rates.output + cacheReadTokens * rates.cacheRead +
    cacheWriteTokens * rates.cacheWrite) / 1e6;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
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
