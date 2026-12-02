import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AssistantMessage, FauxResponseFactory } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { startRun } from "../src/run.ts";
import type { RunOutcome } from "../src/run.ts";
import { startRepository } from "../src/pi/repository.ts";
import type { RepositoryMode } from "../src/pi/repository.ts";
import { createPiRoleRunner, createPiSession, RoleSessionRecorder } from "../src/pi/session.ts";
import type { RoleTools } from "../src/pi/session.ts";
import { RunStore, sha256 } from "../src/storage/runs.ts";

type Event = Record<string, unknown> & { type: string };
type Faux = ReturnType<typeof fauxProvider>;

async function fauxPi() {
  const provider = "tool-recording-fixture";
  const faux = fauxProvider({ provider, models: [{ id: "model" }, { id: "small-window", contextWindow: 40_000 }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  return { faux, pi: createPiSession(registry, registry.find(provider, "model")!, "off"), provider };
}

async function temporary(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Exactly what the provider received, minus the wall-clock metadata (`timestamp`, `durationMs`) no provider sends a model. */
function visible(context: unknown): string {
  return JSON.stringify(context, (key, value) => key === "timestamp" || key === "durationMs" ? undefined : value);
}

/** Queue replies and capture every request the model receives, byte for byte. */
function script(faux: Faux, replies: readonly AssistantMessage[]): string[] {
  const requests: string[] = [];
  faux.setResponses(replies.map((reply): FauxResponseFactory => (context) => { requests.push(visible(context)); return reply; }));
  return requests;
}

/** Run with the recorder removed from the production path, so a comparison shows what recording changes. */
async function withoutRecorder<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  const stubs = [
    t.mock.method(RoleSessionRecorder.prototype, "start", async () => undefined),
    t.mock.method(RoleSessionRecorder.prototype, "observe", async () => undefined),
    t.mock.method(RoleSessionRecorder.prototype, "request", () => undefined),
    t.mock.method(RoleSessionRecorder.prototype, "end", () => undefined),
  ];
  try { return await run(); } finally { for (const stub of stubs) stub.mock.restore(); }
}

async function events(directory: string): Promise<Event[]> {
  return (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Event);
}

function artifact(directory: string, address: unknown): Promise<string> {
  assert.match(String(address), /^[a-f\d]{64}$/);
  return readFile(join(directory, "attempts", "initial", "artifacts", "ledger", String(address)), "utf8");
}

const recorded = (all: readonly Event[]) => all.filter(({ type }) =>
  type.startsWith("tool_call_") || type.startsWith("role_session_") || type === "tool_results_projected");
const calls = (message: AssistantMessage) => message.content.flatMap((part) => part.type === "toolCall" ? [part] : []);
const toolUse = (...parts: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(parts, { stopReason: "toolUse" });

/** Each tool result the model saw, by tool call ID, in the form the recorder stores it. */
function seenResults(requests: readonly string[]): Map<string, string> {
  const seen = new Map<string, string>();
  for (const request of requests) {
    for (const message of (JSON.parse(request) as { messages: { role: string; toolCallId?: string; content?: unknown }[] }).messages) {
      if (message.role !== "toolResult") continue;
      const content = message.content as { type: string; text?: string }[];
      seen.set(message.toolCallId!, content.length === 1 && content[0]!.type === "text" ? content[0]!.text! : JSON.stringify(content));
    }
  }
  return seen;
}

/** Every scripted tool call has one start and one end, in its role, with its exact arguments and the exact result the model saw. */
async function assertEveryCallRecorded(directory: string, all: readonly Event[], requests: readonly string[],
  script: readonly { role: string; reply: AssistantMessage }[]) {
  const starts = all.filter(({ type }) => type === "tool_call_start");
  const ends = all.filter(({ type }) => type === "tool_call_end");
  const expected = script.flatMap(({ role, reply }) => calls(reply).map((call) => ({ role, call })));
  assert.deepEqual(starts.map(({ role, toolCallId, toolName, arguments: args }) => ({ role, toolCallId, toolName, args })),
    expected.map(({ role, call }) => ({ role, toolCallId: call.id, toolName: call.name, args: call.arguments })));
  assert.deepEqual(ends.map(({ role, toolCallId }) => ({ role, toolCallId })), expected.map(({ role, call }) => ({ role, toolCallId: call.id })));
  const sessions = new Map(all.filter(({ type }) => type === "role_session_start").map(({ session, role }) => [session, role]));
  const seen = seenResults(requests);
  for (const [index, end] of ends.entries()) {
    assert.equal(sessions.get(end.session), end.role, "every call belongs to a recorded role session");
    assert.equal(starts[index]!.session, end.session);
    const text = seen.get(String(end.toolCallId));
    assert.ok(text !== undefined, `the model saw a result for ${String(end.toolCallId)}`);
    assert.equal(await artifact(directory, end.resultSha256), text, "the artifact is the full result the model saw");
    assert.equal(end.resultSha256, sha256(text));
    assert.equal(end.resultBytes, Buffer.byteLength(text, "utf8"));
  }
}

test("a role session records every tool call: arguments, timing, outcome and the full result, repeats included", async (t) => {
  const { faux, pi } = await fauxPi();
  const output = await temporary(t, "chungus-tool-recording-");
  const tools: RoleTools = [
    { name: "read_note", label: "Read note", description: "Return a note",
      parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" } }, required: ["path"], additionalProperties: false },
      execute: async (_id, args) => ({ content: [{ type: "text", text: `note at ${(args as { path: string }).path}\n` + "x".repeat(70_000) }], details: undefined }) },
    { name: "broken", label: "Broken", description: "Always fails",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => { throw new Error("broken tool fixture"); } },
  ];
  const replies = [
    toolUse(fauxToolCall("read_note", { path: "notes/a.md", offset: 3 }, { id: "c1" }),
      fauxToolCall("read_note", { path: "notes/a.md", offset: 3 }, { id: "c2" })),
    toolUse(fauxToolCall("broken", {}, { id: "c3" }), fauxToolCall("missing_tool", { anything: 1 }, { id: "c4" }),
      fauxToolCall("read_note", {}, { id: "c5" })),
    fauxAssistantMessage("done"),
  ];
  const requests = script(faux, replies);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "worker:1", cwd: output, prompt: "Read the notes", instructions: ["Fixture instruction"],
      tools, signal: context.signal }));
  const result = await run.result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const all = await events(result.directory);
  await assertEveryCallRecorded(result.directory, all, requests,
    replies.slice(0, 2).map((reply) => ({ role: "worker:1", reply })));

  const [session] = all.filter(({ type }) => type === "role_session_start");
  assert.ok(session);
  assert.match(String(session.session), /^[\da-f-]{36}$/);
  assert.deepEqual([session.role, session.provider, session.model, session.thinkingLevel, session.tools],
    ["worker:1", "tool-recording-fixture", "model", "off", ["read_note", "broken"]]);
  assert.equal(await artifact(result.directory, session.promptSha256), "Read the notes");
  assert.match(await artifact(result.directory, session.systemPromptSha256), /Fixture instruction/);

  const ends = new Map(all.filter(({ type }) => type === "tool_call_end").map((end) => [end.toolCallId, end]));
  const byCall = ["c1", "c2", "c3", "c4", "c5"].map((id) => { const end = ends.get(id); assert.ok(end, id); return end; });
  const [c1, c2, c3, c4, c5] = byCall;
  assert.deepEqual(byCall.map((end) => [end.index, end.status]),
    [[1, "ok"], [2, "ok"], [3, "error"], [4, "error"], [5, "error"]]);
  assert.equal(c2!.resultSha256, c1!.resultSha256, "an identical later result points at the existing artifact");
  assert.ok(Number(c1!.resultBytes) > 70_000, "the result is stored in full, beyond any display limit");
  assert.equal(c1!.error, null);
  assert.equal(c3!.error, "broken tool fixture");
  assert.equal(c4!.error, "Tool missing_tool not found");
  assert.match(String(c5!.error), /Validation failed for tool "read_note"/);
  assert.equal(typeof c3!.executeMs, "number", "a tool that ran and threw has an execution time");
  assert.deepEqual([c4!.executeMs, c5!.executeMs], [null, null], "calls the harness refused never executed");
  for (const end of byCall) {
    assert.ok(Date.parse(String(end!.startedAt)) <= Date.parse(String(end!.endedAt)));
    assert.ok(Number(end!.wallMs) >= 0);
    assert.ok(!("arguments" in end!), "arguments are recorded once, on the start event");
  }
  const [ended] = all.filter(({ type }) => type === "role_session_end");
  assert.deepEqual([ended?.session, ended?.role, ended?.toolCalls, ended?.outcome], [session.session, "worker:1", 5, "reply"]);
  for (const event of [...ends.values(), session, ended!]) assert.ok(!JSON.stringify(event).includes("x".repeat(1000)), "no result text inline in events");
});

test("recording changes nothing the model sees: requests and replies are byte-identical without the recorder", async (t) => {
  const { faux, pi } = await fauxPi();
  const tools: RoleTools = [{ name: "read_note", label: "Read note", description: "Return a note",
    parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
    execute: async (_id, args) => ({ content: [{ type: "text", text: `note at ${String((args as { path?: string }).path)}` }], details: undefined }) }];
  const replies = () => [
    toolUse(fauxToolCall("read_note", { path: "a" }, { id: "c1" }), fauxToolCall("read_note", { path: "a" }, { id: "c2" })),
    toolUse(fauxToolCall("missing_tool", {}, { id: "c3" })),
    fauxAssistantMessage("done"),
  ];
  async function session(): Promise<{ requests: string[]; result: RunOutcome; recorded: Event[] }> {
    const output = await temporary(t, "chungus-tool-identity-");
    const requests = script(faux, replies());
    const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
      createPiRoleRunner(pi, context)({ role: "standard", cwd: output, prompt: `Work in ${output}`, instructions: [], tools, signal: context.signal }));
    const result = await run.result;
    return { requests, result, recorded: recorded(await events(result.directory)) };
  }
  const withRecording = await session();
  const withoutRecording = await withoutRecorder(t, session);
  assert.equal(withRecording.result.state, "completed");
  assert.ok(withRecording.recorded.length > 0);
  assert.deepEqual(withoutRecording.recorded, [], "the comparison run had no recorder");
  assert.equal(withRecording.requests.length, 3);
  assert.deepEqual(withoutRecording.requests, withRecording.requests);
  assert.deepEqual(withoutRecording.result.summary, withRecording.result.summary);
});

