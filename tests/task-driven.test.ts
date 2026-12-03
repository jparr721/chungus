import assert from "node:assert/strict";
import test from "node:test";
import { modes, parseConfig, parseMode } from "../src/config.ts";
import type { ResearchPolicy } from "../src/config.ts";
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
  signal = new AbortController().signal, initial: Candidate = { digest: "base", changed: false, checks: pass },
  options: { research?: ResearchPolicy; ports?: Partial<Ports> } = {}) {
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
    ...options.ports,
  }, options.research);
  return { result, calls, checks, snapshots };
}

const changed = (digest: string, checks = pass): Candidate => ({ digest, changed: true, checks });

test("experimental mode is explicit and other modes remain valid", () => {
  for (const mode of ["pi-standard", "chungus-gorilla", "pi-task-driven", "pi-single-budgeted"]) assert.equal(parseMode(mode), mode);
});

test("Chungus has exactly four modes", () => {
  assert.deepEqual([...modes], ["pi-standard", "chungus-gorilla", "pi-task-driven", "pi-single-budgeted"]);
  for (const old of ["single", "gvs5h-v2", "single-budgeted", "task-driven-raw", "single-best-of-n"]) assert.throws(() => parseMode(old));
  assert.throws(() => parseConfig({ bestOfN: 3 }), /Unknown config field bestOfN/);
  assert.throws(() => parseConfig({ publicSamplePolicy: "strict" }), /Unknown config field publicSamplePolicy/);
});

test("planner rejects invalid, duplicate and cyclic dependencies", () => {
  const bad = [[], [first, first], [second], [{ ...first, dependsOn: ["first"] }],
    [{ ...first, dependsOn: ["second"] }, second], [first, { ...second, dependsOn: ["first", "first"] }],
    [{ ...first, description: "" }], [{ ...first, id: "../bad" }]];
  for (const tasks of bad) assert.throws(() => parseTaskPlan({ plan: "valid", tasks }));
});

test("long, numerous or dotted planner output is kept in full", () => {
  const tasks = Array.from({ length: 13 }, (_, i) => ({ id: `T1.${i}`, description: "d".repeat(600),
    dependsOn: Array.from({ length: i }, (_, j) => `T1.${j}`) }));
  const state = parseTaskPlan({ plan: "p".repeat(5000), tasks });
  assert.equal(state.tasks.length, 13);
  assert.equal(state.tasks[12]?.dependsOn.length, 12);
  assert.equal(state.tasks[0]?.id, "T1.0");
  assert.equal(state.plan.length, 5000);
  assert.equal(state.tasks[0]?.description.length, 600);
});

test("long worker reports are handed on in full and the run continues", async () => {
  const long = { status: "done", notes: "n".repeat(9000), summary: "s".repeat(1500) };
  const f = fixture([{ plan: "Make the change", tasks: [first] }, long], [changed("one")]);
  assert.deepEqual(await f.result, { termination: "tasks_done", rounds: 1 });
  const reported = f.snapshots.at(-1)?.state;
  assert.equal(reported?.tasks[0]?.result?.length, 1500);
  assert.equal(reported?.notes.length, 9000);
});

