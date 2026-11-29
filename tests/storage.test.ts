import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertOutside } from "../src/storage/runs.ts";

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
