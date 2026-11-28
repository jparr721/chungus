import assert from "node:assert/strict";
import test from "node:test";
import { parseMode } from "../src/config.ts";
import { parseTaskPlan, runTaskDriven } from "../src/pi/task-driven.ts";

const first = { id: "first", description: "First change", dependsOn: [] };
const second = { id: "second", description: "Dependent change", dependsOn: ["first"] };
const plan = { plan: "Make the changes", tasks: [second, first] };
const done = { status: "done", notes: "", summary: "Changed the file" };
const blocked = { status: "blocked", notes: "Need assistance", summary: "Blocked" };
type Candidate = Parameters<typeof runTaskDriven>[2];
type Ports = Parameters<typeof runTaskDriven>[4];
const pass: Candidate["checks"] = [{ id: "test", status: "pass", exitCode: 0 }];
const fail: Candidate["checks"] = [{ id: "test", status: "fail", exitCode: 1 }];

function fixture(replies: readonly Record<string, unknown>[], candidates: readonly Candidate[], maxRounds = 5,
  signal = new AbortController().signal, initial: Candidate = { digest: "base", changed: false, checks: pass }) {
  const calls: { role: string; prompt: string; writable: boolean }[] = [];
  const checks: string[] = [];
  const snapshots: { phase: string; state: Parameters<Ports["checkpoint"]>[1] }[] = [];
  const result = runTaskDriven("Fix the task", maxRounds, initial, signal, {
    async call(role, prompt, writable) {
      calls.push({ role, prompt, writable });
      const reply = replies[calls.length - 1];
      assert.ok(reply, `Unexpected call ${role}`);
      return reply;
    },
    async check(role) {
      checks.push(role);
      const candidate = candidates[checks.length - 1];
      assert.ok(candidate, `Unexpected check ${role}`);
      return candidate;
    },
    async checkpoint(phase, state) { snapshots.push({ phase, state }); },
  });
  return { result, calls, checks, snapshots };
}

const changed = (digest: string, checks = pass): Candidate => ({ digest, changed: true, checks });

test("experimental mode is explicit and other modes remain valid", () => {
  for (const mode of ["single", "gvs5h-v2", "pi-standard", "pi-gvs5h", "pi-task-driven"]) assert.equal(parseMode(mode), mode);
});

test("planner rejects invalid, duplicate and cyclic dependencies", () => {
  const bad = [[], [first, first], [second], [{ ...first, dependsOn: ["first"] }],
    [{ ...first, dependsOn: ["second"] }, second], [first, { ...second, dependsOn: ["first", "first"] }],
    [{ ...first, description: "" }], [{ ...first, id: "../bad" }]];
  for (const tasks of bad) assert.throws(() => parseTaskPlan({ plan: "valid", tasks }));
});

test("dependency order is deterministic and normal work needs no manager or finalizer", async () => {
  const f = fixture([plan, done, done], [changed("one", fail), changed("two")]);
  assert.deepEqual(await f.result, { termination: "tasks_done", rounds: 2 });
  assert.deepEqual(f.calls.map(({ role }) => role), ["planner", "worker:1", "worker:2"]);
  assert.equal(f.calls[0]?.writable, false);
  assert.match(f.calls[1]!.prompt, /Work only on "first"/);
  assert.match(f.calls[2]!.prompt, /Work only on "second"/);
  assert.match(f.calls[2]!.prompt, /"status":"fail"/);
  assert.deepEqual(f.checks, ["worker:1", "worker:2"]);
  assert.equal(f.snapshots[0]?.state.tasks[1]?.status, "pending");
  assert.equal(f.snapshots.at(-1)?.state.tasks[0]?.revision, "two");
});

