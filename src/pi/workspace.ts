import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RepoPolicy } from "../config.ts";

// The same limits are used by the research preflight. Do not raise them or
// silently truncate a repository for a benchmark.
export const REPOSITORY_WORKSPACE_LIMITS = Object.freeze({
  maxFiles: 4096, maxFileBytes: 4 * 1024 * 1024, maxTreeBytes: 16 * 1024 * 1024, regularFilesOnly: true,
});
const { maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES, maxTreeBytes: MAX_TREE_BYTES } = REPOSITORY_WORKSPACE_LIMITS;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LONE_SURROGATE = /[\ud800-\udfff]/u;
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface RepositorySource {
  readonly root: string;
  readonly base: string;
}

export interface RepositoryWorkspace {
  readonly directory: string;
  readonly base: string;
  read(path: string): Promise<string>;
  list(path?: string): Promise<readonly string[]>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  checkpoint(): Promise<void>;
  restoreCheckpoint(): Promise<void>;
  patch(): Promise<{ readonly text: string; readonly digest: string; readonly files: readonly string[] }>;
  archive(): Promise<Buffer>;
}

type FileMode = "100644" | "100755";
interface Entry {
  readonly mode: FileMode;
  readonly bytes: Buffer;
}

function git(directory: string, args: readonly string[], input: Buffer | Iterable<Buffer> = EMPTY, index?: string): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile("git", [
      "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null",
      "-c", "core.excludesFile=/dev/null", ...args,
    ], {
      cwd: directory,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 25_000,
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "",
        ...(index === undefined ? {} : { GIT_INDEX_FILE: index }),
      },
    }, (error, stdout) => {
      if (error) reject(new Error("Git could not " + args[0] + " the repository snapshot", { cause: error }));
      else resolveOutput(stdout);
    });
    if (Buffer.isBuffer(input)) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    } else if (child.stdin) {
      // The import stream writes existing immutable chunks; never concatenate
      // two complete repository snapshots into a second giant allocation.
      void pipeline(Readable.from(input), child.stdin).catch(error => {
        child.kill();
        reject(new Error("Git snapshot input stream failed", { cause: error }));
      });
    }
  });
}

function portable(path: string): string {
  return path.normalize("NFKC").toLowerCase();
}

function repositoryPath(path: string): string {
  if (LONE_SURROGATE.test(path) || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/.test(path)
    || path.split("/").some((part) => !part || [".", "..", ".git"].includes(portable(part)))) {
    throw new Error("Use a checkout-relative path without traversal or Git metadata");
  }
  return path;
}

function containsPath(parent: string, child: string): boolean {
  return parent === child || child.startsWith(parent + "/");
}

function containsDirectory(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep));
}

function assertDirectoryLayout(paths: Iterable<string>): void {
  const entries = new Map<string, { path: string; directory: boolean }>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) {
      const name = parts.slice(0, index).join("/");
      const key = portable(name);
      const directory = index < parts.length;
      const existing = entries.get(key);
      if (existing && (existing.path !== name || existing.directory !== directory)) {
        throw new Error("Repository paths collide on a portable filesystem");
      }
      entries.set(key, { path: name, directory });
    }
  }
}

function assertTreeSize(count: number, bytes: number): void {
  if (count > MAX_FILES || bytes > MAX_TREE_BYTES) {
    throw new Error("Repository workspace exceeds " + MAX_FILES + " files or " + MAX_TREE_BYTES + " bytes");
  }
}

function gitPathRows(data: Buffer): string[] {
  if (!data.length) return [];
  const lines = utf8.decode(data).split("\0");
  if (lines.pop() !== "") throw new Error("Incomplete Git path listing");
  return lines;
}

