import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Mode } from "../config.ts";

export type RunState = "running" | "completed" | "cancelled" | "budget_exhausted" | "infra_error" | "unsupported" | "provider_error";

export interface RunStatus {
  readonly id: string;
  readonly mode: Mode;
  readonly state: RunState;
  readonly role: string | null;
  readonly calls: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly message?: string;
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Hash large artifacts without buffering their contents or following a link. */
export async function sha256File(path: string, maxBytes = Infinity): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("Artifact exceeds its storage budget");
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > info.size) throw new Error("Artifact changed while hashing");
      hash.update(chunk);
    }
    if (bytes !== info.size) throw new Error("Artifact changed while hashing");
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

export function defaultRepositoryOutput(): string {
  return join(homedir(), ".cache", "chungus", "runs");
}

export async function atomicWrite(path: string, contents: string | Buffer): Promise<void> {
  const part = `${path}.${randomUUID()}.tmp`;
  await writeFile(part, contents, { flag: "wx", mode: 0o600, flush: true });
  await rename(part, path);
}

/** Throws `message` unless `path`, which need not exist yet, resolves outside `root` (a real path): the
 * nearest existing ancestor's links are followed, so a link into the repository is still inside it. */
export async function assertOutside(path: string, root: string, message: string): Promise<void> {
  const target = resolve(path);
  for (let existing = target; ; existing = dirname(existing)) {
    const actual = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (actual === undefined) continue;
    const distance = relative(root, resolve(actual, relative(existing, target)));
    if (!isAbsolute(distance) && distance !== ".." && !distance.startsWith("../") && !distance.startsWith("..\\")) throw new Error(message);
    return;
  }
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

/** Saved replies are numbered with at least this many digits, so a folder listing shows them in order. */
const REPLY_SEQUENCE_DIGITS = 6;

/** A name as part of a file name that is valid on macOS, Linux and Windows: each character other than A-Z,
 * a-z, 0-9, ".", "_" and "-" becomes its UTF-8 bytes in percent-encoding. `worker:1` becomes `worker%3A1`,
 * and decodeURIComponent gives the name back. */
function fileSafe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/gu, (character) =>
    [...Buffer.from(character, "utf8")].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
}

function runPath(output: string, id: string): string {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id)) throw new Error("Invalid run ID");
  return resolve(output, id);
}

export class RunStore {
  readonly #db: DatabaseSync;
  readonly #start = performance.now();
  readonly directory: string;
  readonly attempt: string;
  status: RunStatus;
  #replies = 0;

