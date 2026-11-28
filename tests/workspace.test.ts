import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRepository, resolveRepository } from "../src/pi/workspace.ts";

test("existing workspace freezes distinct revisions without modifying the source checkout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-workspace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await mkdir(join(source, "tests"));
  await writeFile(join(source, "src", "value.txt"), "original\n");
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
