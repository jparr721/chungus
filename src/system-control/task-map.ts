import { contextArtifact } from "../context.ts";
import type { ContextArtifact, ContextArtifactOrigin } from "../context.ts";
import { repositoryPath } from "../pi/workspace.ts";
import { sha256 } from "../storage/runs.ts";

type ReadSource = (path: string) => Promise<Buffer | undefined>;
const utf8 = new TextDecoder("utf-8", { fatal: true });

async function readText(path: string, read: ReadSource) {
  const bytes = await read(path);
  if (!bytes) return;
  try {
    return { text: utf8.decode(bytes).replace(/\r\n/g, "\n"), digest: sha256(bytes) };
  } catch {
    return undefined; // Binary data cannot anchor a source quotation.
  }
}

/** Resolve each exact, unique quotation against the role's final checkout. */
export async function resolveTaskFindings(value: unknown, origin: ContextArtifactOrigin, read: ReadSource,
  isProtected: (path: string) => boolean, signal: AbortSignal): Promise<ContextArtifact[]> {
  if (!Array.isArray(value)) return [];
  const sources = new Map<string, Awaited<ReturnType<typeof readText>>>();
  const findings: ContextArtifact[] = [];
  for (const row of value) {
    signal.throwIfAborted();
    if (!row || typeof row !== "object") continue;
    const { path, quote, observation } = row as Record<string, unknown>;
    if (typeof path !== "string" || typeof quote !== "string" || typeof observation !== "string"
      || !quote.trim() || !observation.trim()) continue;
    let name: string;
    try { name = repositoryPath(path); } catch { continue; }
    if (isProtected(name)) continue;
    if (!sources.has(name)) sources.set(name, await readText(name, read));
    const file = sources.get(name);
    if (!file) continue;
    const excerpt = quote.trim().replace(/\r\n/g, "\n");
    const offset = file.text.indexOf(excerpt);
    if (offset < 0 || file.text.includes(excerpt, offset + 1)) continue;
    const startLine = file.text.slice(0, offset).split("\n").length;
    const endLine = startLine + excerpt.split("\n").length - 1;
    const source = { path: name, startLine, endLine, sha256: file.digest, quote: excerpt };
    const record = { ...origin, source, observation: observation.trim() };
    findings.push(contextArtifact(JSON.stringify(record), record.observation, { ...origin, source }));
  }
  return findings;
}

/** Source-linked findings survive unrelated edits. Changes to their cited files require fresh evidence. */
export async function currentTaskFindings(findings: readonly ContextArtifact[], read: ReadSource, signal: AbortSignal) {
  const hashes = new Map<string, string | undefined>();
  const eligible: ContextArtifact[] = [], stale: string[] = [];
  for (const finding of findings) {
    signal.throwIfAborted();
    const source = finding.origin?.source;
    if (source) {
      if (!hashes.has(source.path)) {
        const contents = await read(source.path);
        hashes.set(source.path, contents && sha256(contents));
      }
      if (hashes.get(source.path) !== source.sha256) {
        stale.push(finding.id);
        continue;
      }
    }
    eligible.push(finding);
  }
  return { eligible, stale };
}
