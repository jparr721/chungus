import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { openHarborWorkspace, resolveHarborRepository } from "../src/pi/harbor-workspace.ts";
import { decisionOutcomes, diagnosticUsage, preserveRunEvidence, requireReviewedInstruction, scopeSha256 } from "../src/harbor-diagnostic.ts";
import { sha256 } from "../src/storage/runs.ts";

test("Harbor preserves large trees, ordinary file changes and immutable nonregular entries", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-native-harbor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  await writeFile(join(source, "src", "value.txt"), "original\n");
  await writeFile(join(source, "src", "large.txt"), Buffer.alloc(17 * 1024 * 1024, "a"));
  const many = join(source, "src", "many");
  await mkdir(many);
  for (let start = 0; start < 4100; start += 64)
    await Promise.all(Array.from({ length: Math.min(64, 4100 - start) }, (_, i) =>
      writeFile(join(many, String(start + i) + ".txt"), "fixture\n")));
  await symlink("value.txt", join(source, "src", "link"));
  git("init", "--quiet");
  git("add", "--", "src");
  git("commit", "--quiet", "-m", "base");
  const first = git("rev-parse", "HEAD");
  git("update-index", "--add", "--cacheinfo", `160000,${first},vendor/module`);
  git("commit", "--quiet", "-m", "pinned submodule");
  const base = git("rev-parse", "HEAD");
  const workspace = await openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "overlay"),
    { allowedPaths: ["src"], protectedPaths: [] });
  assert.equal((await workspace.read("src/large.txt")).length, 17 * 1024 * 1024);
  assert.equal((await workspace.list("src/many")).length, 4100);
  assert.equal(await workspace.read("src/link"), "value.txt");
  assert.match(await workspace.read("vendor/module"), new RegExp(first));
  await assert.rejects(workspace.write("src/link", "changed"), /immutable/);
  await assert.rejects(workspace.write("src/link/child", "changed"));
  await assert.rejects(workspace.write("../outside", "changed"));
  await workspace.write("src/value.txt", "edited\n");
  await workspace.write("src/added.txt", "new\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["src/added.txt", "src/value.txt"]);
  assert.match(patch.text, /\+edited/);
  assert.equal(await readFile(join(source, "src", "value.txt"), "utf8"), "original\n");
  assert.equal(git("rev-parse", "HEAD"), base);
  await workspace.checkpoint();
  await workspace.remove("src/value.txt");
  await workspace.restoreCheckpoint();
  assert.equal((await workspace.patch()).digest, patch.digest);
  assert.deepEqual((await resolveHarborRepository(source, base)).prepared, []);
  assert.deepEqual(workspace.prepared, { paths: [], startTree: git("rev-parse", base + "^{tree}"), entries: {} });
  await assert.rejects(resolveHarborRepository(source, first), /does not match/);
});

async function preparedFixture(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "chungus-prepared-harbor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), contents);
  }
  git("init", "--quiet");
  git("add", "--", ".");
  git("commit", "--quiet", "-m", "base");
  return { root, source, git, base: git("rev-parse", "HEAD") };
}

test("Harbor starts from the checkout as the image prepared it and patches relative to it", async t => {
  const { root, source, git, base } = await preparedFixture(t, { "a.txt": "one\n", "b.txt": "two\n" });
  await writeFile(join(source, "a.txt"), "prepared\n");
  const resolved = await resolveHarborRepository(source, base);
  assert.deepEqual(resolved, { root: await realpath(source), base, prepared: ["a.txt"] });
  const policy = { allowedPaths: ["*"], protectedPaths: [] };
  const other = await openHarborWorkspace(resolved, join(root, "other"), policy);
  assert.equal(await other.read("a.txt"), "prepared\n");
  const a = { mode: "100644", oid: git("hash-object", "--", "a.txt") };
  assert.deepEqual(other.prepared, { paths: ["a.txt"], startTree: other.prepared.startTree, entries: { "a.txt": a } });
  assert.equal(git("ls-tree", other.prepared.startTree), `100644 blob ${a.oid}\ta.txt\n100644 blob ${git("rev-parse", "HEAD:b.txt")}\tb.txt`);
  assert.deepEqual(await other.patch(), { text: "", digest: createHash("sha256").update("").digest("hex"), files: [] });
  await other.write("b.txt", "edited\n");
  const unrelated = await other.patch();
  assert.deepEqual(unrelated.files, ["b.txt"]);
  assert.doesNotMatch(unrelated.text, /a\.txt/);
  const workspace = await openHarborWorkspace(resolved, join(root, "overlay"), policy);
  await workspace.write("a.txt", "final\n");
  const patch = await workspace.patch();
  assert.match(patch.text, /^-prepared$/m);
  assert.match(patch.text, /^\+final$/m);
  assert.equal(git("diff", "--cached", "--name-only"), "", "the real index is never staged");
  for (const candidate of [unrelated, patch]) {
    await writeFile(join(root, "candidate.patch"), candidate.text);
    git("apply", "--check", "--", join(root, "candidate.patch"));
    git("apply", "--", join(root, "candidate.patch"));
  }
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), "final\n");
  assert.equal(await readFile(join(source, "b.txt"), "utf8"), "edited\n");
});