test("a recording failure is recorded and never reaches the model or changes the role", async (t) => {
  const { faux, pi } = await fauxPi();
  const tools: RoleTools = [{ name: "read_note", label: "Read note", description: "Return a note",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: "note" }], details: undefined }) }];
  async function session() {
    const output = await temporary(t, "chungus-tool-failure-");
    const requests = script(faux, [toolUse(fauxToolCall("read_note", {}, { id: "c1" })), fauxAssistantMessage("done")]);
    const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
      createPiRoleRunner(pi, context)({ role: "standard", cwd: output, prompt: "Read", instructions: [], tools, signal: context.signal }));
    const result = await run.result;
    return { requests, result, all: await events(result.directory) };
  }
  const reference = await session();
  const stub = t.mock.method(RunStore.prototype, "artifact", async () => { throw new Error("disk full fixture"); });
  const failing = await session().finally(() => stub.mock.restore());
  assert.equal(failing.result.state, "completed", JSON.stringify(failing.result.summary));
  assert.deepEqual(failing.requests, reference.requests);
  assert.deepEqual(failing.result.summary, reference.result.summary);
  assert.deepEqual(failing.all.filter(({ type }) => type === "recording_error").map(({ stage, error }) => [stage, error]),
    [["role_session_start", "disk full fixture"], ["tool_call_end", "disk full fixture"]]);
  assert.deepEqual(failing.all.filter(({ type }) => type === "tool_call_start").map(({ toolCallId }) => toolCallId), ["c1"],
    "what could be recorded still is");
});

