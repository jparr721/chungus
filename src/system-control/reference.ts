import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitPathRows, OBJECT_ID } from "../pi/workspace.ts";
import { readBlobs, trackedFileBlobs } from "./tree.ts";

interface ReferenceSnapshot {
  readonly repo: string;
  readonly commit: string;
  readonly changes: readonly { path: string; content?: Buffer }[];
}

/** Apply a reference patch to a private index backed by the frozen base objects.
 * Neither a working tree nor its source object database is changed. */
export async function withReferenceSnapshot<T>(source: string, base: string, patch: string,
  use: (snapshot: ReferenceSnapshot) => Promise<T>): Promise<T> {
  if (!OBJECT_ID.test(base)) throw new Error("Reference snapshot requires an exact base commit");
  const repo = await mkdtemp(join(tmpdir(), "chungus-reference-"));
  try {
    const objects = (await git(source, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).toString().trim();
    if (/[\r\n]/.test(objects)) throw new Error("Reference source object directory has an unsupported path");
    await git(repo, ["init", "--bare", "--quiet", `--object-format=${base.length === 40 ? "sha1" : "sha256"}`]);
    await writeFile(join(repo, "objects", "info", "alternates"), objects + "\n", { mode: 0o600 });
    const index = join(repo, "reference-index");
    await git(repo, ["read-tree", base], undefined, index);
    await git(repo, ["apply", "--cached", "--whitespace=nowarn", "-"], Buffer.from(patch), index);
    const tree = (await git(repo, ["write-tree"], undefined, index)).toString().trim();
    const author = "Chungus Reference <reference@chungus.invalid> 0 +0000";
    const data = Buffer.from(`tree ${tree}\nparent ${base}\nauthor ${author}\ncommitter ${author}\n\nFrozen reference patch\n`);
    const commit = (await git(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], data)).toString().trim();
    const changed = gitPathRows(await git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", base, commit])).sort();
    const changedPaths = new Set(changed);
    const ids = new Map((await trackedFileBlobs(repo, commit)).filter(file => changedPaths.has(file.path)).map(file => [file.path, file.blob]));
    const blobs = await readBlobs(repo, ids.values());
    return await use({ repo, commit, changes: changed.map(path => ({ path, content: blobs.get(ids.get(path) ?? "") })) });
  } finally { await rm(repo, { recursive: true, force: true }); }
}
