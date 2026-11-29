import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import chungus from "../extensions/index.ts";
import { startMapCommand } from "../extensions/system-control.ts";
import { git } from "../src/pi/workspace.ts";
import { sha256 } from "../src/storage/runs.ts";
import { parseMap } from "../src/system-control/map.ts";
import { mapPath, modelParts } from "../src/system-control/paths.ts";

test("the map command can build a no-model map without any service or approval", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-map-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const maps = join(root, "maps");
  await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
  await writeFile(join(repo, "a.ts"), "/** Fixture file. */\nexport function fixture() {}\n");
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const commit = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  const ctx = { cwd: root, hasUI: true, ui: { confirm() { assert.fail("no-model build asked for payment"); } } } as unknown as ExtensionCommandContext;
  const handle = await startMapCommand(["build", "--repo", repo, "--commit", commit, "--model", "none"], ctx,
    { maps, research: join(root, "research"), runs: join(root, "runs") });
  assert.ok(handle);
  assert.equal((await handle.result).state, "completed");
  const map = parseMap(await readFile(join(maps, "o__r", commit, "none.jsonl"), "utf8"));
  assert.equal(map.header.builder, "none");
  assert.equal(map.header.repository, "o/r");
  assert.equal(map.entries[0]?.path, "a.ts");
});

test("development build shows its frozen estimate and makes zero calls when declined", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-map-decline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repos", "o__r.git");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "--bare"]);
  const tree = (await git(repo, ["mktree"])).toString().trim();
  const commit = (await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit-tree", tree, "-m", "fixture"])).toString().trim();
  const raw = JSON.stringify({ schemaVersion: 1, dataset: "fixture", revision: "v", sourceTreeSha256: "b".repeat(64),
    tasks: [{ repository: "o/r", baseCommit: commit }] });
  await writeFile(join(root, "devset.json"), raw);
  await writeFile(join(root, "sizes.json"), JSON.stringify({ devsetSha256: sha256(raw), snapshots: [
    { repository: "o/r", baseCommit: commit, categories: { source: { inputTokens: 1e6, outputTokens: 1e6 } } },
  ] }));
  let asked = "";
  const ctx = { cwd: root, hasUI: true,
    modelRegistry: { find() { return { cost: { input: 2, output: 10 } }; }, streamSimple() { assert.fail("provider called"); } },
    ui: { async confirm(_title: string, text: string) { asked = text; return false; } },
  } as unknown as ExtensionCommandContext;
  assert.equal(await startMapCommand(["build-devset", "--model", "o/model", "--categories", "source"], ctx,
    { maps: join(root, "maps"), research: root, runs: join(root, "runs") }), undefined);
  assert.match(asked, /1 tasks.*1 repositories/);
  assert.match(asked, /\$12\.00/);
});

test("Pi refuses a map command while another Chungus run is active", async () => {
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const notifications: string[] = [];
  const pi = { registerCommand(name: string, command: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) {
    handlers.set(name, command.handler);
  }, on() {}, appendEntry() {}, getThinkingLevel() { return "medium"; } } as unknown as ExtensionAPI;
  chungus(pi, { startBenchmarkFull() { return { directory: "/fixture/run", result: new Promise(() => {}), cancel() {} }; } });
  const ctx = { hasUI: true, model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "medium",
    modelRegistry: { async getApiKeyForProvider() { return "fixture"; } }, ui: {
      notify(message: string) { notifications.push(message); }, setStatus() {}, setWidget() {}, setWorkingMessage() {},
    } } as unknown as ExtensionCommandContext;
  await handlers.get("chungus")!("benchmark swe-rebench full", ctx);
  await handlers.get("chungus")!("map build --model none", ctx);
  assert.match(notifications.at(-1)!, /already active/);
});

test("Pi forwards explicit map settings for the paired benchmark configuration", async () => {
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const pi = { registerCommand(name: string, command: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) {
    handlers.set(name, command.handler);
  }, on() {}, appendEntry() {}, getThinkingLevel() { return "medium"; } } as unknown as ExtensionAPI;
  let settings: unknown;
  chungus(pi, { startBenchmarkFull(options) {
    settings = options.systemControl;
    return { directory: "/fixture/run", result: new Promise(() => {}), cancel() {} };
  } });
  const ctx = { cwd: "/fixture", hasUI: true, model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "medium",
    modelRegistry: { async getApiKeyForProvider() { return "fixture"; } }, ui: { notify() {}, setStatus() {}, setWidget() {} },
  } as unknown as ExtensionCommandContext;
  await handlers.get("chungus")!("benchmark swe-rebench full --map-builder openai/sol --map-variant criticality --map-maintainer openai/luna --map-maintainer-thinking low --maps-dir maps", ctx);
  assert.deepEqual(settings, { builder: "openai/sol", variant: "criticality", maintain: { provider: "openai", id: "luna", thinkingLevel: "low" },
    mapsDirectory: "/fixture/maps" });
});


test("Pi catalog IDs may contain a namespaced model ID", () => {
  assert.deepEqual(modelParts("openrouter/anthropic/claude-sonnet-5"), ["openrouter", "anthropic/claude-sonnet-5"]);
  assert.equal(mapPath("/maps", "o/r", "a".repeat(40), "openrouter/anthropic/claude-sonnet-5"),
    join("/maps", "o__r", "a".repeat(40), "openrouter__anthropic%2Fclaude-sonnet-5.jsonl"));
  assert.throws(() => modelParts("openrouter/../hidden"), /provider\/model/);
});
