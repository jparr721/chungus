import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { repositoryTools } from "../src/pi/tools.ts";
import { openRepository, resolveRepository } from "../src/pi/workspace.ts";

// Enough matching lines to need more than one 50 KB page of search results.
const FILES = 800;

async function searchTool(t: TestContext) {
  return (await repositoryFixture(t)).tool("repo_search");
}

async function repositoryFixture(t: TestContext, extra: Readonly<Record<string, string>> = {}) {
  const root = await mkdtemp(join(tmpdir(), "chungus-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  for (let i = 0; i < FILES; i++) {
    await writeFile(join(source, "src", `file${i}.ts`), `// header\nconst needle = ${i};\nother\nreturn needle + needful;\n`);
  }
  for (const [name, text] of Object.entries(extra)) await writeFile(join(source, "src", name), text);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--quiet", "--template=");
  git("add", "--", "src");
  git("commit", "--quiet", "-m", "fixture");
  const workspace = await openRepository(await resolveRepository(source), join(root, "workspace"), { allowedPaths: ["src"], protectedPaths: [] });
  const tools = repositoryTools(workspace, false, () => undefined, [], async () => ({}));
  return {
    tool(name: string) {
      const selected = tools.find((tool) => tool.name === name);
      assert.ok(selected);
      return async (params: Record<string, unknown>) => {
        const output = await selected.execute(name, params as never);
        return output.content.map((part) => part.type === "text" ? part.text : "").join("");
      };
    },
  };
}

test("one read returns a whole file up to native Pi's 50 KB tool-output size", async (t) => {
  const text = Array.from({ length: 800 }, (_, i) => `line ${i} ${"x".repeat(50)}`).join("\n") + "\n";
  assert.ok(text.length > 40_000 && text.length < 51_200);
  const read = (await repositoryFixture(t, { "large.txt": text })).tool("repo_read");
  assert.equal(await read({ path: "src/large.txt" }), text);
});

const matches = (output: string) => output.split("\n").slice(1).filter(Boolean);
function nextOffset(output: string): number | undefined {
  const next = /Next offset (\d+|none)/.exec(output)?.[1];
  assert.ok(next, `missing continuation in ${output.split("\n")[0]}`);
  return next === "none" ? undefined : Number(next);
}

test("search reports every matching line in every file, paginated without a file or match ceiling", async (t) => {
  const run = await searchTool(t);
  const found: string[] = [];
  let offset: number | undefined = 0;
  let pages = 0;
  while (offset !== undefined) {
    const output = await run({ text: "needle", offset });
    found.push(...matches(output));
    offset = nextOffset(output);
    pages++;
  }
  assert.equal(found.length, FILES * 2);
  assert.equal(new Set(found).size, found.length);
  assert.ok(pages > 1);
  assert.ok(found.includes("src/file7.ts:2: const needle = 7;"));
  assert.ok(found.includes("src/file7.ts:4: return needle + needful;"));
  assert.ok(found.includes(`src/file${FILES - 1}.ts:4: return needle + needful;`));
});

test("search supports regular expressions and reports invalid patterns", async (t) => {
  const run = await searchTool(t);
  const output = await run({ text: "need(le|ful)\\b", regex: true, path: "src/file3.ts" });
  assert.deepEqual(matches(output), ["src/file3.ts:2: const needle = 3;", "src/file3.ts:4: return needle + needful;"]);
  assert.equal(nextOffset(output), undefined);
  assert.deepEqual(matches(await run({ text: "needful", path: "src/file3.ts" })), ["src/file3.ts:4: return needle + needful;"]);
  await assert.rejects(run({ text: "(", regex: true }), /Invalid regular expression/);
});

// A backtracking engine needs about 2^30 steps for this pattern on this line, and blocks the process while it runs, so
// no timeout or cancellation can stop it. ripgrep's engine, which Pi's own grep uses, runs in linear time.
test("a regular expression search runs in linear time, so no pattern can hang the run", async (t) => {
  const run = (await repositoryFixture(t, { "long.txt": "a".repeat(30) + "!\n" })).tool("repo_search");
  const started = performance.now();
  const output = await run({ text: "(a+)+$", regex: true, path: "src/long.txt" });
  assert.ok(performance.now() - started < 2000, "the search backtracked");
  assert.deepEqual(matches(output), []);
});

test("regular expressions use ripgrep's syntax: backreferences and lookaround are refused, as ripgrep refuses them", async (t) => {
  const run = await searchTool(t);
  await assert.rejects(run({ text: "(e)\\1", regex: true }), /Invalid regular expression/);
  await assert.rejects(run({ text: "need(?=le)", regex: true }), /Invalid regular expression/);
});
