import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RepoPolicy } from "../config.ts";

/** An allowedPaths entry that permits writes anywhere in the repository (protected paths still apply). */
export const WHOLE_REPOSITORY = "*";

/** A streamed tar of the folder's current version, for isolated checks. */
export interface RepositoryArchive {
  readonly byteLength: number;
  chunks(): AsyncIterable<Buffer>;
}
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LONE_SURROGATE = /[\ud800-\udfff]/u;
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const text = (data: Buffer) => utf8.decode(data);
const IMMUTABLE = "Base link and submodule entries are immutable";

export interface RepositorySource {
  /** The project folder: the top of its Git worktree. Chungus reads and edits it directly. */
  readonly root: string;
  /** The commit at HEAD when the folder was resolved. A run starts from the folder as it is, not from this commit. */
  readonly base: string;
}

/** The project folder, with every version Chungus needs recorded in a hidden Git directory outside it. */
export interface RepositoryWorkspace {
  /** The project folder itself. */
  readonly directory: string;
  readonly base: string;
  read(path: string): Promise<string>;
  readBlob(path: string): Promise<Buffer | undefined>;
  list(path?: string): Promise<readonly string[]>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  checkpoint(): Promise<void>;
  restoreCheckpoint(): Promise<void>;
  /** The diff from the starting version to the folder as it is now. */
  patch(): Promise<{ readonly text: string; readonly digest: string; readonly files: readonly string[] }>;
  archive(): Promise<RepositoryArchive>;
}

type FileMode = "100644" | "100755";
const ABSENT = "000000";
const regularMode = (mode: string): mode is FileMode => mode === "100644" || mode === "100755";
interface VersionEntry {
  readonly mode: string;
  readonly oid: string;
  readonly size: number;
}
interface Version {
  readonly tree: string;
  readonly entries: ReadonlyMap<string, VersionEntry>;
  readonly gitlinks: ReadonlySet<string>;
}
interface Change {
  readonly path: string;
  readonly from: string;
  readonly to: string;
  readonly fromOid: string;
  readonly toOid: string;
}

/** Versions hold the folder's exact bytes: the repository's own attributes may not convert, filter or re-encode them,
 * and the patch is not shaped by its diff drivers. This file has the highest attribute precedence. */
const RECORD_ATTRIBUTES = "* -text !eol -filter -ident -working-tree-encoding !diff\n";

