import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { startRun } from "../src/run.ts";
import { createPiRoleRunner, createPiSession } from "../src/pi/session.ts";
import type { PiSession, RoleSessionInput, RoleTools } from "../src/pi/session.ts";

async function setup(t: TestContext) {
  const provider = "role-runner-fixture";
  const faux = fauxProvider({ provider, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const output = await mkdtemp(join(tmpdir(), "chungus-role-runner-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  return { faux, pi: createPiSession(registry, registry.find(provider, "model")!, "off"), output };
}

/** The run's recorded role session start and request receipts. */
async function recorded(directory: string): Promise<{ session: Record<string, unknown>; receipts: Record<string, unknown>[] }> {
  const events = (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const session = events.find(({ type }) => type === "role_session_start");
  assert.ok(session);
  return { session, receipts: events.filter(({ type }) => type === "inference_end") };
}

function systemText(context: Context): string {
  return context.messages.flatMap((message) => message.role === "system" ? [String(message.content)] : []).join("\n");
}

const noopTool: RoleTools[number] = { name: "read_note", label: "Read note", description: "Return a note",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => ({ content: [{ type: "text", text: "note" }], details: undefined }) };

test("a role without tools sees exactly its system prompt; temperature reaches the provider; the stop reason comes back", async (t) => {
  const { faux, pi, output } = await setup(t);
  const seen: { context: Context; options: SimpleStreamOptions | undefined }[] = [];
  faux.setResponses([(context, options) => { seen.push({ context, options }); return fauxAssistantMessage("  partial\n", { stopReason: "length" }); }]);
  const input = (signal: AbortSignal): RoleSessionInput =>
    ({ role: "worker:1", prompt: "Solve", systemPrompt: "Paper system.", instructions: [], tools: [], signal, temperature: 0.3 });
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) => createPiRoleRunner(pi, context)(input(context.signal)));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
  assert.deepEqual(outcome.summary, { text: "  partial\n", stopReason: "length" });
  assert.equal(seen[0]!.options?.temperature, 0.3);
  assert.equal(systemText(seen[0]!.context), "Paper system.");
  const { session, receipts } = await recorded(outcome.directory);
  assert.equal(session.temperature, 0.3, "the role session records the temperature it requested");
  assert.deepEqual(receipts.map(({ requestedTemperature }) => requestedTemperature), [0.3], "every request receipt records the requested temperature");
});

// A checkout's folder is often named after its project (/ruff holds crates/ruff_linter): its name in the task, patch or
// notes is the project's own text, and a role reads it exactly as written.
test("a role's prompts reach the model unchanged, even where they name the checkout's folder", async (t) => {
  const { faux, pi, output } = await setup(t);
  const seen: Context[] = [];
  faux.setResponses([(context) => { seen.push(context); return fauxAssistantMessage("done"); }]);
  const prompt = `Fix ${output}/crates${output}_linter/src/lib.rs`;
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "worker:1", prompt, systemPrompt: `Work in ${output}.`, instructions: [],
      tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
  assert.equal(systemText(seen[0]!), `Work in ${output}.`);
  assert.equal(seen[0]!.messages.filter((message) => message.role === "user").map((message) =>
    typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "").join("")).join(""), prompt);
});

test("without a temperature none is sent; a role with tools sees exactly its system prompt and the project's instructions", async (t) => {
  const { faux, pi, output } = await setup(t);
  const seen: { context: Context; options: SimpleStreamOptions | undefined }[] = [];
  faux.setResponses([(context, options) => { seen.push({ context, options }); return fauxAssistantMessage("done"); }]);
  const tools = [noopTool];
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", systemPrompt: "Edit.", instructions: ["Project note."],
      tools, signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
  assert.deepEqual(outcome.summary, { text: "done", stopReason: "stop" });
  assert.equal(seen[0]!.options && "temperature" in seen[0]!.options, false);
  // What a mode tells a role about its tools is part of the system prompt the mode gives it; the runner adds nothing.
  assert.equal(systemText(seen[0]!.context), "Edit.\n\nProject note.");
  const { session, receipts } = await recorded(outcome.directory);
  assert.equal("temperature" in session, false, "no temperature requested, none recorded");
  assert.equal(receipts.length, 1);
  assert.equal("requestedTemperature" in receipts[0]!, false);
});

test("a reply that never settled (deferred) is not returned as the role's answer", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("not yet", { stopReason: "deferred" })]);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "infra_error", JSON.stringify(outcome.summary));
  assert.match(String((outcome.summary as { reason: string }).reason), /did not settle with a usable response \(stopReason: deferred\)/);
});

