import { readFile } from "node:fs/promises";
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
