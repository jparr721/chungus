import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RepoPolicy } from "../config.ts";
import { reviewedWorkspaceProfile, type ReviewedWorkspaceProfile } from "./workspace-profile.ts";

// Generic workspace edit budgets. An exact, independently reviewed benchmark
// base has separate immutable source capacity; its data is never truncated.
interface WorkspaceLimits { readonly maxFiles: number; readonly maxFileBytes: number; readonly maxTreeBytes: number; readonly regularFilesOnly: boolean }
export const REPOSITORY_WORKSPACE_LIMITS: WorkspaceLimits = Object.freeze({
  maxFiles: 4096, maxFileBytes: 4 * 1024 * 1024, maxTreeBytes: 16 * 1024 * 1024, regularFilesOnly: true,
});
export function limitsFor(profile?: ReviewedWorkspaceProfile): WorkspaceLimits {
  if (!profile) return REPOSITORY_WORKSPACE_LIMITS;
  // Reviewed benchmark tasks have a published storage allocation. Do not impose
  // an unrelated file-count ceiling, original-largest-blob ceiling, or 16 MiB
  // edit allowance on top of that allocation.
  const storageBytes = profile.storageMb * 1024 * 1024;
  return { maxFiles: Number.MAX_SAFE_INTEGER, maxFileBytes: storageBytes,
    maxTreeBytes: storageBytes, regularFilesOnly: true };
}
export interface ReviewedRepositoryArchive {
  readonly kind: "reviewed-repository-archive";
  readonly profile: ReviewedWorkspaceProfile;
  readonly byteLength: number;
  chunks(): AsyncIterable<Buffer>;
}
export type RepositoryArchive = Buffer | ReviewedRepositoryArchive;
const approvedArchives = new WeakSet<object>();
export function isReviewedRepositoryArchive(value: ReviewedRepositoryArchive): boolean {
  return approvedArchives.has(value);
}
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
  archive(): Promise<RepositoryArchive>;
}

type FileMode = "100644" | "100755";
interface Entry {
  readonly mode: FileMode;
  readonly size: number;
  readonly digest: string;
  readonly blob: string;
}

export function git(directory: string, args: readonly string[], input: Buffer | Iterable<Buffer> | AsyncIterable<Buffer> = EMPTY, index?: string, maxBuffer = 64 * 1024 * 1024, timeoutMs = 25_000): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile("git", [
      "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null",
      "-c", "core.excludesFile=/dev/null", ...args,
    ], {
      cwd: directory,
      encoding: "buffer",
      maxBuffer,
      timeout: timeoutMs,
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

export function repositoryPath(path: string): string {
  if (LONE_SURROGATE.test(path) || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/.test(path)
    || path.split("/").some((part) => !part || [".", "..", ".git"].includes(portable(part)))) {
    throw new Error("Use a checkout-relative path without traversal or Git metadata");
  }
  return path;
}

export function containsPath(parent: string, child: string): boolean {
  return parent === child || child.startsWith(parent + "/");
}

function containsDirectory(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep));
}

