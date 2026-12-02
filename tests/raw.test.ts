import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import { singleRequest } from "../src/reference/prompts.ts";
import type { SampleResult } from "../src/reference/types.ts";
import { runRawResearch, startRawResearch } from "../src/run-raw.ts";
import { sha256 } from "../src/storage/runs.ts";

type Input = Parameters<typeof runRawResearch>[0];
type Ports = Parameters<typeof runRawResearch>[1];
const problem = "Return the integer one.";
const good = "print(1)", bad = "print(0)";
const publicSamples = [{ testtype: "stdin", input: "", output: "1" }];
const answer = (code: string) => `\x60\x60\x60python\n${code}\n\x60\x60\x60`;
const planner = JSON.stringify({ plan: "Plan", tasks: [{ id: "first", description: "Create a solution", dependsOn: [] },
  { id: "second", description: "Review it", dependsOn: ["first"] }] });
const worker = (code: string) => JSON.stringify({ status: "done", notes: "notes", summary: "summary" }) + "\n" + answer(code);
const finalizer = (code: string) => JSON.stringify({ notes: "notes", summary: "repair" }) + "\n" + answer(code);

function fixture(mode: Input["mode"], replies: readonly string[], overrides: Partial<Input> = {}) {
  const requests: Parameters<Ports["generate"]>[0][] = [];
  const checks: string[] = [];
  const revisions: { digest: string; parent: string; role: string }[] = [];
  const checkpoints: { phase: string; ledger: Readonly<Record<string, string>> }[] = [];
  const protocolFailures: { failure: Parameters<NonNullable<Ports["protocolFailure"]>>[0]; reply: string }[] = [];
  const input: Input = { mode, problem, maxCalls: 20, maxRounds: 4, publicSamples, signal: new AbortController().signal, ...overrides };
  const ports: Ports = {
    async generate(request) {
      requests.push(request);
      const text = replies[requests.length - 1];
      assert.ok(text !== undefined, "unexpected generation");
      return { text, finishReason: "stop" };
    },
    async verify(code, samples): Promise<SampleResult> {
      assert.deepEqual(samples, input.publicSamples);
      checks.push(code);
      return code === good ? { ran: true, passed: 1, total: 1, fail: null }
        : { ran: true, passed: 0, total: 1, fail: { input: "", expected: "1", got: "0" } };
    },
    async revision(candidate, parent, role) { revisions.push({ digest: candidate.digest, parent, role }); },
    async checkpoint(phase, ledger) { checkpoints.push({ phase, ledger }); },
    async protocolFailure(failure, reply) { protocolFailures.push({ failure, reply }); },
  };
  return { input, ports, requests, checks, revisions, checkpoints, protocolFailures, run: () => runRawResearch(input, ports) };
}

test("single-budgeted starts from exactly the paper single request and repairs only public failures", async () => {
  const f = fixture("single-budgeted", [answer(bad), answer(good)]);
  const result = await f.run();
  assert.deepEqual(f.requests[0], singleRequest(problem));
  assert.deepEqual(f.requests.map(({ role }) => role), ["single", "single"]);
  assert.match(f.requests[1]!.messages[1]!.content, /print\(0\)/);
  assert.match(f.requests[1]!.messages[1]!.content, /SAMPLE TESTS: FAILED/);
  assert.deepEqual(f.checks, [bad, good]);
  assert.equal(result.candidate.code, good);
  assert.equal(result.candidate.digest, sha256(good));
  assert.equal(result.rounds, 1);
  assert.equal(result.calls, 2);
  assert.equal(result.termination, "repaired");
  assert.equal(result.status, "not_graded");
  assert.deepEqual(f.revisions, [{ digest: sha256(bad), parent: sha256(""), role: "single" },
    { digest: sha256(good), parent: sha256(bad), role: "single_repair" }]);
});

