import type { PiSession } from "../pi/session.ts";
import { gitBlobId } from "../pi/workspace.ts";
import type { RunContext } from "../run.ts";
import { describeMapFiles } from "./build.ts";
import { linkEntries } from "./map.ts";
import type { MapEntry, SystemMap } from "./map.ts";
import { fileCategory } from "./tree.ts";
import type { TrackedFile } from "./tree.ts";

type Change = { readonly path: string; readonly content?: Buffer; readonly known?: MapEntry };

function applyEntries(map: SystemMap, entries: Map<string, MapEntry>): SystemMap {
  const linked = linkEntries([...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { header: { ...map.header, files: linked.entries.length }, entries: linked.entries };
}

/** A run can start from a checkout that already changed files on top of the map's base commit. Retain the
 * current path/blob while withholding a description of the old contents. */
export function withStartingChanges(map: SystemMap, changes: readonly Change[]): SystemMap {
  if (!changes.length) return map;
  const entries = new Map(map.entries.map(entry => [entry.path, entry]));
  for (const { path, content } of changes) {
    if (content === undefined) entries.delete(path);
    else {
      const blob = gitBlobId(map.header.commit, content);
      if (blob !== entries.get(path)?.blob) entries.set(path, { path, blob, status: "excluded" });
    }
  }
  return applyEntries(map, entries);
}

export async function maintainMap(host: PiSession, run: RunContext, map: SystemMap, changes: readonly Change[], cacheDir: string): Promise<SystemMap> {
  const entries = new Map(map.entries.map(entry => [entry.path, entry]));
  const files: TrackedFile[] = [];
  const blobs = new Map<string, Buffer>();
  for (const { path, content, known } of changes) {
    if (known) { entries.set(path, known); continue; }
    if (content === undefined) { entries.delete(path); continue; }
    const blob = gitBlobId(map.header.commit, content);
    if (blob === entries.get(path)?.blob) continue;
    const binary = content.subarray(0, 8000).includes(0);
    const category = fileCategory(path);
    if (map.header.categories && !map.header.categories.includes(category)) {
      entries.set(path, { path, blob, status: binary ? "binary" : "excluded" });
      continue;
    }
    files.push({ path, blob, bytes: content.length, binary, category });
    blobs.set(blob, content);
  }
  const descriptions = files.length ? (await describeMapFiles(host, run, files, async () => blobs,
    cacheDir, "system-control:maintain")).entries : [];
  for (const entry of descriptions) entries.set(entry.path, entry);
  return applyEntries(map, entries);
}
