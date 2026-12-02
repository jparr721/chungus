import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accessPolicy, openRepository, resolveRepository, WHOLE_REPOSITORY } from "../src/pi/workspace.ts";
import { sha256 } from "../src/storage/runs.ts";
import { gitDirectory, gitIn, isolateHome, project, writeFiles } from "./workspace-fixture.ts";

isolateHome();

const binary = Buffer.from([0x00, 0xff, 0x01, 0x7f]);
const files = {
  ".gitignore": "*.log\n",
  "src/value.txt": "original\n",
  "src/deleted.txt": "delete me\n",
  "src/switch.txt": "a file\n",
  "src/tool.bin": { content: binary, mode: 0o755 },
  "tests/fixture.txt": "expected\n",
};
const policy = { allowedPaths: ["src"], protectedPaths: ["tests"] };
const visible = (paths: readonly string[]) => paths.filter(path => path !== ".git" && !path.startsWith(".git/"));

test("Chungus edits the project folder itself and records versions in a hidden Git directory in the run store", async t => {
  const { root, source, store, git } = await project(t, files);
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store, policy);
  assert.equal(workspace.directory, await realpath(source));
  assert.equal(workspace.base, git("rev-parse", "HEAD").trim());
  const { version, ...empty } = await workspace.patch();
  assert.deepEqual(empty, { text: "", digest: sha256(""), files: [] });
  assert.deepEqual(version, { tree: execFileSync("git", ["--git-dir", store, "write-tree"], { encoding: "utf8" }).trim(), bases: 0 },
    "the starting version is the folder as found, recorded in the run store");
  await assert.rejects(workspace.write("tests/fixture.txt", "modified\n"), /protected/);
  await assert.rejects(workspace.write("other.txt", "outside the allowed paths\n"), /write policy/);
  await assert.rejects(workspace.read("src/tool.bin"), /not UTF-8/);
  await workspace.write("src/value.txt", "first\n");
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "first\n", "the edit lands in the folder");
  const first = await workspace.patch();
  await workspace.write("src/value.txt", "second\n");
  const second = await workspace.patch();
  assert.notEqual(first.digest, second.digest);
  assert.match(first.text, /-original\n\+first\n/);
  assert.match(second.text, /-original\n\+second\n/);
  assert.deepEqual(second.files, ["src/value.txt"]);
  assert.equal(second.digest, sha256(second.text));
  assert.equal(execFileSync("git", ["--git-dir", store, "rev-parse", "--is-bare-repository"], { encoding: "utf8" }).trim(), "true",
    "the version record is a Git directory in the run store");
  assert.deepEqual(await gitDirectory(source), before, "the user's .git is untouched");
  assert.equal(git("status", "--porcelain").trim(), "M src/value.txt");
  const patchFile = join(root, "candidate.patch");
  await writeFile(patchFile, second.text);
  git("apply", "--reverse", "--check", "--", patchFile);
});