export function gitBlobId(oid: string, bytes: Buffer): string {
  return createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

interface GitContext {
  readonly environment?: Readonly<Record<string, string>>;
  readonly config?: readonly string[];
}

function gitInvocation(directory: string, args: readonly string[], index?: string, protocols = "", context: GitContext = {}) {
  return {
    args: [
      "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null",
      "-c", "core.excludesFile=/dev/null", ...(context.config ?? []), ...args,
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
      ...context.environment,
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
  input: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>, maxBuffer: number, timeoutMs: number,
  acceptedExitCodes: readonly number[] = []): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile("git", invocation.args, {
      ...invocation.options, encoding: "buffer", maxBuffer, timeout: timeoutMs,
    }, (error, stdout) => {
      if (error && !(typeof error.code === "number" && acceptedExitCodes.includes(error.code))) {
        reject(new Error("Git could not " + command + " the repository snapshot", { cause: error }));
      } else resolveOutput(stdout);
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
export function gitStream(directory: string, args: readonly string[], input: Iterable<Buffer>): AsyncIterable<Buffer> {
  return streamGit(gitInvocation(directory, args), args[0], input);
}

async function* streamGit(invocation: ReturnType<typeof gitInvocation>, command: string | undefined,
  input: Iterable<Buffer> | AsyncIterable<Buffer>): AsyncIterable<Buffer> {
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
    if (error) throw new Error(`Git could not ${command} the repository snapshot`, { cause: error });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await written;
  }
}

function portable(path: string): string {
  return path.normalize("NFKC").toLowerCase();
}

/** A checkout-relative path Chungus may edit: no traversal, no absolute path, and nothing inside Git metadata. */
export function repositoryPath(path: string): string {
  return checkedPath(path, false);
}

function checkedPath(path: string, metadata: boolean): string {
  if (LONE_SURROGATE.test(path) || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/.test(path)
    || path.split("/").some((part) => !part || [".", ".."].includes(portable(part)) || (!metadata && portable(part) === ".git"))) {
    throw new Error("Use a checkout-relative path without traversal or Git metadata");
  }
  return path;
}

export function containsPath(parent: string, child: string): boolean {
  return parent === child || child.startsWith(parent + "/");
}

/** The reviewed access policy. Protected paths are compared case- and compatibility-insensitively, so a differently
 * spelled path cannot get around them. Reads and listings refuse paths inside a protected path; writes must be inside
 * an allowed path and may neither be inside a protected path nor contain one. */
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

/** The global ignore file exactly as fd and ripgrep (and so Pi's find and grep) find it: core.excludesFile from
 * ~/.gitconfig, else from $XDG_CONFIG_HOME/git/config, else $XDG_CONFIG_HOME/git/ignore, where XDG_CONFIG_HOME
 * defaults to ~/.config. Like them, every "~" in the configured path becomes the home directory. */
async function globalIgnoreFile(root: string): Promise<string> {
  const home = homedir();
  const xdg = process.env.XDG_CONFIG_HOME || (home ? join(home, ".config") : undefined);
  for (const config of [home ? join(home, ".gitconfig") : undefined, xdg ? join(xdg, "git", "config") : undefined]) {
    if (!config) continue;
    const contents = await readFile(config, "utf8").catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    const configured = contents === undefined ? undefined : EXCLUDES_FILE.exec(contents)?.[1];
    if (configured) return resolve(root, home ? configured.replaceAll("~", home) : configured);
  }
  return xdg ? join(xdg, "git", "ignore") : "/dev/null";
}
const EXCLUDES_FILE = /^\s*excludesfile\s*=\s*"?\s*(\S+?)\s*"?\s*$/im;

/** Without a settings file, Chungus may write anywhere in the repository. */
const WHOLE_REPOSITORY_POLICY = { allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [] } as const;

function containsDirectory(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep));
}

export function gitPathRows(data: Buffer): string[] {
  if (!data.length) return [];
  const lines = utf8.decode(data).split("\0");
  if (lines.pop() !== "") throw new Error("Incomplete Git path listing");
  return lines;
}

export async function resolveRepository(path: string): Promise<RepositorySource> {
  const directory = await realpath(path);
  const top = text(await git(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  const root = await realpath(top);
  if (!containsDirectory(root, directory)) throw new Error("Git worktree is outside the requested checkout");
  const base = text(await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!OBJECT_ID.test(base)) throw new Error("Git did not return an exact source commit");
  return { root, base };
}

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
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

/** A directory holding its own .git: a submodule or another repository, whose files belong to it, not to this one. */
async function isRepository(directory: string): Promise<boolean> {
  return (await lstatIfPresent(join(directory, ".git"))) !== undefined;
}

/** A gitattributes pattern for exactly one path, C-quoted with glob characters escaped. */
function attributePattern(path: string): string {
  let escaped = '"';
  for (const byte of Buffer.from("/" + path.replace(/[*?[\]]/g, "\\$&"))) {
    if (byte === 0x22 || byte === 0x5c) escaped += "\\" + String.fromCharCode(byte);
    else if (byte >= 0x80) escaped += "\\" + byte.toString(8).padStart(3, "0");
    else escaped += String.fromCharCode(byte);
  }
  return escaped + '"';
}

async function readText(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // Decoding streams and stops at the first invalid byte, so a large binary file is never read whole.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const parts: string[] = [];
    const chunk = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      try {
        parts.push(bytesRead ? decoder.decode(chunk.subarray(0, bytesRead), { stream: true }) : decoder.decode());
      } catch (error) {
        throw new Error("Repository file is not UTF-8 text", { cause: error });
      }
      if (!bytesRead) return parts.join("");
    }
  } finally {
    await handle.close();
  }
}

/** Pulls lines and exact byte counts from a Git output stream. */
class ByteReader {
  private buffered: Buffer = EMPTY;
  private readonly source: AsyncIterator<Buffer>;
  constructor(source: AsyncIterable<Buffer>) {
    this.source = source[Symbol.asyncIterator]();
  }
  private async more(): Promise<void> {
    const next = await this.source.next();
    if (next.done) throw new Error("Git ended an object stream early");
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, next.value]) : next.value;
  }
  async line(): Promise<string> {
    for (;;) {
      const end = this.buffered.indexOf(0x0a);
      if (end >= 0) {
        const line = this.buffered.subarray(0, end).toString("latin1");
        this.buffered = this.buffered.subarray(end + 1);
        return line;
      }
      await this.more();
    }
  }
  async *bytes(count: number): AsyncIterable<Buffer> {
    while (count > 0) {
      if (!this.buffered.length) await this.more();
      const piece = this.buffered.subarray(0, count);
      this.buffered = this.buffered.subarray(piece.length);
      count -= piece.length;
      yield piece;
    }
  }
  async close(): Promise<void> {
    await this.source.return?.();
  }
}

