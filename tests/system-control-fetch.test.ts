import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { git } from "../src/pi/workspace.ts";
import { fetchCommit } from "../research/system-control/fetch.ts";

test("fetches immutable commits into one reusable shallow bare repository", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-map-fetch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "owner", "repo");
  const cache = join(root, "cache");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "-q"]);
  const commits: string[] = [];
  for (const text of ["first", "second"]) {
    await writeFile(join(source, "file"), text);
    await git(source, ["add", "file"]);
    await git(source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", text]);
    commits.push((await git(source, ["rev-parse", "HEAD"])).toString().trim());
  }
  const url = pathToFileURL(source).href;
  const result = await fetchCommit(cache, url, commits[1]!);
  assert.equal(result, join(cache, "owner__repo.git"));
  assert.equal((await git(result, ["rev-parse", "--is-bare-repository", "--is-shallow-repository"])).toString(), "true\ntrue\n");
  assert.equal(await fetchCommit(cache, url, commits[0]!), result);
  await rm(source, { recursive: true });
  assert.equal(await fetchCommit(cache, url, commits[1]!), result, "an already-fetched commit works offline");
  await assert.rejects(fetchCommit(cache, url, "f".repeat(40)), /Could not fetch/);
  await assert.rejects(fetchCommit(cache, url, "HEAD"), /exact Git commit/);
  await assert.rejects(fetchCommit(cache, "ssh://git@github.com/owner/repo", commits[0]!), /HTTPS|file URL/);
});
