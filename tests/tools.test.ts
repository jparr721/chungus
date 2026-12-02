import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { repositoryTools } from "../src/pi/tools.ts";
import type { RoleShell } from "../src/pi/tools.ts";
import { openRepository, resolveRepository } from "../src/pi/workspace.ts";

// Enough matching lines to need more than one 50 KB page of search results.
const FILES = 800;

async function searchTool(t: TestContext) {
  return (await repositoryFixture(t)).tool("repo_search");
}

async function repositoryFixture(t: TestContext, extra: Readonly<Record<string, string>> = {},
  { writable = false, admit = () => undefined, shell = writable ? { ran: () => undefined } : null }:
    { writable?: boolean; admit?: () => void; shell?: RoleShell | null } = {}) {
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
  const tools = repositoryTools(workspace, writable, admit, [], async () => ({}), undefined, shell ?? undefined);
  return {
    workspace,
    names: tools.map(({ name }) => name),
    description: (name: string) => tools.find((tool) => tool.name === name)?.description ?? "",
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

// Like standalone Pi, a writing role has Pi's own bash, run in the project folder; like Pi's read-only tool set, a role
// that only reads has none. Codex CLI's default shell environment policy keeps every variable whose name contains KEY,
// SECRET or TOKEN out of the shell, so no command can print the model's API key into a transcript.
test("a writing role runs Pi's bash in the project folder, without KEY, SECRET or TOKEN variables; a reading role has none", async (t) => {
  let admitted = 0;
  const fixture = await repositoryFixture(t, {}, { writable: true, admit: () => { admitted++; } });
  assert.ok(!(await repositoryFixture(t)).names.includes("bash"));
  const variables = { CHUNGUS_FIXTURE_API_KEY: "sk-fixture-key", CHUNGUS_FIXTURE_TOKEN: "fixture-token",
    chungus_fixture_secret: "fixture-secret", CHUNGUS_FIXTURE_SETTING: "kept" };
  Object.assign(process.env, variables);
  t.after(() => { for (const name of Object.keys(variables)) delete process.env[name]; });
  const output = await fixture.tool("bash")({ command: "pwd; cat src/file3.ts; env" });
  assert.ok(output.includes(fixture.workspace.directory + "\n"), output.slice(0, 300));
  assert.ok(output.includes("const needle = 3;"));
  assert.ok(output.includes("CHUNGUS_FIXTURE_SETTING=kept"));
  for (const hidden of ["sk-fixture-key", "fixture-token", "fixture-secret"]) assert.ok(!output.includes(hidden), hidden);
  assert.equal(admitted, 1, "a shell command counts against the tool-call budget like any other tool call");
});

// As with Claude Code's checkpoints, only the file tools' changes are tracked: a shell command's files stay in the folder
// and are never part of the patch, so the tool tells roles to change files with the file tools.
test("a file a shell command writes stays in the folder but is not part of the patch; the file tools' edits are", async (t) => {
  const fixture = await repositoryFixture(t, {}, { writable: true });
  const bash = fixture.tool("bash");
  await bash({ command: "printf 'from the shell\\n' > src/shell.txt" });
  await fixture.tool("repo_write")({ path: "src/tool.txt", text: "from the tool\n" });
  assert.equal(await bash({ command: "cat src/shell.txt" }), "from the shell\n");
  assert.deepEqual((await fixture.workspace.patch()).files, ["src/tool.txt"]);
  assert.match(fixture.description("bash"), /Change files with repo_write, repo_edit and repo_remove/);
});

// Standalone Pi runs its bash with the user's shellCommandPrefix and shellPath settings, and so do Chungus's roles. Each
// command is reported, since it can change what a check sees.
test("a role's bash runs with the user's Pi shell settings, and reports each command", async (t) => {
  let ran = 0;
  const fixture = await repositoryFixture(t, {}, { writable: true,
    shell: { settings: { commandPrefix: "export CHUNGUS_FIXTURE_PREFIX=applied" }, ran: () => { ran++; } } });
  assert.equal(await fixture.tool("bash")({ command: "echo $CHUNGUS_FIXTURE_PREFIX" }), "applied\n");
  assert.equal(ran, 1);
  assert.ok(!(await repositoryFixture(t, {}, { writable: true, shell: null })).names.includes("bash"),
    "without a shell, a writer has only the file tools");
});
