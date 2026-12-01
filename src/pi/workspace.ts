import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RepoPolicy } from "../config.ts";

/** An allowedPaths entry that permits writes anywhere in the repository (protected paths still apply). */
export const WHOLE_REPOSITORY = "*";

/** A streamed tar of the workspace's tracked entries, for isolated checks. */
export interface RepositoryArchive {
  readonly byteLength: number;
  chunks(): AsyncIterable<Buffer>;
}
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LONE_SURROGATE = /[\ud800-\udfff]/u;
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface RepositorySource {
  readonly root: string;
  readonly base: string;
  /** Tracked paths a Harbor image changed before the run, which the run starts from. */
  readonly prepared?: readonly string[];
}

export interface RepositoryWorkspace {
  readonly directory: string;
  readonly base: string;
  read(path: string): Promise<string>;
  readBlob(path: string): Promise<Buffer | undefined>;
  list(path?: string): Promise<readonly string[]>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  checkpoint(): Promise<void>;
  restoreCheckpoint(): Promise<void>;
  patch(): Promise<{ readonly text: string; readonly digest: string; readonly files: readonly string[] }>;
  archive(): Promise<RepositoryArchive>;
}

type FileMode = "100644" | "100755";
type LinkMode = "120000" | "160000";
interface Entry {
  readonly mode: FileMode | LinkMode;
  readonly size: number;
  readonly digest: string;
  /** Private content path of a regular file; empty for links. */
  readonly blob: string;
  /** Exact target bytes of a symbolic link. */
  readonly target?: Buffer;
  /** Pinned commit of a submodule. */
  readonly oid?: string;
}
type RegularEntry = Entry & { readonly mode: FileMode };
const regular = (entry: Entry): entry is RegularEntry => entry.mode === "100644" || entry.mode === "100755";

export function gitBlobId(oid: string, bytes: Buffer): string {
  return createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function gitInvocation(directory: string, args: readonly string[], index?: string, protocols = "") {
  return {
    args: [
      "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null",
      "-c", "core.excludesFile=/dev/null", ...args,
    ],
    options: { cwd: directory, env: {
      PATH: process.env.PATH,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: protocols,
      ...(index === undefined ? {} : { GIT_INDEX_FILE: index }),
    } },
  };
}

/** Git plumbing with no output-size or wall-clock ceiling unless a caller sets one. */
export function git(directory: string, args: readonly string[], input: Buffer | Iterable<Buffer> | AsyncIterable<Buffer> = EMPTY, index?: string, maxBuffer = Infinity, timeoutMs = 0): Promise<Buffer> {
  return runGit(gitInvocation(directory, args, index), args[0], input, maxBuffer, timeoutMs);
}

/** Only snapshot fetching enables transfers. Keep that permission out of repository workspace commands. */
export function fetchGitCommit(directory: string, remote: URL, commit: string): Promise<Buffer> {
  const protocol = remote.protocol.slice(0, -1);
  if (!["https", "file"].includes(protocol) || !OBJECT_ID.test(commit)) throw new Error("Invalid snapshot fetch");
  const args = ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-fetch-head",
    "--", remote.href, `${commit}:refs/chungus/${commit}`];
  return runGit(gitInvocation(directory, args, undefined, protocol), "fetch", EMPTY, Infinity, 0);
}

