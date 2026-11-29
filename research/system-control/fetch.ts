import { readFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchGitCommit, git, OBJECT_ID } from "../../src/pi/workspace.ts";
import { sha256 } from "../../src/storage/runs.ts";

export const systemControlCache = join(homedir(), ".cache", "chungus", "system-control");
const repositoryName = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

export interface DevelopmentSource {
  readonly repository: string;
  readonly baseCommit: string;
}

export function cacheRepository(cache: string, repository: string): string {
  if (!repositoryName.test(repository)) throw new Error("Use an owner/repository name");
  return join(cache, repository.replace("/", "__") + ".git");
}

/** Read only identities. Statements and reference file lists belong to the evaluation step. */
export async function readDevsetSources(path: string) {
  const raw = await readFile(path);
  const value = JSON.parse(raw.toString("utf8"));
  if (value?.schemaVersion !== 1 || !Array.isArray(value.tasks) || typeof value.sourceTreeSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.sourceTreeSha256) || typeof value.dataset !== "string" || typeof value.revision !== "string")
    throw new Error("Invalid System Control development set");
  const tasks = value.tasks.map((row: Partial<DevelopmentSource>) => {
    if (!row || typeof row.repository !== "string" || !repositoryName.test(row.repository) ||
        typeof row.baseCommit !== "string" || !OBJECT_ID.test(row.baseCommit)) throw new Error("Invalid development source identity");
    return { repository: row.repository, baseCommit: row.baseCommit };
  }) as DevelopmentSource[];
  return { dataset: value.dataset as string, revision: value.revision as string,
    sourceTreeSha256: value.sourceTreeSha256 as string, devsetSha256: sha256(raw), tasks };
}

function commitType(path: string, commit: string) {
  return git(path, ["cat-file", "-t", commit]).then(data => data.toString().trim(), () => undefined);
}

const pendingFetches = new Map<string, Promise<string>>();

async function prepareCache(cache: string, path: string, remote: URL, name: string, format: "sha1" | "sha256") {
  const marker = join(path, "chungus-source");
  const prior = await readFile(marker, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (prior === undefined) {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const staged = await mkdtemp(join(cache, ".chungus-repository-"));
    try {
      await git(staged, ["init", "--bare", "--quiet", `--object-format=${format}`]);
      await writeFile(join(staged, "chungus-source"), remote.href + "\n", { mode: 0o600 });
      await rename(staged, path).catch(error => {
        if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
      });
    } finally { await rm(staged, { recursive: true, force: true }); }
  }
  if ((prior ?? await readFile(marker, "utf8")).trim() !== remote.href)
    throw new Error(`Repository cache is already bound to another remote: ${name}`);
  if ((await git(path, ["rev-parse", "--show-object-format"])).toString().trim() !== format)
    throw new Error(`Repository cache has a different Git object format: ${name}`);
}

export async function fetchCommit(cache: string, remoteUrl: string, commit: string): Promise<string> {
  if (!OBJECT_ID.test(commit)) throw new Error("Use an exact Git commit ID");
  const remote = new URL(remoteUrl);
  const local = remote.protocol === "file:" && !remote.host;
  const github = remote.protocol === "https:" && remote.host === "github.com";
  if ((!local && !github) || remote.username || remote.password || remote.search || remote.hash)
    throw new Error("Use a GitHub HTTPS URL or a local file URL");
  const parts = (local ? fileURLToPath(remote) : remote.pathname).split("/").filter(Boolean);
  if (github && parts.length !== 2) throw new Error("Use a GitHub repository URL");
  const name = parts.slice(-2).join("/").replace(/\.git$/, "");
  const path = cacheRepository(cache, name);
  const key = resolve(path);
  const run = async () => {
    await prepareCache(cache, path, remote, name, commit.length === 40 ? "sha1" : "sha256");
    if (await commitType(path, commit) === "commit") return path;
    try { await fetchGitCommit(path, remote, commit); }
    catch (error) {
      // Another process can settle the exact same request under Git's object locks.
      if (await commitType(path, commit) === "commit") return path;
      throw new Error(`Could not fetch ${name}@${commit}`, { cause: error });
    }
    if (await commitType(path, commit) !== "commit") throw new Error(`Git did not provide a commit for ${name}@${commit}`);
    return path;
  };
  const prior = pendingFetches.get(key);
  const pending = prior ? prior.then(run, run) : run();
  pendingFetches.set(key, pending);
  try { return await pending; }
  finally { if (pendingFetches.get(key) === pending) pendingFetches.delete(key); }
}

async function main() {
  const [devset = join(systemControlCache, "devset.json"), cache = join(systemControlCache, "repos")] = process.argv.slice(2);
  const { tasks } = await readDevsetSources(devset);
  const repositories = new Map<string, Set<string>>();
  for (const { repository, baseCommit } of tasks) {
    const commits = repositories.get(repository) ?? new Set();
    commits.add(baseCommit);
    repositories.set(repository, commits);
  }
  const groups = repositories.entries();
  const total = [...repositories.values()].reduce((count, commits) => count + commits.size, 0);
  const failures: string[] = [];
  let done = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (const [repository, commits] of groups) {
      for (const commit of commits) {
        try {
          await fetchCommit(cache, `https://github.com/${repository}.git`, commit);
          console.log(`[${++done}/${total}] ${repository}@${commit.slice(0, 12)}`);
        } catch (error) {
          const cause = (error as Error).cause as Error | undefined;
          const detail = (cause?.cause as { stderr?: Buffer } | undefined)?.stderr?.toString().trim();
          failures.push(`${repository}@${commit}: ${detail || (error as Error).message}`);
          console.error(`[${++done}/${total}] Fetch failed for ${repository}@${commit.slice(0, 12)}`);
        }
      }
    }
  }));
  console.log(`Cached ${total - failures.length}/${total} commits across ${repositories.size} repositories.`);
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
