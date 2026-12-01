import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../src/pi/workspace.ts";
import { withReferenceSnapshot } from "../src/system-control/reference.ts";

test("a reference fix creates an isolated patched commit and exposes only changed blobs", async t => {
  const repo = await mkdtemp(join(tmpdir(), "chungus-reference-test-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "a.ts"), "first\n");
  await writeFile(join(repo, "b.ts"), "keep\n");
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base"]);
  const base = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-first
+second
diff --git a/n.ts b/n.ts
new file mode 100644
--- /dev/null
+++ b/n.ts
@@ -0,0 +1 @@
+new
`;
  const run = () => withReferenceSnapshot(repo, base, patch, async snapshot => {
    assert.notEqual(snapshot.repo, repo);
    assert.equal((await git(snapshot.repo, ["show", snapshot.commit + ":b.ts"])).toString(), "keep\n");
    assert.deepEqual(snapshot.changes.map(change => [change.path, change.content?.toString()]), [
      ["a.ts", "second\n"], ["n.ts", "new\n"],
    ]);
    return { repo: snapshot.repo, commit: snapshot.commit };
  });
  const first = await run();
  assert.equal((await run()).commit, first.commit, "reference commit identity is deterministic");
  assert.equal(await readFile(join(repo, "a.ts"), "utf8"), "first\n");
  await assert.rejects(readFile(join(first.repo, "HEAD")), { code: "ENOENT" });
});
