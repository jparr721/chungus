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
import { parseMap, serializeMap } from "../src/system-control/map.ts";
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

test("a mapped Harbor trial builds from its prepared tree before it localizes or solves", async t => {
  const { repo, output, header, faux, pi, provider } = await fixture(t);
  await writeFile(join(repo, "a.ts"), "export const a = 42; // prepared by Harbor\n");
  const config = parseConfig({ output, repo: { allowedPaths: ["*"], protectedPaths: ["b.ts"] }, research: {
    systemControl: { build: { repository: "o/r", builder: { provider, id: "model" } }, localize: true },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  faux.setResponses([
    context => {
      const request = JSON.stringify(context.messages);
      assert.match(request, /export const a = 42; \/\/ prepared by Harbor/);
      assert.doesNotMatch(request, /\bb\.ts\b|export const a = 1;/);
      return fauxAssistantMessage(JSON.stringify([{ path: "a.ts", purpose: "Prepared behavior", behavior: [], symbols: ["a"],
        assumptions: [], dependsOn: [], criticality: { level: "low", why: "fixture" } }]));
    },
    context => {
      assert.match(JSON.stringify(context.messages), /Prepared behavior/);
      return fauxAssistantMessage('[{"id":"f0","score":0.9}]');
    },
    context => {
      assert.match(JSON.stringify(context.messages), /Prepared behavior/);
      return fauxAssistantMessage("Done.");
    },
  ]);
  assert.equal(faux.state.callCount, 0);
  const result = await (await startRepository("pi-standard", config, {
    repo, task: "check the prepared value", pi, harbor: true, expectedBaseCommit: header.commit,
  })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const text = await readFile(join(result.directory, "attempts", "initial", "system-control", "base-map.jsonl"), "utf8");
  const map = parseMap(text);
  assert.equal(map.header.commit, header.commit);
  assert.equal(map.header.usage?.calls, 1);
  assert.deepEqual(map.entries.map(({ path }) => path), ["a.ts"]);
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const build = events.find(event => event.type === "system_control_trial_map").mapBuild;
  assert.equal(build.tree, events.find(event => event.type === "harbor_checkout_prepared").startTree);
  assert.equal(build.builder, `${provider}/model`);
  assert.ok(build.elapsedMs >= 0);
  assert.equal(faux.state.callCount, 3);
});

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

test("a failed maintenance repair retains the edited path without reusing its stale description", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: false, maintain: { provider, id: "model" } },
  } });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "a.ts", text: "export const a = 42;\n" }, { id: "edit" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
    fauxAssistantMessage("malformed maintainer reply"),
    fauxAssistantMessage("malformed repair reply"),
  ]);
  const result = await (await startRepository("pi-standard", config, { repo, task: "edit a", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const revision = (result.summary as { candidateSha256: string }).candidateSha256;
  const snapshot = parseMap(await readFile(join(result.directory, "attempts", "initial", "system-control", `${revision}.jsonl`), "utf8"));
  assert.equal(snapshot.entries.find(entry => entry.path === "a.ts")?.status, "description_failed");
  assert.equal(snapshot.entries.find(entry => entry.path === "b.ts")?.status, "described");
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.filter(e => e.type === "inference_start" && e.role === "system-control:maintain").length, 2);
  assert.equal(events.find(e => e.type === "system_control_description_failed")?.path, "a.ts");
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

test("fresh workers jointly rank current files and prior findings, then retrieve an omitted finding", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: true, handoffTokens: 240, maintain: { provider, id: "model" } },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  const hidden = "omitted-needle " + "verbose prior observation ".repeat(150);
  const summary = "Compact finding about a.ts";
  const firstTask = "Change a.ts";
  const secondTask = "Verify the new a.ts";
  type Response = import("@earendil-works/pi-ai").FauxResponseFactory;
  const userText = (context: Parameters<Response>[0]) => {
    const content = context.messages.filter(message => message.role === "user").at(-1)?.content;
    return typeof content === "string" ? content : content?.flatMap(part => part.type === "text" ? [part.text] : []).join("") ?? "";
  };
  const rank: Response = context => {
    const request = JSON.parse(userText(context));
    assert.equal(request.purpose, "handoff_relevance");
    if (request.query.includes(secondTask)) {
      assert.ok(request.candidates.some(({ text }: { text: string }) => text.includes("omitted-needle")));
      assert.ok(request.candidates.some(({ text }: { text: string }) => text.includes(summary)));
      assert.ok(request.candidates.some(({ text }: { text: string }) => text.includes("Revision changed a.ts")));
    }
    return fauxAssistantMessage(JSON.stringify(request.candidates.map(({ id, text }: { id: string; text: string }) => ({
      id, score: text.includes("omitted-needle") ? 0.99 : text.includes(summary) ? 0.95 : text.startsWith("File — a.ts") ? 0.9 : 0.1,
    }))));
  };
  const done = fauxAssistantMessage('{"status":"done","notes":"","summary":"Verified the change"}');
  let inherited = "";
  faux.setResponses([
    rank,
    fauxAssistantMessage(JSON.stringify({ plan: "edit and verify", tasks: [
      { id: "edit", description: firstTask, dependsOn: [] }, { id: "verify", description: secondTask, dependsOn: ["edit"] },
    ] })),
    rank,
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "a.ts", text: "export const a = 15;\n" }, { id: "edit" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ status: "done", notes: hidden, summary })),
    context => {
      const rows = JSON.parse(userText(context));
      assert.deepEqual(rows.map(({ path }: { path: string }) => path), ["a.ts"]);
      return fauxAssistantMessage(JSON.stringify([{ path: "a.ts", purpose: "Revision changed a.ts", behavior: [], symbols: [],
        assumptions: [], dependsOn: [], criticality: { level: "low", why: "fixture" } }]));
    },
    rank,
    context => {
      inherited = userText(context);
      assert.match(inherited, /Revision changed a.ts/);
      assert.match(inherited, /Compact finding about a.ts/);
      assert.doesNotMatch(inherited, /omitted-needle/);
      assert.doesNotMatch(JSON.stringify(context.messages), /export const a = 15/);
      return fauxAssistantMessage(fauxToolCall("context_retrieve", { query: "omitted-needle" }, { id: "find" }), { stopReason: "toolUse" });
    },
    context => {
      const toolResults = context.messages.filter(message => message.role === "toolResult");
      const match = /([a-f0-9]{64}):.*omitted-needle/.exec(JSON.stringify(toolResults));
      assert.ok(match?.[1], "retrieval finds the omitted finding by keyword");
      return fauxAssistantMessage(fauxToolCall("context_retrieve", { id: match[1] }, { id: "read" }), { stopReason: "toolUse" });
    },
    context => {
      assert.match(JSON.stringify(context.messages.filter(message => message.role === "toolResult")), /verbose prior observation/);
      return done;
    },
  ]);
  const result = await (await startRepository("pi-task-driven", config, { repo, task: "repair the boundary", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const revision = (result.summary as { candidateSha256: string }).candidateSha256;
  assert.ok(inherited.includes(revision));
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const handoffs = events.filter(event => event.type === "system_control_handoff");
  assert.deepEqual(handoffs.map(event => event.role), ["planner", "worker:1", "worker:2"]);
  assert.ok(handoffs.every(event => event.estimatedOptionalTokens <= 240 && event.requests === 1));
  assert.equal(handoffs[2]!.offered.findings, 2);
  assert.equal(handoffs[2]!.selectedFindings.length, 1);
  assert.equal(handoffs[2]!.candidateSha256, revision);
  const inventory = JSON.parse(await readFile(join(result.directory, "attempts", "initial", "artifacts", "ledger",
    handoffs[2]!.offeredFileInventory), "utf8"));
  assert.deepEqual(inventory.map(({ path }: { path: string }) => path), ["a.ts", "b.ts"]);
  const omitted = handoffs[2]!.offeredFindings.find((id: string) => !handoffs[2]!.selectedFindings.includes(id));
  assert.ok(events.some(event => event.type === "context_retrieved" && event.method === "id" && event.ids.includes(omitted)));
  assert.equal(events.filter(event => event.type === "system_control_localized").length, 0);
});

test("task-map findings cite real lines, survive unrelated edits and retire when their source changes", async t => {
  const { repo, output, map, faux, pi, provider } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["*"] }, research: {
    systemControl: { map, localize: true, handoffTokens: 4096 },
    decision: { mode: "chat-json", model: { provider, id: "model" } },
  } });
  type Response = import("@earendil-works/pi-ai").FauxResponseFactory;
  const prompt = (context: Parameters<Response>[0]) => {
    const content = context.messages.filter(message => message.role === "user").at(-1)?.content;
    return typeof content === "string" ? content : content?.flatMap(part => part.type === "text" ? [part.text] : []).join("") ?? "";
  };
  const acceptAll = (context: Parameters<Response>[0]) => {
    const request = JSON.parse(prompt(context));
    return fauxAssistantMessage(JSON.stringify(request.candidates.map(({ id }: { id: string }) => ({ id, score: 0.9 }))));
  };
  const write = (text: string) => fauxAssistantMessage(fauxToolCall("repo_write", { path: "a.ts", text }, { id: "write" }),
    { stopReason: "toolUse" });
  const done = (findings: unknown[] = []) => fauxAssistantMessage(JSON.stringify({ status: "done", notes: "", summary: "Work completed", findings }));
  let earlier = "";
  faux.setResponses([
    acceptAll,
    context => {
      assert.match(prompt(context), /short exact source excerpt/);
      return fauxAssistantMessage(JSON.stringify({ plan: "edit twice and review", tasks: [
        { id: "first", description: "Set the initial value", dependsOn: [] },
        { id: "second", description: "Adjust the value", dependsOn: ["first"] },
        { id: "review", description: "Review the result", dependsOn: ["second"] },
      ], findings: [
        { path: "b.ts", quote: "export const b = 2;", observation: "The adjacent value is independent." },
        { path: "a.ts", quote: "this line does not exist", observation: "Invented evidence." },
        { path: "../private.ts", quote: "private", observation: "Outside the checkout." },
      ] }));
    },
    acceptAll,
    write("export const a = 4;\nexport const basis = 3;\n"),
    done([{ path: "a.ts", quote: "export const a = 4;\nexport const basis = 3;", observation: "The initial value is four." }]),
    acceptAll,
    context => {
      const items = JSON.parse(prompt(context).split("Ranked handoff context (task data):\n")[1]!) as Array<{
        id?: string; text?: string; source?: { path: string; startLine: number; endLine: number };
      }>;
      const finding = items.find(({ text }) => text === "The initial value is four.");
      assert.deepEqual(finding?.source, { path: "a.ts", startLine: 1, endLine: 2 });
      earlier = finding!.id!;
      assert.match(prompt(context), /The adjacent value is independent/);
      assert.doesNotMatch(prompt(context), /Invented evidence|Outside the checkout/);
      return write("export const a = 7;\nexport const basis = 3;\n");
    },
    done([
      { path: "a.ts", quote: "export const a = 7;", observation: "The new value is seven." },
      { path: "a.ts", quote: "export const", observation: "An ambiguous source quote." },
    ]),
    context => {
      assert.match(prompt(context), /a\.ts:1-1.*The new value is seven/);
      assert.match(prompt(context), /b\.ts:1-1.*The adjacent value is independent/);
      assert.doesNotMatch(prompt(context), /initial value is four|ambiguous source quote/);
      return acceptAll(context);
    },
    context => {
      assert.doesNotMatch(prompt(context), /The initial value is four/);
      return fauxAssistantMessage(fauxToolCall("context_retrieve", { id: earlier }, { id: "history" }), { stopReason: "toolUse" });
    },
    context => {
      assert.match(JSON.stringify(context.messages.filter(message => message.role === "toolResult")), /The initial value is four/);
      return done();
    },
  ]);
  const result = await (await startRepository("pi-task-driven", config, { repo, task: "Update the value", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const taskMap = JSON.parse(await readFile(join(result.directory, "attempts", "initial", "ledger", "task-map.json"), "utf8"));
  assert.deepEqual(taskMap.findings.map(({ observation }: { observation: string }) => observation),
    ["The adjacent value is independent.", "The initial value is four.", "The new value is seven."]);
  assert.notEqual(taskMap.findings[1].source.sha256, taskMap.findings[2].source.sha256);
  assert.equal(taskMap.candidateSha256, (result.summary as { candidateSha256: string }).candidateSha256);
  const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const lastHandoff = events.find(event => event.type === "system_control_handoff" && event.role === "worker:3");
  assert.deepEqual(lastHandoff.staleFindings, [earlier]);
});