test("prepared deletions and executable bits carry into the start tree; other prepared kinds fail loudly", async t => {
  const quoted = '"quoted".txt';
  const { root, source, git, base } = await preparedFixture(t, { "gone.txt": "gone\n", "run.sh": "echo\n", "keep.txt": "keep\n", [quoted]: "one\n" });
  await rm(join(source, "gone.txt"));
  await chmod(join(source, "run.sh"), 0o755);
  await writeFile(join(source, quoted), "prepared\n");
  const resolved = await resolveHarborRepository(source, base);
  assert.deepEqual(resolved.prepared, [quoted, "gone.txt", "run.sh"]);
  const workspace = await openHarborWorkspace(resolved, join(root, "overlay"), { allowedPaths: ["*"], protectedPaths: [] });
  assert.deepEqual(workspace.prepared.entries, { [quoted]: { mode: "100644", oid: git("hash-object", "--", quoted) }, "gone.txt": null,
    "run.sh": { mode: "100755", oid: git("rev-parse", "HEAD:run.sh") } });
  assert.deepEqual(await workspace.list(), [quoted, "keep.txt", "run.sh"]);
  assert.equal(await workspace.read(quoted), "prepared\n");
  await assert.rejects(workspace.read("gone.txt"), /does not exist/);
  await workspace.write("run.sh", "echo changed\n");
  const patch = await workspace.patch();
  assert.deepEqual(patch.files, ["run.sh"]);
  assert.match(patch.text, /^index [0-9a-f]{40}\.\.[0-9a-f]{40} 100755$/m);
  assert.doesNotMatch(patch.text, /mode/);
  await writeFile(join(root, "candidate.patch"), patch.text);
  git("apply", "--", join(root, "candidate.patch"));
  assert.equal(await readFile(join(source, "run.sh"), "utf8"), "echo changed\n");

  await rm(join(source, "keep.txt"));
  await symlink("run.sh", join(source, "keep.txt"));
  await assert.rejects(openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "link"),
    { allowedPaths: ["*"], protectedPaths: [] }), /Harbor prepared keep\.txt as something other than a regular file/);
  await rm(join(source, "keep.txt"));
  await mkdir(join(source, "keep.txt"));
  await writeFile(join(source, "keep.txt", "inside"), "x\n");
  await assert.rejects(openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "directory"),
    { allowedPaths: ["*"], protectedPaths: [] }), /Harbor prepared keep\.txt as something other than a regular file/);
});

test("Harbor refuses image changes that Git hides from its diff, naming the path", async t => {
  const { source, git, base } = await preparedFixture(t, { "hidden.txt": "one\n", "sparse.txt": "one\n" });
  await writeFile(join(source, "hidden.txt"), "changed\n");
  git("update-index", "--assume-unchanged", "--", "hidden.txt");
  assert.equal(git("diff", "--name-only", "HEAD", "--"), "", "Git's diff does not show the change");
  await assert.rejects(resolveHarborRepository(source, base), { message: "Harbor checkout marks hidden.txt assume-unchanged, which hides its changes from Git" });
  git("update-index", "--no-assume-unchanged", "--", "hidden.txt");
  git("checkout", "--", "hidden.txt");
  git("update-index", "--skip-worktree", "--", "sparse.txt");
  await assert.rejects(resolveHarborRepository(source, base), { message: "Harbor checkout marks sparse.txt skip-worktree, which hides its changes from Git" });
});

test("Harbor names a prepared parent that is not a directory and refuses a checkout changed after it was resolved", async t => {
  const { root, source, git, base } = await preparedFixture(t, { "dir/file.txt": "one\n", "other/file.txt": "one\n" });
  const policy = { allowedPaths: ["*"], protectedPaths: [] };
  const stale = await resolveHarborRepository(source, base);
  await writeFile(join(source, "dir", "file.txt"), "changed\n");
  await assert.rejects(openHarborWorkspace(stale, join(root, "stale"), policy),
    { message: "Harbor checkout's prepared paths differ from the resolved source" });
  git("checkout", "--", "dir/file.txt");
  await rm(join(source, "dir"), { recursive: true });
  await symlink("other", join(source, "dir"));
  await assert.rejects(openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "link"), policy),
    { message: "Harbor prepared dir, a parent of dir/file.txt, as something other than a directory" });
  await rm(join(source, "dir"));
  await writeFile(join(source, "dir"), "a file\n");
  await assert.rejects(openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "file"), policy),
    { message: "Harbor prepared dir, a parent of dir/file.txt, as something other than a directory" });
});