test("without a round setting, budgeted repair keeps its default and task-driven has no round cap", async () => {
  const repair = fixture("single-budgeted", [answer(bad), answer(good)], { maxRounds: undefined });
  assert.equal((await repair.run()).candidate.code, good);
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, description: `Step ${i}`, dependsOn: [] }));
  const planned = fixture("task-driven-raw", [JSON.stringify({ plan: "Plan", tasks }), ...tasks.map(() => worker(good))],
    { maxRounds: undefined });
  const result = await planned.run();
  assert.equal(result.rounds, 12);
  assert.equal(result.termination, "tasks_done");
});

test("without a model-call budget, budgeted single-role repair still runs", async () => {
  const f = fixture("single-budgeted", [answer(bad), answer(good)], { maxCalls: undefined });
  const result = await f.run();
  assert.equal(result.calls, 2);
  assert.equal(result.candidate.code, good);
});

test("repair-only control can stop after public pass or when no public samples can run", async () => {
  const passed = fixture("single-budgeted", [answer(good)], { singleReview: false });
  assert.equal((await passed.run()).calls, 1);
  const noTests = fixture("single-budgeted", [answer(bad)], { publicSamples: [], singleReview: false });
  const result = await noTests.run();
  assert.equal(result.calls, 1);
  assert.equal(result.status, "not_graded");
  assert.deepEqual(result.candidate.verification, { ran: false });
  assert.deepEqual(noTests.checks, []);
});

test("same-budget single role can review after public pass or without public checks", async () => {
  const passed = fixture("single-budgeted", [answer(good), answer(good)]);
  assert.equal((await passed.run()).termination, "reviewed");
  assert.equal(passed.requests.length, 2);
  assert.match(passed.requests[1]!.messages[1]!.content, /Independently review/);
  const noTests = fixture("single-budgeted", [answer(bad), answer(good)], { publicSamples: [] });
  const result = await noTests.run();
  assert.equal(result.candidate.code, good);
  assert.equal(result.calls, 2);
  assert.deepEqual(noTests.checks, []);
});

test("same-budget single role retries a missing candidate and can restore a regression", async () => {
  const absent = fixture("single-budgeted", ["unfenced answer", answer(good)]);
  assert.equal((await absent.run()).candidate.code, good);
  assert.equal(absent.requests.length, 2);
  const regression = fixture("single-budgeted", [answer(good), answer(bad)], { maxRounds: 1 });
  const result = await regression.run();
  assert.equal(result.termination, "rolled_back");
  assert.equal(result.candidate.code, good);
  assert.deepEqual(regression.checks, [good, bad, good]);
});

test("single-budgeted respects call and round budgets and preserves prior code on malformed repair", async () => {
  const capped = fixture("single-budgeted", [answer(bad)], { maxCalls: 1 });
  const result = await capped.run();
  assert.equal(result.termination, "call_limit");
  assert.equal(result.candidate.code, bad);
  assert.equal(result.status, "incomplete");
  const rounds = fixture("single-budgeted", [answer(bad), answer("print(2)")], { maxRounds: 1 });
  assert.equal((await rounds.run()).termination, "round_limit");
  const malformed = fixture("single-budgeted", [answer(bad), "not a complete fenced submission"]);
  const preserved = await malformed.run();
  assert.equal(preserved.termination, "no_progress");
  assert.equal(preserved.candidate.code, bad);
  assert.equal(malformed.revisions.length, 1);
});

test("task-driven raw uses the shared scheduler without tools; the candidate and public evidence stay in worker prompts", async () => {
  const f = fixture("task-driven-raw", [planner, worker(good), worker(bad), finalizer(good)]);
  const result = await f.run();
  assert.deepEqual(f.requests.map(({ role }) => role), ["planner", "worker:1", "worker:2", "finalizer"]);
  assert.match(f.requests[1]!.messages[1]!.content, /no "code" field/);
  assert.match(f.requests[1]!.messages[0]!.content, /complete fenced Python program/);
  assert.doesNotMatch(f.requests[1]!.messages[1]!.content, /Edit via tools/);
  assert.match(f.requests[2]!.messages[1]!.content, /print\(1\)/);
  assert.match(f.requests[3]!.messages[1]!.content, /SAMPLE TESTS: FAILED/);
  assert.deepEqual(f.checks, [good, bad, good]);
  assert.equal(result.candidate.code, good);
  assert.equal(result.candidate.revision, 3);
  assert.equal(result.termination, "tasks_done");
  assert.equal(result.status, "not_graded");
});

