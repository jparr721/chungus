import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { RepoPolicy } from "../config.ts";
import { containsPath, git, gitPathRows, repositoryPath, accessPolicy } from "./workspace.ts";
import type { RepositorySource, RepositoryWorkspace } from "./workspace.ts";

// Harbor already supplies the pinned Git object database and storage. A Git
// overlay starts from the base tree with the tracked regular files the image
// changed hashed into it, and records only ordinary file edits; symlinks and
// submodules are preserved without following them on the host.
type Entry = { mode: string; oid: string };
/** The checkout as the image prepared it, which the workspace starts from and patches against. */
export type HarborPrepared = {
  readonly paths: readonly string[];
  readonly startTree: string;
  /** Each prepared path's entry in the start tree; null where the image deleted it. */
  readonly entries: Readonly<Record<string, Entry | null>>;
};
const empty = Buffer.alloc(0);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const text = (data: Buffer) => decoder.decode(data);
const regular = (entry: Entry) => entry.mode === "100644" || entry.mode === "100755";
const same = (a?: Entry, b?: Entry) => a?.mode === b?.mode && a?.oid === b?.oid;
const indexRow = (path: string, entry?: Entry | null) => entry ? `${entry.mode} ${entry.oid}\t${path}\0` : `0 ${"0".repeat(40)}\t${path}\0`;
type Run = (args: readonly string[], input?: Buffer, index?: string) => Promise<Buffer>;

// The mode the image left a tracked path with, or undefined if it deleted the path.
// Every parent is checked so a link in the checkout is never followed on the host.
async function preparedMode(root: string, path: string): Promise<string | undefined> {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const at = parts.slice(0, depth).join("/");
    const stat = await lstat(join(root, at)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return undefined;
    if (at === path) {
      if (!stat.isFile()) throw new Error(`Harbor prepared ${path} as something other than a regular file`);
      return stat.mode & 0o100 ? "100755" : "100644";
    }
    if (!stat.isDirectory()) throw new Error(`Harbor prepared ${at}, a parent of ${path}, as something other than a directory`);
  }
}

// --stdin-paths unquotes a line that starts with a double quote, so every path
// is quoted; repositoryPath already rejects backslashes and control characters.
async function hashFiles(run: Run, paths: readonly string[]): Promise<string[]> {
  if (!paths.length) return [];
  const oids = text(await run(["hash-object", "-w", "--stdin-paths"],
    Buffer.from(paths.map(path => `"${path.replaceAll('"', '\\"')}"\n`).join("")))).split("\n");
  if (oids.pop() !== "" || oids.length !== paths.length) throw new Error("Git did not hash every Harbor prepared file");
  oids.forEach((oid, i) => { if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error(`Invalid Harbor prepared file object for ${paths[i]}`); });
  return oids;
}

