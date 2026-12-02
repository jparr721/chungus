// Does each decision-model use (entry routing, effort, task ordering) and the rule-based manager take
// effect in each Pi repository mode, and what happens at the decision threshold? Early stopping (decision
// purpose "continue") needs public checks and is in features-checks.test.ts. The decision model here is
// a scripted local classifier; `todo` tests assert an effect the code accepts but never applies.
import assert from "node:assert/strict";
import test from "node:test";
import { featureFixture, json, judge, research, say, write } from "./features-harness.ts";
import type { Scorer } from "./features-harness.ts";

const fixture = await featureFixture();

const oneTask = json({ plan: "Fix the value", tasks: [{ id: "value", description: "Update value file", dependsOn: [] }] });
const taskDriven = [oneTask, write("value=GOOD\n"), json({ status: "done", notes: "", summary: "Changed value file" })];
const gvs5h = [json({ plan: "Fix the value", tasks: ["Update value file"] }), json({ notes: "Consider the value file" }),
  json({ action: "continue", next: "Update value file", tasks: ["Update value file"] }),
  write("value=GOOD\n"), json({ notes: "Worker notes", summary: "Changed value file" }), json({ action: "done", next: "", tasks: [] })];
const heuristic = { mode: "heuristic", threshold: 0.6 };
const prefer = (purpose: string, winner: string, score = 0.9): Scorer =>
  (asked, { id }) => asked !== purpose ? 0 : id === winner ? score : 0.1;

// --- Entry routing -----------------------------------------------------------------------------------

const routing = research({ scheduler: { entryRouting: true }, decision: judge });

test("entry routing, pi-task-driven: a task the decision model calls simple runs as one standard role", async () => {
  const run = await fixture.run("pi-task-driven", { research: routing, score: prefer("entry_route", "standard") },
    [write("value=GOOD\n"), say("Done")]);
  assert.equal(run.summary.termination, "routed_standard", JSON.stringify(run.summary));
  assert.deepEqual(run.of("entry_route").map(({ strategy }) => strategy), ["pi-standard"]);
  assert.deepEqual(run.roles, ["standard"]);
  assert.match(run.patch, /\+value=GOOD/);
});

test("threshold, entry routing: a standard score below the threshold keeps the task-driven scheduler", async () => {
  const run = await fixture.run("pi-task-driven", { research: routing, score: prefer("entry_route", "standard", 0.59) }, taskDriven);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.of("entry_route").map(({ strategy }) => strategy), ["pi-task-driven"]);
  assert.deepEqual(run.roles, ["planner", "worker:1"]);
});

test("entry routing with decision.mode heuristic: a simple task can be routed to pi-standard", {
  todo: "heuristic decisions score every route 0 (src/decision.ts:177-178), so routing can never happen; src/config.ts:244 still accepts entryRouting with mode heuristic",
}, async () => {
  const run = await fixture.run("pi-task-driven", { research: research({ scheduler: { entryRouting: true }, decision: heuristic }) }, taskDriven);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.of("entry_route").map(({ strategy }) => strategy), ["pi-standard"]);
});

test("entry routing, pi-standard", { skip: "does not apply: pi-standard is the router's single-role destination and has no router" });
test("entry routing, pi-gvs5h", { skip: "does not apply today: only pi-task-driven has an entry router (src/pi/repository.ts:464); whether GVS5H should route is an open question" });

// --- Reasoning effort --------------------------------------------------------------------------------

const adaptive = research({ scheduler: { effort: "decision", effortLevels: ["low", "high"] }, decision: judge });
const high = prefer("reasoning_effort", "high");

test("effort, pi-task-driven: each role runs at the thinking level the decision model picks", async () => {
  const run = await fixture.run("pi-task-driven", { research: adaptive, score: high }, taskDriven);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.levels("planner"), ["high"], "the session's own level is medium");
  assert.deepEqual(run.levels("worker:1"), ["high", "high"]);
  assert.deepEqual(run.of("reasoning_effort").map(({ role, fallback }) => [role, fallback]), [["planner", false], ["worker:1", false]]);
});

test("threshold, effort: when the best level scores below the threshold a role keeps its configured thinking level", async () => {
  const run = await fixture.run("pi-task-driven", { research: adaptive, score: prefer("reasoning_effort", "high", 0.59) }, taskDriven);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual([...run.levels("planner"), ...run.levels("worker:1")], ["medium", "medium", "medium"]);
  assert.ok(run.of("reasoning_effort").every(({ fallback }) => fallback === true));
});

test("effort, pi-standard: the standard role runs at the thinking level the decision model picks", {
  todo: "pi-standard builds no decision model and effort is limited to roles other than \"standard\" (src/pi/repository.ts:95,354)",
}, async () => {
  const run = await fixture.run("pi-standard", { research: adaptive, score: high }, [write("value=GOOD\n"), say("Done")]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.levels("standard"), ["high", "high"]);
});