/** One object's bytes from a `git cat-file --batch` stream, checked against the identity and size requested. */
async function* batchObject(reader: ByteReader, oid: string, size: number): AsyncIterable<Buffer> {
  if (await reader.line() !== `${oid} blob ${size}`) throw new Error("Git returned an unexpected object");
  yield* reader.bytes(size);
  for await (const end of reader.bytes(1)) if (end[0] !== 0x0a) throw new Error("Git returned an unexpected object");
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
function tarEntries(entries: ReadonlyMap<string, VersionEntry>, targets: ReadonlyMap<string, Buffer>,
  objects: (oids: readonly string[]) => AsyncIterable<Buffer>): RepositoryArchive {
  const rows: { name: string; entry: VersionEntry; type: string; mode: number; size: number; link: Buffer; pax?: { name: string; bytes: Buffer } }[] = [];
  let length = 1024;
  const padded = (n: number) => Math.ceil(n / 512) * 512;
  for (const [index, path] of [...entries.keys()].sort().entries()) {
    const entry = entries.get(path)!;
    const type = entry.mode === "120000" ? "2" : entry.mode === "160000" ? "5" : "0";
    let name = type === "5" ? path + "/" : path;
    let link = targets.get(path) ?? EMPTY;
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
    const size = regularMode(entry.mode) ? entry.size : 0;
    length += 512 + padded(size);
    rows.push({ name, entry, type, size, link, pax,
      mode: entry.mode === "100755" ? 0o755 : regularMode(entry.mode) ? 0o644 : type === "2" ? 0o777 : 0o755 });
  }
  async function* chunks() {
    const reader = new ByteReader(objects(rows.filter(({ entry }) => regularMode(entry.mode)).map(({ entry }) => entry.oid)));
    try {
      for (const { name, entry, type, mode, size, link, pax } of rows) {
        if (pax) {
          yield tarHeader(pax.name, pax.bytes.length, 0o644, "x");
          yield pax.bytes;
          yield Buffer.alloc(padded(pax.bytes.length) - pax.bytes.length);
        }
        yield tarHeader(name, size, mode, type, link);
        if (!regularMode(entry.mode)) continue;
        yield* batchObject(reader, entry.oid, size);
        yield Buffer.alloc(padded(size) - size);
      }
      yield Buffer.alloc(1024);
    } finally {
      await reader.close();
    }
  }
  return { byteLength: length, chunks };
}

/** Git for the hidden version record: its own Git directory in the run store, with the project folder as work tree.
 * Nothing it runs reads the user's index or configuration or writes to the user's .git. */
function versionRecord(gitDir: string, root: string, excludesFile: string) {
  const config = ["-c", "core.excludesFile=" + excludesFile, "-c", "core.autocrlf=false", "-c", "core.safecrlf=false",
    "-c", "core.precomposeUnicode=false", "-c", "core.splitIndex=false", "-c", "gc.auto=0", "-c", "advice.addEmbeddedRepo=false"];
  const invocation = (args: readonly string[], index?: string, literal = false) => gitInvocation(root, args, index, "",
    { config, environment: { GIT_DIR: gitDir, GIT_WORK_TREE: root, ...(literal ? { GIT_LITERAL_PATHSPECS: "1" } : {}) } });
  return {
    run(args: readonly string[], options: { input?: Buffer; index?: string; accept?: readonly number[]; literal?: boolean } = {}) {
      return runGit(invocation(args, options.index, options.literal), args[0], options.input ?? EMPTY, Infinity, 0, options.accept);
    },
    stream(args: readonly string[], input: Iterable<Buffer>) {
      return streamGit(invocation(args), args[0], input);
    },
  };
}
type VersionRecord = ReturnType<typeof versionRecord>;

/** Open the project folder for direct editing. Versions are recorded in a hidden Git directory at `destination`,
 * which must be outside the folder. The folder is used exactly as it is: uncommitted, staged and untracked changes
 * included, and the user's index never consulted or written.
 *
 * What Chungus sees follows Pi's own tools. Like Pi's read, any file in the folder can be read, ignored files and
 * .git included. Like Pi's find and grep, listings leave out what .gitignore files, the repository's info/exclude
 * and the user's global ignore file exclude, and show .git filtered by those same rules. Versions never include
 * ignored files or .git, and nothing under .git can be written. */
export async function openRepository(
  source: RepositorySource, destination: string,
  policy: Pick<RepoPolicy, "allowedPaths" | "protectedPaths"> = WHOLE_REPOSITORY_POLICY,
): Promise<RepositoryWorkspace> {
  const actual = await resolveRepository(source.root);
  if (actual.root !== source.root || actual.base !== source.base) {
    throw new Error("Repository checkout changed after resolving its base revision");
  }
  const root = actual.root;
  const gitDir = await realDestination(resolve(destination));
  if (containsDirectory(portable(root), portable(gitDir))) {
    throw new Error("The repository artifact directory must be outside the source checkout");
  }
  const access = accessPolicy(policy);
  await mkdir(dirname(gitDir), { recursive: true, mode: 0o700 });
  await mkdir(gitDir, { mode: 0o700 });
  let record: VersionRecord;
  let version: Version | undefined;
  let saved: string | undefined;
  /** Files committed at HEAD that an ignore rule matches. They are part of the project, so versions keep them. */
  let tracked: readonly string[] = [];

  async function snapshot(): Promise<Version> {
    // Indexing errors (an unreadable file, a nested repository with no commit) leave that path out, as Git would.
    await record.run(["add", "--all", "--ignore-errors"], { accept: [1] });
    let current = await recorded();
    const returning: string[] = [];
    for (const path of tracked) {
      if (current.entries.has(path)) continue;
      const found = await locate(path);
      if (found?.stat.isFile() || found?.stat.isSymbolicLink()) returning.push(path);
    }
    if (returning.length) {
      await record.run(["add", "--force", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: Buffer.from(returning.join("\0") + "\0"), accept: [1], literal: true });
      current = await recorded();
    }
    return current;
  }

  async function recorded(): Promise<Version> {
    const tree = text(await record.run(["write-tree"])).trim();
    if (!OBJECT_ID.test(tree)) throw new Error("Git did not record the folder's version");
    if (version?.tree === tree) return version;
    const entries = new Map<string, VersionEntry>();
    const gitlinks = new Set<string>();
    for (const row of gitPathRows(await record.run(["ls-tree", "-r", "-z", "-l", "--full-tree", tree]))) {
      const divider = row.indexOf("\t");
      const [mode, , oid, size] = row.slice(0, divider).split(/ +/);
      const path = row.slice(divider + 1);
      if (!mode || !oid || !OBJECT_ID.test(oid) || size === undefined) throw new Error("Unsupported Git tree entry");
      entries.set(path, { mode, oid, size: size === "-" ? 0 : Number(size) });
      if (mode === "160000") gitlinks.add(path);
    }
    version = { tree, entries, gitlinks };
    return version;
  }

  async function difference(from: string, to: string): Promise<Change[]> {
    const rows = gitPathRows(await record.run(["diff-tree", "-r", "-z", "--no-renames", from, to]));
    const changes: Change[] = [];
    for (let index = 0; index < rows.length; index += 2) {
      const [fromMode, toMode, fromOid, toOid] = rows[index]!.slice(1).split(" ");
      const path = rows[index + 1];
      if (!rows[index]!.startsWith(":") || !fromMode || !toMode || !fromOid || !toOid || path === undefined) {
        throw new Error("Unsupported Git tree difference");
      }
      changes.push({ path, from: fromMode, to: toMode, fromOid, toOid });
    }
    return changes;
  }

  async function binaryBlob(oid: string): Promise<boolean> {
    // Git's own binary heuristic only looks for NUL bytes and would emit invalid UTF-8 as a text diff.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of record.stream(["cat-file", "blob", oid], [])) {
      if (chunk.includes(0)) return true;
      try { decoder.decode(chunk, { stream: true }); } catch { return true; }
    }
    try { decoder.decode(); } catch { return true; }
    return false;
  }

  /** The folder path for a read, never through a symbolic link or a non-directory parent. */
  async function locate(name: string): Promise<{ readonly path: string; readonly stat: Stats } | undefined> {
    const parts = name.split("/");
    let path = root;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const stat = await lstatIfPresent(path);
      if (!stat) return undefined;
      if (index === parts.length - 1) return { path, stat };
      if (!stat.isDirectory()) return undefined;
    }
    return undefined;
  }

  /** The folder path for a write or removal. Parents must be real directories outside any nested repository, and a
   * new name may not differ only by case or Unicode compatibility form from one already in its directory. */
  async function place(name: string, create: boolean): Promise<{ readonly path: string; readonly existing?: Stats }> {
    const { gitlinks } = version!;
    const parts = name.split("/");
    let directory = root;
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      if (gitlinks.has(parts.slice(0, index + 1).join("/"))) throw new Error(IMMUTABLE);
      const path = join(directory, part);
      const names = await readdir(directory);
      if (!names.includes(part)) {
        if (names.some((entry) => portable(entry) === portable(part))) throw new Error("Repository paths collide on a portable filesystem");
        if (!create) throw new Error("Repository file does not exist");
        if (!last) await mkdir(path);
        directory = path;
        continue;
      }
      const stat = await lstat(path);
      if (last) {
        if (stat.isSymbolicLink()) throw new Error(IMMUTABLE);
        if (stat.isDirectory()) throw new Error(await isRepository(path) ? IMMUTABLE : "The repository path is a directory");
        if (!stat.isFile()) throw new Error("The repository path is not a regular file");
        return { path, existing: stat };
      }
      if (!stat.isDirectory()) throw new Error("Workspace parent path is not a real directory");
      if (await isRepository(path)) throw new Error(IMMUTABLE);
      directory = path;
    }
    return { path: directory };
  }

  /** Write in place, like Pi's own tools, never following a link swapped in at the last moment. */
  async function store(target: { readonly path: string; readonly existing?: Stats }, bytes: Buffer, mode?: FileMode): Promise<void> {
    const flags = target.existing ? constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW
      : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const handle = await open(target.path, flags, mode === "100755" ? 0o777 : 0o666);
    try {
      await handle.writeFile(bytes);
      if (mode && target.existing) {
        const current = (await handle.stat()).mode & 0o7777;
        const executable = mode === "100755";
        if (Boolean(current & 0o100) !== executable) await handle.chmod(executable ? current | ((current & 0o444) >> 2) : current & ~0o111);
      }
    } finally {
      await handle.close();
    }
  }

  async function removeFile(name: string): Promise<void> {
    const { path } = await place(name, false);
    await unlink(path);
    for (let parent = dirname(path); parent !== root && containsDirectory(root, parent); parent = dirname(parent)) {
      try {
        await rmdir(parent);
      } catch {
        break;
      }
    }
  }

  /** Files under the folder's own .git that the ignore rules leave visible, as fd and rg list them. */
  async function metadataFiles(): Promise<string[]> {
    const top = await lstatIfPresent(join(root, ".git"));
    const found: string[] = [];
    async function walk(directory: string, name: string): Promise<void> {
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      for (const entry of entries) {
        const path = name + "/" + entry.name;
        if (entry.isDirectory()) await walk(join(directory, entry.name), path);
        else if (entry.isFile() || entry.isSymbolicLink()) found.push(path);
      }
    }
    if (top?.isDirectory()) await walk(join(root, ".git"), ".git");
    else if (top?.isFile() || top?.isSymbolicLink()) found.push(".git");
    if (!found.length) return found;
    const ignored = new Set(gitPathRows(await record.run(["check-ignore", "--no-index", "-z", "--stdin"],
      { input: Buffer.from(found.join("\0") + "\0"), accept: [1] })));
    return found.filter((path) => !ignored.has(path));
  }

  function writePath(path: string): string {
    const name = repositoryPath(path);
    if (access.touchesProtected(name)) throw new Error("The repository path is protected");
    if (!access.isAllowed(name)) throw new Error("The repository path is outside the write policy");
    return name;
  }

  function readPath(path: string): string {
    const name = checkedPath(path, true);
    if (access.isProtected(name)) throw new Error("The repository path is protected");
    return name;
  }

  let pending: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const next = pending.then(action);
    pending = next.catch(() => undefined);
    return next;
  }

  let start: string;
  try {
    await git(dirname(gitDir), ["init", "--quiet", "--bare", "--template=",
      "--object-format=" + (actual.base.length === 64 ? "sha256" : "sha1"), "--", gitDir]);
    await mkdir(join(gitDir, "info"), { mode: 0o700 });
    await writeFile(join(gitDir, "info", "attributes"), RECORD_ATTRIBUTES);
    // The ignore rules Pi's find and grep apply: the repository's info/exclude and the user's global ignore file.
    const exclude = resolve(root, text(await git(root, ["rev-parse", "--git-path", "info/exclude"])).trim());
    await writeFile(join(gitDir, "info", "exclude"), await readFile(exclude).catch((error: unknown) => {
      if (missing(error)) return EMPTY;
      throw error;
    }));
    record = versionRecord(gitDir, root, await globalIgnoreFile(root));
    // An uninitialized submodule is an empty directory in the folder; keep the commit the repository pins for it.
    const submodules: string[] = [];
    const committed: string[] = [];
    for (const row of gitPathRows(await git(root, ["ls-tree", "-r", "-z", "--full-tree", actual.base]))) {
      const divider = row.indexOf("\t");
      const [mode, , oid] = row.slice(0, divider).split(" ");
      const path = row.slice(divider + 1);
      if (mode !== "160000") {
        committed.push(path);
        continue;
      }
      if (!oid || !OBJECT_ID.test(oid)) throw new Error("Unsupported Git tree entry");
      const found = await locate(path);
      if (found?.stat.isDirectory() && !(await isRepository(found.path))) submodules.push(`160000 ${oid}\t${path}\0`);
    }
    if (submodules.length) await record.run(["update-index", "-z", "--index-info"], { input: Buffer.from(submodules.join("")) });
    if (committed.length) {
      tracked = gitPathRows(await record.run(["check-ignore", "--no-index", "-z", "--stdin"],
        { input: Buffer.from(committed.join("\0") + "\0"), accept: [1] }));
    }
    start = (await snapshot()).tree;
  } catch (error) {
    await rm(gitDir, { recursive: true, force: true });
    throw error;
  }

  return {
    directory: root, base: actual.base,
    async read(path) {
      const name = readPath(path);
      return serial(async () => {
        const found = await locate(name);
        if (found?.stat.isSymbolicLink()) {
          try {
            return text(await readlink(found.path, { encoding: "buffer" }));
          } catch (error) {
            throw new Error("Repository file is not UTF-8 text", { cause: error });
          }
        }
        if (found?.stat.isDirectory()) {
          const entry = (await snapshot()).entries.get(name);
          if (entry?.mode === "160000") return "Pinned submodule commit: " + entry.oid;
        }
        if (!found?.stat.isFile()) throw new Error("Repository file does not exist");
        return readText(found.path);
      });
    },
    async readBlob(path) {
      const name = readPath(path);
      return serial(async () => {
        const found = await locate(name);
        if (!found?.stat.isFile()) return undefined;
        const handle = await open(found.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          return await handle.readFile();
        } finally {
          await handle.close();
        }
      });
    },
    async list(path) {
      const name = path === undefined || path === "." ? undefined : readPath(path);
      return serial(async () => [...(await snapshot()).entries.keys(),
        ...(name === undefined || containsPath(".git", name) ? await metadataFiles() : [])]
        .filter((file) => !access.isProtected(file) && (name === undefined || containsPath(name, file))).sort());
    },
    async write(path, contents) {
      const name = writePath(path);
      if (LONE_SURROGATE.test(contents)) throw new Error("Repository text must be valid Unicode");
      const bytes = Buffer.from(contents);
      await serial(async () => store(await place(name, true), bytes));
    },
    async remove(path) {
      const name = writePath(path);
      await serial(() => removeFile(name));
    },
    async checkpoint() {
      await serial(async () => {
        saved = (await snapshot()).tree;
      });
    },
    async restoreCheckpoint() {
      await serial(async () => {
        if (!saved) throw new Error("No repository checkpoint to restore");
        const target = saved;
        const changes = await difference((await snapshot()).tree, target);
        for (const change of changes) {
          writePath(change.path);
          if ([change.from, change.to].some((mode) => mode !== ABSENT && !regularMode(mode))) throw new Error(IMMUTABLE);
        }
        // Remove obsolete files first so file/directory replacements restore correctly.
        for (const change of changes) if (change.to === ABSENT) await removeFile(change.path);
        for (const change of changes) {
          if (!regularMode(change.to)) continue;
          await store(await place(change.path, true), await record.run(["cat-file", "blob", change.toOid]), change.to);
        }
        if ((await snapshot()).tree !== target) throw new Error("Rollback did not restore the recorded version");
      });
    },
    async patch() {
      return serial(async () => {
        const { tree } = await snapshot();
        const changes = await difference(start, tree);
        const files = changes.map(({ path }) => path).sort();
        if (!files.length) return { text: "", digest: createHash("sha256").digest("hex"), files };
        const binaryPaths: string[] = [];
        for (const { path, from, to, fromOid, toOid } of changes) {
          if ((regularMode(from) && await binaryBlob(fromOid)) || (regularMode(to) && await binaryBlob(toOid))) binaryPaths.push(path);
        }
        await writeFile(join(gitDir, "info", "attributes"),
          RECORD_ATTRIBUTES + binaryPaths.map((path) => attributePattern(path) + " -diff\n").join(""));
        const bytes = await record.run(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", start, tree]);
        const proof = join(gitDir, "proof-index");
        try {
          await record.run(["read-tree", start], { index: proof });
          await record.run(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: bytes, index: proof });
          if (text(await record.run(["write-tree"], { index: proof })).trim() !== tree) {
            throw new Error("The exported patch did not reproduce the candidate tree");
          }
        } finally {
          await rm(proof, { force: true });
        }
        return { text: text(bytes), digest: createHash("sha256").update(bytes).digest("hex"), files };
      });
    },
    async archive() {
      return serial(async () => {
        const { entries } = await snapshot();
        const links = [...entries].filter(([, entry]) => entry.mode === "120000");
        const targets = new Map<string, Buffer>();
        if (links.length) {
          const reader = new ByteReader(record.stream(["cat-file", "--batch"], links.map(([, { oid }]) => Buffer.from(oid + "\n"))));
          try {
            for (const [path, { oid, size }] of links) {
              const bytes: Buffer[] = [];
              for await (const piece of batchObject(reader, oid, size)) bytes.push(piece);
              targets.set(path, Buffer.concat(bytes));
            }
          } finally {
            await reader.close();
          }
        }
        return tarEntries(entries, targets, (oids) => record.stream(["cat-file", "--batch"], oids.map((oid) => Buffer.from(oid + "\n"))));
      });
    },
  };
}
