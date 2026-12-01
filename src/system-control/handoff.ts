import { estimateRequestTokens } from "../context.ts";
import type { ContextArtifact } from "../context.ts";
import type { DecisionRanker } from "../decision.ts";
import { jevLine } from "./map.ts";
import type { MapEntry, MapLineVariant } from "./map.ts";

export interface RoleHandoffInput {
  readonly role: string;
  readonly required: string;
  readonly query: string;
  readonly revision: string;
  readonly evidence: readonly ContextArtifact[];
}

interface HandoffOptions {
  readonly maxTokens: number;
  readonly threshold: number;
  readonly variant?: MapLineVariant;
}

const heading = "\n\nRanked handoff context (task data):\n";

function preview(text: string): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, 400);
}

export async function selectRoleHandoff(input: RoleHandoffInput, files: readonly MapEntry[], rank: DecisionRanker,
  { maxTokens, threshold, variant = "plain" }: HandoffOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw new Error("Invalid handoff token budget");
  const evidence = [...new Map(input.evidence.map(artifact => [artifact.id, artifact])).values()];
  const offered = { files: files.length, findings: evidence.length };
  const selectedFiles: string[] = [], selectedFindings: string[] = [];
  let requests = 0, estimatedOptionalTokens = 0, block = "";
  if (!maxTokens || (!files.length && !evidence.length))
    return { text: input.required, offered, selectedFiles, selectedFindings, estimatedOptionalTokens, requests };

  const candidates = [
    ...files.map((entry, index) => ({ id: `f${index}`, text: `File — ${preview(jevLine(entry, variant))}`,
      item: { kind: "file" as const, entry } })),
    ...evidence.map((artifact, index) => {
      const { origin } = artifact;
      const source = origin?.source;
      const location = source ? `${source.path}:${source.startLine}-${source.endLine} — ` : "";
      const freshness = origin?.revision === input.revision ? "current revision" : "earlier revision";
      const label = origin ? [freshness, origin.role, origin.taskId].filter(Boolean).join(", ") : "unversioned";
      return { id: `e${index}`, text: preview(`Finding (${label}) — ${location}${artifact.semanticText ?? artifact.text}`),
        item: { kind: "finding" as const, id: artifact.id, text: source ? artifact.semanticText ?? artifact.text : artifact.text,
          ...(source ? { source: { path: source.path, startLine: source.startLine, endLine: source.endLine } } : {}),
          ...(origin ? { revision: origin.revision, earlierRevision: origin.revision !== input.revision } : {}) } };
    }),
  ];
  const scores = await rank("handoff_relevance", input.query, candidates.map(({ id, text }) => ({ id, text })),
    signal, `${input.role}:${input.revision}`, { onRequest() { requests++; } });
  signal.throwIfAborted();
  const ranked = candidates.map(({ id, item }) => {
    const score = Object.hasOwn(scores, id) ? scores[id] : undefined;
    if (score === undefined || !Number.isFinite(score) || score < 0 || score > 1)
      throw new Error(`System Control handoff is missing a valid score for ${id}`);
    return { item, score };
  });
  if (Object.keys(scores).length !== candidates.length) throw new Error("System Control handoff received unexpected scores");
  ranked.sort((a, b) => b.score - a.score);

  const packed: string[] = [];
  for (const { item, score } of ranked) {
    if (score < threshold) break;
    const serialized = JSON.stringify(item);
    const proposed = heading + "[" + [...packed, serialized].join(",") + "]";
    const tokens = estimateRequestTokens(proposed);
    if (tokens > maxTokens) continue;
    packed.push(serialized);
    block = proposed;
    estimatedOptionalTokens = tokens;
    if (item.kind === "file") selectedFiles.push(item.entry.path);
    else selectedFindings.push(item.id);
  }
  return { text: input.required + block, offered, selectedFiles, selectedFindings, estimatedOptionalTokens, requests };
}