test("a request that withholds a recorded tool result from the model names the calls it changed", async (t) => {
  const { faux, pi, provider } = await fauxPi();
  const output = await temporary(t, "chungus-tool-projection-");
  const tools: RoleTools = [{ name: "big_read", label: "Read a large file", description: "Return a large observation",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async (id) => ({ content: [{ type: "text", text: `${id} ` + "y".repeat(40_000) }], details: undefined }) }];
  const requests = script(faux, ["w1", "w2", "w3"].map((id) => toolUse(fauxToolCall("big_read", {}, { id }))).concat(fauxAssistantMessage("read")));
  const run = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context, { roles: { worker: { provider, id: "small-window" } } })({ role: "worker:1", cwd: output,
      prompt: "Read the files", instructions: [], tools, signal: context.signal }));
  const result = await run.result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const all = await events(result.directory);
  const projected = all.filter(({ type }) => type === "tool_results_projected");
  assert.ok(projected.length > 0, "the context window guard changed at least one request");
  const [session] = all.filter(({ type }) => type === "role_session_start");
  const ends = new Map(all.filter(({ type }) => type === "tool_call_end").map((end) => [end.toolCallId, end]));
  for (const event of projected) {
    assert.equal(event.session, session!.session);
    assert.ok(Array.isArray(event.toolCallIds) && event.toolCallIds.length > 0);
    // The model's request carried something other than the recorded result for exactly these calls.
    const request = requests[Number(event.request) - 1]!;
    const seen = seenResults([request]);
    for (const [id, text] of seen) {
      const recordedText = await artifact(result.directory, ends.get(id)!.resultSha256);
      assert.equal((event.toolCallIds as string[]).includes(id), text !== recordedText, `${id} is listed only if the model saw it changed`);
    }
  }
  assert.ok(projected.some(({ toolCallIds }) => (toolCallIds as string[]).includes("w1")), "the oldest output was withheld");
});