test("a reply that never settled is a transport failure, never a budget stop", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("not yet ".repeat(50), { stopReason: "deferred" })]);
  const run = await startRun("pi-standard", parseConfig({ output, maxTokens: 1 }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "infra_error", JSON.stringify(outcome.summary));
  const { receipts } = await recorded(outcome.directory);
  assert.deepEqual(receipts.map(({ transportFailure }) => transportFailure), [true]);
});

/** The run folder's saved replies, by path relative to the run directory. */
async function savedReplies(directory: string): Promise<Record<string, string>> {
  const names = await readdir(join(directory, "replies")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Object.fromEntries(await Promise.all(names.map(async (name) =>
    [`replies/${name}`, await readFile(join(directory, "replies", name), "utf8")] as const)));
}

test("a role's reply is saved untrimmed in the run folder under a file-safe name, and its receipt points at it", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("  partial\n", { stopReason: "length" })]);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard:repair-2", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
  const { receipts } = await recorded(outcome.directory);
  assert.deepEqual(receipts.map(({ replyPath }) => replyPath), ["replies/000001-standard%3Arepair-2.txt"]);
  assert.deepEqual(await savedReplies(outcome.directory), { "replies/000001-standard%3Arepair-2.txt": "  partial\n" });
});

test("a reply that did not settle is saved too when it has text", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("not yet", { stopReason: "deferred" })]);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "infra_error", JSON.stringify(outcome.summary));
  const { receipts } = await recorded(outcome.directory);
  assert.deepEqual(receipts.map(({ replyPath, transportFailure }) => ({ replyPath, transportFailure })),
    [{ replyPath: "replies/000001-standard.txt", transportFailure: true }]);
  assert.deepEqual(await savedReplies(outcome.directory), { "replies/000001-standard.txt": "not yet" });
});

test("a request cancelled mid-reply still saves the text it got", async (t) => {
  const { pi, output } = await setup(t);
  let handle: { cancel(): void } | undefined;
  let started!: () => void;
  const runStarted = new Promise<void>((resolve) => { started = resolve; });
  // The provider has sent "half" when the run is cancelled; it then ends the reply as aborted, as pi-ai does.
  const stream: PiSession["stream"] = (model) => {
    const events = createAssistantMessageEventStream();
    void runStarted.then(() => {
      handle!.cancel();
      const partial = { ...fauxAssistantMessage("half"), api: model.api, provider: model.provider, model: model.id,
        stopReason: "aborted" as const, errorMessage: "Request was aborted" };
      events.push({ type: "error", reason: "aborted", error: partial });
      events.end(partial);
    });
    return events;
  };
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner({ ...pi, stream }, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  handle = run;
  started();
  const outcome = await run.result;
  assert.equal(outcome.state, "cancelled", JSON.stringify(outcome.summary));
  assert.deepEqual(await savedReplies(outcome.directory), { "replies/000001-standard.txt": "half" });
});

test("a reply without text creates no file and its receipt has no replyPath", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("")]);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal }));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
  assert.deepEqual(outcome.summary, { text: "", stopReason: "stop" });
  const { receipts } = await recorded(outcome.directory);
  assert.equal(receipts.length, 1);
  assert.equal("replyPath" in receipts[0]!, false);
  assert.deepEqual(await savedReplies(outcome.directory), {});
});

test("a reply that cannot be saved fails the run with a plain message", async (t) => {
  const { faux, pi, output } = await setup(t);
  faux.setResponses([fauxAssistantMessage("answer")]);
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) => {
    // A file where the replies folder belongs: saving any reply must fail.
    await writeFile(join(context.store.directory, "replies"), "");
    return createPiRoleRunner(pi, context)({ role: "standard", prompt: "Go", instructions: [], tools: [], signal: context.signal });
  });
  const outcome = await run.result;
  assert.equal(outcome.state, "infra_error", JSON.stringify(outcome.summary));
  assert.match(String((outcome.summary as { reason: string }).reason), /^Could not save the standard reply to replies\/000001-standard\.txt: /);
});

test("a Pi session carries Pi's shell settings, for the roles' bash, and only those that are set", () => {
  const registry = { streamSimple: () => undefined } as unknown as Parameters<typeof createPiSession>[0];
  const model = { provider: "fixture", id: "model" } as Parameters<typeof createPiSession>[1];
  const settings = (commandPrefix?: string, shellPath?: string) => ({ getShellCommandPrefix: () => commandPrefix, getShellPath: () => shellPath });
  assert.deepEqual(createPiSession(registry, model, "off", settings("source .venv/bin/activate")).shell, { commandPrefix: "source .venv/bin/activate" });
  assert.deepEqual(createPiSession(registry, model, "off", settings(undefined, "/bin/zsh")).shell, { shellPath: "/bin/zsh" });
  assert.equal(createPiSession(registry, model, "off", settings()).shell, undefined);
  assert.equal(createPiSession(registry, model, "off").shell, undefined);
});
