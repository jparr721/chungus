import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";
import { serializeMap } from "../src/system-control/map.ts";
import type { MapEntry, MapHeader } from "../src/system-control/map.ts";
import { trackedFiles } from "../src/system-control/tree.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "chungus-control-pipeline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const output = join(root, "runs");
  const map = join(root, "map.jsonl");
  await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  await writeFile(join(repo, "b.ts"), "export const b = 2;\n");
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const base = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  const entries = (await trackedFiles(repo, base)).map(({ path, blob }): MapEntry => ({
    path, blob, status: "described", purpose: `Purpose for ${path}`, behavior: [],
    criticality: { level: "low", why: "fixture" }, assumptions: [], symbols: [], dependsOn: [], usedBy: [],
  }));
  const header: MapHeader = { kind: "chungus-system-map", version: 1, repository: "o/r", commit: base,
    builder: "fixture/test", promptSha256: "f".repeat(64), files: entries.length, usage: null };
  await writeFile(map, serializeMap(header, entries));
  const provider = "system-control-fixture";
  const faux = fauxProvider({ provider, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const pi = createPiSession(registry, registry.find(provider, "model")!, "off");
  return { repo, output, map, header, entries, faux, pi, provider };
}

test("the repository validates the whole base map before any inference", async t => {
  const { repo, output, map, header, entries, faux, pi } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: { systemControl: { map, localize: false } } });
  for (const [text, reason] of [
    [serializeMap({ ...header, commit: "e".repeat(40) }, entries), /base commit/],
    [serializeMap(header, [{ ...entries[0]!, blob: "d".repeat(40) }, entries[1]!]), /blob.*a\.ts/i],
    [serializeMap({ ...header, files: 1 }, [entries[0]!]), /missing.*b\.ts/i],
  ] as const) {
    await writeFile(map, text);
    const result = await (await startRepository("pi-standard", config, { repo, task: "test", pi })).result;
    assert.equal(result.state, "unsupported", JSON.stringify(result.summary));
    assert.match(JSON.stringify(result.summary), reason);
  }
  assert.equal(faux.state.callCount, 0);
  await writeFile(map, serializeMap(header, entries));
  faux.setResponses([fauxAssistantMessage("Done.")]);
  const result = await (await startRepository("pi-standard", config, { repo, task: "test", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.doesNotMatch(await readFile(join(result.directory, "events.jsonl"), "utf8"), /system_control_localized/);
});

test("task-driven localizes the first role and each worker before they see their prompts", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: true },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  const queries: string[] = [];
  const prompts: string[] = [];
  const rank = (winner: string): import("@earendil-works/pi-ai").FauxResponseFactory => context => {
    const request = context.messages.find(message => message.role === "user");
    const content = request?.content;
    const input = JSON.parse(typeof content === "string" ? content : content?.flatMap(part => part.type === "text" ? [part.text] : []).join("") ?? "");
    assert.equal(input.purpose, "file_relevance");
    queries.push(input.query);
    return fauxAssistantMessage(JSON.stringify(input.candidates.map(({ id }: { id: string }) => ({ id, score: id === winner ? 0.9 : 0.1 }))));
  };
  const role = (reply: unknown): import("@earendil-works/pi-ai").FauxResponseFactory => context => {
    prompts.push(JSON.stringify(context.messages));
    return fauxAssistantMessage(JSON.stringify(reply));
  };
  faux.setResponses([
    rank("f0"), role({ plan: "Focus", tasks: [{ id: "b", description: "work on b", dependsOn: [] }] }),
    rank("f1"), role({ status: "done", notes: "", summary: "finished" }),
  ]);
  const result = await (await startRepository("pi-task-driven", config, { repo, task: "top-level task", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(queries, ["top-level task", "work on b"]);
  assert.match(prompts[0]!, /Files likely relevant to this task.*Purpose for a.ts/);
  assert.doesNotMatch(prompts[0]!, /Purpose for b.ts/);
  assert.match(prompts[1]!, /Files likely relevant to this task.*Purpose for b.ts/);
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.filter(event => event.type === "system_control_localized").map(({ role, selected, requests }) => [role, selected, requests]),
    [["planner", ["a.ts"], 1], ["worker:1", ["b.ts"], 1]]);
});

test("maintenance describes only changed files and supplies the updated map to the next worker", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: true, maintain: { provider, id: "model" } },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  const userText = (context: Parameters<import("@earendil-works/pi-ai").FauxResponseFactory>[0]) => {
    const content = context.messages.filter(message => message.role === "user").at(-1)?.content;
    return typeof content === "string" ? content : content?.flatMap(part => part.type === "text" ? [part.text] : []).join("") ?? "";
  };
  const rank: import("@earendil-works/pi-ai").FauxResponseFactory = context => {
    const { candidates } = JSON.parse(userText(context));
    return fauxAssistantMessage(JSON.stringify(candidates.map(({ id }: { id: string }) => ({ id, score: 0.9 }))));
  };
  const done = fauxAssistantMessage(JSON.stringify({ status: "done", notes: "", summary: "finished" }));
  const maintained: string[][] = [];
  const prompts: string[] = [];
  faux.setResponses([rank, fauxAssistantMessage(JSON.stringify({ plan: "edit", tasks: [
    { id: "first", description: "make changes", dependsOn: [] },
    { id: "second", description: "check changed files", dependsOn: ["first"] },
  ] })), rank, fauxAssistantMessage([
    fauxToolCall("repo_write", { path: "a.ts", text: "export const a = 9;\n" }, { id: "edit" }),
    fauxToolCall("repo_write", { path: "n.ts", text: "export const n = 4;\n" }, { id: "add" }),
    fauxToolCall("repo_remove", { path: "b.ts" }, { id: "remove" }),
  ], { stopReason: "toolUse" }), done,
  context => {
    const rows = JSON.parse(userText(context)) as { path: string; content: string }[];
    maintained.push(rows.map(row => row.path));
    assert.deepEqual(rows.map(row => row.content), ["export const a = 9;\n", "export const n = 4;\n"]);
    return fauxAssistantMessage(JSON.stringify(rows.map(({ path }) => ({
      path, purpose: `Updated ${path}`, behavior: [], criticality: { level: "low", why: "fixture" },
      assumptions: [], symbols: [], dependsOn: ["b.ts"],
    }))));
  }, rank, context => { prompts.push(userText(context)); return done; }]);
  const result = await (await startRepository("pi-task-driven", config, { repo, task: "change task", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(maintained, [["a.ts", "n.ts"]]);
  assert.match(prompts[0]!, /Updated n.ts/);
  assert.doesNotMatch(prompts[0]!, /Purpose for b.ts/);
  const revision = (result.summary as { candidateSha256: string }).candidateSha256;
  const snapshot = (await readFile(join(result.directory, "attempts", "initial", "system-control", `${revision}.jsonl`), "utf8"));
  assert.match(snapshot, /"path":"n.ts"/);
  assert.doesNotMatch(snapshot, /"b.ts"/);
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.type === "inference_start" && event.role === "system-control:maintain").length, 1);
});

test("a malformed maintenance reply is an infrastructure failure, not a graded solver result", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: false, maintain: { provider, id: "model" } },
  } });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "a.ts", text: "export const a = 42;\n" }, { id: "edit" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
    fauxAssistantMessage("malformed maintainer reply"),
  ]);
  const result = await (await startRepository("pi-standard", config, { repo, task: "edit a", pi })).result;
  assert.equal(result.state, "infra_error", JSON.stringify(result.summary));
  assert.match(JSON.stringify(result.summary), /system-control:maintain/);
});