test("one manager-assisted retry is permitted; dependent tasks wait", async () => {
  const f = fixture([plan, blocked, { action: "retry", notes: "Try this" }, done, done],
    [changed("partial", fail), changed("one"), changed("two")]);
  assert.deepEqual(await f.result, { termination: "tasks_done", rounds: 3 });
  assert.deepEqual(f.calls.map(({ role }) => role), ["planner", "worker:1", "manager", "worker:2", "worker:3"]);
  assert.equal(f.calls[2]?.writable, false);
  assert.match(f.calls[3]!.prompt, /Work only on "first"/);
  assert.match(f.calls[3]!.prompt, /Try this/);
});

test("repeated blockers do not produce repeated management or run dependent work", async () => {
  const f = fixture([plan, blocked, { action: "retry", notes: "Retry" }, blocked], [changed("one"), changed("two")]);
  assert.deepEqual(await f.result, { termination: "blocked", rounds: 2 });
  assert.equal(f.calls.filter(({ role }) => role === "manager").length, 1);
  assert.equal(f.snapshots.at(-1)?.state.tasks[0]?.status, "pending");
});

test("stopped tasks do not prevent unrelated ready work, but outcome stays incomplete", async () => {
  const independent = { id: "independent", description: "Unrelated change", dependsOn: [] };
  const f = fixture([{ ...plan, tasks: [first, independent, second] }, blocked, { action: "stop", notes: "Stop" }, done],
    [changed("one"), changed("two")]);
  assert.equal((await f.result).termination, "blocked");
  assert.match(f.calls.at(-1)!.prompt, /Work only on "independent"/);
});

test("finalizer runs once only for a final failing candidate and verifies its changes", async () => {
  const f = fixture([plan, done, done, { notes: "", summary: "Fixed check" }],
    [changed("one"), changed("two", fail), changed("three")]);
  assert.deepEqual(await f.result, { termination: "tasks_done", rounds: 3 });
  assert.equal(f.calls.at(-1)?.role, "finalizer");
  assert.deepEqual(f.checks, ["worker:1", "worker:2", "finalizer"]);
});

test("failing finalizer cannot claim success", async () => {
  const f = fixture([plan, done, done, { notes: "", summary: "Attempted repair" }],
    [changed("one"), changed("two", fail), changed("three", fail)]);
  assert.equal((await f.result).termination, "checks_failed");
});

test("round cap includes repair and no manager can bypass it", async () => {
  const f = fixture([plan, done, done], [changed("one"), changed("two", fail)], 2);
  assert.deepEqual(await f.result, { termination: "round_limit", rounds: 2 });
  const b = fixture([plan, blocked], [changed("one")], 1);
  assert.equal((await b.result).termination, "blocked");
  assert.equal(b.calls.length, 2);
});

test("no checks means unverified and no changed files means no candidate", async () => {
  const single = { ...plan, tasks: [first] };
  const f = fixture([single, done], [changed("one", [])]);
  assert.equal((await f.result).termination, "tasks_done_unverified");
  const unchanged = fixture([single, done], [{ digest: "base", changed: false, checks: pass }]);
  assert.equal((await unchanged.result).termination, "no_candidate");
});

test("malformed role replies stop without scheduling further work", async () => {
  const f = fixture([plan, { status: "invalid", notes: "", summary: "" }], []);
  await assert.rejects(f.result, /Invalid worker status/);
  assert.equal(f.calls.length, 2);
});

test("cancelled run never invokes a role", async () => {
  const abort = new AbortController();
  abort.abort();
  const f = fixture([], [], 5, abort.signal);
  await assert.rejects(f.result, { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});

test("cancellation after a worker reply prevents verification and further calls", async () => {
  const abort = new AbortController();
  const roles: string[] = [];
  await assert.rejects(runTaskDriven("task", 5, { digest: "base", changed: false, checks: pass }, abort.signal, {
    async call(role) {
      roles.push(role);
      if (role === "planner") return plan;
      abort.abort();
      return done;
    },
    async check() { assert.fail("Cancelled candidate must not be checked"); },
    async checkpoint() {},
  }), { name: "AbortError" });
  assert.deepEqual(roles, ["planner", "worker:1"]);
});
