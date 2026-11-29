import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { limitsFor, openRepository, resolveRepository, REPOSITORY_WORKSPACE_LIMITS } from "../src/pi/workspace.ts";
import { reviewedWorkspaceProfileByTask, reviewedWorkspaceProfile } from "../src/pi/workspace-profile.ts";
import { runOci } from "../src/verification/oci.ts";
import { sha256, sha256File } from "../src/storage/runs.ts";

const binary = Buffer.from([0x00, 0xff, 0x01, 0x7f]);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await mkdir(join(source, "tests"));
  await writeFile(join(source, "src", "value.txt"), "original\n");
  await writeFile(join(source, "src", "deleted.txt"), "delete me\n");
  await writeFile(join(source, "src", "switch.txt"), "a file\n");
  await writeFile(join(source, "src", "tool.bin"), binary, { mode: 0o755 });
  await writeFile(join(source, "tests", "fixture.txt"), "expected\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template=");
  git("add", "src", "tests");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture");
  const workspace = await openRepository(await resolveRepository(source), join(root, "workspace"), {
    allowedPaths: ["src"], protectedPaths: ["tests"],
  });
  return { source, workspace, git };
}

test("existing workspace freezes distinct revisions without modifying the source checkout", async (t) => {
  const { source, workspace, git } = await fixture(t);
  assert.deepEqual((await workspace.patch()).files, []);
  await assert.rejects(workspace.write("tests/fixture.txt", "modified\n"));
  await workspace.write("src/value.txt", "first\n");
  const first = await workspace.patch();
  await workspace.write("src/value.txt", "second\n");
  const second = await workspace.patch();
  assert.notEqual(first.digest, second.digest);
  assert.match(first.text, /\+first/);
  assert.match(second.text, /\+second/);
  assert.deepEqual(second.files, ["src/value.txt"]);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "original\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("checkpoint restoration preserves exact patches, modes, directory changes, and the source checkout", async (t) => {
  const { source, workspace, git } = await fixture(t);
  await assert.rejects(workspace.restoreCheckpoint(), /No repository checkpoint/);
  await workspace.write("src/value.txt", "valid\n");
  await workspace.remove("src/deleted.txt");
  await workspace.write("src/added/deep.txt", "new\n");
  await workspace.remove("src/switch.txt");
  await workspace.write("src/switch.txt/nested", "directory\n");
  const valid = await workspace.patch();
  const archive = await workspace.archive();
  await workspace.checkpoint();

  await workspace.write("src/value.txt", "regressed\n");
  await workspace.write("src/deleted.txt", "unexpected\n");
  await workspace.remove("src/added/deep.txt");
  await workspace.remove("src/switch.txt/nested");
  await workspace.write("src/switch.txt", "file again\n");
  await workspace.remove("src/tool.bin");
  assert.notEqual((await workspace.patch()).digest, valid.digest);

  await workspace.restoreCheckpoint();
  assert.deepEqual(await workspace.patch(), valid);
  assert.deepEqual(await workspace.archive(), archive);
  assert.equal(await readFile(join(workspace.directory, "src", "value.txt"), "utf8"), "valid\n");
  assert.equal(await readFile(join(workspace.directory, "src", "added", "deep.txt"), "utf8"), "new\n");
  assert.equal(await readFile(join(workspace.directory, "src", "switch.txt", "nested"), "utf8"), "directory\n");
  assert.deepEqual(await readFile(join(workspace.directory, "src", "tool.bin")), binary);
  assert.ok((await stat(join(workspace.directory, "src", "tool.bin"))).mode & 0o100);
  await assert.rejects(readFile(join(workspace.directory, "src", "deleted.txt")), { code: "ENOENT" });
  assert.equal(await readFile(join(workspace.directory, "tests", "fixture.txt"), "utf8"), "expected\n");

  await workspace.write("src/value.txt", "later checkpoint\n");
  const later = await workspace.patch();
  await workspace.checkpoint();
  await workspace.write("src/value.txt", "another regression\n");
  await workspace.restoreCheckpoint();
  assert.deepEqual(await workspace.patch(), later);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "original\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("clean source verification and patch freezing stream multiple large blobs", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-batches-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  for (const name of ["a", "b", "c"]) await writeFile(join(source, name + ".bin"), Buffer.alloc(3 * 1024 * 1024, name.charCodeAt(0)));
  await writeFile(join(source, "value.txt"), "original\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template=");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Multi-batch fixture");
  const resolved = await resolveRepository(source);
  const workspace = await openRepository(resolved, join(root, "workspace"), { allowedPaths: ["value.txt"], protectedPaths: [] });
  await workspace.write("value.txt", "changed\n");
  assert.deepEqual((await workspace.patch()).files, ["value.txt"]);
  assert.equal(git("status", "--porcelain"), "");
  await writeFile(join(source, "value.txt"), "dirty\n");
  await assert.rejects(resolveRepository(source), /clean tracked files/);
});

test("immutable disk backing remains private and preserves original checkout bytes", async t => {
  const { source, workspace } = await fixture(t);
  assert.ok(!(await workspace.list()).some(path => path.startsWith(".git")));
  await assert.rejects(workspace.read(".git/chungus-objects/secret"), /without traversal or Git metadata/);
  const before = await workspace.archive();
  await writeFile(join(source, "src", "value.txt"), "outside changes\n");
  assert.equal(await workspace.read("src/value.txt"), "original\n");
  assert.deepEqual(await workspace.archive(), before);
  await workspace.write("src/value.txt", "candidate\n");
  assert.match((await workspace.patch()).text, /\+candidate/);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "outside changes\n");
});

test("large ordinary benchmark profiles bind to exact upstream Git trees, not arbitrary user input", async () => {
  const profile = reviewedWorkspaceProfileByTask("mikro-orm__mikro-orm-7799", "184cfde5c581e31379b69a391c3af80baeb2428e")!;
  assert.equal(profile.bytes, 208683821);
  assert.equal(profile.maxBlobBytes, 73562934);
  const limits = limitsFor(profile);
  assert.equal(limits.maxFileBytes, profile.storageMb * 1024 * 1024);
  assert.equal(limits.maxTreeBytes, profile.storageMb * 1024 * 1024);
  assert.equal(limits.maxFiles, Number.MAX_SAFE_INTEGER);
  assert.equal(limitsFor(), REPOSITORY_WORKSPACE_LIMITS);
  assert.equal(reviewedWorkspaceProfile(profile.baseCommit, profile.baseTree), profile);
  assert.equal(reviewedWorkspaceProfile(profile.baseCommit, "0".repeat(40)), undefined);
  assert.equal(reviewedWorkspaceProfile("0".repeat(40), profile.baseTree), undefined);
  // A manually constructed archive cannot obtain the reviewed capacity.
  const archive = { kind: "reviewed-repository-archive" as const, profile, byteLength: 40 * 1024 * 1024,
    async *chunks() { throw new Error("must not consume an unverified stream"); } };
  await assert.rejects(runOci({ image: profile.image }, { entrypoint: "python3", args: [], stdin: archive, timeoutMs: 1000 },
    new AbortController().signal), /outside the reviewed source capacity/);
});

test("large frozen artifacts use streaming hashes up to the reviewed storage allocation", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-patch-digest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "candidate.patch");
  const body = Buffer.alloc(5 * 1024 * 1024, "a");
  await writeFile(path, body);
  assert.equal(await sha256File(path, 10 * 1024 * 1024 * 1024), sha256(body));
  await assert.rejects(sha256File(path, 4 * 1024 * 1024), /storage budget/);
});
