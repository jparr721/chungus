import type { DecisionRanker } from "../decision.ts";
import { jevLine } from "./map.ts";
import type { MapEntry, MapLineVariant } from "./map.ts";

export interface LocalizationOptions {
  readonly threshold?: number;
  readonly variant?: MapLineVariant;
}

export async function localize(rank: DecisionRanker, task: string, entries: readonly MapEntry[],
  { threshold = 0.6, variant = "plain" }: LocalizationOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const files = entries.map((entry, index) => ({ id: `f${index}`, entry }));
  if (!files.length) return { selected: [], scores: {}, requests: 0 };
  let requests = 0;
  const scores = await rank("file_relevance", task, files.map(({ id, entry }) => ({ id, text: jevLine(entry, variant) })),
    signal, undefined, { onRequest() { requests++; } });
  signal.throwIfAborted();
  const selected = files.flatMap(({ id, entry }) => {
    const score = Object.hasOwn(scores, id) ? scores[id] : undefined;
    if (score === undefined || !Number.isFinite(score) || score < 0 || score > 1)
      throw new Error(`System Control localization is missing a valid score for ${id} (${entry.path})`);
    return score >= threshold ? [{ entry, score }] : [];
  }).sort((a, b) => b.score - a.score);
  return { selected: selected.map(({ entry }) => entry), scores, requests };
}
