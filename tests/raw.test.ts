import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig } from "../src/config.ts";
import { singleRequest } from "../src/reference/prompts.ts";
import type { SampleResult } from "../src/reference/types.ts";
import { runRawResearch } from "../src/run-raw.ts";
import { sha256 } from "../src/storage/runs.ts";

type Input = Parameters<typeof runRawResearch>[0];
type Ports = Parameters<typeof runRawResearch>[1];
const problem = "Return the integer one.";
const good = "print(1)", bad = "print(0)";
const publicSamples = [{ testtype: "stdin", input: "", output: "1" }];
const answer = (code: string) => `\x60\x60\x60python\n${code}\n\x60\x60\x60`;
const planner = JSON.stringify({ plan: "Plan", tasks: [{ id: "first", description: "Create a solution", dependsOn: [] },
  { id: "second", description: "Review it", dependsOn: ["first"] }] });
const worker = (code: string) => JSON.stringify({ status: "done", notes: "notes", summary: "summary", code });
const finalizer = (code: string) => JSON.stringify({ notes: "notes", summary: "repair", code });

function fixture(mode: Input["mode"], replies: readonly string[], overrides: Partial<Input> = {}) {
  const requests: Parameters<Ports["generate"]>[0][] = [];
  const checks: string[] = [];
  const revisions: { digest: string; parent: string; role: string }[] = [];
  const checkpoints: { phase: string; ledger: Readonly<Record<string, string>> }[] = [];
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
  };
  return { input, ports, requests, checks, revisions, checkpoints, run: () => runRawResearch(input, ports) };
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
  assert.match(f.requests[1]!.messages[1]!.content, /additional "code" JSON string field/);
  assert.match(f.requests[1]!.messages[0]!.content, /fenced-program answer format/);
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

test("task-driven raw validates writable roles before candidate mutation", async () => {
  const f = fixture("task-driven-raw", [planner, JSON.stringify({ status: "done", notes: "notes", summary: "summary" })]);
  await assert.rejects(f.run(), /complete candidate code string/);
  assert.deepEqual(f.checks, []);
  assert.deepEqual(f.revisions, []);
  const invalid = fixture("task-driven-raw", [planner, JSON.stringify({ status: "bad", notes: "notes", summary: "summary", code: good })]);
  await assert.rejects(invalid.run(), /Invalid worker status/);
  assert.deepEqual(invalid.revisions, []);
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