test("effort, pi-gvs5h: each role runs at the thinking level the decision model picks", {
  todo: "pi-gvs5h builds no decision model and never reads research.scheduler (src/pi/repository.ts:95,156)",
}, async () => {
  const run = await fixture.run("pi-gvs5h", { research: adaptive, score: high }, gvs5h);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.levels("worker:1"), ["high", "high"]);
});

test("effort with decision.mode heuristic: some role's thinking level is chosen", {
  todo: "heuristic decisions score every level 0 (src/decision.ts:177-178), so chooseEffort always falls back; src/config.ts:244 still accepts effort decision with mode heuristic",
}, async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ scheduler: { effort: "decision", effortLevels: ["low", "high"] }, decision: heuristic }) }, taskDriven);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.of("reasoning_effort").some(({ fallback }) => fallback === false));
});

// --- Task ordering -----------------------------------------------------------------------------------

// Two ready tasks; only "beta" shares words with the overall task.
const twoReady = [json({ plan: "Two changes", tasks: [
  { id: "alpha", description: "Polish zebra", dependsOn: [] }, { id: "beta", description: "Update value file", dependsOn: [] }] }),
write("value=GOOD\n"), json({ status: "done", notes: "", summary: "First" }), json({ status: "done", notes: "", summary: "Second" })];
const firstTask = (prompt: string | undefined) => /Work only on "(\w+)"/.exec(prompt ?? "")?.[1];

test("ordering decision, pi-task-driven: the decision model chooses which ready task runs first", async () => {
  const ordered = await fixture.run("pi-task-driven", { research: research() }, twoReady);
  assert.equal(ordered.result.state, "completed", JSON.stringify(ordered.summary));
  assert.equal(firstTask(ordered.prompt("worker:1")), "alpha", "ordered: the planner's first ready task");

  const run = await fixture.run("pi-task-driven", {
    research: research({ scheduler: { order: "decision" }, decision: judge }), score: prefer("next_action", "beta") }, twoReady);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.decisions.some(({ purpose }) => purpose === "next_action"));
  assert.equal(firstTask(run.prompt("worker:1")), "beta");
});

test("ordering decision with decision.mode heuristic, pi-task-driven: lexical overlap with the task chooses the first task", async () => {
  const run = await fixture.run("pi-task-driven", { research: research({ scheduler: { order: "decision" }, decision: heuristic }) }, twoReady);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.equal(firstTask(run.prompt("worker:1")), "beta");
});

test("threshold, ordering decision: the decision model's order is followed even when every score is below the threshold", async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ scheduler: { order: "decision" }, decision: judge }), score: prefer("next_action", "beta", 0.3) }, twoReady);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.equal(firstTask(run.prompt("worker:1")), "beta", "0.3 beats 0.1 although both are below 0.6");
});

test("ordering unblock, pi-task-driven: the ready task that unblocks the most pending work runs first", async () => {
  const run = await fixture.run("pi-task-driven", { research: research({ scheduler: { order: "unblock" } }) }, [
    json({ plan: "Three changes", tasks: [{ id: "alpha", description: "Polish zebra", dependsOn: [] },
      { id: "beta", description: "Update value file", dependsOn: [] }, { id: "gamma", description: "Finish", dependsOn: ["beta"] }] }),
    write("value=GOOD\n"), json({ status: "done", notes: "", summary: "First" }),
    json({ status: "done", notes: "", summary: "Second" }), json({ status: "done", notes: "", summary: "Third" })]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.equal(firstTask(run.prompt("worker:1")), "beta");
});

test("ordering, pi-standard", { skip: "does not apply: pi-standard has no task list" });
test("ordering, pi-gvs5h", { skip: "does not apply today: GVS5H's manager names the next task itself and research.scheduler is never read (src/pi/repository.ts:156,408)" });

// --- Manager (a rule, not a decision-model use) ------------------------------------------------------

const blocked = [oneTask, json({ status: "blocked", notes: "Need help", summary: "Blocked on value" }),
  json({ action: "retry", notes: "Write GOOD" }), write("value=GOOD\n"), json({ status: "done", notes: "", summary: "Changed value file" })];

test("manager, pi-task-driven: a blocked task gets the manager, and manager never leaves it blocked", async () => {
  const run = await fixture.run("pi-task-driven", { research: research() }, blocked);
  assert.equal(run.summary.termination, "tasks_done_unverified", JSON.stringify(run.summary));
  assert.deepEqual(run.roles, ["planner", "worker:1", "manager", "worker:2"]);
  assert.match(run.prompt("worker:2")!, /Write GOOD/, "the manager's retry guidance reaches the retried worker");
  assert.ok(!run.decisions.length, "no decision model is consulted to call the manager");

  const never = await fixture.run("pi-task-driven", { research: research({ scheduler: { manager: "never" } }) }, blocked.slice(0, 2));
  assert.equal(never.summary.termination, "blocked", JSON.stringify(never.summary));
  assert.deepEqual(never.roles, ["planner", "worker:1"]);
});

test("manager, pi-standard", { skip: "does not apply: pi-standard has no manager" });
test("manager, pi-gvs5h", { skip: "does not apply today: GVS5H's manager runs every round by design and research.scheduler.manager is never read (src/pi/repository.ts:156,408)" });