test("Chungus starts from the folder exactly as it is, whatever the user's index says", async t => {
  const { source, store, git } = await project(t, { ...files, "src/hidden.txt": "committed\n", "src/assumed.txt": "committed\n" });
  await writeFile(join(source, "src", "value.txt"), "staged\n");
  git("add", "--", "src/value.txt");
  await writeFile(join(source, "src", "switch.txt"), "unstaged\n");
  await rm(join(source, "src", "deleted.txt"));
  await writeFile(join(source, "src", "untracked.txt"), "untracked\n");
  await writeFile(join(source, "debug.log"), "ignored\n");
  git("update-index", "--skip-worktree", "--", "src/hidden.txt");
  await writeFile(join(source, "src", "hidden.txt"), "hidden edit\n");
  git("update-index", "--assume-unchanged", "--", "src/assumed.txt");
  await writeFile(join(source, "src", "assumed.txt"), "assumed edit\n");
  const before = await gitDirectory(source);

  const workspace = await openRepository(await resolveRepository(source), store, policy);
  assert.deepEqual((await workspace.patch()).files, [], "the starting version is the folder, not HEAD");
  assert.equal(await workspace.read("src/value.txt"), "staged\n");
  assert.equal(await workspace.read("src/switch.txt"), "unstaged\n");
  assert.equal(await workspace.read("src/hidden.txt"), "hidden edit\n");
  assert.equal(await workspace.read("src/assumed.txt"), "assumed edit\n");
  assert.equal(await workspace.read("src/untracked.txt"), "untracked\n");
  await assert.rejects(workspace.read("src/deleted.txt"), { message: "Repository file does not exist", code: "ENOENT" });
  await assert.rejects(workspace.read("src"), (error: NodeJS.ErrnoException) => /does not exist/.test(error.message) && error.code === undefined,
    "a directory is there, so it is not ENOENT");
  const expected = [".gitignore", "src/assumed.txt", "src/hidden.txt", "src/switch.txt", "src/tool.bin", "src/untracked.txt",
    "src/value.txt"];
  assert.deepEqual(visible(await workspace.list()), expected, "protected paths stay out of listings");

  await workspace.write("src/hidden.txt", "chungus\n");
  await workspace.write("src/untracked.txt", "edited\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["src/hidden.txt", "src/untracked.txt"]);
  assert.match(patch.text, /-hidden edit\n\+chungus\n/);
  assert.match(patch.text, /-untracked\n\+edited\n/);
  assert.deepEqual(await gitDirectory(source), before, "index flags and the index itself are untouched");
});

test("rollback restores the folder's files to the recorded version, including deleted and added files", async t => {
  const { source, store } = await project(t, files);
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store, policy);
  await workspace.write("src/value.txt", "valid\n");
  await workspace.remove("src/deleted.txt");
  await workspace.write("src/added/deep.txt", "new\n");
  await workspace.remove("src/switch.txt");
  await workspace.write("src/switch.txt/nested", "directory\n");
  const valid = await workspace.patch();

  await workspace.write("src/value.txt", "regressed\n");
  await workspace.write("src/deleted.txt", "unexpected\n");
  await workspace.remove("src/added/deep.txt");
  await workspace.remove("src/switch.txt/nested");
  await workspace.write("src/switch.txt", "file again\n");
  await workspace.remove("src/tool.bin");
  await workspace.write("src/later/added.txt", "added after the checkpoint\n");
  await workspace.write("src/scratch.log", "ignored, but written by the role\n");
  assert.notEqual((await workspace.patch()).digest, valid.digest);

  await workspace.restoreCheckpoint(valid.version);
  assert.deepEqual(await workspace.patch(), valid);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "valid\n");
  assert.equal(await readFile(join(source, "src", "added", "deep.txt"), "utf8"), "new\n");
  assert.equal(await readFile(join(source, "src", "switch.txt", "nested"), "utf8"), "directory\n");
  assert.deepEqual(await readFile(join(source, "src", "tool.bin")), binary);
  assert.ok((await stat(join(source, "src", "tool.bin"))).mode & 0o100);
  await assert.rejects(readFile(join(source, "src", "deleted.txt")), { code: "ENOENT" });
  await assert.rejects(lstat(join(source, "src", "later")), { code: "ENOENT" }, "a file added after the checkpoint goes, with its directory");
  await assert.rejects(readFile(join(source, "src", "scratch.log")), { code: "ENOENT" }, "an ignored file the role created goes too");
  assert.equal(await readFile(join(source, "tests", "fixture.txt"), "utf8"), "expected\n");

  await workspace.write("src/value.txt", "later checkpoint\n");
  const later = await workspace.patch();
  await workspace.write("src/value.txt", "another regression\n");
  await workspace.restoreCheckpoint(later.version);
  assert.deepEqual(await workspace.patch(), later);
  assert.deepEqual(await gitDirectory(source), before, "the user's .git is untouched by rollback");
});

