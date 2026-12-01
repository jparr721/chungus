import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { git } from "../src/pi/workspace.ts";
import { readBlobs, trackedFiles } from "../src/system-control/tree.ts";

test("tracked files describe committed blobs, without following links or reading working-tree edits", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-map-tree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init", "-q"]);
  const text = "export function example() {}\n";
  const files = { "docs/x file.md": "# Heading\n", "img.png": Buffer.from([1, 0, 255]),
    "package-lock.json": "{}\n", "src/a.ts": text, "tests/a.test.ts": text, "tests/fixtures/empty": "",
    "vendor/test_x.py": "example" };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await symlink("src/a.ts", join(root, "link.ts"));
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const commit = (await git(root, ["rev-parse", "HEAD"])).toString().trim();
  await writeFile(join(root, "src/a.ts"), "working tree edit");
  const entries = await trackedFiles(root, commit);
  assert.deepEqual(entries.map(({ path, bytes, binary, category }) => [path, bytes, binary, category]), [
    ["docs/x file.md", 10, false, "docs"], ["img.png", 3, true, "source"],
    ["package-lock.json", 3, false, "generated"], ["src/a.ts", text.length, false, "source"],
    ["tests/a.test.ts", text.length, false, "test"], ["tests/fixtures/empty", 0, false, "test"],
    ["vendor/test_x.py", 7, false, "generated"],
  ]);
  assert.equal(entries[3]!.blob, entries[4]!.blob);
  const blobs = await readBlobs(root, [entries[3]!.blob, entries[1]!.blob, entries[3]!.blob]);
  assert.deepEqual([...blobs.values()], [Buffer.from(text), files["img.png"]]);
  await assert.rejects(readBlobs(root, ["f".repeat(40)]), /Git blob/);
  await assert.rejects(trackedFiles(root, "HEAD"), /exact commit/);
});
