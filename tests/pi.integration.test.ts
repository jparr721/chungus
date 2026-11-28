import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FauxResponseFactory, Message } from "@earendil-works/pi-ai";
import type { RoleTools } from "../src/pi/session.ts";
import { parseConfig } from "../src/config.ts";
import { BudgetExhausted, startRun } from "../src/run.ts";

test("Pi 1.7.0: real Agent, registry, faux requests, model override and projection gates", async (t) => {
  // Only skip absent top-level dependencies. Broken installs, wrong versions and API drift must fail.
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent"]) {
    try { import.meta.resolve(dependency); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
      t.skip(`Pinned Pi packages are not installed (${dependency})`);
      return;
    }
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for Pi integration fixtures"); });
  const [{ fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore, PI_AI_VERSION, createProvider },
    { ModelRuntime, ModelRegistry }, { createPiSession, resolvePiSession, createPiRoleRunner }, { createDecisionRanker }] = await Promise.all([
    import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent"), import("../src/pi/session.ts"), import("../src/decision.ts"),
  ]);
  assert.equal(PI_AI_VERSION, "1.7.0");
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const provider = "chungus-fixture-faux";
  const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const faux = fauxProvider({ provider, models: [{ id: "base", cost }, { id: "worker", reasoning: true, cost }] });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const host = createPiSession(registry, registry.find(provider, "base")!, "off");
  assert.throws(() => resolvePiSession(host, { provider, id: "base", thinkingLevel: "high" }), /not supported/);
  assert.throws(() => resolvePiSession(host, { provider, id: "missing" }), /not in Pi's catalog/);
  const models = { roles: { worker: { provider, id: "worker", thinkingLevel: "low" as const } } };
  const output = await mkdtemp(join(tmpdir(), "chungus-pi-integration-"));
  t.after(() => rm(output, { recursive: true, force: true }));

  const tools: RoleTools = [{ name: "fixture_read", label: "Read fixture", description: "Return an offline observation",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: "raw observation" }], details: {} }) }];
  const seen: { messages: Message[]; model: string; continuation?: boolean; retries?: number }[] = [];
  const originals: string[][] = [];
  const record = (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
    (context, options, _state, model) => {
      seen.push({ messages: structuredClone(context.messages), model: model.id, continuation: options?.disableContinuation, retries: options?.maxRetries });
      return reply;
    };
  const toolReply = (id: string) => fauxAssistantMessage(fauxToolCall("fixture_read", {}, { id }), { stopReason: "toolUse" });
  faux.setResponses([record(toolReply("first")), record(toolReply("second")), record(fauxAssistantMessage("finished"))]);
  const run = await startRun("pi-task-driven", parseConfig({ output, maxCalls: 5 }), {}, async (context) => {
    const runner = createPiRoleRunner(host, context, models, true);
    return runner({ role: "worker:1", cwd: output, prompt: "Use the fixture", instructions: ["Keep this instruction"], tools,
      signal: context.signal, projectContext: (request) => {
        originals.push(request.messages.flatMap((message) => message.role === "toolResult"
          ? message.content.flatMap((part) => part.type === "text" ? [part.text] : []) : []));
        return { ...request, messages: request.messages.map((message) => message.role === "toolResult"
          ? { ...message, content: [{ type: "text" as const, text: "masked observation" }] } : message) };
      } });
  });
  const result = await run.result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.equal(result.summary, "finished");
  assert.deepEqual(originals, [[], ["raw observation"], ["raw observation", "raw observation"]]);
  assert.deepEqual(seen.map(({ model, continuation, retries }) => [model, !!continuation, retries]),
    [["worker", false, 0], ["worker", true, 0], ["worker", true, 0]]);
  for (const messages of seen.map(({ messages }) => messages)) {
    assert.equal(messages[0]?.role, "system");
    assert.match(JSON.stringify(messages[0]), /Keep this instruction/);
    const calls = new Set(messages.flatMap((message) => message.role === "assistant"
      ? message.content.flatMap((part) => part.type === "toolCall" ? [part.id] : []) : []));
    for (const message of messages) if (message.role === "toolResult") {
      assert.ok(calls.has(message.toolCallId));
      assert.deepEqual(message.content, [{ type: "text", text: "masked observation" }]);
    }
  }

  // Agent's lifecycle may translate stream failures into messages; the original gate must survive.
  const blocked = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(host, context)({ role: "planner", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal, projectContext: () => { throw new BudgetExhausted("projection budget fixture"); } }));
  assert.equal((await blocked.result).state, "budget_exhausted");
  assert.equal(faux.state.callCount, 3);

  // Real native classifier registry path using a locally scripted provider, not the chat faux transport.
  const classifierProvider = "chungus-fixture-classifier";
  runtime.registerNativeProvider(createProvider({ id: classifierProvider, auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: {} }) } },
    models: [{ type: "classifier", api: "fixture-decision", provider: classifierProvider, id: "rank", name: "Fixture ranker",
      baseUrl: "http://localhost:0", input: ["text"], cost, contextWindow: 1024 }],
    classifiers: { "fixture-decision": { async classify(model, context) {
      return { api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
        answers: Object.fromEntries(Object.keys(context.questions).map((id) => [id, { type: "bool" as const, probability: 0.8 }])) };
    } } } }));
  const ranked = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) => {
    const rank = createDecisionRanker(host, context, { mode: "native-classifier", model: { provider: classifierProvider, id: "rank" },
      maxCalls: 1, threshold: 0.5 })!;
    return rank("next_action", "Fixture task", [{ id: "candidate", text: "Fixture candidate" }], context.signal);
  });
  const rankedResult = await ranked.result;
  assert.equal(rankedResult.state, "completed");
  assert.deepEqual(rankedResult.summary, { candidate: 0.8 });

  // End-to-end repository scheduling and tool/patch adapter, retaining the original checkout.
  const { startRepository } = await import("../src/pi/repository.ts");
  const source = join(output, "source");
  await mkdir(join(source, "src"), { recursive: true });
  const original = join(source, "src", "value.txt");
  await writeFile(original, "before\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template="); git("add", "src"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify({ plan: "Update the file", tasks: [{ id: "update", description: "Update value", dependsOn: [] }] })),
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "src/value.txt", text: "after\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ status: "done", notes: "Updated", summary: "Changed the text" })),
  ]);
  const repositoryRun = await startRepository("pi-task-driven", parseConfig({ output, maxCalls: 5, models, repo: { allowedPaths: ["src"] },
    research: { context: { selection: "heuristic", retrieve: true } } }), { repo: source, task: "Update the value", pi: host });
  const repositoryResult = await repositoryRun.result;
  assert.equal(repositoryResult.state, "completed", JSON.stringify(repositoryResult.summary));
  assert.equal((repositoryResult.summary as { termination: string }).termination, "tasks_done_unverified");
  assert.match(await readFile(join(repositoryResult.directory, "attempts", "initial", "candidate", "change.patch"), "utf8"), /\+after/);
  assert.equal(await readFile(original, "utf8"), "before\n");
  assert.equal(git("status", "--porcelain"), "");
});