export function assertDirectoryLayout(paths: Iterable<string>): void {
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

function assertTreeSize(count: number, bytes: number, limits: WorkspaceLimits = REPOSITORY_WORKSPACE_LIMITS): void {
  if (count > limits.maxFiles || bytes > limits.maxTreeBytes) {
    throw new Error("Repository workspace exceeds its reviewed resource budget");
  }
}

export function gitPathRows(data: Buffer): string[] {
  if (!data.length) return [];
  const lines = utf8.decode(data).split("\0");
  if (lines.pop() !== "") throw new Error("Incomplete Git path listing");
  return lines;
}

async function sourceSnapshot(path: string, store?: string): Promise<{
  readonly source: RepositorySource;
  readonly files: ReadonlyMap<string, Entry>;
  readonly baseTree: string;
  readonly profile?: ReviewedWorkspaceProfile;
}> {
  const directory = await realpath(path);
  const top = utf8.decode(await git(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  const root = await realpath(top);
  if (!containsDirectory(root, directory)) throw new Error("Git worktree is outside the requested checkout");
  const base = utf8.decode(await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!OBJECT_ID.test(base)) throw new Error("Git did not return an exact source commit");
  const baseTree = utf8.decode(await git(root, ["rev-parse", "--verify", base + "^{tree}"])).trim();
  if (!OBJECT_ID.test(baseTree)) throw new Error("Git did not return an exact source tree");
  const profile = reviewedWorkspaceProfile(base, baseTree);
  const limits = limitsFor(profile);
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
    if (fileBytes > limits.maxFileBytes) throw new Error("A tracked repository file exceeds the reviewed file budget");
    manifest.set(name, { mode, oid, size: fileBytes });
    size += fileBytes;
    assertTreeSize(manifest.size, size, limits);
  }
  if (profile && (manifest.size !== profile.files || size !== profile.bytes)) throw new Error("Repository tree differs from reviewed source metadata");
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
  // Verify working files against their exact committed Git blob identities in
  // bounded chunks. No whole-repository or whole-blob subprocess buffer.
  const files = new Map<string, Entry>();
  for (const [name, entry] of manifest) {
    const file = join(root, name);
    const checkout = await lstat(file).catch(() => undefined);
    if (!checkout?.isFile() || checkout.size !== entry.size || Boolean(checkout.mode & 0o100) !== (entry.mode === "100755")
        || (await realpath(file)).normalize() !== file.normalize())
      throw new Error("Repository checkout must have clean tracked files at the base revision");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const temporary = store ? join(store, randomUUID()) : undefined;
    let target: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.size !== entry.size || Boolean(current.mode & 0o100) !== (entry.mode === "100755"))
        throw new Error("Repository checkout changed while reading");
      const gitHash = createHash(entry.oid.length === 40 ? "sha1" : "sha256").update(`blob ${entry.size}\0`);
      const contentHash = createHash("sha256");
      if (temporary) target = await open(temporary, "wx", 0o600);
      let count = 0;
      const chunk = Buffer.allocUnsafe(128 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        count += bytesRead;
        if (count > entry.size) throw new Error("Repository checkout changed while reading");
        const bytes = chunk.subarray(0, bytesRead);
        gitHash.update(bytes);
        contentHash.update(bytes);
        if (target) await target.writeFile(bytes);
      }
      if (count !== entry.size || gitHash.digest("hex") !== entry.oid ||
          (await realpath(file)).normalize() !== file.normalize())
        throw new Error("Repository checkout must have clean tracked files at the base revision");
      const digest = contentHash.digest("hex");
      if (temporary && target) {
        await target.close();
        target = undefined;
        const blob = join(store!, digest);
        await rename(temporary, blob);
        files.set(name, { mode: entry.mode, size: entry.size, digest, blob });
      }
    } finally {
      await handle.close();
      if (target) await target.close();
      if (temporary) await rm(temporary, { force: true });
    }
  }
  return { source: { root, base }, files, baseTree, profile };
}

export async function resolveRepository(path: string): Promise<RepositorySource> {
  return (await sourceSnapshot(path)).source;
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
    await copyFile(entry.blob, temporary, constants.COPYFILE_EXCL);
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

async function* gitTree(name: string, files: ReadonlyMap<string, Entry>): AsyncIterable<Buffer> {
  yield Buffer.from("commit refs/heads/" + name + "\ncommitter Chungus <chungus@example.invalid> 0 +0000\ndata 0\n\ndeleteall\n");
  for (const [path, { mode, size, blob }] of files) {
    yield Buffer.from("M " + mode + " inline " + fastImportPath(path) + "\ndata " + size + "\n");
    for await (const bytes of createReadStream(blob)) yield Buffer.from(bytes);
    yield Buffer.from("\n");
  }
  yield Buffer.from("\n");
}

async function binary(entry: Entry | undefined): Promise<boolean> {
  if (!entry) return false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const bytes of createReadStream(entry.blob)) {
      const chunk = Buffer.from(bytes);
      if (chunk.includes(0)) return true;
      decoder.decode(chunk, { stream: true });
    }
    decoder.decode();
    return false;
  } catch { return true; }
}

function changedPaths(before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().filter((name) => {
    const oldEntry = before.get(name);
    const nextEntry = after.get(name);
    return oldEntry?.mode !== nextEntry?.mode || oldEntry?.digest !== nextEntry?.digest;
  });
}

