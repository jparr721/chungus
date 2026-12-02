import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { openRepository, resolveRepository } from "../src/pi/workspace.ts";
import { archiveListing, gitDirectory, isolateHome, project, writeFiles } from "./workspace-fixture.ts";

// What Chungus may see follows Pi 1.7.0's own tools: read and ls show every file; find (fd --hidden) and grep
// (rg --hidden) skip what .gitignore files, the repository's info/exclude and the user's global ignore file
// exclude, and they do show .git, filtered by those same rules.
const home = isolateHome();
const visible = (paths: readonly string[]) => paths.filter(path => path !== ".git" && !path.startsWith(".git/"));

/** Run with this home's Git configuration and XDG_CONFIG_HOME, restoring the previous environment afterwards. */
async function withUserConfig(t: TestContext, files: Readonly<Record<string, string>>, xdg?: string) {
  await writeFiles(home, files);
  const previous = process.env.XDG_CONFIG_HOME;
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    for (const name of Object.keys(files)) await rm(join(home, name), { force: true });
  });
}

test("files Pi's find and grep skip are not listed or recorded, but stay readable as with Pi's read", async t => {
  await withUserConfig(t, { ".config/git/ignore": "*.global\n" });
  const { root, source, store, git } = await project(t, { ".gitignore": "build/\n*.tmp\n", "src/value.txt": "original\n" });
  await writeFiles(source, { "build/out.js": "built\n", "src/scratch.tmp": "scratch\n", "excluded.dat": "excluded\n",
    "notes.global": "global\n", "src/new.txt": "untracked\n" });
  await writeFile(join(source, ".git", "info", "exclude"), "excluded.dat\n", { flag: "a" });
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store);
  assert.deepEqual(visible(await workspace.list()), [".gitignore", "src/new.txt", "src/value.txt"]);
  assert.equal(await workspace.read("build/out.js"), "built\n");
  assert.equal(await workspace.read("excluded.dat"), "excluded\n");
  assert.equal(await workspace.read("notes.global"), "global\n");
  await workspace.write("build/next.js", "rebuilt\n");
  await workspace.write("notes.global", "edited\n");
  await workspace.write("src/value.txt", "edited\n");
  assert.equal(await readFile(join(source, "build", "next.js"), "utf8"), "rebuilt\n");
  assert.deepEqual((await workspace.patch()).files, ["src/value.txt"], "ignored files are never part of a version");
  assert.equal(await archiveListing(await workspace.archive(), root), [".gitignore", "src/new.txt", "src/value.txt"].join("\n"));
  assert.deepEqual(await gitDirectory(source), before);
  assert.match(git("status", "--porcelain", "--ignored"), /!! build\//);
});

test("the global ignore file is found where fd and ripgrep look for it", async t => {
  const { source, store } = await project(t, { "value.txt": "original\n" });
  await writeFiles(source, { "a.home": "a\n", "b.xdg": "b\n", "c.default": "c\n", "d.unused": "d\n" });
  const listed = async (name: string) => visible(await (await openRepository(await resolveRepository(source), join(store, name))).list());

  await withUserConfig(t, { ".config/git/ignore": "*.default\n" });
  assert.deepEqual(await listed("default"), ["a.home", "b.xdg", "d.unused", "value.txt"], "$HOME/.config/git/ignore by default");

  const xdg = join(home, "xdg");
  await withUserConfig(t, { "xdg/git/config": "[core]\n\texcludesFile = " + join(home, "ignore-xdg") + "\n", "ignore-xdg": "*.xdg\n",
    "xdg/git/ignore": "*.unused\n" }, xdg);
  assert.deepEqual(await listed("xdg"), ["a.home", "c.default", "d.unused", "value.txt"], "core.excludesFile from $XDG_CONFIG_HOME/git/config");

  await withUserConfig(t, { ".gitconfig": "[core]\n    excludesfile = \"~/ignore-home\"\n", "ignore-home": "*.home\n" }, xdg);
  assert.deepEqual(await listed("home"), ["b.xdg", "c.default", "d.unused", "value.txt"], "~/.gitconfig wins, with ~ expanded");
});