export async function resolveHarborRepository(repo: string, expectedBase: string): Promise<Required<RepositorySource>> {
  const root = await realpath(repo);
  const top = await realpath(text(await git(root, ["rev-parse", "--show-toplevel"])).trim());
  const base = text(await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (root !== top || base !== expectedBase) throw new Error("Harbor checkout does not match the frozen task base");
  // Git's diff does not show changes to files flagged this way, so they would silently read as the base.
  for (const row of gitPathRows(await git(root, ["ls-files", "-v", "-z"]))) {
    const tag = row.slice(0, 1);
    if (tag === "S" || tag !== tag.toUpperCase())
      throw new Error(`Harbor checkout marks ${row.slice(2)} ${tag === "S" ? "skip-worktree" : "assume-unchanged"}, which hides its changes from Git`);
  }
  // Prebuilt dependencies may be untracked and gitlinks may be uninitialized.
  // Tracked files the image itself changed are where standalone Pi starts too.
  const prepared = gitPathRows(await git(root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=all", "HEAD", "--"])).map(repositoryPath).sort();
  return { root, base, prepared };
}

export async function openHarborWorkspace(source: RepositorySource, destination: string,
  policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths">): Promise<RepositoryWorkspace & { readonly prepared: HarborPrepared }> {
  const directory = resolve(destination);
  const distance = relative(source.root, directory);
  if (!distance || (!distance.startsWith("../") && distance !== "..")) throw new Error("Harbor artifacts must be outside the checkout");
  const { prepared } = await resolveHarborRepository(source.root, source.base);
  if (prepared.join("\0") !== (source.prepared ?? []).join("\0")) throw new Error("Harbor checkout's prepared paths differ from the resolved source");
  await mkdir(directory, { recursive: false, mode: 0o700 });
  const run: Run = (args, input = empty, index) => git(source.root, args, input, index);
  const original = new Map<string, Entry>();
  for (const row of gitPathRows(await run(["ls-tree", "-rz", "--full-tree", source.base]))) {
    const split = row.indexOf("\t");
    const [mode, , oid] = row.slice(0, split).split(" ");
    const path = repositoryPath(row.slice(split + 1));
    if (!mode || !oid || !["100644", "100755", "120000", "160000"].includes(mode) || !/^[a-f0-9]{40}$/.test(oid))
      throw new Error("Invalid Harbor base tree entry");
    original.set(path, { mode, oid });
  }
  const overlay = new Map<string, Entry | null>(prepared.map(path => [path, null]));
  const modes: [string, string][] = [];
  for (const path of prepared) {
    const mode = await preparedMode(source.root, path);
    if (mode) modes.push([path, mode]);
  }
  const oids = await hashFiles(run, modes.map(([path]) => path));
  modes.forEach(([path, mode], i) => overlay.set(path, { mode, oid: oids[i]! }));
  for (const [path, entry] of overlay) {
    if (entry) original.set(path, entry);
    else original.delete(path);
  }
  const start = join(directory, "start-index");
  let startTree: string;
  try {
    await run(["read-tree", source.base], empty, start);
    await run(["update-index", "-z", "--index-info"], Buffer.from([...overlay].map(([path, entry]) => indexRow(path, entry)).join("")), start);
    startTree = text(await run(["write-tree"], empty, start)).trim();
  } finally {
    await rm(start, { force: true });
  }
  // A separate index never stages or changes the actual checkout.
  let files = new Map(original);
  let checkpoint: Map<string, Entry> | undefined;
  const access = accessPolicy(policy);
  const protectedPath = access.isProtected;
  function writable(path: string): string {
    const name = repositoryPath(path);
    if (access.touchesProtected(name) || !access.isAllowed(name)) throw new Error("File is outside the reviewed write policy");
    const prior = files.get(name) ?? original.get(name);
    if (prior && !regular(prior)) throw new Error("Base link and submodule entries are immutable");
    return name;
  }
  return {
    directory,
    base: source.base,
    prepared: { paths: prepared, startTree, entries: Object.fromEntries(overlay) },
    async read(path) {
      const name = repositoryPath(path);
      if (protectedPath(name)) throw new Error("The repository path is protected");
      const entry = files.get(name);
      if (!entry) throw new Error("Repository file does not exist");
      if (entry.mode === "160000") return "Pinned submodule commit: " + entry.oid;
      return text(await run(["cat-file", "blob", entry.oid]));
    },
    async readBlob(path) {
      const name = repositoryPath(path);
      if (protectedPath(name)) throw new Error("The repository path is protected");
      const entry = files.get(name);
      return entry && regular(entry) ? run(["cat-file", "blob", entry.oid]) : undefined;
    },
    async list(path) {
      const name = path === undefined || path === "." ? undefined : repositoryPath(path);
      if (name && protectedPath(name)) throw new Error("The repository path is protected");
      return [...files.keys()].filter(p => !protectedPath(p) && (!name || containsPath(name, p))).sort();
    },
    async write(path, contents) {
      const name = writable(path);
      if (/[\ud800-\udfff]/u.test(contents)) throw new Error("Expected UTF-8 text");
      // Native Git paths are not materialized on the host. Only real
      // file/directory conflicts matter, not host case-folding behavior.
      if ([...files.keys()].some(p => p !== name && (containsPath(p, name) || containsPath(name, p))))
        throw new Error("Repository file and directory paths conflict");
      const oid = text(await run(["hash-object", "-w", "--stdin"], Buffer.from(contents))).trim();
      files.set(name, { mode: files.get(name)?.mode ?? "100644", oid });
    },
    async remove(path) {
      const name = writable(path);
      if (!files.delete(name)) throw new Error("Repository file does not exist");
    },
    async checkpoint() { checkpoint = new Map(files); },
    async restoreCheckpoint() {
      if (!checkpoint) throw new Error("No repository checkpoint to restore");
      files = new Map(checkpoint);
    },
    async patch() {
      const changed = [...new Set([...original.keys(), ...files.keys()])].sort().filter(p => !same(original.get(p), files.get(p)));
      if (!changed.length) return { text: "", digest: createHash("sha256").update("").digest("hex"), files: changed };
      const index = join(directory, "candidate-index"), proof = join(directory, "proof-index");
      try {
        await run(["read-tree", startTree], empty, index);
        await run(["update-index", "-z", "--index-info"], Buffer.from(changed.map(p => indexRow(p, files.get(p))).join("")), index);
        const patch = await run(["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", startTree], empty, index);
        await run(["read-tree", startTree], empty, proof);
        await run(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], patch, proof);
        if (text(await run(["write-tree"], empty, proof)) !== text(await run(["write-tree"], empty, index)))
          throw new Error("Harbor patch did not reproduce its candidate tree");
        return { text: text(patch), digest: createHash("sha256").update(patch).digest("hex"), files: changed };
      } finally {
        await Promise.all([rm(index, { force: true }), rm(proof, { force: true })]);
      }
    },
    async archive() { throw new Error("Harbor runs the independent verifier in its own task lifecycle"); },
  };
}