async function freezePatch(
  baseTree: string, before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>, profile?: ReviewedWorkspaceProfile,
): ReturnType<RepositoryWorkspace["patch"]> {
  const files = changedPaths(before, after);
  if (!files.length) return { text: "", digest: createHash("sha256").digest("hex"), files };
  // Import exact bytes into a Git database with no checkout, source configuration, or hooks.
  const privateGit = await mkdtemp(join(tmpdir(), "chungus-patch-"));
  try {
    await git(privateGit, ["init", "--bare", "--template=", "--object-format=" + (baseTree.length === 40 ? "sha1" : "sha256")]);
    async function* trees() {
      yield* gitTree("base", before);
      yield* gitTree("candidate", after);
    }
    await git(privateGit, ["fast-import", "--quiet"], trees());
    const from = "refs/heads/base^{tree}";
    const to = "refs/heads/candidate^{tree}";
    const imported = utf8.decode(await git(privateGit, ["rev-parse", "--verify", from])).trim();
    if (imported !== baseTree) throw new Error("The copied files did not reproduce the source tree");
    // Git's built-in binary heuristic can classify invalid UTF-8 bytes as a text diff.
    const binaryPaths = [];
    for (const path of files) if (await binary(before.get(path)) || await binary(after.get(path))) binaryPaths.push(path);
    const binaryAttributes = binaryPaths
      .map((path) => fastImportPath("/" + path.replace(/[*?[\]]/g, "\\$&")) + " -diff\n").join("");
    if (binaryAttributes) {
      await mkdir(join(privateGit, "info"), { recursive: true });
      await writeFile(join(privateGit, "info", "attributes"), binaryAttributes);
    }
    const bytes = await git(privateGit, [
      "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", from, to,
    ], EMPTY, undefined, profile ? limitsFor(profile).maxTreeBytes : undefined);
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

function tarEntries(files: ReadonlyMap<string, Entry>) {
  const entries: { path: string; name: string; entry: Entry; pax?: { name: string; bytes: Buffer } }[] = [];
  let length = 1024;
  const padded = (n: number) => Math.ceil(n / 512) * 512;
  for (const [index, path] of [...files.keys()].sort().entries()) {
    const entry = files.get(path)!;
    let name = path;
    let pax: { name: string; bytes: Buffer } | undefined;
    if (Buffer.byteLength(path) > 100) {
      const data = " path=" + path + "\n";
      const bytes = Buffer.byteLength(data);
      let size = bytes;
      while (size !== bytes + String(size).length) size = bytes + String(size).length;
      name = "pax-" + index;
      pax = { name, bytes: Buffer.from(String(size) + data) };
      length += 512 + padded(pax.bytes.length);
    }
    length += 512 + padded(entry.size);
    entries.push({ path, name, entry, pax });
  }
  async function* chunks() {
    for (const { name, entry, pax } of entries) {
      if (pax) {
        yield tarHeader(pax.name, pax.bytes.length, 0o644, "x");
        yield pax.bytes;
        yield Buffer.alloc(padded(pax.bytes.length) - pax.bytes.length);
      }
      yield tarHeader(name, entry.size, filesystemMode(entry.mode));
      for await (const bytes of createReadStream(entry.blob)) yield Buffer.from(bytes);
      yield Buffer.alloc(padded(entry.size) - entry.size);
    }
    yield Buffer.alloc(1024);
  }
  return { length, chunks };
}

export async function openRepository(
  source: RepositorySource, destination: string, policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths">,
): Promise<RepositoryWorkspace> {
  const directory = await realDestination(resolve(destination));
  const sourceRoot = await realpath(source.root);
  if (containsDirectory(portable(sourceRoot), portable(directory))) {
    throw new Error("The repository artifact directory must be outside the source checkout");
  }
  const allowed = policy.allowedPaths.map(repositoryPath);
  const protectedPaths = policy.protectedPaths.map((path) => portable(repositoryPath(path)));
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  // All content lives in a private immutable blob store, inaccessible through
  // repositoryPath (which rejects Git metadata), and never included in archives.
  const store = join(directory, ".git", "chungus-objects");
  let snapshot: Awaited<ReturnType<typeof sourceSnapshot>>;
  try {
    await mkdir(store, { recursive: true, mode: 0o700 });
    snapshot = await sourceSnapshot(source.root, store);
    if (source.base !== snapshot.source.base || source.root !== snapshot.source.root)
      throw new Error("Repository checkout changed after resolving its base revision");
    for (const [name, entry] of snapshot.files) await publishFile(directory, name, entry);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const { source: actual, files: original, baseTree, profile } = snapshot;
  const files = new Map(original);
  const limits = limitsFor(profile);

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
        return utf8.decode(await readFile(file.blob));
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
      if (LONE_SURROGATE.test(text) || Buffer.byteLength(text) > limits.maxFileBytes) throw new Error("Repository write exceeds the UTF-8 file limit");
      const bytes = Buffer.from(text);
      await mutate(async () => {
        const existing = files.get(name);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const blob = join(store, digest);
        const entry: Entry = { mode: existing?.mode ?? "100644", size: bytes.length, digest, blob };
        const size = [...files.values()].reduce((total, file) => total + file.size, 0);
        assertTreeSize(files.size + (existing ? 0 : 1), size + bytes.length - (existing?.size ?? 0), limits);
        if (!existing) assertDirectoryLayout([...files.keys(), name]);
        await writeFile(blob, bytes, { mode: 0o600, flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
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
      return freezePatch(baseTree, original, new Map(files), profile);
    },
    async archive() {
      await pending;
      const archive = tarEntries(new Map(files));
      if (profile) {
        const input: ReviewedRepositoryArchive = Object.freeze({ kind: "reviewed-repository-archive", profile, byteLength: archive.length, chunks: archive.chunks });
        approvedArchives.add(input);
        return input;
      }
      const chunks = [];
      for await (const chunk of archive.chunks()) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
  };
}