test("a required prompt larger than the handoff budget still runs", async () => {
  const research = parseConfig({ research: { context: { selection: "heuristic", maxChars: 10 } } }).research!;
  const f = fixture([{ plan: "Make the change", tasks: [first] }, done], [changed("one")], 5, undefined, undefined, { research });
  assert.deepEqual(await f.result, { termination: "tasks_done", rounds: 1 });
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

test("failed later work restores the public-valid checkpoint and reopens only later tasks", async () => {
  let restorations = 0;
  const f = fixture([plan, done, done, { notes: "", summary: "Failed repair" }],
    [changed("one"), changed("two", fail), changed("three", fail)], 5, undefined, undefined, {
      ports: { async restore() { restorations++; return changed("one"); } },
    });
  assert.deepEqual(await f.result, { termination: "rolled_back", rounds: 3 });
  assert.equal(restorations, 1);
  const restored = f.snapshots.at(-1)!;
  assert.equal(restored.phase, "rollback");
  assert.deepEqual(restored.state.tasks.map(({ id, status, revision }) => ({ id, status, revision })), [
    { id: "second", status: "pending", revision: undefined }, { id: "first", status: "reported_done", revision: "one" },
  ]);
});

test("failed fresh rollback checks reopen all task completion claims", async () => {
  const f = fixture([plan, done, done, { notes: "", summary: "Failed repair" }],
    [changed("one"), changed("two", fail), changed("three", fail)], 5, undefined, undefined, {
      ports: { async restore() { return changed("one", fail); } },
    });
  assert.equal((await f.result).termination, "rolled_back");
  assert.ok(f.snapshots.at(-1)?.state.tasks.every(({ status }) => status === "pending"));
  assert.match(f.snapshots.at(-1)!.state.notes, /Fresh public checks did not pass/);
});

test("decision task order never admits a dependency that is not ready", async () => {
  const independent = { id: "independent", description: "Independent work", dependsOn: [] };
  const research = parseConfig({ research: { scheduler: { order: "decision" }, decision: { mode: "heuristic" } } }).research;
  const seen: string[][] = [];
  const f = fixture([{ ...plan, tasks: [first, second, independent] }, done, done, done],
    [changed("one"), changed("two"), changed("three")], 5, undefined, undefined, {
      research, ports: { async rank(_purpose, _query, eligible) {
        seen.push(eligible.map(({ id }) => id));
        return { first: 0, independent: 1, second: 1 };
      } },
    });
  assert.equal((await f.result).termination, "tasks_done");
  assert.deepEqual(seen, [["first", "independent"]]);
  assert.match(f.calls[1]!.prompt, /Work only on "independent"/);
  assert.match(f.calls[2]!.prompt, /Work only on "first"/);
});

test("early stop on public-valid incomplete task never claims completion", async () => {
  const research = parseConfig({ research: { scheduler: { earlyStop: true }, decision: { mode: "heuristic" } } }).research;
  const f = fixture([plan, done], [changed("one")], 5, undefined, undefined, {
    research, ports: { async rank() { return { stop: 0.9, continue: 0.1 }; } },
  });
  assert.equal((await f.result).termination, "early_stop");
  assert.equal(f.snapshots.at(-1)?.state.tasks[0]?.status, "pending");
});

test("context decision selection protects the task, assignment, checks and retry guidance", async () => {
  const research = parseConfig({ research: { context: { selection: "decision", minScore: 1 }, decision: { mode: "heuristic" } } }).research;
  const artifacts: string[] = [];
  const projections: string[][] = [];
  const f = fixture([plan, blocked, { action: "retry", notes: "specific retry guidance" }, done, done],
    [changed("one", fail), changed("two"), changed("three")], 5, undefined, undefined, {
      research, ports: {
        async rank(_purpose, _query, eligible) { return Object.fromEntries(eligible.map(({ id }) => [id, 0])); },
        async artifact(artifact) { artifacts.push(artifact.text); },
        projection(_role, projection) { projections.push([...projection.excluded]); },
      },
    });
  assert.equal((await f.result).termination, "tasks_done");
  const retry = f.calls[3]!.prompt;
  assert.match(retry, /Fix the task/);
  assert.match(retry, /Work only on "first"/);
  assert.match(retry, /"status":"fail"/);
  assert.match(retry, /specific retry guidance/);
  assert.ok(artifacts.some((artifact) => artifact.includes("specific retry guidance")));
  assert.ok(projections.some((excluded) => excluded.length > 0));
});

test("manager and finalizer may be disabled independently", async () => {
  const research = parseConfig({ research: { scheduler: { manager: "never", finalizer: false } } }).research;
  const f = fixture([plan, blocked], [changed("one", fail)], 5, undefined, undefined, { research });
  assert.equal((await f.result).termination, "blocked");
  assert.deepEqual(f.calls.map(({ role }) => role), ["planner", "worker:1"]);
});

test("role guidance is configurable without removing required task and output contracts", async () => {
  const research = parseConfig({ research: { roleGuidance: { planner: "Prefer few tasks.", worker: "Write concise notes." } } }).research;
  const f = fixture([{ ...plan, tasks: [first] }, done], [changed("one")], 5, undefined, undefined, { research });
  assert.equal((await f.result).termination, "tasks_done");
  assert.match(f.calls[0]!.prompt, /Prefer few tasks/);
  assert.match(f.calls[1]!.prompt, /Write concise notes/);
  assert.match(f.calls[1]!.prompt, /"status":"done" or "blocked"/);
});