async function sourceSnapshot(path: string, retain = true): Promise<{
  readonly source: RepositorySource;
  readonly files: ReadonlyMap<string, Entry>;
  readonly baseTree: string;
}> {
  const directory = await realpath(path);
  const top = utf8.decode(await git(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  const root = await realpath(top);
  if (!containsDirectory(root, directory)) throw new Error("Git worktree is outside the requested checkout");
  const base = utf8.decode(await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!OBJECT_ID.test(base)) throw new Error("Git did not return an exact source commit");
  const baseTree = utf8.decode(await git(root, ["rev-parse", "--verify", base + "^{tree}"])).trim();
  if (!OBJECT_ID.test(baseTree)) throw new Error("Git did not return an exact source tree");
  const tree = gitPathRows(await git(root, ["ls-tree", "-rlz", base]));
  const manifest = new Map<string, { mode: FileMode; oid: string; size: number }>();
  let size = 0;
  for (const row of tree) {
    const divider = row.indexOf("\t");
    const [mode, kind, oid, bytes] = row.slice(0, divider).split(/ +/);
    const name = repositoryPath(row.slice(divider + 1));
    if (mode === "120000" || mode === "160000") throw new Error("Repository symlink and submodule entries are unsupported");
    if ((mode !== "100644" && mode !== "100755") || kind !== "blob" || !oid || !OBJECT_ID.test(oid)
      || bytes === undefined || !/^[0-9]+$/.test(bytes)) throw new Error("Unsupported Git tree entry");
    const fileBytes = Number(bytes);
    if (fileBytes > MAX_FILE_BYTES) throw new Error("A tracked repository file exceeds " + MAX_FILE_BYTES + " bytes");
    manifest.set(name, { mode, oid, size: fileBytes });
    size += fileBytes;
    assertTreeSize(manifest.size, size);
  }
  assertDirectoryLayout(manifest.keys());
  // These plumbing commands read the index and object database without checkout filters.
  const index = gitPathRows(await git(root, ["ls-files", "--stage", "-z"]));
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked.length || index.length !== manifest.size || index.some((row) => {
    const divider = row.indexOf("\t");
    const [mode, oid, stage] = row.slice(0, divider).split(" ");
    const tracked = manifest.get(row.slice(divider + 1));
    return stage !== "0" || tracked?.mode !== mode || tracked?.oid !== oid;
  })) {
    throw new Error("Repository checkout must have a clean index and no untracked files");
  }
  // Bind each returned blob to the exact base object and clean local file.
  // Chunking keeps the transport buffer independent of total repository size.
  // resolveRepository verifies the same bytes but does not retain them.
  const files = new Map<string, Entry>();
  type ManifestRow = [string, { mode: FileMode; oid: string; size: number }];
  let batch: ManifestRow[] = [];
  let batchBytes = 0;
  const batchTarget = 8 * 1024 * 1024;
  async function flushBatch() {
    if (!batch.length) return;
    const objects = await git(root, ["cat-file", "--batch"], Buffer.from(batch.map(([, { oid }]) => oid + "\n").join("")));
    let offset = 0;
    for (const [name, entry] of batch) {
      const header = Buffer.from(entry.oid + " blob " + entry.size + "\n");
      const end = offset + header.length + entry.size;
      if (!objects.subarray(offset, offset + header.length).equals(header) || objects[end] !== 10)
        throw new Error("Git blob could not be read at the base revision");
      const bytes = objects.subarray(offset + header.length, end);
      offset = end + 1;
      const file = join(root, name);
      const checkout = await lstat(file).catch(() => undefined);
      if (!checkout?.isFile() || checkout.size !== entry.size || Boolean(checkout.mode & 0o100) !== (entry.mode === "100755")
          || (await realpath(file)).normalize() !== file.normalize() || !(await readFile(file)).equals(bytes))
        throw new Error("Repository checkout must have clean tracked files at the base revision");
      if (retain) files.set(name, { mode: entry.mode, bytes });
    }
    if (offset !== objects.length) throw new Error("Git returned unexpected data after the snapshot batch");
    batch = [];
    batchBytes = 0;
  }
  for (const row of manifest.entries()) {
    const size = row[1].size + 128; // Git's object header and trailing LF.
    if (batch.length && batchBytes + size > batchTarget) await flushBatch();
    batch.push(row);
    batchBytes += size;
  }
  await flushBatch();
  return { source: { root, base }, files, baseTree };
}

export async function resolveRepository(path: string): Promise<RepositorySource> {
  return (await sourceSnapshot(path, false)).source;
}

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function realDestination(destination: string): Promise<string> {
  let parent = dirname(destination);
  for (;;) {
    try {
      const actual = await realpath(parent);
      return join(actual, relative(parent, destination));
    } catch (error) {
      if (!absent(error) || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
}

async function checkParents(root: string, file: string, create: boolean): Promise<void> {
  if (!(await lstat(root)).isDirectory()) throw new Error("Workspace root is not a real directory");
  let directory = root;
  for (const part of file.split("/").slice(0, -1)) {
    directory = join(directory, part);
    const stat = await lstat(directory).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (!stat && create) await mkdir(directory, { mode: 0o700 });
    else if (!stat?.isDirectory()) throw new Error("Workspace parent path is not a real directory");
  }
}

function filesystemMode(mode: FileMode): number {
  return mode === "100755" ? 0o755 : 0o644;
}

async function publishFile(directory: string, file: string, entry: Entry): Promise<void> {
  const target = join(directory, file);
  const temporary = join(dirname(target), ".chungus-" + randomUUID());
  await checkParents(directory, file, true);
  try {
    await writeFile(temporary, entry.bytes, { mode: filesystemMode(entry.mode), flag: "wx" });
    await chmod(temporary, filesystemMode(entry.mode));
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function fastImportPath(path: string): string {
  let escaped = '"';
  for (const byte of Buffer.from(path)) {
    if (byte === 0x22 || byte === 0x5c) escaped += "\\" + String.fromCharCode(byte);
    else if (byte >= 0x80) escaped += "\\" + byte.toString(8).padStart(3, "0");
    else escaped += String.fromCharCode(byte);
  }
  return escaped + '"';
}

function gitTree(name: string, files: ReadonlyMap<string, Entry>): Buffer[] {
  const chunks: Buffer[] = [Buffer.from("commit refs/heads/" + name +
    "\ncommitter Chungus <chungus@example.invalid> 0 +0000\ndata 0\n\ndeleteall\n")];
  for (const [path, { mode, bytes }] of files) {
    chunks.push(Buffer.from("M " + mode + " inline " + fastImportPath(path) + "\ndata " + bytes.length + "\n"),
      bytes, Buffer.from("\n"));
  }
  chunks.push(Buffer.from("\n"));
  return chunks;
}

function binary(entry: Entry | undefined): boolean {
  if (!entry) return false;
  if (entry.bytes.includes(0)) return true;
  try {
    utf8.decode(entry.bytes);
    return false;
  } catch {
    return true;
  }
}

function changedPaths(before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().filter((name) => {
    const oldEntry = before.get(name);
    const nextEntry = after.get(name);
    return oldEntry?.mode !== nextEntry?.mode || !oldEntry?.bytes.equals(nextEntry?.bytes ?? EMPTY);
  });
}

async function freezePatch(
  baseTree: string, before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>,
): ReturnType<RepositoryWorkspace["patch"]> {
  const files = changedPaths(before, after);
  if (!files.length) return { text: "", digest: createHash("sha256").digest("hex"), files };
  // Import exact bytes into a Git database with no checkout, source configuration, or hooks.
  const privateGit = await mkdtemp(join(tmpdir(), "chungus-patch-"));
  try {
    await git(privateGit, ["init", "--bare", "--template=", "--object-format=" + (baseTree.length === 40 ? "sha1" : "sha256")]);
    function* trees() {
      yield* gitTree("base", before);
      yield* gitTree("candidate", after);
    }
    await git(privateGit, ["fast-import", "--quiet"], trees());
    const from = "refs/heads/base^{tree}";
    const to = "refs/heads/candidate^{tree}";
    const imported = utf8.decode(await git(privateGit, ["rev-parse", "--verify", from])).trim();
    if (imported !== baseTree) throw new Error("The copied files did not reproduce the source tree");
    // Git's built-in binary heuristic can classify invalid UTF-8 bytes as a text diff.
    const binaryAttributes = files.filter((path) => binary(before.get(path)) || binary(after.get(path)))
      .map((path) => fastImportPath("/" + path.replace(/[*?[\]]/g, "\\$&")) + " -diff\n").join("");
    if (binaryAttributes) {
      await mkdir(join(privateGit, "info"), { recursive: true });
      await writeFile(join(privateGit, "info", "attributes"), binaryAttributes);
    }
    const bytes = await git(privateGit, [
      "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", from, to,
    ]);
    const index = join(privateGit, "proof-index");
    await git(privateGit, ["read-tree", from], EMPTY, index);
    await git(privateGit, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], bytes, index);
    const applied = utf8.decode(await git(privateGit, ["write-tree"], EMPTY, index)).trim();
    const candidate = utf8.decode(await git(privateGit, ["rev-parse", "--verify", to])).trim();
    if (applied !== candidate) throw new Error("The exported patch did not reproduce the candidate tree");
    return { text: utf8.decode(bytes), digest: createHash("sha256").update(bytes).digest("hex"), files };
  } finally {
    await rm(privateGit, { recursive: true, force: true });
  }
}

function tarHeader(path: string, size: number, mode: number, type = "0"): Buffer {
  const block = Buffer.alloc(512);
  const octal = (value: number, digits: number) => value.toString(8).padStart(digits, "0") + "\0";
  block.write(path, 0, 100);
  block.write(octal(mode, 7), 100);
  block.write(octal(0, 7), 108);
  block.write(octal(0, 7), 116);
  block.write(octal(size, 11), 124);
  block.write(octal(0, 11), 136);
  block.fill(32, 148, 156);
  block.write(type, 156);
  block.write("ustar\0", 257);
  block.write("00", 263);
  block.write(octal(block.reduce((sum, byte) => sum + byte, 0), 6) + " ", 148);
  return block;
}

function tarArchive(files: ReadonlyMap<string, Entry>): Buffer {
  const blocks: Buffer[] = [];
  function append(path: string, bytes: Buffer, mode: number, type?: string) {
    blocks.push(tarHeader(path, bytes.length, mode, type), bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  for (const [index, path] of [...files.keys()].sort().entries()) {
    const entry = files.get(path);
    if (!entry) continue;
    let name = path;
    if (Buffer.byteLength(path) > 100) {
      // A PAX path record carries names longer than the USTAR header's name field.
      const data = " path=" + path + "\n";
      const length = Buffer.byteLength(data);
      let size = length;
      while (size !== length + String(size).length) size = length + String(size).length;
      name = "pax-" + index;
      append(name, Buffer.from(String(size) + data), 0o644, "x");
    }
    append(name, entry.bytes, filesystemMode(entry.mode));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export async function openRepository(
  source: RepositorySource, destination: string, policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths">,
): Promise<RepositoryWorkspace> {
  const { source: actual, files: original, baseTree } = await sourceSnapshot(source.root);
  if (source.base !== actual.base || source.root !== actual.root) {
    throw new Error("Repository checkout changed after resolving its base revision");
  }
  const directory = await realDestination(resolve(destination));
  if (containsDirectory(portable(actual.root), portable(directory))) {
    throw new Error("The repository artifact directory must be outside the source checkout");
  }
  const allowed = policy.allowedPaths.map(repositoryPath);
  const protectedPaths = policy.protectedPaths.map((path) => portable(repositoryPath(path)));
  const files = new Map(original);
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  try {
    for (const [name, entry] of files) await publishFile(directory, name, entry);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  let pending: Promise<void> = Promise.resolve();
  let checkpoint: ReadonlyMap<string, Entry> | undefined;
  function mutate(action: () => Promise<void>): Promise<void> {
    const next = pending.then(action);
    pending = next.catch(() => undefined);
    return next;
  }
  function isProtected(path: string): boolean {
    return protectedPaths.some((entry) => containsPath(entry, portable(path)));
  }
  function writePath(path: string): string {
    const name = repositoryPath(path);
    if (isProtected(name) || protectedPaths.some((entry) => containsPath(portable(name), entry))) {
      throw new Error("The repository path is protected");
    }
    if (!allowed.some((entry) => containsPath(entry, name))) throw new Error("The repository path is outside the write policy");
    return name;
  }

  async function removeFile(name: string): Promise<void> {
    if (!files.has(name)) throw new Error("Repository file does not exist");
    await checkParents(directory, name, false);
    const target = join(directory, name);
    await rm(target);
    files.delete(name);
    for (let parent = dirname(target); parent !== directory; parent = dirname(parent)) {
      try {
        await rmdir(parent);
      } catch {
        break;
      }
    }
  }

  return {
    directory, base: actual.base,
    async read(path) {
      const name = repositoryPath(path);
      if (isProtected(name)) throw new Error("The repository path is protected");
      await pending;
      const file = files.get(name);
      if (!file) throw new Error("Repository file does not exist");
      try {
        return utf8.decode(file.bytes);
      } catch (error) {
        throw new Error("Repository file is not UTF-8 text", { cause: error });
      }
    },
    async list(path) {
      const name = path === undefined || path === "." ? undefined : repositoryPath(path);
      if (name !== undefined && isProtected(name)) throw new Error("The repository path is protected");
      await pending;
      return [...files.keys()].filter((file) => !isProtected(file) && (name === undefined || containsPath(name, file))).sort();
    },
    async write(path, text) {
      const name = writePath(path);
      if (LONE_SURROGATE.test(text) || Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("Repository write exceeds the UTF-8 file limit");
      const bytes = Buffer.from(text);
      await mutate(async () => {
        const existing = files.get(name);
        const entry: Entry = { mode: existing?.mode ?? "100644", bytes };
        const size = [...files.values()].reduce((total, file) => total + file.bytes.length, 0);
        assertTreeSize(files.size + (existing ? 0 : 1), size + bytes.length - (existing?.bytes.length ?? 0));
        if (!existing) assertDirectoryLayout([...files.keys(), name]);
        await publishFile(directory, name, entry);
        files.set(name, entry);
      });
    },
    async remove(path) {
      const name = writePath(path);
      await mutate(() => removeFile(name));
    },
    async checkpoint() {
      await mutate(async () => {
        // Entries are replaced rather than mutated; the private map retains exact bytes and modes.
        checkpoint = new Map(files);
      });
    },
    async restoreCheckpoint() {
      await mutate(async () => {
        if (!checkpoint) throw new Error("No repository checkpoint to restore");
        const changed = changedPaths(files, checkpoint);
        for (const name of changed) writePath(name);
        // Remove obsolete paths first so file/directory replacements restore correctly.
        for (const name of changed) {
          if (!checkpoint.has(name)) await removeFile(name);
        }
        for (const name of changed) {
          const entry = checkpoint.get(name);
          if (!entry) continue;
          await publishFile(directory, name, entry);
          files.set(name, entry);
        }
      });
    },
    async patch() {
      await pending;
      return freezePatch(baseTree, original, new Map(files));
    },
    async archive() {
      await pending;
      return tarArchive(files);
    },
  };
}
