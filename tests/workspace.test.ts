import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { openRepository, resolveRepository } from "../src/pi/workspace.ts";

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

test("clean source verification and patch freezing handle multiple bounded blob batches", async t => {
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