  private constructor(directory: string, id: string, mode: Mode) {
    this.directory = directory;
    this.attempt = join(directory, "attempts", "initial");
    const now = new Date().toISOString();
    this.status = { id, mode, state: "running", role: null, calls: 0, startedAt: now, updatedAt: now };
    this.#db = new DatabaseSync(join(directory, "events.sqlite"));
    this.#db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE events(seq INTEGER PRIMARY KEY, event TEXT NOT NULL);
      CREATE TABLE dispatches(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    `);
  }

  static async create(output: string, mode: Mode, effectiveConfig: unknown): Promise<RunStore> {
    const id = randomUUID();
    const directory = runPath(output, id);
    await mkdir(resolve(output), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    const store = new RunStore(directory, id, mode);
    await mkdir(join(store.attempt, "ledger"), { recursive: true, mode: 0o700 });
    await mkdir(join(store.attempt, "artifacts", "ledger"), { recursive: true, mode: 0o700 });
    await mkdir(join(store.attempt, "candidate"), { recursive: true, mode: 0o700 });
    await mkdir(join(store.attempt, "snapshots"), { recursive: true, mode: 0o700 });
    const config = json(effectiveConfig);
    await atomicWrite(join(directory, "config.resolved.json"), config);
    await atomicWrite(join(directory, "manifest.json"), json({ schemaVersion: 1, id, mode,
      conditionId: sha256(config), startedAt: store.status.startedAt }));
    await store.update({});
    store.event("run_start", { mode });
    return store;
  }

  event(type: string, fields: Record<string, unknown> = {}): void {
    this.#db.prepare("INSERT INTO events(event) VALUES (?)").run(JSON.stringify({ ...fields, schemaVersion: 1,
      type, at: new Date().toISOString(), elapsedMs: performance.now() - this.#start }));
  }

  async update(fields: Partial<Pick<RunStatus, "state" | "calls" | "role" | "message">>): Promise<void> {
    this.status = { ...this.status, ...fields, updatedAt: new Date().toISOString() };
    await atomicWrite(join(this.directory, "status.json"), json(this.status));
  }

  beginDispatch(role: string): string {
    const id = randomUUID();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("INSERT INTO dispatches(id, status) VALUES (?, 'in_flight')").run(id);
      this.event("inference_start", { id, role });
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return id;
  }

  endDispatch(id: string, result: Record<string, unknown>, settled: boolean): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("UPDATE dispatches SET status = ? WHERE id = ? AND status = 'in_flight'")
        .run(settled ? "answered" : "ambiguous", id);
      this.event("inference_end", { id, ...result });
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async finish(state: Exclude<RunState, "running">, result: unknown, message?: string): Promise<void> {
    this.event("run_end", { state, calls: this.status.calls });
    try {
      await atomicWrite(join(this.attempt, "outcome.json"), json(result));
      const events = this.#db.prepare("SELECT seq, event FROM events ORDER BY seq").all();
      await atomicWrite(join(this.directory, "events.jsonl"), events.map(({ seq, event }) =>
        JSON.stringify({ seq, ...JSON.parse(String(event)) })).join("\n") + "\n");
      await this.update({ state, ...(message ? { message } : {}) });
    } finally {
      this.#db.close();
    }
  }

  get cancelRequested(): boolean {
    return existsSync(join(this.directory, "cancel"));
  }

  /** Save a model reply's text as `replies/<sequence>-<role>.txt` in the run directory, numbered in the order
   * replies arrive, and return that path relative to the run directory. A failure says which file. */
  async reply(role: string, text: string): Promise<string> {
    const path = `replies/${String(++this.#replies).padStart(REPLY_SEQUENCE_DIGITS, "0")}-${fileSafe(role)}.txt`;
    try {
      await mkdir(join(this.directory, "replies"), { recursive: true, mode: 0o700 });
      await atomicWrite(join(this.directory, path), text);
    } catch (error) {
      throw new Error(`Could not save the ${role} reply to ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return path;
  }

  /** Where the attempt's content-addressed store keeps the artifact with this SHA-256 (the ledger's store). */
  artifactPath(address: string): string {
    if (!/^[a-f\d]{64}$/.test(address)) throw new Error("Invalid artifact address");
    return join(this.attempt, "artifacts", "ledger", address);
  }

  /** Store `text` once under its SHA-256; a repeat writes nothing and returns the same address. */
  async artifact(text: string): Promise<{ sha256: string; bytes: number }> {
    const data = Buffer.from(text, "utf8");
    const address = sha256(data);
    const path = this.artifactPath(address);
    if (!existsSync(path)) await atomicWrite(path, data);
    return { sha256: address, bytes: data.length };
  }
}

export async function readStatus(output: string, id: string): Promise<RunStatus> {
  return JSON.parse(await readFile(join(runPath(output, id), "status.json"), "utf8")) as RunStatus;
}

export async function inspectRun(output: string, id: string): Promise<unknown> {
  const status = await readStatus(output, id);
  const directory = runPath(output, id);
  const attempt = join(directory, "attempts", "initial");
  const plan = await readFile(join(attempt, "ledger", "plan.md"), "utf8").catch(ignoreMissing);
  const notes = await readFile(join(attempt, "ledger", "notes.md"), "utf8").catch(ignoreMissing);
  const tasks = await readFile(join(attempt, "ledger", "tasks.json"), "utf8").catch(ignoreMissing);
  const outcome = await readFile(join(attempt, "outcome.json"), "utf8").catch(ignoreMissing);
  return { status, directory, ...(plan ? { plan } : {}), ...(notes ? { notes } : {}), ...(tasks ? { tasks } : {}),
    ...(outcome ? { outcome: JSON.parse(outcome) } : {}) };
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT") return undefined;
  throw error;
}

export async function cancelRun(output: string, id: string): Promise<RunStatus> {
  const status = await readStatus(output, id);
  if (status.state === "running") {
    await atomicWrite(join(runPath(output, id), "cancel"), "cancelled\n");
  }
  return status;
}
