import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { openRepository, resolveRepository, WHOLE_REPOSITORY, accessPolicy } from "../src/pi/workspace.ts";
import type { RepositoryArchive } from "../src/pi/workspace.ts";
import { sha256, sha256File } from "../src/storage/runs.ts";

const binary = Buffer.from([0x00, 0xff, 0x01, 0x7f]);

async function archiveBytes(archive: RepositoryArchive): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of archive.chunks()) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.length, archive.byteLength);
  return bytes;
}

function gitIn(source: string) {
  return (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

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
  const archive = await archiveBytes(await workspace.archive());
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
  assert.deepEqual(await archiveBytes(await workspace.archive()), archive);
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
  const before = await archiveBytes(await workspace.archive());
  await writeFile(join(source, "src", "value.txt"), "outside changes\n");
  assert.equal(await workspace.read("src/value.txt"), "original\n");
  assert.deepEqual(await archiveBytes(await workspace.archive()), before);
  await workspace.write("src/value.txt", "candidate\n");
  assert.match((await workspace.patch()).text, /\+candidate/);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "outside changes\n");
});

test("workspace opens repositories beyond the former file-count, file-size and tree-size caps", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-large-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const many = join(source, "src", "many");
  await mkdir(many, { recursive: true });
  for (let start = 0; start < 4100; start += 64)
    await Promise.all(Array.from({ length: Math.min(64, 4100 - start) }, (_, i) =>
      writeFile(join(many, `${start + i}.txt`), "fixture\n")));
  await writeFile(join(source, "src", "large.txt"), Buffer.alloc(17 * 1024 * 1024, "a"));
  const git = gitIn(source);
  git("init", "--quiet", "--template=");
  git("add", "--", "src");
  git("commit", "--quiet", "-m", "large");
  const workspace = await openRepository(await resolveRepository(source), join(root, "workspace"), { allowedPaths: ["src"], protectedPaths: [] });
  assert.equal((await workspace.list("src/many")).length, 4100);
  assert.equal((await workspace.read("src/large.txt")).length, 17 * 1024 * 1024);
  await workspace.write("src/generated.txt", "b".repeat(5 * 1024 * 1024));
  assert.deepEqual((await workspace.patch()).files, ["src/generated.txt"]);
  assert.ok((await archiveBytes(await workspace.archive())).length > 22 * 1024 * 1024);
  assert.equal(git("status", "--porcelain"), "");
});

test("symlinks and submodules are preserved as immutable entries in reads, patches and archives", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "src", "value.txt"), "original\n");
  await symlink("value.txt", join(source, "src", "link"));
  const git = gitIn(source);
  git("init", "--quiet", "--template=");
  git("add", "--", "src");
  git("commit", "--quiet", "-m", "base");
  const pinned = git("rev-parse", "HEAD");
  // An uninitialized submodule, as left by a clone without --recurse-submodules.
  await mkdir(join(source, "vendor", "module"), { recursive: true });
  git("update-index", "--add", "--cacheinfo", `160000,${pinned},vendor/module`);
  git("commit", "--quiet", "-m", "pinned submodule");
  const workspace = await openRepository(await resolveRepository(source), join(root, "workspace"),
    { allowedPaths: ["src", "vendor"], protectedPaths: [] });
  assert.deepEqual(await workspace.list(), ["src/link", "src/value.txt", "vendor/module"]);
  assert.equal(await workspace.read("src/link"), "value.txt");
  assert.match(await workspace.read("vendor/module"), new RegExp(pinned));
  await assert.rejects(workspace.write("src/link", "changed"), /immutable/);
  await assert.rejects(workspace.remove("vendor/module"), /immutable/);
  await assert.rejects(workspace.write("src/link/child", "changed"));
  await workspace.write("src/value.txt", "edited\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["src/value.txt"]);
  const patchFile = join(root, "candidate.patch");
  await writeFile(patchFile, patch.text);
  git("apply", "--check", "--", patchFile);
  const tarFile = join(root, "workspace.tar");
  await writeFile(tarFile, await archiveBytes(await workspace.archive()));
  const listing = execFileSync("tar", ["-tvf", tarFile], { encoding: "utf8" });
  assert.match(listing, /src\/link -> value\.txt/);
  assert.match(listing, /src\/value\.txt/);
  assert.equal(git("status", "--porcelain"), "");
});

test("large frozen artifacts use streaming hashes with no default size ceiling", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-patch-digest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "candidate.patch");
  const body = Buffer.alloc(5 * 1024 * 1024, "a");
  await writeFile(path, body);
  assert.equal(await sha256File(path), sha256(body));
  assert.equal(await sha256File(path, 10 * 1024 * 1024 * 1024), sha256(body));
  await assert.rejects(sha256File(path, 4 * 1024 * 1024), /storage budget/);
});

test("one access policy for both workspaces: allowed containment, protected reads, protected writes in both directions, case-folded", () => {
  const policy = accessPolicy({ allowedPaths: ["src", "docs/guide.md"], protectedPaths: ["src/Secrets", "tests"] });
  assert.equal(policy.isAllowed("src/a.ts"), true);
  assert.equal(policy.isAllowed("src"), true);
  assert.equal(policy.isAllowed("srcx/a.ts"), false, "a sibling with a common prefix is not inside");
  assert.equal(policy.isAllowed("docs/guide.md"), true);
  assert.equal(policy.isAllowed("docs/other.md"), false);
  assert.equal(policy.isProtected("src/secrets/key.txt"), true, "inside a protected path, compared case-insensitively");
  assert.equal(policy.isProtected("SRC/ＳＥＣＲＥＴＳ/key.txt"), true, "compatibility forms fold too");
  assert.equal(policy.isProtected("src"), false, "reads and listings of a parent stay possible");
  assert.equal(policy.touchesProtected("src"), true, "but a write to a path containing a protected path is refused");
  assert.equal(policy.touchesProtected("src/secrets/key.txt"), true);
  assert.equal(policy.touchesProtected("src/other.ts"), false);
  assert.equal(policy.isProtected("src/other.ts"), false);
  assert.equal(policy.isProtected("Tests"), true);
  const whole = accessPolicy({ allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [] });
  assert.equal(whole.isAllowed("any/path/at/all.txt"), true);
  assert.equal(whole.isProtected("any/path/at/all.txt"), false);
  assert.equal(whole.touchesProtected("any/path/at/all.txt"), false);
});