test("returning to an accepted candidate restores that revision's saved map", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: true, maintain: { provider, id: "model" } },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  const rank = fauxAssistantMessage('[{"id":"f0","score":0.9},{"id":"f1","score":0.1}]');
  const plan = { plan: "fixture", tasks: [1, 2, 3, 4].map(i => ({
    id: String(i), description: `fixture step ${i}`, dependsOn: i === 1 ? [] : [String(i - 1)],
  })) };
  const done = fauxAssistantMessage('{"status":"done","notes":"","summary":"finished"}');
  const edit = (value: number) => fauxAssistantMessage(fauxToolCall("repo_write",
    { path: "a.ts", text: `export const a = ${value};\n` }, { id: `write-${value}` }), { stopReason: "toolUse" });
  const describe = (value: number) => fauxAssistantMessage(JSON.stringify([{
    path: "a.ts", purpose: `Revision value ${value}`, behavior: [], assumptions: [], symbols: [], dependsOn: [],
    criticality: { level: "low", why: "fixture" },
  }]));
  let finalPrompt = "";
  faux.setResponses([rank, fauxAssistantMessage(JSON.stringify(plan)),
    rank, edit(9), done, describe(9),
    rank, edit(10), done, describe(10),
    rank, edit(9), done,
    rank, context => { finalPrompt = JSON.stringify(context.messages); return done; }]);
  const result = await (await startRepository("pi-task-driven", config, { repo, task: "fixture", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.match(finalPrompt, /Revision value 9/);
  assert.doesNotMatch(finalPrompt, /Revision value 10/);
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.type === "inference_start" && event.role === "system-control:maintain").length, 2);
});
