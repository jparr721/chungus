import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertOutside, RunStore, sha256 } from "../src/storage/runs.ts";

test("an output path must resolve outside the repository, even through links or before it exists", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "chungus-outside-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, "repo"), elsewhere = join(base, "elsewhere");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(elsewhere);
  const inside = /must be outside/;
  await assert.rejects(assertOutside(repo, repo, "Output must be outside"), inside, "the repository itself");
  await assert.rejects(assertOutside(join(repo, "src", "runs", "new"), repo, "Output must be outside"), inside, "a path that does not exist yet");
  await symlink(join(repo, "src"), join(elsewhere, "link"));
  await assert.rejects(assertOutside(join(elsewhere, "link", "runs"), repo, "Output must be outside"), inside, "a link into the repository");
  await assertOutside(join(elsewhere, "runs"), repo, "Output must be outside");
  await assertOutside(join(base, "repo-sibling", "runs"), repo, "Output must be outside");
  await mkdir(join(repo, "..data"));
  await assert.rejects(assertOutside(join(repo, "..data"), repo, "Output must be outside"), inside, "a directory whose name starts with dots");
});

test("replies saved at the same time each get their own number and file", async t => {
  const output = await mkdtemp(join(tmpdir(), "chungus-replies-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const store = await RunStore.create(output, "pi-standard", {});
  const paths = await Promise.all(Array.from({ length: 20 }, (_, index) => store.reply(`worker:${index}`, `reply ${index}`)));
  assert.equal(new Set(paths).size, 20);
  assert.deepEqual((await readdir(join(store.directory, "replies"))).sort(), paths.map((path) => path.slice("replies/".length)).sort());
  await store.finish("completed", {});
});

test("run artifacts are content-addressed: one file per distinct text, the same address on every repeat", async t => {
  const output = await mkdtemp(join(tmpdir(), "chungus-artifacts-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const store = await RunStore.create(output, "pi-standard", {});
  const text = "line one\nçà va — ünïcode\n";
  const first = await store.artifact(text);
  assert.deepEqual(first, { sha256: sha256(text), bytes: Buffer.byteLength(text, "utf8") });
  const path = store.artifactPath(first.sha256);
  assert.equal(await readFile(path, "utf8"), text, "the artifact holds the exact text");
  assert.equal((await stat(path)).mode & 0o777, 0o600, "artifacts are private like every other run file");
  const before = await readdir(dirname(path));
  assert.deepEqual(await store.artifact(text), first, "a repeat returns the existing address");
  assert.deepEqual(await readdir(dirname(path)), before, "a repeat stores nothing new");
  assert.deepEqual(await store.artifact(""), { sha256: sha256(""), bytes: 0 }, "an empty result is still addressable");
  assert.throws(() => store.artifactPath("../escape"), /Invalid artifact address/);
  await store.finish("completed", {});
});