async function repository(t: TestContext): Promise<{ repo: string; output: string }> {
  const root = await temporary(t, "chungus-tool-modes-");
  const repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "value.txt"), "before\n");
  await writeFile(join(repo, "src", "other.txt"), "other before\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      // The same commit in every trial, so two trials differ only by the recorder.
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
  git("init", "--quiet", "--template=");
  git("add", "src");
  git("commit", "--quiet", "-m", "fixture");
  return { repo, output: join(root, "runs") };
}

const json = (value: unknown) => fauxAssistantMessage(JSON.stringify(value));
const say = (text: string) => fauxAssistantMessage(text);
const read = (id: string, path = "src/value.txt") => fauxToolCall("repo_read", { path }, { id });
const write = (id: string, text: string) => fauxToolCall("repo_write", { path: "src/value.txt", text }, { id });

const modes: readonly { mode: RepositoryMode; config?: Record<string, unknown>; script: () => { role: string; reply: AssistantMessage }[] }[] = [
  { mode: "pi-standard", script: () => [
    { role: "standard", reply: toolUse(read("r1")) },
    { role: "standard", reply: toolUse(read("r2")) },
    { role: "standard", reply: toolUse(fauxToolCall("repo_search", { text: "before", path: "src", regex: false }, { id: "s1" }),
      fauxToolCall("repo_list", { path: "src", fileOffset: 0 }, { id: "l1" }), write("w1", "after\n")) },
    { role: "standard", reply: fauxAssistantMessage("Changed the value") },
  ] },
  { mode: "pi-single-budgeted", script: () => [
    { role: "standard", reply: toolUse(write("w1", "after\n")) },
    { role: "standard", reply: fauxAssistantMessage("Changed the value") },
    { role: "standard:review-2", reply: toolUse(read("r1")) },
    { role: "standard:review-2", reply: fauxAssistantMessage("The change is correct") },
  ] },
  // The paper's planning roles have no tools; its workers and finalizer have the file tools.
  { mode: "pi-gvs5h", config: { maxRounds: 1 }, script: () => [
    { role: "primary_plan", reply: say("### PLAN\nUpdate the value.\n### TASKS\n- Update value") },
    { role: "ideation", reply: say("### NOTES\n- **Value:** only one file holds it\n### NEXT\n- Update value") },
    { role: "primary_manage", reply: say("### STATUS\ncontinue\n### NEXT\nUpdate value\n### TASKS\n- [todo] Update value") },
    { role: "worker:1", reply: toolUse(fauxToolCall("repo_list", {}, { id: "l1" })) },
    { role: "worker:1", reply: toolUse(read("r1"), write("w1", "after\n")) },
    { role: "worker:1", reply: say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** updated\n### NEXT\nnone\n### STATUS\nsolved") },
    { role: "primary_manage", reply: say("### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Update value") },
  ] },
  { mode: "pi-task-driven", script: () => [
    { role: "planner", reply: toolUse(fauxToolCall("repo_list", {}, { id: "l1" })) },
    { role: "planner", reply: json({ plan: "Update the file", tasks: [{ id: "update", description: "Update value", dependsOn: [] }] }) },
    { role: "worker:1", reply: toolUse(read("r1"), write("w1", "after\n")) },
    { role: "worker:1", reply: json({ status: "done", notes: "Updated", summary: "Changed the value" }) },
  ] },
  { mode: "pi-task-driven", config: { research: { context: { selection: "heuristic", retrieve: true } } }, script: () => [
    { role: "planner", reply: toolUse(fauxToolCall("repo_list", {}, { id: "l1" })) },
    { role: "planner", reply: json({ plan: "Update the file", tasks: [{ id: "update", description: "Update value", dependsOn: [] }] }) },
    { role: "worker:1", reply: toolUse(read("r1"), read("r2"), write("w1", "after\n")) },
    { role: "worker:1", reply: json({ status: "done", notes: "Updated", summary: "Changed the value" }) },
  ] },
];

for (const { mode, config = {}, script: plan } of modes) {
  test(`${mode}${config.research ? " with research context" : ""} records every tool call of every role, and the model sees the same bytes without the recorder`, async (t) => {
    const { faux, pi } = await fauxPi();
    async function trial() {
      const { repo, output } = await repository(t);
      const steps = plan();
      const requests = script(faux, steps.map(({ reply }) => reply));
      const run = await startRepository(mode, parseConfig({ output, repo: { allowedPaths: ["src"] }, ...config }),
        { repo, task: "Update the value", pi });
      const result = await run.result;
      return { steps, requests, result, all: await events(result.directory) };
    }
    const recordedTrial = await trial();
    assert.equal(recordedTrial.result.state, "completed", JSON.stringify(recordedTrial.result.summary));
    assert.equal(recordedTrial.requests.length, recordedTrial.steps.length, "the scripted run used every reply");
    await assertEveryCallRecorded(recordedTrial.result.directory, recordedTrial.all, recordedTrial.requests, recordedTrial.steps);
    const roleCalls = recordedTrial.steps.map(({ role }) => role).filter((role, index, all) => role !== all[index - 1]);
    assert.deepEqual(recordedTrial.all.filter(({ type }) => type === "role_session_start").map(({ role }) => role), roleCalls,
      "one recorded session per role call, tool-less roles included");
    assert.deepEqual(recordedTrial.all.filter(({ type }) => type === "role_session_end").map(({ role, outcome }) => [role, outcome]),
      roleCalls.map((role) => [role, "reply"]));

    const bare = await withoutRecorder(t, trial);
    assert.deepEqual(recorded(bare.all), [], "the comparison run had no recorder");
    assert.deepEqual(bare.requests, recordedTrial.requests, "every request is byte-identical without the recorder");
    assert.deepEqual(bare.result.summary, recordedTrial.result.summary);
  });
}