test("versions hold the folder's exact bytes, whatever the repository's attributes, filters or local config say", async t => {
  const { source, store, git } = await project(t, { ".gitattributes": "* text=auto eol=crlf\n*.txt filter=shout ident\n" });
  await writeFile(join(source, "crlf.txt"), "one\r\ntwo $Id$\r\n");
  git("config", "filter.shout.clean", "tr a-z A-Z");
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store);
  const start = await workspace.patch();
  await workspace.write("crlf.txt", "one\r\nchanged\r\n");
  const patch = await workspace.patch();
  assert.match(patch.text, /-two \$Id\$\r\n\+changed\r\n/);
  await workspace.restoreCheckpoint(start.version);
  assert.equal(await readFile(join(source, "crlf.txt"), "utf8"), "one\r\ntwo $Id$\r\n");
  assert.deepEqual(await gitDirectory(source), before);
});

test("an empty path lists the whole checkout and a folder may end in a slash, as with Pi's ls; \"/\" stays refused", async t => {
  const { source, store } = await project(t, { "top.txt": "top\n", "src/value.txt": "value\n", "src/deep/other.txt": "other\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [] });
  assert.deepEqual(visible(await workspace.list("")), visible(await workspace.list()));
  assert.deepEqual(await workspace.list("src/"), ["src/deep/other.txt", "src/value.txt"]);
  assert.deepEqual(await workspace.list("src/deep/"), ["src/deep/other.txt"]);
  await assert.rejects(workspace.list("/"), /traversal/);
});

test("paths that traverse, leave the folder through a symlink, or collide by case or Unicode are refused", async t => {
  const { root, source, store } = await project(t, { "src/value.txt": "original\n" });
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "secret\n");
  await symlink(outside, join(source, "src", "escape"));
  await symlink(join(outside, "secret.txt"), join(source, "src", "secret-link"));
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [] });
  for (const path of ["../outside/secret.txt", "/etc/hosts", "src/../../outside/secret.txt", "src/./value.txt", "src//value.txt", "src\\value.txt"]) {
    await assert.rejects(workspace.read(path), /traversal/, path);
    await assert.rejects(workspace.write(path, "planted\n"), /traversal/, path);
    await assert.rejects(workspace.list(path), /traversal/, path);
  }
  await assert.rejects(workspace.read("src/escape/secret.txt"), /does not exist/);
  await assert.rejects(workspace.write("src/escape/planted.txt", "planted\n"), /not a real directory/);
  await assert.rejects(workspace.write("src/escape", "planted\n"), /immutable/);
  await assert.rejects(workspace.write("src/secret-link", "planted\n"), /immutable/);
  await assert.rejects(workspace.remove("src/secret-link"), /immutable/);
  assert.equal(await workspace.read("src/secret-link"), join(outside, "secret.txt"), "a link reads as its target, never through it");
  await assert.rejects(workspace.write("SRC/new.txt", "x\n"), /collide/);
  await assert.rejects(workspace.write("src/VALUE.txt", "x\n"), /collide/);
  await assert.rejects(workspace.write("src/ｖａｌｕｅ.txt", "x\n"), /collide/);
  await assert.rejects(workspace.write(".git/config", "x\n"), /Git metadata/);
  await assert.rejects(workspace.remove(".git/HEAD"), /Git metadata/);
  await assert.rejects(workspace.write("src/sub/.GIT/hooks/post-checkout", "x\n"), /Git metadata/);
  assert.deepEqual(await readdir(outside), ["secret.txt"]);
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "secret\n");
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "original\n");
});

