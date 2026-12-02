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
import { sha256 } from "../src/storage/runs.ts";

test("Pi 1.7.0: real Agent, registry, faux requests, model override and projection gates", async (t) => {
  // Only skip absent top-level dependencies. Broken installs, wrong versions and API drift must fail.
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent"]) {
    try { import.meta.resolve(dependency); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || process.env.CI) throw error;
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
  const faux = fauxProvider({ provider, models: [{ id: "base", cost }, { id: "worker", reasoning: true, cost },
    { id: "small-window", contextWindow: 40_000, cost }] });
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
    return (await runner({ role: "worker:1", cwd: output, prompt: "Use the fixture", instructions: ["Keep this instruction"], tools,
      signal: context.signal, projectContext: (request) => {
        originals.push(request.messages.flatMap((message) => message.role === "toolResult"
          ? message.content.flatMap((part) => part.type === "text" ? [part.text] : []) : []));
        return { ...request, messages: request.messages.map((message) => message.role === "toolResult"
          ? { ...message, content: [{ type: "text" as const, text: "masked observation" }] } : message) };
      } })).text.trim();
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

  // A settled-budget violation cannot execute the tool request the provider already emitted.
  let executed = 0;
  faux.setResponses([toolReply("over-budget")]);
  const overBudget = await startRun("pi-task-driven", parseConfig({ output, maxTokens: 1 }), {}, async (context) =>
    createPiRoleRunner(host, context)({ role: "worker", cwd: output, prompt: "Read the fixture only if admitted", instructions: [],
      tools: [{ ...tools[0]!, execute: async () => { executed++; return { content: [{ type: "text", text: "unexpected" }], details: {} }; } }], signal: context.signal }));
  assert.equal((await overBudget.result).state, "budget_exhausted");
  assert.equal(executed, 0);

  // Provider failures without valid usage must not masquerade as a budget
  // exhaustion (which would permit a model failure grade from a partial run).
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "offline fixture provider failure" })]);
  const providerFailure = await startRun("pi-standard", parseConfig({ output, maxTokens: 10, maxCostUsd: 0.01 }), {}, async (context) =>
    createPiRoleRunner(host, context, undefined, true)({ role: "standard", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal }));
  assert.equal((await providerFailure.result).state, "infra_error", "a non-retryable provider error is not a provider failure");

  // Transient provider failures are recovered exactly as standalone Pi's AgentSession does by default:
  // drop the failed reply, back off, continue; at most three consecutive retries (pi-coding-agent retry defaults).
  const quick = { maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 };
  const throttled = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded, retry later" });
  const retrySeen: Message[][] = [];
  const recordRetry = (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => (context) => {
    retrySeen.push(structuredClone(context.messages)); return reply; };
  faux.setResponses([recordRetry(throttled()), recordRetry(fauxAssistantMessage("recovered"))]);
  const recovered = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    (await createPiRoleRunner(host, context, undefined, true, quick)({ role: "standard", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal })).text.trim());
  const recoveredResult = await recovered.result;
  assert.equal(recoveredResult.state, "completed", JSON.stringify(recoveredResult.summary));
  assert.equal(recoveredResult.summary, "recovered");
  assert.equal(retrySeen.length, 2);
  assert.ok(!retrySeen[1]!.some((message) => message.role === "assistant"), "the failed reply is not sent back to the model");
  const recoveredEvents = (await readFile(join(recovered.directory, "events.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(recoveredEvents.filter(({ type }) => type === "provider_retry").map(({ attempt }) => attempt), [1]);

  faux.setResponses([throttled(), throttled(), throttled(), throttled(), fauxAssistantMessage("never reached")]);
  const callsBefore = faux.state.callCount;
  const exhausted = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(host, context, undefined, true, quick)({ role: "standard", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal }));
  assert.equal((await exhausted.result).state, "provider_error", "a transient failure whose retries ran out is a provider failure");
  assert.equal(faux.state.callCount - callsBefore, 4, "one request and three retries, like standalone Pi");

  // Retries that end on a non-retryable reply are not a provider failure: the last reply decides.
  faux.setResponses([throttled(), throttled(), throttled(),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" }), fauxAssistantMessage("never reached")]);
  const mixedBefore = faux.state.callCount;
  const mixed = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(host, context, undefined, true, quick)({ role: "standard", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal }));
  assert.equal((await mixed.result).state, "infra_error", "a non-retryable last reply after retries is not a provider failure");
  assert.equal(faux.state.callCount - mixedBefore, 4);

  // A cancel during the retry wait is a cancellation, not a provider failure.
  const slow = { maxRetries: 3, baseDelayMs: 5_000, maxAgentDelayMs: 5_000 };
  let cancelWaiting = () => {};
  faux.setResponses([() => { setTimeout(() => cancelWaiting(), 200); return throttled(); }, fauxAssistantMessage("never reached")]);
  const waitingBefore = faux.state.callCount;
  const waiting = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(host, context, undefined, true, slow)({ role: "standard", cwd: output, prompt: "Fixture", instructions: [], tools: [],
      signal: context.signal }));
  cancelWaiting = () => waiting.cancel();
  assert.equal((await waiting.result).state, "cancelled");
  assert.equal(faux.state.callCount - waitingBefore, 1, "cancelled before the retry was sent");
  const waitingEvents = (await readFile(join(waiting.directory, "events.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(waitingEvents.filter(({ type }) => type === "provider_retry").map(({ attempt }) => attempt), [1], "cancelled in the retry wait");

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

  // End-to-end repository scheduling and tool/patch adapter. Chungus edits the checkout itself, so each run
  // resets it to the commit before the next one starts.
  const { startRepository } = await import("../src/pi/repository.ts");
  const source = join(output, "source");
  await mkdir(join(source, "src"), { recursive: true });
  const original = join(source, "src", "value.txt");
  await writeFile(original, "before\n");
  await writeFile(join(source, "src", "setup.txt"), "committed\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template="); git("add", "src"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  const reset = async () => {
    git("checkout", "--", "."); git("clean", "-fdq");
    assert.equal(await readFile(original, "utf8"), "before\n");
    assert.equal(git("status", "--porcelain"), "");
  };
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
  await reset();

  // Invalid model metadata is a measured failed attempt, not an evaluator outage.
  // A malformed second worker may not replace the last previously accepted patch.
  const protocolConfig = parseConfig({ output, maxCalls: 12, repo: { allowedPaths: ["src"] } });
  faux.setResponses([fauxAssistantMessage("not json")]);
  const invalidPlanner = await startRepository("pi-task-driven", protocolConfig,
    { repo: source, task: "Update the value", pi: host });
  const invalidPlannerResult = await invalidPlanner.result;
  assert.equal(invalidPlannerResult.state, "completed");
  assert.equal((invalidPlannerResult.summary as { termination: string }).termination, "protocol_error");
  assert.equal((invalidPlannerResult.summary as { candidateSha256: string | null }).candidateSha256, null);
  assert.equal((invalidPlannerResult.summary as { protocolError: { role: string } }).protocolError.role, "planner");

  faux.setResponses([
    fauxAssistantMessage(JSON.stringify({ plan: "Update value", tasks: [{ id: "first", description: "Update value", dependsOn: [] },
      { id: "second", description: "Review value", dependsOn: ["first"] }] })),
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "src/value.txt", text: "accepted\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ status: "done", notes: "Updated", summary: "First edit" })),
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "src/value.txt", text: "unaccepted\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(JSON.stringify({ status: "unknown" })),
  ]);
  const badWorker = await startRepository("pi-task-driven", protocolConfig,
    { repo: source, task: "Update the value", pi: host });
  const badWorkerResult = await badWorker.result;
  assert.equal(badWorkerResult.state, "completed", JSON.stringify(badWorkerResult.summary));
  assert.equal((badWorkerResult.summary as { termination: string }).termination, "protocol_error");
  assert.equal((badWorkerResult.summary as { protocolError: { role: string } }).protocolError.role, "worker:2");
  const protocolCandidate = await readFile(join(badWorkerResult.directory, "attempts", "initial", "candidate", "change.patch"), "utf8");
  assert.match(protocolCandidate, /\+accepted/);
  assert.doesNotMatch(protocolCandidate, /\+unaccepted/);
  assert.equal((badWorkerResult.summary as { candidateSha256: string }).candidateSha256, sha256(protocolCandidate));
  await reset();

  // A plain Pi agent interrupted after a settled tool batch must submit its candidate too.
  faux.setResponses([fauxAssistantMessage(fauxToolCall("repo_write", { path: "src/value.txt", text: "budgeted\n" }), { stopReason: "toolUse" })]);
  const cappedRepo = await startRepository("pi-standard", parseConfig({ output, maxCalls: 1, repo: { allowedPaths: ["src"] } }),
    { repo: source, task: "Update the value", pi: host });
  const cappedResult = await cappedRepo.result;
  assert.equal(cappedResult.state, "budget_exhausted");
  const patch = await readFile(join(cappedResult.directory, "attempts", "initial", "candidate", "change.patch"), "utf8");
  assert.match(patch, /\+budgeted/);
  assert.equal((cappedResult.summary as { candidateSha256: string }).candidateSha256, sha256(patch));
  await reset();

  // A per-role tool budget still applies when a larger per-slot budget is configured alongside it.
  const readValue = () => fauxAssistantMessage(fauxToolCall("repo_read", { path: "src/value.txt" }), { stopReason: "toolUse" });
  faux.setResponses([readValue(), readValue(), fauxAssistantMessage("finished")]);
  const roleBudget = await startRepository("pi-standard", parseConfig({ output,
    repo: { allowedPaths: ["src"], maxToolCallsPerRole: 1, maxToolCallsPerSlot: 100 } }), { repo: source, task: "Read the value", pi: host });
  const roleBudgetResult = await roleBudget.result;
  assert.equal(roleBudgetResult.state, "budget_exhausted", JSON.stringify(roleBudgetResult.summary));
  assert.match(String((roleBudgetResult.summary as { reason?: string }).reason), /Tool call ceiling reached for standard/);

  // A long role keeps working past its context window: the oldest tool outputs are masked, like Pi's compaction trigger.
  const bigTools: RoleTools = [{ name: "big_read", label: "Read a large file", description: "Return a large offline observation",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async (id) => ({ content: [{ type: "text", text: `${id} ` + "y".repeat(40_000) }], details: {} }) }];
  const windowRequests: Message[][] = [];
  const windowReply = (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
    (context) => { windowRequests.push(structuredClone(context.messages)); return reply; };
  faux.setResponses(["w1", "w2", "w3"].map((id) => windowReply(fauxAssistantMessage(fauxToolCall("big_read", {}, { id }), { stopReason: "toolUse" })))
    .concat(windowReply(fauxAssistantMessage("read everything"))));
  const windowRun = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) => {
    const runner = createPiRoleRunner(host, context, { roles: { worker: { provider, id: "small-window" } } }, true);
    return runner({ role: "worker:1", cwd: output, prompt: "Read the files", instructions: [], tools: bigTools, signal: context.signal });
  });
  const windowResult = await windowRun.result;
  assert.equal(windowResult.state, "completed", JSON.stringify(windowResult.summary));
  const last = JSON.stringify(windowRequests.at(-1));
  assert.match(last, /Observation masked/);
  assert.match(last, /w3 y{100}/, "the newest tool output reaches the model intact");

  // A provider failure explains itself in the run outcome without leaking credentials.
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Incorrect API key provided: sk-proj-abc123SECRET" })]);
  const failingRun = await startRepository("pi-standard", parseConfig({ output, maxCalls: 3, repo: { allowedPaths: ["src"] } }),
    { repo: source, task: "Update the value", pi: host });
  const failedResult = await failingRun.result;
  assert.equal(failedResult.state, "infra_error");
  const failureReason = (failedResult.summary as { reason: string }).reason;
  assert.match(failureReason, /401 Incorrect API key provided/);
  assert.doesNotMatch(failureReason, /abc123SECRET/);

  // A standard role is bounded by its model-call budget, not by a hidden default tool-call ceiling.
  faux.setResponses([
    ...Array.from({ length: 25 }, (_, i) =>
      fauxAssistantMessage(fauxToolCall("repo_list", {}, { id: `list-${i}` }), { stopReason: "toolUse" })),
    fauxAssistantMessage(fauxToolCall("repo_write", { path: "src/value.txt", text: "standard candidate\n" }, { id: "write" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Changed the value"),
  ]);
  const standardRun = await startRepository("pi-standard", parseConfig({ output, maxCalls: 30, repo: { allowedPaths: ["src"] } }),
    { repo: source, task: "Update the value", pi: host });
  const standardResult = await standardRun.result;
  assert.equal(standardResult.state, "completed", JSON.stringify(standardResult.summary));
  assert.match(await readFile(join(standardResult.directory, "attempts", "initial", "candidate", "change.patch"), "utf8"), /\+standard candidate/);

  // The original GVS5H sequence must retain its completed code checkpoint after an equal call cutoff.
  const { startReference } = await import("../src/run-reference.ts");
  const taskFile = join(output, "reference-task.txt");
  await writeFile(taskFile, "Print the integer one.");
  faux.setResponses([
    fauxAssistantMessage("### PLAN\nWrite the code\n### TASKS\n- Write solution"),
    fauxAssistantMessage("### NOTES\nUse print\n### NEXT\n- Write solution"),
    fauxAssistantMessage("### STATUS\ncontinue\n### NEXT\nWrite solution\n### TASKS\n- [todo] Write solution"),
    fauxAssistantMessage("### STATUS\ndone\n### CODE\n\x60\x60\x60python\nprint(1)\n\x60\x60\x60\n### NOTES\nDone"),
  ]);
  const cappedReference = await startReference("gvs5h-v2", parseConfig({ output, maxCalls: 4 }), { taskFile, pi: host });
  const referenceResult = await cappedReference.result;
  assert.equal(referenceResult.state, "budget_exhausted", JSON.stringify(referenceResult.summary));
  const code = await readFile(join(referenceResult.directory, "attempts", "initial", "candidate", "solution.py"), "utf8");
  assert.equal(code, "print(1)");
  assert.equal((referenceResult.summary as { candidateSha256: string }).candidateSha256, sha256(code));
});
