import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { openRepository, resolveRepository } from "../src/pi/workspace.ts";

function git(cwd: string, args: string[], input?: string | Buffer): Buffer {
  return execFileSync("git", args, {
    cwd, input, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

async function repository(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "chungus-workspace-test-"));
  t.after(async () => { await rm(temp, { recursive: true, force: true }); });
  const source = join(temp, "source");
  await mkdir(source);
  git(source, ["init", "--template="]);
  await mkdir(join(source, "src"));
  await writeFile(join(source, "src", "main.txt"), "base\n", { mode: 0o755 });
  await writeFile(join(source, "src", "private.txt"), "hidden\n");
  await writeFile(join(source, "src", "old.bin"), Buffer.from([0xaa, 0xff, 0x80, 0x20]));
  await writeFile(join(source, ".gitattributes"), "src/main.txt export-ignore diff=custom filter=custom\n");
  git(source, ["add", "--all"]);
  git(source, ["-c", "user.name=Test", "-c", "user.email=chungus@example.invalid", "commit", "-m", "base"]);
  return { temp, source };
}

test("repository workspace confines reads and edits, then freezes a patch that applies at base", async (t) => {
  const { temp, source } = await repository(t);
  const base = await resolveRepository(source);
  const workspace = await openRepository(base, join(temp, "work"), {
    allowedPaths: ["src"], protectedPaths: ["src/private.txt"],
  });
  assert.deepEqual(await workspace.list("src"), ["src/main.txt", "src/old.bin"]);
  assert.equal(await workspace.read("src/main.txt"), "base\n");
  await assert.rejects(workspace.read("src/private.txt"), /protected/i);
  await assert.rejects(workspace.read("src/old.bin"), /UTF-8/i);
  for (const path of ["src/private.txt", "src/Private.txt", "src/../README.md", "src/.GIT/config", ".gitattributes", "/tmp/file"]) {
    await assert.rejects(workspace.write(path, "no\n"));
  }

  await workspace.write("src/main.txt", "edited\n");
  await workspace.write("src/created.txt", "hello\n");
  await workspace.remove("src/old.bin");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["src/created.txt", "src/main.txt", "src/old.bin"]);
  assert.match(patch.text, /GIT binary patch/);
  assert.match(patch.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(await workspace.patch(), patch);
  assert.deepEqual((await readFile(join(source, "src", "old.bin"))), Buffer.from([0xaa, 0xff, 0x80, 0x20]));
  assert.equal((await readFile(join(source, "src", "main.txt"), "utf8")), "base\n");

  const verification = join(temp, "verification");
  await mkdir(verification);
  git(verification, ["clone", "--no-local", source, "."]);
  git(verification, ["apply", "--index", "--binary", "-"], patch.text);
  assert.equal(await readFile(join(verification, "src", "main.txt"), "utf8"), "edited\n");
  assert.equal((await stat(join(verification, "src", "main.txt"))).mode & 0o100, 0o100);
  assert.equal(await readFile(join(verification, "src", "created.txt"), "utf8"), "hello\n");
  await assert.rejects(readFile(join(verification, "src", "old.bin")), { code: "ENOENT" });
  git(verification, ["diff", "--cached", "--check"]);
  const tar = execFileSync("tar", ["-tf", "-"], { input: await workspace.archive() }).toString("utf8");
  assert.deepEqual(tar.trim().split("\n"), [".gitattributes", "src/created.txt", "src/main.txt", "src/private.txt"]);
});

test("snapshot avoids source Git filters and preserves long archive paths", async (t) => {
  const { temp, source } = await repository(t);
  git(source, ["config", "filter.custom.clean", "touch source-filter-ran"]);
  git(source, ["config", "filter.custom.required", "true"]);
  const base = await resolveRepository(source);
  const workspace = await openRepository(base, join(temp, "work"), { allowedPaths: ["src"], protectedPaths: [] });
  await assert.rejects(stat(join(source, "source-filter-ran")), { code: "ENOENT" });

  const name = "src/[example]-é" + "a".repeat(130);
  await workspace.write(name, "\ufeff☕\n");
  assert.equal(await workspace.read(name), "\ufeff☕\n");
  assert.deepEqual((await workspace.patch()).files, [name]);
  const extracted = join(temp, "extracted");
  await mkdir(extracted);
  execFileSync("tar", ["-xf", "-"], { cwd: extracted, input: await workspace.archive() });
  assert.equal(await readFile(join(extracted, name), "utf8"), "\ufeff☕\n");
});

test("repository resolution refuses dirty files, symlink entries, and artifacts inside the source", async (t) => {
  const { temp, source } = await repository(t);
  const base = await resolveRepository(source);
  const policy = { allowedPaths: ["src"], protectedPaths: [] };
  await assert.rejects(openRepository(base, join(source, "runs", "work"), policy), /outside/i);
  await symlink(source, join(temp, "linked"));
  await assert.rejects(openRepository(base, join(temp, "linked", "work"), policy), /outside/i);

  await writeFile(join(source, "stray"), "untracked");
  await assert.rejects(resolveRepository(source), /clean|untracked/i);
  await rm(join(source, "stray"));
  await writeFile(join(source, "src", "main.txt"), "dirty\n");
  await assert.rejects(resolveRepository(source), /clean|tracked/i);
  git(source, ["checkout", "--", "src/main.txt"]);
  await symlink("/tmp", join(source, "link"));
  git(source, ["add", "link"]);
  git(source, ["-c", "user.name=Test", "-c", "user.email=chungus@example.invalid", "commit", "-m", "link"]);
  await assert.rejects(resolveRepository(source), /symlink/i);
});