function runGit(invocation: ReturnType<typeof gitInvocation>, command: string | undefined,
  input: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>, maxBuffer: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile("git", invocation.args, {
      ...invocation.options, encoding: "buffer", maxBuffer, timeout: timeoutMs,
    }, (error, stdout) => {
      if (error) reject(new Error("Git could not " + command + " the repository snapshot", { cause: error }));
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

/** Stream Git output with backpressure instead of buffering a whole object batch. */
export async function* gitStream(directory: string, args: readonly string[], input: Iterable<Buffer>): AsyncIterable<Buffer> {
  const invocation = gitInvocation(directory, args);
  const child = spawn("git", invocation.args, { ...invocation.options, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  const closed = new Promise<Error | undefined>(resolve => {
    child.once("error", resolve);
    child.once("close", code => resolve(code === 0 ? undefined : new Error(stderr.trim() || `Git exited with status ${code}`)));
  });
  const written = pipeline(Readable.from(input), child.stdin).then(() => undefined, (error: unknown) => error);
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer;
    const error = (await closed) ?? (await written);
    if (error) throw new Error(`Git could not ${args[0]} the repository snapshot`, { cause: error });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await written;
  }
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

/** The reviewed access policy, shared by the local and Harbor workspaces. Protected paths are compared case-
 * and compatibility-insensitively, so a differently spelled path cannot get around them. Reads and listings
 * refuse paths inside a protected path; writes must be inside an allowed path and may neither be inside a
 * protected path nor contain one. */
export function accessPolicy(policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths">) {
  const allowed = policy.allowedPaths.map(repositoryPath);
  const protectedPaths = policy.protectedPaths.map((path) => portable(repositoryPath(path)));
  const isProtected = (name: string) => protectedPaths.some((entry) => containsPath(entry, portable(name)));
  return {
    isAllowed: (name: string) => allowed.some((entry) => entry === WHOLE_REPOSITORY || containsPath(entry, name)),
    isProtected,
    touchesProtected: (name: string) => isProtected(name) || protectedPaths.some((entry) => containsPath(portable(name), entry)),
  };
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
  const manifest = new Map<string, { mode: Entry["mode"]; oid: string; size: number }>();
  for (const row of tree) {
    const divider = row.indexOf("\t");
    const [mode, kind, oid, bytes] = row.slice(0, divider).split(/ +/);
    const name = repositoryPath(row.slice(divider + 1));
    // Symlinks and submodules are kept as immutable entries, never followed on the host.
    const valid = mode === "160000" ? kind === "commit" && bytes === "-"
      : (mode === "100644" || mode === "100755" || mode === "120000") && kind === "blob" && bytes !== undefined && /^[0-9]+$/.test(bytes);
    if (!valid || !oid || !OBJECT_ID.test(oid)) throw new Error("Unsupported Git tree entry");
    manifest.set(name, { mode: mode as Entry["mode"], oid, size: mode === "160000" ? 0 : Number(bytes) });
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
  // Verify working files against their exact committed Git blob identities in
  // bounded chunks. No whole-repository or whole-blob subprocess buffer.
  const files = new Map<string, Entry>();
  for (const [name, entry] of manifest) {
    const file = join(root, name);
    if (entry.mode === "160000") {
      // Submodule contents belong to another repository; the pinned commit is the entry.
      files.set(name, { mode: entry.mode, size: 0, digest: entry.oid, blob: "", oid: entry.oid });
      continue;
    }
    if (entry.mode === "120000") {
      const link = await lstat(file).catch(() => undefined);
      const target = link?.isSymbolicLink() ? await readlink(file, { encoding: "buffer" }) : undefined;
      if (!target || target.length !== entry.size || gitBlobId(entry.oid, target) !== entry.oid ||
          (await realpath(dirname(file))).normalize() !== dirname(file).normalize())
        throw new Error("Repository checkout must have clean tracked files at the base revision");
      files.set(name, { mode: entry.mode, size: entry.size, digest: createHash("sha256").update(target).digest("hex"), blob: "", target });
      continue;
    }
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
  return { source: { root, base }, files, baseTree };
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

async function publishFile(directory: string, file: string, entry: RegularEntry): Promise<void> {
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
  for (const [path, entry] of files) {
    if (entry.mode === "160000") {
      yield Buffer.from("M 160000 " + entry.oid + " " + fastImportPath(path) + "\n");
      continue;
    }
    yield Buffer.from("M " + entry.mode + " inline " + fastImportPath(path) + "\ndata " + entry.size + "\n");
    if (entry.target) yield entry.target;
    else for await (const bytes of createReadStream(entry.blob)) yield Buffer.from(bytes);
    yield Buffer.from("\n");
  }
  yield Buffer.from("\n");
}

async function binary(entry: Entry | undefined): Promise<boolean> {
  if (!entry || !regular(entry)) return false;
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
  baseTree: string, before: ReadonlyMap<string, Entry>, after: ReadonlyMap<string, Entry>,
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

function tarHeader(path: string, size: number, mode: number, type = "0", link: Buffer = EMPTY): Buffer {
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
  link.copy(block, 157, 0, 100);
  block.write("ustar\0", 257);
  block.write("00", 263);
  block.write(octal(block.reduce((sum, byte) => sum + byte, 0), 6) + " ", 148);
  return block;
}

function paxRecord(key: string, value: string): string {
  const data = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(data);
  let size = bytes;
  while (size !== bytes + String(size).length) size = bytes + String(size).length;
  return String(size) + data;
}

/** Regular files, symlinks (as links) and submodules (as empty directories, like an uninitialized clone). */
function tarEntries(files: ReadonlyMap<string, Entry>): RepositoryArchive {
  const entries: { name: string; entry: Entry; type: string; mode: number; size: number; link: Buffer; pax?: { name: string; bytes: Buffer } }[] = [];
  let length = 1024;
  const padded = (n: number) => Math.ceil(n / 512) * 512;
  for (const [index, path] of [...files.keys()].sort().entries()) {
    const entry = files.get(path)!;
    const type = entry.mode === "120000" ? "2" : entry.mode === "160000" ? "5" : "0";
    let name = type === "5" ? path + "/" : path;
    let link = entry.target ?? EMPTY;
    const records: string[] = [];
    if (Buffer.byteLength(name) > 100) {
      records.push(paxRecord("path", name));
      name = "pax-" + index;
    }
    if (link.length > 100) {
      records.push(paxRecord("linkpath", link.toString("utf8")));
      link = EMPTY;
    }
    const pax = records.length ? { name: "pax-" + index, bytes: Buffer.from(records.join("")) } : undefined;
    if (pax) length += 512 + padded(pax.bytes.length);
    const size = regular(entry) ? entry.size : 0;
    length += 512 + padded(size);
    entries.push({ name, entry, type, size, link, pax, mode: regular(entry) ? filesystemMode(entry.mode) : type === "2" ? 0o777 : 0o755 });
  }
  async function* chunks() {
    for (const { name, entry, type, mode, size, link, pax } of entries) {
      if (pax) {
        yield tarHeader(pax.name, pax.bytes.length, 0o644, "x");
        yield pax.bytes;
        yield Buffer.alloc(padded(pax.bytes.length) - pax.bytes.length);
      }
      yield tarHeader(name, size, mode, type, link);
      if (!regular(entry)) continue;
      for await (const bytes of createReadStream(entry.blob)) yield Buffer.from(bytes);
      yield Buffer.alloc(padded(size) - size);
    }
    yield Buffer.alloc(1024);
  }
  return { byteLength: length, chunks };
}

export async function openRepository(
  source: RepositorySource, destination: string, policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths">,
): Promise<RepositoryWorkspace> {
  const directory = await realDestination(resolve(destination));
  const sourceRoot = await realpath(source.root);
  if (containsDirectory(portable(sourceRoot), portable(directory))) {
    throw new Error("The repository artifact directory must be outside the source checkout");
  }
  const access = accessPolicy(policy);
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
    // Links stay in the private manifest; only regular files are materialized on the host.
    for (const [name, entry] of snapshot.files) if (regular(entry)) await publishFile(directory, name, entry);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const { source: actual, files: original, baseTree } = snapshot;
  const files = new Map(original);

  let pending: Promise<void> = Promise.resolve();
  let checkpoint: ReadonlyMap<string, Entry> | undefined;
  function mutate(action: () => Promise<void>): Promise<void> {
    const next = pending.then(action);
    pending = next.catch(() => undefined);
    return next;
  }
  const isProtected = access.isProtected;
  function writePath(path: string): string {
    const name = repositoryPath(path);
    if (access.touchesProtected(name)) throw new Error("The repository path is protected");
    if (!access.isAllowed(name)) throw new Error("The repository path is outside the write policy");
    const existing = files.get(name);
    if (existing && !regular(existing)) throw new Error("Base link and submodule entries are immutable");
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
      if (file.mode === "160000") return "Pinned submodule commit: " + file.oid;
      try {
        return utf8.decode(file.target ?? await readFile(file.blob));
      } catch (error) {
        throw new Error("Repository file is not UTF-8 text", { cause: error });
      }
    },
    async readBlob(path) {
      const name = repositoryPath(path);
      if (isProtected(name)) throw new Error("The repository path is protected");
      await pending;
      const file = files.get(name);
      return file && regular(file) ? readFile(file.blob) : undefined;
    },
    async list(path) {
      const name = path === undefined || path === "." ? undefined : repositoryPath(path);
      if (name !== undefined && isProtected(name)) throw new Error("The repository path is protected");
      await pending;
      return [...files.keys()].filter((file) => !isProtected(file) && (name === undefined || containsPath(name, file))).sort();
    },
    async write(path, text) {
      const name = writePath(path);
      if (LONE_SURROGATE.test(text)) throw new Error("Repository text must be valid Unicode");
      const bytes = Buffer.from(text);
      await mutate(async () => {
        const existing = files.get(name);
        if (existing && !regular(existing)) throw new Error("Base link and submodule entries are immutable");
        const digest = createHash("sha256").update(bytes).digest("hex");
        const blob = join(store, digest);
        const entry: RegularEntry = { mode: existing?.mode ?? "100644", size: bytes.length, digest, blob };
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
          if (!entry || !regular(entry)) continue;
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
      return tarEntries(new Map(files));
    },
  };
}