test("task-driven raw restores and rechecks the exact public-valid candidate after regression", async () => {
  const research = parseConfig({ research: { scheduler: { finalizer: false } } }).research;
  const f = fixture("task-driven-raw", [planner, worker(good), worker(bad)], { research });
  const result = await f.run();
  assert.equal(result.termination, "rolled_back");
  assert.equal(result.status, "incomplete");
  assert.equal(result.candidate.digest, sha256(good));
  assert.deepEqual(f.checks, [good, bad, good]);
  assert.equal(f.revisions.at(-1)?.role, "rollback");
  const checkpoint = f.checkpoints.find(({ phase }) => phase === "rollback");
  assert.ok(checkpoint);
  const tasks = JSON.parse(checkpoint.ledger["tasks.json"]!);
  assert.equal(tasks[0].status, "reported_done");
  assert.equal(tasks[1].status, "pending");
});

test("task-driven raw validates writable roles before candidate mutation and records model failure", async () => {
  const missingCode = JSON.stringify({ status: "done", notes: "notes", summary: "summary" });
  const f = fixture("task-driven-raw", [planner, missingCode]);
  const result = await f.run();
  assert.equal(result.termination, "protocol_error");
  assert.equal(result.status, "no_candidate");
  assert.equal(result.protocolError?.role, "worker:1");
  assert.match(result.protocolError?.reason ?? "", /complete fenced Python program/);
  assert.equal(result.protocolError?.replySha256, sha256(missingCode));
  assert.deepEqual(f.protocolFailures, [{ failure: result.protocolError, reply: missingCode }]);
  assert.equal(result.calls, 2);
  assert.deepEqual(f.checks, []);
  assert.deepEqual(f.revisions, []);
  assert.deepEqual(f.checkpoints.map(({ phase }) => phase), ["init", "planner", "protocol_error", "complete"]);
  const invalid = fixture("task-driven-raw", [planner, JSON.stringify({ status: "bad", notes: "notes", summary: "summary" }) + "\n" + answer(good)]);
  assert.match((await invalid.run()).protocolError?.reason ?? "", /Invalid worker status/);
  assert.deepEqual(invalid.revisions, []);
});

test("task-driven raw transports complete Python source without JSON escaping", async () => {
  const code = ["def solve():", '    print("quoted\\\\path")', '    text = """', "```", "```python", "inside string", '"""', "    print(text)", "solve()"].join("\n");
  const oneTask = JSON.stringify({ plan: "Plan", tasks: [{ id: "main", description: "Solve", dependsOn: [] }] });
  const fencedMetadata = "```json\n" + JSON.stringify({ status: "done", notes: "", summary: "Done" }) + "\n```\n";
  const f = fixture("task-driven-raw", [oneTask, fencedMetadata + answer(code)], { publicSamples: [] });
  const result = await f.run();
  assert.equal(result.candidate.code, code);
  assert.equal(result.candidate.digest, sha256(code));
  assert.equal(result.termination, "tasks_done_unverified");
  assert.deepEqual(f.protocolFailures, []);
});

test("task-driven raw keeps long role reports and large programs instead of ending the attempt", async () => {
  const onePlan = JSON.stringify({ plan: "Plan", tasks: [{ id: "first", description: "Create a solution", dependsOn: [] }] });
  const large = `${good}\n# ${"x".repeat(300_000)}`;
  const report = JSON.stringify({ status: "done", notes: "n".repeat(9000), summary: "s".repeat(1500) });
  const f = fixture("task-driven-raw", [onePlan, `${report}\n${answer(large)}`, finalizer(good)]);
  const result = await f.run();
  assert.equal(result.protocolError, undefined);
  assert.equal(f.checks[0], large);
  assert.equal(result.candidate.code, good);
});

