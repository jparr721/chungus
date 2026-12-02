import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { RepositoryArchive } from "../src/pi/workspace.ts";
import { sha256 } from "../src/storage/runs.ts";

/** Give this test process an empty home, so the developer's own Git configuration and global ignore file never leak in. */
export function isolateHome(): string {
  const home = mkdtempSync(join(tmpdir(), "chungus-workspace-home-"));
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** The user's own Git, for fixtures and assertions. Optional locks stay off so assertions never refresh the user's index. */
export function gitIn(source: string) {
  return (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" } });
}

type Content = string | Buffer | { readonly content: string | Buffer; readonly mode: number };

export async function writeFiles(directory: string, files: Readonly<Record<string, Content>>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    if (typeof content === "string" || Buffer.isBuffer(content)) await writeFile(path, content);
    else await writeFile(path, content.content, { mode: content.mode });
  }
}

/** A committed project folder in a fresh temporary directory, with a run store beside (never inside) it. */
export async function project(t: TestContext, files: Readonly<Record<string, Content>>) {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFiles(source, files);
  const git = gitIn(source);
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "-m", "base");
  return { root, source, git, store: join(root, "run", "workspace") };
}

/** Every entry under the user's .git with its type, mode, modification time and exact bytes. */
export async function gitDirectory(source: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  async function walk(name: string): Promise<void> {
    const path = join(source, name);
    const info = await lstat(path);
    const stamp = `${(info.mode & 0o7777).toString(8)} ${info.mtimeMs}`;
    if (info.isDirectory()) {
      entries[name + "/"] = stamp;
      for (const child of (await readdir(path)).sort()) await walk(join(name, child));
    } else if (info.isSymbolicLink()) entries[name] = `${stamp} -> ${await readlink(path)}`;
    else entries[name] = `${stamp} ${sha256(await readFile(path))}`;
  }
  await walk(".git");
  return entries;
}

export async function archiveBytes(archive: RepositoryArchive): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of archive.chunks()) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.length, archive.byteLength);
  return bytes;
}

/** What the system tar reads from an archive: `tar -tvf` with `verbose`, otherwise the sorted entry names. */
export async function archiveListing(archive: RepositoryArchive, directory: string, verbose = false): Promise<string> {
  const file = join(directory, `archive-${process.pid}-${Date.now()}.tar`);
  await writeFile(file, await archiveBytes(archive));
  try {
    const listing = execFileSync("tar", [verbose ? "-tvf" : "-tf", file], { encoding: "utf8" });
    return verbose ? listing : listing.split("\n").filter(Boolean).sort().join("\n");
  } finally {
    await rm(file, { force: true });
  }
}
