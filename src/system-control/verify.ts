import { readFile } from "node:fs/promises";
import { git, gitPathRows } from "../pi/workspace.ts";
import type { RepositorySource } from "../pi/workspace.ts";
import { UnsupportedRun } from "../run.ts";
import { parseMap } from "./map.ts";
import type { SystemMap } from "./map.ts";
import { trackedFileBlobs } from "./tree.ts";

export async function loadSystemMap(path: string, source: RepositorySource): Promise<SystemMap> {
  let map: SystemMap;
  try { map = parseMap(await readFile(path, "utf8")); }
  catch (error) { throw new UnsupportedRun(`Could not load System Control map: ${(error as Error).message}`); }
  if (map.header.commit !== source.base) throw new UnsupportedRun("System Control map does not match the repository base commit");

  const expected = new Map(map.entries.map(entry => [entry.path, entry.blob]));
  for (const file of await trackedFileBlobs(source.root, source.base)) {
    const blob = expected.get(file.path);
    if (blob === undefined) throw new UnsupportedRun(`System Control map is missing ${file.path}`);
    if (blob !== file.blob) throw new UnsupportedRun(`System Control map blob does not match ${file.path}`);
    expected.delete(file.path);
  }
  if (expected.size) throw new UnsupportedRun(`System Control map has an untracked path: ${expected.keys().next().value}`);
  return map;
}

/** Paths the checkout already changed when the run starts: tracked edits and deletions against the base
 * commit, and untracked files Git does not ignore. Read-only; the checkout and its index are left as they are. */
export async function startingChanges(source: Pick<RepositorySource, "root" | "base">): Promise<string[]> {
  const changed = gitPathRows(await git(source.root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", source.base, "--"]));
  const untracked = gitPathRows(await git(source.root, ["ls-files", "-z", "--others", "--exclude-standard"]));
  return [...new Set([...changed, ...untracked])].sort();
}