test("diagnostic usage reports cache-inclusive input and leaves unknown cost unknown", () => {
  const events = [
    { type: "run_start" }, { type: "inference_start", id: "a", role: "worker" },
    { type: "inference_end", id: "a", usage: { inputTokens: 12, cacheReadTokens: 30, cacheWriteTokens: 4,
      outputTokens: 9, reasoningTokens: 3, estimatedUsd: 0.01 } },
    { type: "run_end", calls: 1, state: "completed", elapsedMs: 123 },
  ];
  const usage = diagnosticUsage(events)!;
  assert.equal(usage.inputTokens, 46);
  assert.equal(usage.outputTokens, 9);
  assert.equal(usage.reasoningTokens, 3);
  assert.equal(usage.costKind, "estimated");
  assert.equal(diagnosticUsage(events.slice(0, -1)), null);
  const unknown = structuredClone(events) as any[];
  delete unknown[2].usage.estimatedUsd;
  assert.equal(diagnosticUsage(unknown)?.costUsd, null);
});

test("the diagnostic pins the committed cohort file", async () => {
  const cohort = await readFile(new URL("../research/round2/benchmark/swe-rebench-control-cohort.json", import.meta.url));
  assert.equal(scopeSha256, sha256(cohort));
});

test("the diagnostic checks the instruction Harbor passes, not the raw task file", () => {
  const instruction = "line one\nline two\n", raw = instruction.replaceAll("\n", "\r\n");
  const scope = { tasks: [{ id: "task", statementSha256: sha256(raw), instructionSha256: sha256(instruction) }] };
  requireReviewedInstruction(scope, "task", instruction);
  const refused = { message: "Task statement differs from the reviewed cohort" };
  assert.throws(() => requireReviewedInstruction(scope, "task", raw), refused);
  assert.throws(() => requireReviewedInstruction(scope, "other", instruction), refused);
});

test("a whole-repository write policy allows new top-level files in both workspaces, protected paths still apply", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-whole-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await mkdir(join(source, ".github"), { recursive: true });
  await writeFile(join(source, "src", "value.txt"), "original\n");
  await writeFile(join(source, ".github", "ci.yml"), "ci\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "--quiet");
  git("add", "--", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const { openRepository, resolveRepository } = await import("../src/pi/workspace.ts");
  const policy = { allowedPaths: ["*"], protectedPaths: [".github"] };
  const workspaces = [await openHarborWorkspace(await resolveHarborRepository(source, base), join(root, "overlay"), policy),
    await openRepository(await resolveRepository(source), join(root, "copy"), policy)];
  for (const workspace of workspaces) {
    await workspace.write("NEW_TOP_LEVEL.md", "added\n");
    await workspace.write("src/value.txt", "edited\n");
    await assert.rejects(workspace.write(".github/ci.yml", "changed\n"));
    assert.deepEqual((await workspace.patch()).files, ["NEW_TOP_LEVEL.md", "src/value.txt"]);
  }
});

test("a Harbor trial keeps the run's event log and counts how each decision was made", async (t) => {
  const run = await mkdtemp(join(tmpdir(), "chungus-run-")), logs = await mkdtemp(join(tmpdir(), "chungus-logs-"));
  t.after(() => Promise.all([rm(run, { recursive: true, force: true }), rm(logs, { recursive: true, force: true })]));
  const events = [{ type: "decision", reason: "model", purpose: "handoff_relevance" },
    { type: "decision", reason: "model", purpose: "file_relevance" }, { type: "decision", reason: "cache", purpose: "handoff_relevance" },
    { type: "decision", reason: "context_window", purpose: "context_compaction" }, { type: "inference_start" }];
  await writeFile(join(run, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n");
  const ledger = join(run, "attempts", "initial", "ledger");
  await mkdir(ledger, { recursive: true });
  const taskMap = '{"candidateSha256":"fixture","findings":[]}\n';
  await writeFile(join(ledger, "task-map.json"), taskMap);
  const mapDirectory = join(run, "attempts", "initial", "system-control");
  await mkdir(mapDirectory, { recursive: true });
  await writeFile(join(mapDirectory, "base-map.jsonl"), "trial-built map\n");
  await preserveRunEvidence(run, logs);
  assert.equal(await readFile(join(logs, "chungus-events.jsonl"), "utf8"), await readFile(join(run, "events.jsonl"), "utf8"));
  assert.equal(await readFile(join(logs, "chungus-task-map.json"), "utf8"), taskMap);
  assert.equal(await readFile(join(logs, "chungus-repository-map.jsonl"), "utf8"), "trial-built map\n");
  assert.deepEqual(decisionOutcomes(events), { decisions: { model: 2, cache: 1, context_window: 1 },
    decisionsByPurpose: { handoff_relevance: { model: 1, cache: 1 }, file_relevance: { model: 1 },
      context_compaction: { context_window: 1 } } });
  const empty = await mkdtemp(join(tmpdir(), "chungus-run-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  await preserveRunEvidence(empty, logs);
});
