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

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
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

/** A version as patch() names it: its tree, and how many bases (see openRepository) were recorded when it was taken. */
export interface Version {
  readonly tree: string;
  readonly bases: number;
}

/** The project folder, with every version Chungus needs recorded in a hidden Git directory outside it. A version holds
 * each path written or removed through this workspace as the folder has it now, and every other path as the path was
 * just before its first edit (its base), so rollback never undoes what a check did. The patch is measured from the
 * folder as Chungus found it, so it applies to the original checkout; a file the ignore rules hid when Chungus found the
 * folder is measured from its base instead. */
export interface RepositoryWorkspace {
  /** The project folder itself. */
  readonly directory: string;
  readonly base: string;
  read(path: string): Promise<string>;
  list(path?: string): Promise<readonly string[]>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Put the paths written or removed through this workspace back as `version`, one a patch was taken from, has them;
   * nothing else in the folder changes. */
  restoreCheckpoint(version: Version): Promise<void>;
  /** The diff from the folder as Chungus found it to the current version's changes: each path written or removed through
   * this workspace that differs from its base. It names the version so rollback can return to it. */
  patch(): Promise<{ readonly text: string; readonly digest: string; readonly files: readonly string[]; readonly version: Version }>;
}

type FileMode = "100644" | "100755";
const ABSENT = "000000";
const regularMode = (mode: string): mode is FileMode => mode === "100644" || mode === "100755";
interface VersionEntry {
  readonly mode: string;
  readonly oid: string;
  readonly size: number;
}
/** The folder as Git sees it: every file the ignore rules leave in, whoever wrote it. */
interface Snapshot {
  readonly tree: string;
  readonly entries: ReadonlyMap<string, VersionEntry>;
  readonly gitlinks: ReadonlySet<string>;
}
/** Where a write lands: the file, and when it is new, the parent directories still to create, outermost first. */
interface Target {
  readonly path: string;
  readonly existing?: Stats;
  readonly missing?: readonly string[];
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

interface GitContext {
  readonly environment?: Readonly<Record<string, string>>;
  readonly config?: readonly string[];
}

function gitInvocation(directory: string, args: readonly string[], index?: string, context: GitContext = {}) {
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
      GIT_ALLOW_PROTOCOL: "",
      ...(index === undefined ? {} : { GIT_INDEX_FILE: index }),
      ...context.environment,
    } },
  };
}