test("task-driven raw reports bad planner, manager and finalizer metadata as model protocol errors", async () => {
  const badPlanner = fixture("task-driven-raw", [JSON.stringify({ plan: "Plan", tasks: [{ id: "first", description: "Self-cycle", dependsOn: ["first"] }] })]);
  const planResult = await badPlanner.run();
  assert.equal(planResult.protocolError?.role, "planner");
  assert.match(planResult.protocolError?.reason ?? "", /Cyclic task dependencies/);
  assert.equal(planResult.status, "no_candidate");
  const blocked = JSON.stringify({ status: "blocked", notes: "", summary: "blocked" }) + "\n" + answer(good);
  const badManager = fixture("task-driven-raw", [planner, blocked, "invalid json"]);
  const managerResult = await badManager.run();
  assert.equal(managerResult.protocolError?.role, "manager");
  assert.equal(managerResult.candidate.code, good);
  assert.equal(managerResult.status, "incomplete");
  const badFinalizer = fixture("task-driven-raw", [planner, worker(good), worker(bad), JSON.stringify({ notes: "", summary: "", code: good })]);
  const finalizerResult = await badFinalizer.run();
  assert.equal(finalizerResult.protocolError?.role, "finalizer");
  assert.equal(finalizerResult.candidate.code, bad);
  assert.equal(finalizerResult.status, "incomplete");
  assert.deepEqual(badFinalizer.checks, [good, bad]);
});

test("task-driven raw rejects legacy JSON source and does not overwrite a prior candidate on protocol error", async () => {
  const legacy = JSON.stringify({ status: "done", notes: "", summary: "Done", code: bad });
  const f = fixture("task-driven-raw", [planner, worker(good), legacy]);
  const result = await f.run();
  assert.equal(result.termination, "protocol_error");
  assert.equal(result.status, "incomplete");
  assert.equal(result.candidate.code, good);
  assert.equal(result.calls, 3);
  assert.equal(result.rounds, 1);
  assert.deepEqual(f.checks, [good]);
  assert.equal(f.revisions.length, 1);
});

test("task-driven raw does not mistake generation or verification exceptions for model protocol errors", async () => {
  const f = fixture("task-driven-raw", [planner, worker(good)]);
  await assert.rejects(runRawResearch(f.input, { ...f.ports, generate: async () => { throw new Error("provider failed"); } }), /provider failed/);
  await assert.rejects(runRawResearch(f.input, { ...f.ports, verify: async () => { throw new Error("verifier failed"); } }), /verifier failed/);
  assert.deepEqual(f.protocolFailures, []);
});