test("symlinks, submodules and nested repositories stay immutable entries in reads and patches", async t => {
  const { root, source, store, git } = await project(t, { "src/value.txt": "original\n" });
  await symlink("value.txt", join(source, "src", "link"));
  git("add", "--", "src/link");
  git("commit", "--quiet", "-m", "link");
  const pinned = git("rev-parse", "HEAD").trim();
  // An uninitialized submodule, as left by a clone without --recurse-submodules.
  await mkdir(join(source, "vendor", "module"), { recursive: true });
  git("update-index", "--add", "--cacheinfo", `160000,${pinned},vendor/module`);
  git("commit", "--quiet", "-m", "pinned submodule");
  // A nested repository with its own commit, unknown to the user's repository.
  const nested = join(source, "nested");
  await mkdir(nested);
  await writeFile(join(nested, "inner.txt"), "inner\n");
  const nestedGit = gitIn(nested);
  nestedGit("init", "--quiet");
  nestedGit("add", "--all");
  nestedGit("commit", "--quiet", "-m", "nested");
  const nestedHead = nestedGit("rev-parse", "HEAD").trim();
  const before = await gitDirectory(source);

  const workspace = await openRepository(await resolveRepository(source), store,
    { allowedPaths: ["src", "vendor", "nested"], protectedPaths: [] });
  assert.deepEqual(visible(await workspace.list()), ["nested", "src/link", "src/value.txt", "vendor/module"]);
  assert.equal(await workspace.read("src/link"), "value.txt");
  assert.match(await workspace.read("vendor/module"), new RegExp(pinned));
  assert.match(await workspace.read("nested"), new RegExp(nestedHead));
  await assert.rejects(workspace.write("src/link", "changed"), /immutable/);
  await assert.rejects(workspace.remove("vendor/module"), /immutable/);
  await assert.rejects(workspace.write("vendor/module/child", "changed"), /immutable/);
  await assert.rejects(workspace.write("nested/inner.txt", "changed"), /immutable/);
  await assert.rejects(workspace.write("src/link/child", "changed"));
  await workspace.write("src/value.txt", "edited\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["src/value.txt"]);
  const patchFile = join(root, "candidate.patch");
  await writeFile(patchFile, patch.text);
  git("apply", "--reverse", "--check", "--", patchFile);
  assert.deepEqual(await gitDirectory(source), before);
});

test("a dirty folder is never refused, and large blobs stream through versions and patches", async t => {
  const blobs = Object.fromEntries(["a", "b", "c"].map(name => [name + ".bin", Buffer.alloc(3 * 1024 * 1024, name.charCodeAt(0))]));
  const { source, store, git } = await project(t, { ...blobs, "value.txt": "original\n" });
  await writeFile(join(source, "value.txt"), "dirty\n");
  await writeFile(join(source, "d.bin"), Buffer.alloc(3 * 1024 * 1024, "d".charCodeAt(0)));
  const resolved = await resolveRepository(source);
  assert.deepEqual(resolved, { root: await realpath(source), base: git("rev-parse", "HEAD").trim() });
  const workspace = await openRepository(resolved, store, { allowedPaths: ["value.txt"], protectedPaths: [] });
  await workspace.write("value.txt", "changed\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["value.txt"]);
  assert.match(patch.text, /-dirty\n\+changed\n/);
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
  git("init", "--quiet");
  git("add", "--", "src");
  git("commit", "--quiet", "-m", "large");
  const workspace = await openRepository(await resolveRepository(source), join(root, "workspace"), { allowedPaths: ["src"], protectedPaths: [] });
  assert.equal((await workspace.list("src/many")).length, 4100);
  assert.equal((await workspace.read("src/large.txt")).length, 17 * 1024 * 1024);
  await workspace.write("src/generated.txt", "b".repeat(5 * 1024 * 1024));
  assert.deepEqual((await workspace.patch()).files, ["src/generated.txt"]);
  assert.equal(git("status", "--porcelain").trim(), "?? src/generated.txt");
});

test("without a settings policy Chungus may write anywhere in the repository except .git", async t => {
  const { source, store } = await project(t, { "src/value.txt": "original\n" });
  const workspace = await openRepository(await resolveRepository(source), store);
  await workspace.write("NEW.md", "new\n");
  await workspace.write("deep/er/file.txt", "deeper\n");
  await workspace.write("src/value.txt", "edited\n");
  assert.deepEqual((await workspace.patch()).files, ["NEW.md", "deep/er/file.txt", "src/value.txt"]);
  await assert.rejects(workspace.write(".git/config", "x\n"), /Git metadata/);
});

test("a nested repository without a commit, or an unreadable file, does not stop Chungus", async t => {
  const { source, store } = await project(t, { "src/value.txt": "original\n" });
  const scratch = join(source, "scratch-repo");
  await mkdir(scratch);
  await writeFile(join(scratch, "draft.txt"), "draft\n");
  gitIn(scratch)("init", "--quiet");
  const locked = join(source, "src", "locked.txt");
  await writeFile(locked, "locked\n");
  await chmod(locked, 0);
  const workspace = await openRepository(await resolveRepository(source), store);
  const listed = visible(await workspace.list());
  assert.ok(listed.includes("src/value.txt"));
  assert.ok(!listed.some(path => path.startsWith("scratch-repo")));
  if (process.getuid?.() !== 0) assert.ok(!listed.includes("src/locked.txt"));
  await assert.rejects(workspace.write("scratch-repo/draft.txt", "x\n"), /immutable/);
  await workspace.write("src/value.txt", "edited\n");
  assert.deepEqual((await workspace.patch()).files, ["src/value.txt"]);
});

test("the run store must be outside the project folder", async t => {
  const { source, git } = await project(t, { "value.txt": "original\n" });
  await assert.rejects(openRepository(await resolveRepository(source), join(source, "run", "workspace")), /outside the source checkout/);
  assert.equal(git("status", "--porcelain"), "");
});

test("a version holds only the paths Chungus wrote or removed, but a file it changed keeps whatever is written to it later", async t => {
  const { source, store } = await project(t, { "src/value.txt": "original\n", "src/other.txt": "other\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  // A check writes files in the folder: a report inside the allowed paths, one outside them, and an edit to a project file.
  await writeFiles(source, { "src/report.txt": "first run\n", "reports/run.txt": "first run\n", "src/other.txt": "edited by a check\n" });
  const start = await workspace.patch();
  assert.deepEqual(start.files, [], "nothing a check writes is a version");
  assert.equal(start.text, "");
  assert.equal(await workspace.read("src/other.txt"), "edited by a check\n", "reads and listings still show the folder");
  assert.ok((await workspace.list()).includes("reports/run.txt"));

  await workspace.write("src/value.txt", "role edit\n");
  // A check that rewrites a file a role changed, as a formatter does, changes that file's next version.
  await writeFile(join(source, "src", "value.txt"), "formatted\n");
  const formatted = await workspace.patch();
  assert.deepEqual(formatted.files, ["src/value.txt"]);
  assert.match(formatted.text, /-original\n\+formatted\n/);

  await workspace.write("src/value.txt", "regressed\n");
  await workspace.write("src/added.txt", "added\n");
  await writeFiles(source, { "src/report.txt": "second run\n", "src/report-2.txt": "second run\n", "reports/run-2.txt": "second run\n" });
  assert.deepEqual((await workspace.patch()).files, ["src/added.txt", "src/value.txt"]);
  await workspace.restoreCheckpoint(formatted.version);
  assert.deepEqual(await workspace.patch(), formatted);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "formatted\n");
  await assert.rejects(readFile(join(source, "src", "added.txt")), { code: "ENOENT" });
  for (const [path, contents] of [["src/report.txt", "second run\n"], ["src/report-2.txt", "second run\n"], ["reports/run.txt", "first run\n"],
    ["reports/run-2.txt", "second run\n"], ["src/other.txt", "edited by a check\n"]]) {
    assert.equal(await readFile(join(source, path!), "utf8"), contents, `rollback leaves ${path} as the check wrote it`);
  }
});

test("a file a check wrote is the base a role's first edit rolls back to, and the patch measures it from the folder as found", async t => {
  const { source, store } = await project(t, { "src/value.txt": "original\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  await workspace.write("src/value.txt", "valid\n");
  const valid = await workspace.patch();
  await writeFiles(source, { "src/snapshot.txt": "recorded by a check\nsecond line\n" });
  assert.equal((await workspace.patch()).digest, valid.digest, "the check's file is not part of a version");

  await workspace.write("src/snapshot.txt", "recorded by a check\nedited by the role\n");
  const edited = await workspace.patch();
  assert.deepEqual(edited.files, ["src/snapshot.txt", "src/value.txt"]);
  assert.match(edited.text, /^new file mode 100644\n[^\n]*\n--- \/dev\/null\n\+\+\+ b\/src\/snapshot\.txt\n@@ -0,0 \+1,2 @@\n\+recorded by a check\n\+edited by the role\n/m,
    "the folder as found had no such file");
  await workspace.restoreCheckpoint(valid.version);
  const restored = await workspace.patch();
  assert.deepEqual([restored.text, restored.digest], [valid.text, valid.digest], "a version from before the first edit keeps its digest");
  assert.equal(await readFile(join(source, "src", "snapshot.txt"), "utf8"), "recorded by a check\nsecond line\n");

  await workspace.remove("src/snapshot.txt");
  assert.equal((await workspace.patch()).digest, valid.digest, "the folder as found had no such file, so removing it is not in the patch");
  await workspace.restoreCheckpoint(valid.version);
  assert.equal(await readFile(join(source, "src", "snapshot.txt"), "utf8"), "recorded by a check\nsecond line\n", "never deleted");
  assert.equal((await workspace.patch()).digest, valid.digest);
});

test("after a check changed or deleted a file, a role's patch is measured from the folder as found, and rollback keeps the check's result", async t => {
  const { root, source, store } = await project(t, { "src/value.txt": "original\n", "src/config.txt": "setting=1\nother=1\n", "src/gone.txt": "start\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  await workspace.write("src/value.txt", "valid\n");
  const valid = await workspace.patch();
  // A check rewrites one file of the starting version and deletes another.
  await writeFile(join(source, "src", "config.txt"), "setting=2\nother=1\n");
  await rm(join(source, "src", "gone.txt"));
  assert.equal((await workspace.patch()).digest, valid.digest, "a check's changes are not a version");

  await workspace.write("src/config.txt", "setting=2\nother=2\n");
  await workspace.write("src/gone.txt", "recreated by the role\n");
  const edited = await workspace.patch();
  assert.deepEqual(edited.files, ["src/config.txt", "src/gone.txt", "src/value.txt"]);
  assert.match(edited.text, /^-setting=1\n-other=1\n\+setting=2\n\+other=2\n/m, "the check's earlier change and the role's, from the file as found");
  assert.match(edited.text, /^-start\n\+recreated by the role\n/m, "from the file as found, before the check deleted it");
  // The patch applies cleanly to a fresh clone of the original commit and gives the folder's files.
  const clone = join(root, "clone");
  gitIn(root)("clone", "--quiet", source, clone);
  await writeFile(join(root, "edited.patch"), edited.text);
  gitIn(clone)("apply", "--", join(root, "edited.patch"));
  for (const file of edited.files) assert.equal(await readFile(join(clone, file), "utf8"), await readFile(join(source, file), "utf8"), file);

  await workspace.restoreCheckpoint(valid.version);
  const restored = await workspace.patch();
  assert.deepEqual([restored.text, restored.digest], [valid.text, valid.digest], "a version from before the first edits keeps its patch and digest");
  assert.equal(await readFile(join(source, "src", "config.txt"), "utf8"), "setting=2\nother=1\n", "the check's change stays");
  await assert.rejects(readFile(join(source, "src", "gone.txt")), { code: "ENOENT" }, "the role's file goes, and the content as found is not resurrected");
});

test("starting from uncommitted work, the patch applies to the folder as found, even when a check changed the file before the role", async t => {
  const { root, source, store } = await project(t, { "src/value.txt": "committed\n" });
  await writeFile(join(source, "src", "value.txt"), "uncommitted\nsecond\n");
  const found = join(root, "as-found");
  await cp(source, found, { recursive: true });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  const start = await workspace.patch();
  await writeFile(join(source, "src", "value.txt"), "uncommitted\nsecond\nfrom a check\n");
  await workspace.write("src/value.txt", "role\nsecond\nfrom a check\n");
  const patch = await workspace.patch();
  await writeFile(join(root, "role.patch"), patch.text);
  gitIn(found)("apply", "--", join(root, "role.patch"));
  assert.equal(await readFile(join(found, "src", "value.txt"), "utf8"), "role\nsecond\nfrom a check\n");

  await workspace.restoreCheckpoint(start.version);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "uncommitted\nsecond\nfrom a check\n", "rollback keeps the check's change");
  const restored = await workspace.patch();
  assert.deepEqual([restored.text, restored.digest, restored.files], [start.text, start.digest, []]);
});

test("a role's edit where a check put a file in place of a directory, or the reverse, fails with a plain error", async t => {
  const { source, store } = await project(t, { "src/dir/inner.txt": "inner\n", "src/file": "file\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  await rm(join(source, "src", "dir"), { recursive: true });
  await writeFile(join(source, "src", "dir"), "a check's file\n");
  await assert.rejects(workspace.write("src/dir", "role\n"),
    /^Error: Cannot record src\/dir: it clashes with src\/dir\/inner\.txt, which no role changed \(a file and a directory with the same name\)$/);
  assert.equal(await readFile(join(source, "src", "dir"), "utf8"), "a check's file\n", "the failed edit leaves the folder as it was");
  await rm(join(source, "src", "file"));
  await writeFiles(source, { "src/file/nested.txt": "a check's directory\n" });
  await assert.rejects(workspace.write("src/file/nested.txt", "role\n"),
    /^Error: Cannot record src\/file\/nested\.txt: it clashes with src\/file, which no role changed \(a file and a directory with the same name\)$/);
  assert.deepEqual((await workspace.patch()).files, []);
});

test("a role's new file inside a directory a check put where a starting file was is refused, and the workspace goes on", async t => {
  const { source, store } = await project(t, { "src/file": "file\n", "src/gone": "gone\n", "src/value.txt": "original\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  await rm(join(source, "src", "file"));
  await writeFiles(source, { "src/file/x.txt": "a check's file\n" });
  await assert.rejects(workspace.write("src/file/new.txt", "role\n"),
    /^Error: Cannot record src\/file\/new\.txt: it clashes with src\/file, which no role changed \(a file and a directory with the same name\)$/);
  await assert.rejects(readFile(join(source, "src", "file", "new.txt")), { code: "ENOENT" }, "the refused write leaves the folder as it was");
  await rm(join(source, "src", "gone"));
  await assert.rejects(workspace.write("src/gone/new.txt", "role\n"), /^Error: Cannot record src\/gone\/new\.txt: it clashes with src\/gone,/);
  await assert.rejects(lstat(join(source, "src", "gone")), { code: "ENOENT" }, "not even a directory is left behind");
  assert.deepEqual((await workspace.patch()).files, []);
  await workspace.write("src/value.txt", "edited\n");
  assert.deepEqual((await workspace.patch()).files, ["src/value.txt"]);
});

test("a write that fails after its base was recorded changes no patch, and rollback keeps the check's content", {
  skip: process.getuid?.() === 0 ? "root can write a read-only file" : false,
}, async t => {
  const { source, store } = await project(t, { "src/value.txt": "original\n" });
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  const start = await workspace.patch();
  await writeFile(join(source, "src", "value.txt"), "from a check\n");
  await chmod(join(source, "src", "value.txt"), 0o444);
  await assert.rejects(workspace.write("src/value.txt", "role\n"), { code: "EACCES" });
  const failed = await workspace.patch();
  assert.deepEqual([failed.text, failed.digest, failed.files], [start.text, start.digest, []]);

  await chmod(join(source, "src", "value.txt"), 0o644);
  await workspace.write("src/value.txt", "role\n");
  assert.match((await workspace.patch()).text, /^-original\n\+role\n/m);
  await workspace.restoreCheckpoint(start.version);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "from a check\n", "rollback keeps the check's content");
  assert.equal((await workspace.patch()).digest, start.digest);
});

test("rollback to a checkpoint taken at the start returns the folder to how Chungus found it, uncommitted work included", async t => {
  const { source, store, git } = await project(t, { "src/value.txt": "committed\n", "src/gone.txt": "committed\n" });
  await writeFile(join(source, "src", "value.txt"), "uncommitted\n");
  await writeFile(join(source, "src", "draft.txt"), "untracked draft\n");
  await rm(join(source, "src", "gone.txt"));
  const found = git("status", "--porcelain", "--untracked-files=all");
  const workspace = await openRepository(await resolveRepository(source), store, { allowedPaths: ["src"], protectedPaths: [] });
  const start = await workspace.patch();

  await workspace.write("src/value.txt", "role edit\n");
  await workspace.write("src/draft.txt", "role draft\n");
  await workspace.write("src/gone.txt", "recreated\n");
  await workspace.write("src/new/file.txt", "new\n");
  await writeFiles(source, { "reports/run.txt": "report\n" });
  await workspace.restoreCheckpoint(start.version);
  assert.deepEqual(await workspace.patch(), start);
  assert.deepEqual(start.files, []);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "uncommitted\n");
  assert.equal(await readFile(join(source, "src", "draft.txt"), "utf8"), "untracked draft\n");
  await assert.rejects(readFile(join(source, "src", "gone.txt")), { code: "ENOENT" });
  await assert.rejects(lstat(join(source, "src", "new")), { code: "ENOENT" });
  assert.equal(await readFile(join(source, "reports", "run.txt"), "utf8"), "report\n", "a check's file stays");
  assert.deepEqual(git("status", "--porcelain", "--untracked-files=all").split("\n").filter((line) => line !== "?? reports/run.txt"),
    found.split("\n"), "the folder is as Chungus found it, besides the check's file");
});

test("one access policy: allowed containment, protected reads, protected writes in both directions, case-folded", () => {
  const access = accessPolicy({ allowedPaths: ["src", "docs/guide.md"], protectedPaths: ["src/Secrets", "tests"] });
  const outside = /The repository path is outside the write policy/, protectedPath = /The repository path is protected/;
  assert.equal(access.writable("src/a.ts"), "src/a.ts");
  assert.equal(accessPolicy({ allowedPaths: ["src"], protectedPaths: [] }).writable("src"), "src", "an allowed path itself is inside");
  assert.throws(() => access.writable("srcx/a.ts"), outside, "a sibling with a common prefix is not inside");
  assert.equal(access.writable("docs/guide.md"), "docs/guide.md");
  assert.throws(() => access.writable("docs/other.md"), outside);
  assert.equal(access.isProtected("src/secrets/key.txt"), true, "inside a protected path, compared case-insensitively");
  assert.equal(access.isProtected("SRC/ＳＥＣＲＥＴＳ/key.txt"), true, "compatibility forms fold too");
  assert.equal(access.isProtected("src"), false, "reads and listings of a parent stay possible");
  assert.throws(() => access.writable("src"), protectedPath, "but a write to a path containing a protected path is refused");
  assert.throws(() => access.writable("src/secrets/key.txt"), protectedPath);
  assert.equal(access.writable("src/other.ts"), "src/other.ts");
  assert.equal(access.isProtected("src/other.ts"), false);
  assert.equal(access.isProtected("Tests"), true);
  assert.throws(() => access.writable("src/.GIT/x"), /Git metadata/, "Git metadata is never writable, whatever its case");
  const whole = accessPolicy({ allowedPaths: [WHOLE_REPOSITORY], protectedPaths: [] });
  assert.equal(whole.writable("any/path/at/all.txt"), "any/path/at/all.txt");
  assert.equal(whole.isProtected("any/path/at/all.txt"), false);
});