/** Git plumbing with no output-size or wall-clock ceiling unless a caller sets one. */
export function git(directory: string, args: readonly string[], input: Buffer | Iterable<Buffer> | AsyncIterable<Buffer> = EMPTY, index?: string, maxBuffer = Infinity, timeoutMs = 0): Promise<Buffer> {
  return runGit(gitInvocation(directory, args, index), args[0], input, maxBuffer, timeoutMs);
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
function repositoryPath(path: string): string {
  return checkedPath(path, false);
}

function checkedPath(path: string, metadata: boolean): string {
  if (LONE_SURROGATE.test(path) || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/.test(path)
    || path.split("/").some((part) => !part || [".", ".."].includes(portable(part)) || (!metadata && portable(part) === ".git"))) {
    throw new Error("Use a checkout-relative path without traversal or Git metadata");
  }
  return path;
}

function containsPath(parent: string, child: string): boolean {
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
    isProtected,
    /** The path, when Chungus may write it; otherwise an error that says why not. */
    writable(path: string): string {
      const name = repositoryPath(path);
      if (isProtected(name) || protectedPaths.some((entry) => containsPath(portable(name), entry))) {
        throw new Error("The repository path is protected");
      }
      if (!allowed.some((entry) => entry === WHOLE_REPOSITORY || containsPath(entry, name))) {
        throw new Error("The repository path is outside the write policy");
      }
      return name;
    },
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

function gitPathRows(data: Buffer): string[] {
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

/** Git for the hidden version record: its own Git directory in the run store, with the project folder as work tree.
 * Nothing it runs reads the user's index or configuration or writes to the user's .git. */
function versionRecord(gitDir: string, root: string, excludesFile: string) {
  const config = ["-c", "core.excludesFile=" + excludesFile, "-c", "core.autocrlf=false", "-c", "core.safecrlf=false",
    "-c", "core.precomposeUnicode=false", "-c", "core.splitIndex=false", "-c", "gc.auto=0", "-c", "advice.addEmbeddedRepo=false"];
  const invocation = (args: readonly string[], index?: string, literal = false) => gitInvocation(root, args, index,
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
 * Like Claude Code's checkpoints and Aider's commits, versions track only Chungus's own edits: the starting folder
 * plus each path written or removed through this workspace, ignored or not. Files changed any other way, such as the
 * reports and caches a check or a role's shell command writes, stay in the folder and are never part of a version, rolled back or in the patch.
 * A check that rewrites a file Chungus changed (a formatter, say) does change that file's next version. Like Claude
 * Code, Chungus keeps each path as it was just before its first edit, file or nothing, whatever wrote it (an ignored
 * file, or a check): that is the path's base in the starting version rollback works from, so rollback never undoes a
 * check's change. The patch is measured from the folder as found instead, so it applies to the original checkout: a
 * changed path shows everything since the folder was found, and a path back at its base is left out. A role removing a
 * file only a check created therefore leaves the patch, and so the candidate, unchanged. For an ignored file, which the
 * folder as found has no record of, the patch is measured from the file as the role found it at its first edit.
 *
 * What Chungus sees follows Pi's own tools. Like Pi's read, any file in the folder can be read, ignored files and
 * .git included. Like Pi's find and grep, listings leave out what .gitignore files, the repository's info/exclude
 * and the user's global ignore file exclude, and show .git filtered by those same rules. Versions include an
 * ignored file only once Chungus writes or removes it, and never .git, where nothing can be written. */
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
  let latest: Snapshot | undefined;
  /** Files committed at HEAD that an ignore rule matches. They are part of the project, so versions keep them. */
  let tracked: ReadonlySet<string> = new Set();

  async function snapshot(): Promise<Snapshot> {
    // Indexing errors (an unreadable file, a nested repository with no commit) leave that path out, as Git would.
    await record.run(["add", "--all", "--ignore-errors"], { accept: [1] });
    let folder = await recorded();
    const returning: string[] = [];
    for (const path of tracked) {
      if (folder.entries.has(path)) continue;
      const found = await locate(path);
      if (found?.stat.isFile() || found?.stat.isSymbolicLink()) returning.push(path);
    }
    if (returning.length) {
      await record.run(["add", "--force", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: Buffer.from(returning.join("\0") + "\0"), accept: [1], literal: true });
      folder = await recorded();
    }
    return folder;
  }

  async function recorded(): Promise<Snapshot> {
    const tree = text(await record.run(["write-tree"])).trim();
    if (!OBJECT_ID.test(tree)) throw new Error("Git did not record the folder");
    if (latest?.tree === tree) return latest;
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
    latest = { tree, entries, gitlinks };
    return latest;
  }

  /** The index row that puts a path into a version as the folder has it now: the regular file or symbolic link at exactly
   * that path, whatever the ignore rules say, or, for anything else, a row that removes it. */
  async function folderRow(path: string): Promise<string> {
    const found = await locate(path);
    let bytes: Buffer;
    if (found?.stat.isSymbolicLink()) bytes = await readlink(found.path, { encoding: "buffer" });
    else if (found?.stat.isFile()) {
      const handle = await open(found.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { bytes = await handle.readFile(); } finally { await handle.close(); }
    } else return absentRow(path);
    return `${found.stat.isSymbolicLink() ? "120000" : found.stat.mode & 0o100 ? "100755" : "100644"} ${await blob(bytes)}\t${path}\0`;
  }

  /** The index row that removes a path; its object ID is not read. */
  function absentRow(path: string): string {
    return `0 ${"0".repeat(start.length)}\t${path}\0`;
  }

  /** The object for these bytes, written to the version record exactly as they are. */
  async function blob(bytes: Buffer): Promise<string> {
    const oid = text(await record.run(["hash-object", "-w", "--no-filters", "--stdin"], { input: bytes })).trim();
    if (!OBJECT_ID.test(oid)) throw new Error("Git did not record the file");
    return oid;
  }

  /** `tree` with these index rows applied: the one way every version is built. A row may replace only its own path;
   * Git would silently drop another path that is a file where the row needs a directory, or the reverse. */
  async function overlay(tree: string, rows: readonly string[]): Promise<string> {
    if (!rows.length) return tree;
    const index = join(gitDir, "version-index");
    await record.run(["read-tree", tree], { index });
    await record.run(["update-index", "-z", "--index-info"], { input: Buffer.from(rows.join("")), index });
    const built = text(await record.run(["write-tree"], { index })).trim();
    if (!OBJECT_ID.test(built)) throw new Error("Git did not record the version");
    const paths = rows.map((row) => row.slice(row.indexOf("\t") + 1, -1));
    const dropped = (await difference(tree, built)).find(({ path }) => !paths.includes(path));
    if (dropped) {
      const path = paths.findLast((name) => containsPath(name, dropped.path) || containsPath(dropped.path, name)) ?? dropped.path;
      throw new Error(`Cannot record ${path}: it clashes with ${dropped.path}, which no role changed (a file and a directory with the same name)`);
    }
    return built;
  }

  /** The row of each path written or removed through this workspace as the folder has it now. */
  async function changedRows(): Promise<Map<string, string>> {
    const rows = new Map<string, string>();
    for (const path of changed.keys()) rows.set(path, await folderRow(path));
    return rows;
  }

  /** The current version: the start, with each path written or removed through this workspace as the folder has it now.
   * Whatever else changed the folder, such as a check writing reports, is left out. */
  async function current(rows?: ReadonlyMap<string, string>): Promise<string> {
    return overlay(start, [...(rows ?? await changedRows()).values()]);
  }

  /** A version's tree with the bases recorded since it was taken, so that, measured against the start as it is now, it
   * holds and diffs exactly as when it was taken: both sides gain the same files, and its digest does not change. */
  function rebased(version: Version): Promise<string> {
    return overlay(version.tree, bases.slice(version.bases));
  }

  /** Mark a path as written or removed through this workspace, just before the edit. On its first edit, the path as the
   * folder has it then, file or nothing, becomes its base in the start. A base equal to the start changes no version.
   * The folder as found has no record of a path the snapshot could not see when Chungus found the folder, so that base
   * joins it too, as the best record of how the path was found. */
  async function edit(name: string): Promise<void> {
    if (changed.has(name)) return;
    const row = await folderRow(name);
    const based = await overlay(start, [row]);
    if (based !== start) {
      start = based;
      bases.push(row);
    }
    if (hiddenAtOpen(name)) original = await overlay(original, [row]);
    changed.set(name, row);
  }

  /** Whether the ignore rules hid the path from the snapshot when Chungus found the folder; a hidden directory hides
   * everything under it. */
  function hiddenAtOpen(name: string): boolean {
    for (let end = name.indexOf("/"); end >= 0; end = name.indexOf("/", end + 1)) if (hidden.has(name.slice(0, end + 1))) return true;
    return hidden.has(name);
  }

  /** Refuse, before the folder changes, a role's first write of a file no version could hold: the start has a file at
   * one of its parent paths, or files under it, that no role changed. Only something else, such as a check, leaves the
   * folder that way. */
  async function admit(name: string, bytes: Buffer): Promise<void> {
    if (changed.has(name)) return;
    await overlay(start, [...[...changed.keys()].map(absentRow), `100644 ${await blob(bytes)}\t${name}\0`]);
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
   * new name may not differ only by case or Unicode compatibility form from one already in its directory. Nothing in the
   * folder changes until the write is stored. */
  async function place(name: string, create: boolean): Promise<Target> {
    const { gitlinks } = latest!;
    const parts = name.split("/");
    const missing: string[] = [];
    let directory = root;
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      if (gitlinks.has(parts.slice(0, index + 1).join("/"))) throw new Error(IMMUTABLE);
      const path = join(directory, part);
      const names = missing.length ? [] : await readdir(directory);
      if (!names.includes(part)) {
        if (names.some((entry) => portable(entry) === portable(part))) throw new Error("Repository paths collide on a portable filesystem");
        if (!create) throw new Error("Repository file does not exist");
        if (!last) missing.push(path);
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
    return { path: directory, missing };
  }

  /** Write in place, like Pi's own tools, never following a link swapped in at the last moment. */
  async function store(target: Target, bytes: Buffer, mode?: FileMode): Promise<void> {
    for (const directory of target.missing ?? []) await mkdir(directory);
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
    await edit(name);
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
    const ignored = await excluded(found);
    return found.filter((path) => !ignored.has(path));
  }

  /** Those of the paths that the ignore rules exclude: the rules the snapshot, and Pi's find and grep, apply. */
  async function excluded(paths: readonly string[]): Promise<Set<string>> {
    if (!paths.length) return new Set();
    return new Set(gitPathRows(await record.run(["check-ignore", "--no-index", "-z", "--stdin"],
      { input: Buffer.from(paths.join("\0") + "\0"), accept: [1] })));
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

  /** The folder as Chungus found it, which every patch is measured from, so a patch applies to the original checkout; it
   * gains the first-edit base of each ignored path a role edits (see edit). */
  let original: string;
  /** The starting version rollback works from: the folder as found, with the base of each path recorded since (see edit). */
  let start: string;
  /** Paths, and directories ending in "/", that the ignore rules hid from the snapshot when Chungus found the folder. */
  const hidden = new Set<string>();
  /** The index row of each base that changed the start, in the order they were recorded. */
  const bases: string[] = [];
  /** Every path written or removed through this workspace, with its base row: the only paths in which versions differ
   * from the start. */
  const changed = new Map<string, string>();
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
    tracked = await excluded(committed);
    original = start = (await snapshot()).tree;
    // What that snapshot could not see: untracked files and whole directories the ignore rules excluded.
    for (const path of gitPathRows(await record.run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))) {
      hidden.add(path);
    }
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
        // Nothing at the path is ENOENT, as for a file system read, so a caller can tell it from an unreadable path.
        if (!found) throw Object.assign(new Error("Repository file does not exist"), { code: "ENOENT" });
        if (!found.stat.isFile()) throw new Error("Repository file does not exist");
        return readText(found.path);
      });
    },
    async list(path) {
      // As with Pi's ls: no path, "" and "." are the checkout's top folder, and a folder may end in "/".
      const folder = path !== undefined && path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
      const name = !folder || folder === "." ? undefined : readPath(folder);
      return serial(async () => [...(await snapshot()).entries.keys(),
        ...(name === undefined || containsPath(".git", name) ? await metadataFiles() : [])]
        .filter((file) => !access.isProtected(file) && (name === undefined || containsPath(name, file))).sort());
    },
    async write(path, contents) {
      const name = access.writable(path);
      if (LONE_SURROGATE.test(contents)) throw new Error("Repository text must be valid Unicode");
      const bytes = Buffer.from(contents);
      await serial(async () => {
        const target = await place(name, true);
        await admit(name, bytes);
        await edit(name);
        await store(target, bytes);
      });
    },
    async remove(path) {
      const name = access.writable(path);
      await serial(() => removeFile(name));
    },
    async restoreCheckpoint(version) {
      await serial(async () => {
        // Versions differ only in the paths in changed, so nothing else in the folder is touched.
        const target = await rebased(version);
        const changes = await difference(await current(), target);
        for (const change of changes) {
          access.writable(change.path);
          if ([change.from, change.to].some((mode) => mode !== ABSENT && !regularMode(mode))) throw new Error(IMMUTABLE);
        }
        // Remove obsolete files first so file/directory replacements restore correctly.
        for (const change of changes) if (change.to === ABSENT) await removeFile(change.path);
        for (const change of changes) {
          if (!regularMode(change.to)) continue;
          await store(await place(change.path, true), await record.run(["cat-file", "blob", change.toOid]), change.to);
        }
        if (await current() !== target) throw new Error("Rollback did not restore the recorded version");
      });
    },
    async patch() {
      return serial(async () => {
        const rows = await changedRows();
        const version = { tree: await current(rows), bases: bases.length };
        // Measured from the folder as found: each changed path the role left different from its base, as it is now. A path
        // back at its base holds only what something else did, which no patch includes.
        const tree = await overlay(original, [...rows].flatMap(([path, row]) => row === changed.get(path) ? [] : [row]));
        const changes = await difference(original, tree);
        const files = changes.map(({ path }) => path).sort();
        if (!files.length) return { text: "", digest: createHash("sha256").digest("hex"), files, version };
        const binaryPaths: string[] = [];
        for (const { path, from, to, fromOid, toOid } of changes) {
          if ((regularMode(from) && await binaryBlob(fromOid)) || (regularMode(to) && await binaryBlob(toOid))) binaryPaths.push(path);
        }
        await writeFile(join(gitDir, "info", "attributes"),
          RECORD_ATTRIBUTES + binaryPaths.map((path) => attributePattern(path) + " -diff\n").join(""));
        const bytes = await record.run(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", original, tree]);
        const proof = join(gitDir, "proof-index");
        try {
          await record.run(["read-tree", original], { index: proof });
          await record.run(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: bytes, index: proof });
          if (text(await record.run(["write-tree"], { index: proof })).trim() !== tree) {
            throw new Error("The exported patch did not reproduce the candidate tree");
          }
        } finally {
          await rm(proof, { force: true });
        }
        return { text: text(bytes), digest: createHash("sha256").update(bytes).digest("hex"), files, version };
      });
    },
  };
}