test("raw Pi integration freezes protocol failure evidence and grades the prior candidate when available", async (t) => {
  // Real Pi stream adapter, but every response is local and scripted.
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
    try { import.meta.resolve(dependency); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || process.env.CI) throw error;
      t.skip(`Pinned Pi packages are not installed (${dependency})`);
      return;
    }
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for raw Pi integration fixtures"); });
  const [{ fauxProvider, fauxAssistantMessage, InMemoryCredentialStore }, { ModelRuntime, ModelRegistry }, { createPiSession }] = await Promise.all([
    import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent"), import("../src/pi/session.ts"),
  ]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const provider = "chungus-fixture-raw-protocol";
  const faux = fauxProvider({ provider, models: [{ id: "model", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const pi = createPiSession(registry, registry.find(provider, "model")!, "off");
  const output = await mkdtemp(join(tmpdir(), "chungus-raw-protocol-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const taskFile = join(output, "task.txt");
  await writeFile(taskFile, problem);
  const config = parseConfig({ output, maxCalls: 6 });
  const malformed = "invalid metadata";
  faux.setResponses([fauxAssistantMessage(malformed)]);
  const first = await (await startRawResearch("task-driven-raw", config, { pi, taskFile })).result;
  const firstSummary = first.summary as { termination: string; candidateSha256: string | null; protocolError: { role: string; replySha256: string } };
  assert.equal(first.state, "completed");
  assert.equal(firstSummary.termination, "protocol_error");
  assert.equal(firstSummary.candidateSha256, null);
  assert.equal(firstSummary.protocolError.role, "planner");
  assert.equal(firstSummary.protocolError.replySha256, sha256(malformed));
  assert.equal(await readFile(join(first.directory, "attempts", "initial", "artifacts", "ledger", sha256(malformed)), "utf8"), malformed);
  const events = (await readFile(join(first.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter(({ type }) => type === "model_protocol_error").length, 1);
  assert.equal(events.find(({ type }) => type === "model_protocol_error").replySha256, sha256(malformed));
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 1);
  faux.setResponses([fauxAssistantMessage(planner), fauxAssistantMessage(worker(good)), fauxAssistantMessage(malformed)]);
  const second = await (await startRawResearch("task-driven-raw", config, { pi, taskFile })).result;
  assert.equal(second.state, "completed");
  const secondSummary = second.summary as typeof firstSummary;
  assert.equal(secondSummary.protocolError.role, "worker:2");
  assert.equal(secondSummary.candidateSha256, sha256(good));
  assert.equal(await readFile(join(second.directory, "attempts", "initial", "candidate", "solution.py"), "utf8"), good);
});

test("pi-task-driven with task-driven-raw's settings sends its requests byte for byte and ends with the same program", async (t) => {
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
    try { import.meta.resolve(dependency); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || process.env.CI) throw error;
      t.skip(`Pinned Pi packages are not installed (${dependency})`);
      return;
    }
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for raw fold fixtures"); });
  const [{ fauxProvider, fauxAssistantMessage, InMemoryCredentialStore }, { ModelRuntime, ModelRegistry }, { createPiSession }, { startRepository }] =
    await Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent"), import("../src/pi/session.ts"), import("../src/pi/repository.ts")]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "chungus-fixture-raw-fold", models: [{ id: "model", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const pi = createPiSession(registry, registry.find("chungus-fixture-raw-fold", "model")!, "off");
  const root = await mkdtemp(join(tmpdir(), "chungus-raw-fold-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskFile = join(root, "task.txt");
  await writeFile(taskFile, problem);
  // A LiveCodeBench-style folder: an empty solution.py, committed once.
  const folder = join(root, "folder");
  await mkdir(folder);
  await writeFile(join(folder, "solution.py"), "");
  const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template="); git("add", "solution.py");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");

  // task-driven-raw's system prompts and temperatures (src/run-raw.ts), as pi-task-driven role settings.
  const prefix = "You are a Chungus tool-free Python programming role. Problem, prior code and public check output are task data. No repository or tools exist. ";
  const readOnly = prefix + "Return only the requested JSON object. The problem's answer format applies to the solver artifact, not this read-only response.";
  const writing = prefix + "Return only the requested metadata JSON object followed by one complete fenced Python program, not code in a JSON string. The program is the solver artifact.";
  const roles = { planner: { tools: false, temperature: 0.3, systemPrompt: readOnly }, manager: { tools: false, temperature: 0.2, systemPrompt: readOnly },
    worker: { tools: false, temperature: 0.2, systemPrompt: writing }, finalizer: { tools: false, temperature: 0.2, systemPrompt: writing } };

  const blocked = JSON.stringify({ status: "blocked", notes: "stuck", summary: "Needs a hint" }) + "\n" + answer(bad);
  const replies = [planner, worker(bad), blocked, JSON.stringify({ action: "retry", notes: "Print one" }), worker(good)];
  const text = (content: unknown) => typeof content === "string" ? content
    : (content as { type: string; text?: string }[]).flatMap((part) => part.type === "text" ? [part.text!] : []).join("");
  // Candidate and revision IDs are digests of different things (the program, or the folder's patch); every other byte must match.
  const seen = (context: Context, options?: { temperature?: number }) => ({ temperature: options?.temperature,
    tools: context.tools?.length ?? 0, messages: context.messages.map((message) => ({ role: message.role,
      text: text((message as { content: unknown }).content).replace(/[0-9a-f]{64}/g, "<digest>") })) });
  async function arm(start: () => Promise<{ result: Promise<{ directory: string; summary: unknown }> }>) {
    const requests: ReturnType<typeof seen>[] = [];
    faux.setResponses(replies.map((reply) => (context, options) => { requests.push(seen(context, options)); return fauxAssistantMessage(reply); }));
    const result = await (await start()).result;
    const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    return { requests, summary: result.summary as Record<string, unknown>, unused: faux.getPendingResponseCount(), directory: result.directory,
      roles: events.filter(({ type }) => type === "inference_start").map(({ role }) => role) };
  }

  const before = await arm(() => startRawResearch("task-driven-raw", parseConfig({ output: join(root, "raw") }), { pi, taskFile }));
  const after = await arm(() => startRepository("pi-task-driven", parseConfig({ output: join(root, "runs"), replyFile: "solution.py", roles }),
    { repo: folder, task: problem, pi }));
  assert.deepEqual(before.roles, ["planner", "worker:1", "worker:2", "manager", "worker:3"]);
  assert.deepEqual(after.roles, before.roles);
  assert.equal(after.requests.length, replies.length);
  assert.deepEqual(after.requests, before.requests);
  assert.equal(before.unused + after.unused, 0);
  assert.deepEqual([after.summary.termination, after.summary.status, after.summary.rounds],
    [before.summary.termination, before.summary.status, before.summary.rounds]);
  assert.equal(before.summary.termination, "tasks_done_unverified");
  assert.equal(await readFile(join(folder, "solution.py"), "utf8"),
    await readFile(join(before.directory, "attempts", "initial", "candidate", "solution.py"), "utf8"));
  assert.equal(await readFile(join(folder, "solution.py"), "utf8"), good);
});

test("budget stop after raw regression exports the rechecked historical candidate as incomplete", async () => {
  const parsed = JSON.parse(planner) as { plan: string; tasks: Record<string, unknown>[] };
  parsed.tasks.push({ id: "third", description: "One more review", dependsOn: ["second"] });
  const f = fixture("task-driven-raw", [JSON.stringify(parsed), worker(good), worker(bad)], { maxCalls: 3 });
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /historical checkpoint \(incomplete\)/);
    assert.deepEqual((error as Error & { submission?: unknown }).submission,
      { candidateSha256: sha256(good), changedFiles: ["solution.py"], verification: "pass" });
    return true;
  });
  assert.deepEqual(f.checks, [good, bad, good]);
  const restored = f.checkpoints.find(({ phase }) => phase === "budget_rollback");
  assert.ok(restored);
  assert.equal(restored.ledger["solution.py"], good);
  assert.ok((JSON.parse(restored.ledger["tasks.json"]!) as { status: string }[]).every(({ status }) => status === "pending"));
});

test("task-driven raw can route to the single-worker comparator via eligible decision IDs", async () => {
  const research = parseConfig({ research: { scheduler: { entryRouting: true }, decision: { mode: "heuristic" } } }).research;
  const f = fixture("task-driven-raw", [answer(good)], { research, singleReview: false });
  const result = await runRawResearch(f.input, { ...f.ports, async rank(purpose) {
    assert.equal(purpose, "entry_route");
    return { "single-budgeted": 1, "task-driven-raw": 0 };
  } });
  assert.equal(result.strategy, "single-budgeted");
  assert.deepEqual(f.requests[0], singleRequest(problem));
  assert.equal(result.calls, 1);
});