test(".git shows up and reads as Pi's tools show it, but is never written or recorded", async t => {
  const { root, source, store, git } = await project(t, { ".gitignore": "logs/\n", "src/value.txt": "original\n" });
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store);
  const metadata = (await workspace.list()).filter(path => !visible([path]).length);
  assert.ok(metadata.includes(".git/HEAD"));
  assert.ok(metadata.includes(".git/config"));
  assert.ok(metadata.includes(".git/index"));
  assert.ok(!metadata.some(path => path.startsWith(".git/logs/")), "the repository's ignore rules apply inside .git too, as for fd and rg");
  assert.deepEqual(await workspace.list(".git"), metadata);
  assert.match(await workspace.read(".git/HEAD"), /^ref: refs\/heads\//);
  assert.deepEqual(await workspace.readBlob(".git/HEAD"), await readFile(join(source, ".git", "HEAD")));
  await assert.rejects(workspace.read(".git/index"), /not UTF-8/);
  await assert.rejects(workspace.write(".git/HEAD", "ref: refs/heads/other\n"), /Git metadata/);
  await assert.rejects(workspace.remove(".git/config"), /Git metadata/);
  await workspace.write("src/value.txt", "edited\n");
  assert.deepEqual((await workspace.patch()).files, ["src/value.txt"]);
  assert.doesNotMatch(await archiveListing(await workspace.archive(), root), /\.git\//);
  assert.deepEqual(await gitDirectory(source), before);
  assert.equal(git("status", "--porcelain").trim(), "M src/value.txt");
});

test("a linked worktree's .git file is listed and readable, and its repository's exclude file applies", async t => {
  const { root, source, store, git } = await project(t, { "src/value.txt": "original\n" });
  const linked = join(root, "linked");
  git("worktree", "add", "--quiet", "-b", "linked", linked);
  await writeFile(join(source, ".git", "info", "exclude"), "*.excluded\n", { flag: "a" });
  await writeFiles(linked, { "draft.excluded": "excluded\n", "src/new.txt": "new\n" });
  await mkdir(join(root, "run"), { recursive: true });
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(linked), store);
  const listed = await workspace.list();
  assert.ok(listed.includes(".git"));
  assert.deepEqual(visible(listed), ["src/new.txt", "src/value.txt"]);
  assert.match(await workspace.read(".git"), /^gitdir: /);
  await workspace.write("src/value.txt", "edited in the linked worktree\n");
  assert.deepEqual((await workspace.patch()).files, ["src/value.txt"]);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "original\n");
  assert.deepEqual(await gitDirectory(source), before);
});

test("a file the repository tracks stays part of every version even when an ignore rule matches it", async t => {
  const { source, store, git } = await project(t, { ".gitignore": "*.log\nvendor/\n", "src/value.txt": "original\n" });
  await writeFiles(source, { "fixtures/kept.log": "tracked log\n", "vendor/patched.js": "tracked vendor file\n" });
  git("add", "--force", "--", "fixtures/kept.log", "vendor/patched.js");
  git("commit", "--quiet", "-m", "tracked despite the ignore rules");
  await writeFiles(source, { "untracked.log": "ignored\n", "vendor/untracked.js": "ignored\n" });
  const before = await gitDirectory(source);
  const workspace = await openRepository(await resolveRepository(source), store);
  assert.deepEqual(visible(await workspace.list()), [".gitignore", "fixtures/kept.log", "src/value.txt", "vendor/patched.js"]);
  await workspace.checkpoint();
  await workspace.write("fixtures/kept.log", "edited\n");
  await workspace.remove("vendor/patched.js");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["fixtures/kept.log", "vendor/patched.js"]);
  assert.match(patch.text, /-tracked log\n\+edited\n/);
  await workspace.restoreCheckpoint();
  assert.equal(await readFile(join(source, "vendor", "patched.js"), "utf8"), "tracked vendor file\n");
  assert.deepEqual((await workspace.patch()).files, []);
  assert.deepEqual(await gitDirectory(source), before);
});
