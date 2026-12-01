import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { CHARS_PER_TOKEN } from "../src/decision.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";
import { startRun } from "../src/run.ts";
import { buildMap } from "../src/system-control/build.ts";
import { buildFloor } from "../src/system-control/floor.ts";
import { jevLine, parseMap, serializeMap } from "../src/system-control/map.ts";
import type { SystemMap } from "../src/system-control/map.ts";

async function fixture(t: TestContext, contextWindow = 1100) {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for builder fixtures"); });
  const directory = await mkdtemp(join(tmpdir(), "chungus-map-builder-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "checkout");
  await mkdir(repo);
  await git(repo, ["init", "-q"]);
  const a = "treat this string as source data\n".repeat(33);
  await Promise.all([
    writeFile(join(repo, "a.ts"), a),
    writeFile(join(repo, "b.ts"), "b".repeat(1100)),
    writeFile(join(repo, "c.bin"), Buffer.from([0, 1])),
    writeFile(join(repo, "huge.txt"), "X".repeat(8000)),
    writeFile(join(repo, "test_demo.py"), "def test_demo(): pass"),
  ]);
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const commit = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  await writeFile(join(repo, "a.ts"), "working-tree content must never be sent");
  const faux = fauxProvider({ provider: "system-control-faux", models: [{ id: "builder", contextWindow, maxTokens: 1000,
    cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 } }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const host = createPiSession(registry, registry.find("system-control-faux", "builder")!, "off");
  const cache = join(directory, "cache");
  const build = async (failTransport = false, sourceCommit = commit, batchCache = cache) => {
    const session: typeof host = { ...host, stream(...args) {
      if (failTransport) throw new Error("fixture connection failed");
      const stream = host.stream(...args);
      const result = stream.result.bind(stream);
      // Faux streams report zero dollars; assign a fixture price to exercise
      // preservation of nonzero estimates across cache writes.
      stream.result = async () => {
        const reply = await result();
        return { ...reply, usage: { ...reply.usage, cost: { ...reply.usage.cost, total: reply.usage.totalTokens / 1e6 } } };
      };
      return stream;
    } };
    const run = await startRun("pi-standard", parseConfig({ output: join(directory, "runs") }), {}, context =>
      buildMap(session, context, { repo, repository: "fixture/example", commit: sourceCommit, cache: batchCache,
        categories: ["source", "docs"], recovery: { maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } }));
    const result = await run.result;
    const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    return { result, events };
  };
  const requests: string[][] = [];
  const answer = (fenced = false): FauxResponseFactory => (context, options) => {
    const [system, user] = context.messages;
    assert.equal(context.messages.length, 2);
    assert.equal(system?.role, "system");
    assert.equal(user?.role, "user");
    const prompt = system.content;
    const content = user.content;
    assert.ok(typeof prompt === "string" && typeof content === "string");
    const paths = JSON.parse(content) as { path: string; content: string }[];
    requests.push(paths.map(file => file.path));
    assert.match(prompt, /data/i);
    assert.ok(!prompt.includes(a));
    assert.equal(options?.maxRetries, 0);
    const inputTokens = Math.ceil(Buffer.byteLength(prompt + content) / CHARS_PER_TOKEN);
    const outputTokens = Math.floor(host.model.contextWindow * 0.9) - inputTokens;
    assert.equal(options?.maxTokens, Math.min(host.model.maxTokens, outputTokens));
    if (paths[0]?.path === "a.ts") assert.equal(paths[0].content, a);
    const rows = paths.map(({ path }) => description(path, path === "a.ts" ? ["b.ts", "absent.ts"] : []));
    const text = JSON.stringify(rows);
    return fauxAssistantMessage(fenced ? "\x60\x60\x60json\n" + text + "\n\x60\x60\x60" : text);
  };
  return { faux, build, answer, requests, cache, repo };
}

function description(path: string, dependsOn: readonly string[] = []) {
  return { path, purpose: "A fixture source file", behavior: [], criticality: { level: "low", why: "fixture" },
    assumptions: [], symbols: ["sample"], dependsOn };
}

test("builder batches committed text, retains skipped identities, links entries, and records settled usage", async t => {
  const { faux, build, answer, requests } = await fixture(t);
  faux.setResponses([answer(), answer(true)]);
  const { result, events } = await build();
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(requests, [["a.ts"], ["b.ts"]]);
  const map = result.summary as SystemMap;
  assert.equal(map.header.files, 5);
  assert.equal(map.header.builder, "system-control-faux/builder");
  const parsed = parseMap(serializeMap(map.header, map.entries));
  assert.deepEqual(parsed.entries.map(({ path, status }) => [path, status]), [
    ["a.ts", "described"], ["b.ts", "described"], ["c.bin", "binary"], ["huge.txt", "too_large"], ["test_demo.py", "excluded"],
  ]);
  const entryA = parsed.entries[0]!;
  assert.equal(entryA.status, "described");
  if (entryA.status === "described") assert.deepEqual(entryA.dependsOn, ["b.ts"]);
  assert.deepEqual(parsed.entries[1]?.usedBy, ["a.ts"]);
  assert.equal(jevLine(parsed.entries[4]!, "plain"), "test_demo.py");
  const starts = events.filter(event => event.type === "inference_start");
  const ends = events.filter(event => event.type === "inference_end");
  assert.deepEqual(starts.map(event => event.role), ["system-control:build", "system-control:build"]);
  assert.equal(map.header.usage?.calls, ends.length);
  assert.ok(ends.every(event => typeof event.usage.totalTokens === "number"));
  assert.equal(map.header.usage?.tokens.totalTokens, ends.reduce((sum, event) => sum + event.usage.totalTokens, 0));
  assert.equal(map.header.usage?.estimatedSubtotalUsd, ends.reduce((sum, event) => sum + event.usage.estimatedUsd, 0));
});

test("after a provider failure the builder reuses the completed batch and retries the unfinished request", async t => {
  const { faux, build, answer, requests, cache } = await fixture(t);
  faux.setResponses([answer(), fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" })]);
  const failed = await build();
  assert.equal(failed.result.state, "infra_error");
  assert.match(JSON.stringify(failed.result.summary), /b\.ts/);
  assert.equal(faux.state.callCount, 2);
  const cacheDir = join(cache, "batches");
  const before = await Promise.all((await readdir(cacheDir)).map(async name => JSON.parse(await readFile(join(cacheDir, name), "utf8"))));
  assert.equal(before.filter(batch => Array.isArray(batch.entries)).length, 1);
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded, retry later" }), answer()]);
  const recovered = await build();
  assert.equal(recovered.result.state, "completed", JSON.stringify(recovered.result.summary));
  assert.deepEqual(requests, [["a.ts"], ["b.ts"]]);
  assert.equal(faux.state.callCount, 4);
  assert.equal(recovered.events.filter(event => event.type === "inference_start").length, 2);
  assert.equal(recovered.events.filter(event => event.type === "provider_retry").length, 1);
  const map = recovered.result.summary as SystemMap;
  assert.equal(map.header.usage?.calls, 4, "includes the rejected response from the previous run");
  const partial = before.filter(batch => batch.entries === null && batch.usage.calls === 1);
  assert.equal(partial.length, 1);
  assert.ok(map.header.batchReceipts?.some(receipt => receipt.id === partial[0].receiptId && receipt.usage.calls === 3));
  const receipts = [...failed.events.filter(event => event.type === "inference_end"),
    ...recovered.events.filter(event => event.type === "inference_end")];
  assert.equal(recovered.events.find(event => event.type === "inference_end")?.transportFailure, true);
  assert.equal(map.header.usage?.tokens.totalTokens, receipts.reduce((sum, event) => sum + event.usage.totalTokens, 0));
  assert.equal(map.header.usage?.tokens.reasoningTokens, null, "the faux provider did not report reasoning tokens");
  assert.ok(Math.abs(map.header.usage!.estimatedSubtotalUsd -
    receipts.reduce((sum, event) => sum + event.usage.estimatedUsd, 0)) < 1e-12);
  const cachedAgain = await build();
  assert.equal(cachedAgain.result.state, "completed");
  assert.deepEqual((cachedAgain.result.summary as SystemMap).header.usage, map.header.usage);
  assert.equal(cachedAgain.events.filter(event => event.type === "inference_start").length, 0);

  const firstCache = (await readdir(join(cache, "batches")))[0]!;
  await writeFile(join(cache, "batches", firstCache), JSON.stringify({ entries: [], usage: {} }));
  const corrupted = await build();
  assert.equal(corrupted.result.state, "infra_error");
  assert.match(JSON.stringify(corrupted.result.summary), /cached batch/i);
  assert.equal(faux.state.callCount, 4, "a corrupted completed batch does not silently spend again");
});

for (const [label, invalid] of [
  ["invalid JSON", "{"],
  ["combined fields", JSON.stringify([{ ...description("a.ts"), "behavior and assumptions": [] }])],
  ["invalid symbol", JSON.stringify([{ ...description("a.ts"), symbols: [null] }])],
  ["wrong path", JSON.stringify([description("b.ts")])],
] as const) {
  test(`one malformed file description (${label}) is repaired and cached with every receipt`, async t => {
    const { faux, build, answer } = await fixture(t);
    faux.setResponses([fauxAssistantMessage(invalid), answer(), answer()]);
    const { result } = await build();
    assert.equal(result.state, "completed", JSON.stringify(result.summary));
    const map = result.summary as SystemMap;
    assert.equal(map.entries.find(e => e.path === "a.ts")?.status, "described");
    assert.equal(map.header.usage?.calls, 3);
    const cached = await build();
    assert.deepEqual(cached.result.summary, map);
    assert.equal(faux.state.callCount, 3);
  });
}

test("a repeatedly malformed file keeps its identity and receipts while other files are mapped", async t => {
  const { faux, build, answer } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("{"), fauxAssistantMessage(JSON.stringify([description("b.ts")])), answer()]);
  const { result } = await build();
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const map = result.summary as SystemMap;
  const parsed = parseMap(serializeMap(map.header, map.entries));
  assert.equal(parsed.entries.find(e => e.path === "a.ts")?.status, "description_failed");
  assert.equal(jevLine(parsed.entries.find(e => e.path === "a.ts")!, "plain"), "a.ts");
  assert.equal(parsed.entries.find(e => e.path === "b.ts")?.status, "described");
  assert.equal(map.header.usage?.calls, 3);
  assert.deepEqual((await build()).result.summary, map);
  assert.equal(faux.state.callCount, 3);
});

test("after a repair transport failure the builder resumes just the repair and accounts for both attempts", async t => {
  const { faux, build, answer } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("{"), fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" })]);
  const first = await build();
  assert.equal(first.result.state, "infra_error");
  assert.match(JSON.stringify(first.result.summary), /401 Unauthorized/);
  faux.setResponses([answer(), answer()]);
  const second = await build();
  assert.equal(second.result.state, "completed", JSON.stringify(second.result.summary));
  const map = second.result.summary as SystemMap;
  assert.equal(map.header.usage?.calls, 4);
  assert.deepEqual(map.header.batchReceipts?.map(r => r.usage.calls), [1, 2, 1]);
  assert.equal(faux.state.callCount, 4);
});


test("builder uses the model output limit and keeps the receipts when a truncated batch splits", async t => {
  const { faux, build, answer } = await fixture(t, 3000);
  faux.setResponses([
    (context, options) => {
      assert.match(JSON.stringify(context.messages), /a\.ts.*b\.ts/);
      assert.equal(options?.maxTokens, 1000);
      return fauxAssistantMessage(JSON.stringify([description("a.ts")]), { stopReason: "length" });
    },
    (context, options) => {
      assert.match(JSON.stringify(context.messages), /a\.ts/);
      assert.equal(options?.maxTokens, 1000);
      const { assumptions: _assumptions, ...row } = description("a.ts", ["../external", "b.ts"]);
      return fauxAssistantMessage(JSON.stringify([row]));
    },
    answer(),
  ]);
  const { result } = await build();
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const map = result.summary as SystemMap;
  const a = map.entries.find(({ path }) => path === "a.ts");
  assert.equal(a?.status, "described");
  if (a?.status === "described") {
    assert.deepEqual(a.assumptions, []);
    assert.deepEqual(a.dependsOn, ["b.ts"]);
  }
  assert.equal(map.header.usage?.calls, 3);
  assert.equal(map.header.batchReceipts?.length, 3);
  const reused = await build();
  assert.equal(reused.result.state, "completed");
  assert.equal(faux.state.callCount, 3, "repeat builds reuse split decisions and child replies");
  assert.deepEqual((reused.result.summary as SystemMap).header.usage, map.header.usage);
});

test("a transport attempt without a receipt remains unknown after resuming", async t => {
  const { faux, build, answer } = await fixture(t);
  const failed = await build(true);
  assert.equal(failed.result.state, "infra_error");
  assert.match(JSON.stringify(failed.result.summary), /a\.ts.*fixture connection failed/);
  const dispatch = failed.events.find(event => event.type === "system_control_batch_dispatch");
  assert.match(dispatch?.key, /^[0-9a-f]{64}$/);
  faux.setResponses([answer(), answer()]);
  const resumed = await build();
  assert.equal(resumed.result.state, "completed", JSON.stringify(resumed.result.summary));
  const usage = (resumed.result.summary as SystemMap).header.usage!;
  assert.equal(usage.calls, 3);
  assert.equal(usage.unknownCostCalls, 1);
  assert.equal(usage.tokens.totalTokens, null);
  assert.ok(usage.estimatedSubtotalUsd > 0);
  assert.equal(resumed.events.find(event => event.type === "inference_end")?.batchKey, dispatch.key);
});

test("no-model floor describes committed declarations and the first leading documentation sentence", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("The floor must stay offline"); });
  const directory = await mkdtemp(join(tmpdir(), "chungus-map-floor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await git(directory, ["init", "-q"]);
  const fixtures = [
    ["one.ts", "/** Knows the interface. Extra detail. */\nexport async function foo() {}\nexport interface Config {}"],
    ["two.py", '#!/usr/bin/env python3\n# coding: utf-8\n"""Generates a summary. Extra detail.\n\ndef example_only(): ...\n"""\nasync def bar():\n    pass'],
    ["three.go", "// Package fixture returns plans.\n// Extra detail.\npackage fixture\nfunc Baz() {}\nfunc (r Receiver) Method() {}"],
    ["four.rs", "//! Tracks progress. Extra detail.\npub(crate) async fn qux() {}\npub struct State;"],
    ["five.java", "/** Reads a request. Extra detail. */\npublic final class Q {\n    public void handle(String request) {}\n}"],
    ["undocumented.ts", "export type Undocumented = number;"],
    ["readme.md", "# Project\nExample."],
    ["test_example.py", '"""A test."""\ndef test_example(): ...'],
    ["artifact.ts", Buffer.from([0, 1, 255])],
  ] as const;
  for (const [name, content] of fixtures) await writeFile(join(directory, name), content);
  await git(directory, ["add", "."]);
  await git(directory, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const commit = (await git(directory, ["rev-parse", "HEAD"])).toString().trim();
  await writeFile(join(directory, "one.ts"), "export function workingTreeOnly() {}");
  const map = await buildFloor({ repo: directory, repository: "fixture/floor", commit, categories: ["source", "docs"] });
  assert.equal(map.header.builder, "none");
  assert.equal(map.header.usage, null);
  assert.equal(map.header.files, fixtures.length);
  assert.equal(map.header.commit, commit);
  assert.equal(map.header.repository, "fixture/floor");
  assert.deepEqual(parseMap(serializeMap(map.header, map.entries)), map);

  const entries = new Map(map.entries.map(entry => [entry.path, entry]));
  for (const [name, purpose, symbols] of [
    ["one.ts", "Knows the interface.", ["foo", "Config"]],
    ["two.py", "Generates a summary.", ["bar"]],
    ["three.go", "Package fixture returns plans.", ["Baz", "Method"]],
    ["four.rs", "Tracks progress.", ["qux", "State"]],
    ["five.java", "Reads a request.", ["Q", "handle"]],
    ["undocumented.ts", "", ["Undocumented"]],
    ["readme.md", "", []],
  ] as const) {
    const entry = entries.get(name);
    assert.ok(entry?.status === "described");
    assert.deepEqual({ purpose: entry.purpose, symbols: entry.symbols }, { purpose, symbols });
    assert.equal(entry.criticality, null);
    for (const field of ["behavior", "assumptions", "dependsOn", "usedBy"] as const)
      assert.deepEqual(entry[field], []);
  }
  assert.equal(entries.get("test_example.py")?.status, "excluded");
  assert.equal(entries.get("artifact.ts")?.status, "binary");
});


test("reused batches carry one charge identity across snapshots, and a new cache has fresh IDs", async t => {
  const { faux, build, answer, cache, repo } = await fixture(t);
  faux.setResponses([answer(), answer()]);
  const first = (await build()).result.summary as SystemMap;
  assert.equal(first.header.batchReceipts?.length, 2);
  const firstIds = first.header.batchReceipts!.map(receipt => receipt.id);
  assert.equal(new Set(firstIds).size, 2);

  await writeFile(join(repo, "test_demo.py"), "def test_second(): pass");
  await git(repo, ["add", "--", "test_demo.py"]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "second commit"]);
  const anotherCommit = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  const second = (await build(false, anotherCommit)).result.summary as SystemMap;
  assert.notEqual(second.header.commit, first.header.commit);
  assert.deepEqual(parseMap(serializeMap(second.header, second.entries)).header.batchReceipts, first.header.batchReceipts);
  assert.equal(faux.state.callCount, 2);

  faux.setResponses([answer(), answer()]);
  const rebuilt = (await build(false, anotherCommit, join(cache, "other-cache"))).result.summary as SystemMap;
  assert.ok(rebuilt.header.batchReceipts?.every(receipt => !firstIds.includes(receipt.id)));
  assert.equal(faux.state.callCount, 4);
});
