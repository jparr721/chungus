// Rollback, the finalizer's repair and early stopping all act on public check results. These tests run
// one repository check, a script in the fixture folder (no Docker): it passes when src/value.txt says GOOD.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { featureFixture, json, judge, read, research, say, tool, write } from "./features-harness.ts";
import type { Scorer } from "./features-harness.ts";

const fixture = await featureFixture();
/** The files the checkWrites check left in the folder: one in src and one in reports for each check run. */
async function checkWritten() {
  const reports = await readdir(join(fixture.source, "reports")).catch(() => []);
  return { src: (await readdir(join(fixture.source, "src"))).filter((name) => name.startsWith("report-")).length, reports: reports.length };
}
const patchFiles = (patch: string) => [...patch.matchAll(/^diff --git a\/(\S+) /gm)].map(([, path]) => path);

const done = (summary: string) => json({ status: "done", notes: "", summary });
// The first task makes the check pass; the second, dependent task breaks it again.
const regression = [json({ plan: "Fix, then refactor", tasks: [{ id: "fix", description: "Update value file", dependsOn: [] },
  { id: "refactor", description: "Refactor value file", dependsOn: ["fix"] }] }),
write("value=GOOD\n"), done("Made the check pass"), write("value=BAD\n"), done("Refactored")];
const oneTask = json({ plan: "Fix the value", tasks: [{ id: "value", description: "Update value file", dependsOn: [] }] });
// Two independent tasks: after the first, the candidate already passes its check.
const twoTasks = json({ plan: "Two changes", tasks: [{ id: "value", description: "Update value file", dependsOn: [] },
  { id: "zebra", description: "Polish zebra", dependsOn: [] }] });
const stop = (score: number): Scorer => (purpose, { id }) => purpose !== "continue" ? 0 : id === "stop" ? score : 0.1;

// --- Rollback ----------------------------------------------------------------------------------------

test("rollback, pi-task-driven: a later regression is replaced by the last candidate that passed its checks", async () => {
  const run = await fixture.run("pi-task-driven", { checks: true,
    research: research({ rollback: true, scheduler: { finalizer: false } }) }, regression);
  assert.equal(run.summary.termination, "rolled_back", JSON.stringify(run.summary));
  assert.equal(run.summary.verification, "pass");
  assert.match(run.patch, /\+value=GOOD/);
  assert.equal(run.of("repository_candidate_restored").length, 1);

  const off = await fixture.run("pi-task-driven", { checks: true, research: research({ rollback: false, scheduler: { finalizer: false } }) }, regression);
  assert.equal(off.summary.termination, "checks_failed", JSON.stringify(off.summary));
  assert.match(off.patch, /\+value=BAD/);
});

test("rollback, pi-single-budgeted: a failed review is replaced by the last candidate that passed its checks", async () => {
  const script = [write("value=GOOD\n"), say("Done"), write("value=BAD\n"), say("Reviewed"), say("Nothing else to change")];
  const run = await fixture.run("pi-single-budgeted", { checks: true, research: research({ rollback: true }) }, script);
  assert.equal(run.summary.termination, "single_budgeted_rolled_back", JSON.stringify(run.summary));
  assert.match(run.patch, /\+value=GOOD/);

  const off = await fixture.run("pi-single-budgeted", { checks: true, research: research({ rollback: false }) }, script);
  assert.equal(off.summary.termination, "single_budgeted_incomplete", JSON.stringify(off.summary));
  assert.match(off.patch, /\+value=BAD/);
});

test("rollback: files a check writes are never part of a candidate, so they never make a new one and are never rolled back", async () => {
  const run = await fixture.run("pi-task-driven", { checks: true, checkWrites: true,
    research: research({ rollback: true, scheduler: { finalizer: false } }) }, regression);
  assert.equal(run.summary.termination, "rolled_back", JSON.stringify(run.summary));
  assert.equal(run.summary.verification, "pass");
  assert.equal(run.of("repository_candidate_restored").length, 1);
  assert.deepEqual(run.summary.changedFiles, ["src/value.txt"]);
  assert.deepEqual(patchFiles(run.patch), ["src/value.txt"], "the patch holds only the role's edit");
  assert.match(run.patch, /\+value=GOOD/);
  const checked = run.of("repository_checks").length;
  assert.deepEqual(await checkWritten(), { src: checked, reports: checked }, "every file the check wrote stays in the folder");

  const single = await fixture.run("pi-single-budgeted", { checks: true, checkWrites: true, research: research({ rollback: true }) },
    [write("value=GOOD\n"), say("Done"), write("value=BAD\n"), say("Reviewed"), say("Nothing else to change")]);
  assert.equal(single.summary.termination, "single_budgeted_rolled_back", JSON.stringify(single.summary));
  // The first session passes, the review regresses it, and the repair changes nothing, which ends the loop.
  assert.deepEqual(single.roles, ["standard", "standard:review-2", "standard:repair-3"]);
  assert.equal(single.unused, 0);
  const candidates = single.of("repository_candidate");
  assert.deepEqual(candidates.map(({ role }) => role), ["standard", "standard:review-2", "rollback"]);
  assert.equal(new Set(candidates.map(({ candidateSha256 }) => candidateSha256)).size, 2, "two candidates: the passing one and the regression");
  assert.equal(candidates[2]!.candidateSha256, candidates[0]!.candidateSha256);
  // The baseline, the first session, the review and the rollback; the repair made no new candidate to check.
  assert.equal(single.of("repository_checks").length, 4);
  assert.deepEqual(single.summary.changedFiles, ["src/value.txt"]);
  assert.deepEqual(patchFiles(single.patch), ["src/value.txt"]);
  assert.match(single.patch, /\+value=GOOD/);
  assert.deepEqual(await checkWritten(), { src: 4, reports: 4 });
});

test("rollback returns to the exact version the checks passed, even when every check run rewrites the role's file", async () => {
  const value = () => readFile(join(fixture.source, "src", "value.txt"), "utf8");
  const single = await fixture.run("pi-single-budgeted", { checks: true, checkFormats: true, research: research({ rollback: true }) },
    [write("value=GOOD\n"), say("Done"), write("value=BAD\n"), say("Reviewed"), say("Nothing else to change"), say("Still nothing")]);
  assert.equal(single.summary.termination, "single_budgeted_rolled_back", JSON.stringify(single.summary));
  // The formatter's rewrite of the review's file is part of the next version, so the first repair sees a new candidate.
  assert.deepEqual(single.roles, ["standard", "standard:review-2", "standard:repair-3", "standard:repair-4"]);
  assert.equal(single.unused, 0);
  const candidates = single.of("repository_candidate");
  assert.deepEqual(candidates.map(({ role }) => role), ["standard", "standard:review-2", "standard:repair-3", "rollback"]);
  assert.equal(candidates[3]!.candidateSha256, candidates[0]!.candidateSha256);
  // The baseline check formatted value.txt before the role's first edit; the patch is still measured from the file as found.
  assert.match(single.patch, /^-value=BASE\n\+value=GOOD\n/m);
  assert.doesNotMatch(single.patch, /formatted/, "the patch is the version the checks passed, before the formatter ran");
  assert.equal(await value(), "value=GOOD\n# formatted\n", "the rollback's own check run formatted the file again");

  const run = await fixture.run("pi-task-driven", { checks: true, checkFormats: true,
    research: research({ rollback: true, scheduler: { finalizer: false } }) }, regression);
  assert.equal(run.summary.termination, "rolled_back", JSON.stringify(run.summary));
  assert.equal(run.summary.verification, "pass");
  assert.equal(run.of("repository_candidate_restored").length, 1);
  assert.match(run.patch, /^-value=BASE\n\+value=GOOD\n/m);
  assert.doesNotMatch(run.patch, /formatted/);
  assert.equal(await value(), "value=GOOD\n# formatted\n");
});

test("rollback, chungus-gorilla", { skip: "chungus-gorilla runs the paper's loop; it has no rollback" });
test("rollback, pi-standard", { skip: "does not apply: pi-standard produces a single candidate, so there is no earlier passing one to return to" });

// --- Finalizer ---------------------------------------------------------------------------------------

test("finalizer, pi-task-driven: failing checks after every task is done get one repair role; finalizer false skips it", async () => {
  const script = [oneTask, write("value=BAD\n"), done("Attempted"), write("value=GOOD\n"), json({ notes: "", summary: "Repaired" })];
  const run = await fixture.run("pi-task-driven", { checks: true, research: research() }, script);
  assert.equal(run.summary.termination, "tasks_done", JSON.stringify(run.summary));
  assert.deepEqual(run.roles, ["planner", "worker:1", "finalizer"]);
  assert.match(run.patch, /\+value=GOOD/);

  const off = await fixture.run("pi-task-driven", { checks: true, research: research({ scheduler: { finalizer: false } }) }, script.slice(0, 3));
  assert.equal(off.summary.termination, "checks_failed", JSON.stringify(off.summary));
  assert.deepEqual(off.roles, ["planner", "worker:1"]);
});

// The paper's replies: plan, ideation, one manager-assigned worker, then a manager that continues past the round limit.
const manage = (status: "continue" | "done", next = "") => say(`### STATUS\n${status}\n### NEXT\n${next}\n### TASKS\n- [todo] Update value file`);
const paperWorker = say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** changed\n### NEXT\nnone\n### STATUS\nsolved");
const gorillaRoundLimit = [say("### PLAN\nFix the value.\n### TASKS\n- Update value file"),
  say("### NOTES\n- **Value:** consider the value file\n### NEXT\n- Update value file"),
  manage("continue", "Update value file"), write("value=GOOD\n"), paperWorker, manage("continue", "Polish"), paperWorker];

test("finalizer, chungus-gorilla: GVS5H's own finalizer runs when the manager loop ends without done, with or without checks", async () => {
  const run = await fixture.run("chungus-gorilla", { maxRounds: 1, research: research() }, gorillaRoundLimit);
  assert.equal(run.summary.termination, "round_limit", JSON.stringify(run.summary));
  assert.equal(run.roles.at(-1), "finalize");

  const checked = await fixture.run("chungus-gorilla", { checks: true, maxRounds: 1, research: research() }, gorillaRoundLimit);
  assert.equal(checked.summary.termination, "round_limit", JSON.stringify(checked.summary));
  assert.equal(checked.roles.at(-1), "finalize");

  const finished = await fixture.run("chungus-gorilla", { research: research() }, [...gorillaRoundLimit.slice(0, 5), manage("done")]);
  assert.equal(finished.summary.termination, "manager_done_unverified", JSON.stringify(finished.summary));
  assert.ok(!finished.roles.includes("finalize"), "a manager that reports done skips the finalizer");
});

test("finalizer, chungus-gorilla: scheduler.finalizer false skips the finalizer", {
  skip: "chungus-gorilla runs the paper's loop; its finalizer runs whenever the manager loop ends without done",
});

// A verdict holds for the folder it was taken on. A shell command can change the folder without changing the patch, so a
// run a budget stops after one does not report the verdict from before it.
test("a run stopped after a shell command reports its last verdict as unverified", async () => {
  const run = await fixture.run("pi-single-budgeted", { checks: true,
    settings: { repo: { allowedPaths: ["*"], maxToolCalls: 2 } } },
    [write("value=GOOD\n"), say("Done."), tool("bash", { command: "rm check.mjs" }), read("value.txt")]);
  assert.equal(run.result.state, "budget_exhausted", JSON.stringify(run.summary));
  assert.equal(run.summary.verification, "unverified", JSON.stringify(run.summary));
  assert.match(run.patch, /\+value=GOOD/);
  assert.equal(run.unused, 0);
});

test("finalizer, pi-standard", { skip: "does not apply: pi-standard is one session with no finalizer; repair rounds are pi-single-budgeted" });

// --- Early stop (decision purpose "continue") and its threshold --------------------------------------

const early = research({ scheduler: { earlyStop: true }, decision: judge });

test("early stop, pi-task-driven: at a passing checkpoint the decision model can stop before the remaining tasks", async () => {
  const run = await fixture.run("pi-task-driven", { checks: true, research: early, score: stop(0.9) },
    [twoTasks, write("value=GOOD\n"), done("Made the check pass")]);
  assert.equal(run.summary.termination, "early_stop", JSON.stringify(run.summary));
  assert.deepEqual(run.roles, ["planner", "worker:1"]);
  assert.deepEqual(run.decisions.map(({ purpose }) => purpose), ["continue"]);
  assert.match(run.patch, /\+value=GOOD/);
});

test("threshold, early stop: a stop score below the threshold continues with the remaining tasks", async () => {
  const run = await fixture.run("pi-task-driven", { checks: true, research: early, score: stop(0.59) },
    [twoTasks, write("value=GOOD\n"), done("Made the check pass"), done("Polished")]);
  assert.equal(run.summary.termination, "tasks_done", JSON.stringify(run.summary));
  assert.deepEqual(run.roles, ["planner", "worker:1", "worker:2"]);
});

test("early stop with decision.mode heuristic: a run can stop early at a passing checkpoint", {
  todo: "heuristic decisions score stop and continue 0 (src/decision.ts:189-190), so it never stops; src/config.ts:250 still accepts earlyStop with mode heuristic",
}, async () => {
  const run = await fixture.run("pi-task-driven", { checks: true,
    research: research({ scheduler: { earlyStop: true }, decision: { mode: "heuristic", threshold: 0.6 } }) },
  [twoTasks, write("value=GOOD\n"), done("Made the check pass"), done("Polished")]);
  assert.equal(run.summary.termination, "early_stop", JSON.stringify(run.summary));
});

test("early stop, pi-standard", { skip: "does not apply: pi-standard has no remaining tasks to skip" });
test("early stop, chungus-gorilla", { skip: "chungus-gorilla runs the paper's loop: its manager decides when to stop, and Chungus refuses research settings for chungus-gorilla (src/modes.ts)" });

// --- Without checks ----------------------------------------------------------------------------------

test("without checks, pi-task-driven never runs the finalizer, rollback or early stop, even when all are enabled", async () => {
  const run = await fixture.run("pi-task-driven", { research: research({ rollback: true, scheduler: { finalizer: true, earlyStop: true }, decision: judge }),
    score: stop(0.9) }, [twoTasks, write("value=BAD\n"), done("Changed"), done("Polished")]);
  assert.equal(run.summary.termination, "tasks_done_unverified", JSON.stringify(run.summary));
  assert.deepEqual(run.roles, ["planner", "worker:1", "worker:2"], "no finalizer");
  assert.deepEqual(run.decisions, [], "the early-stop decision is never asked");
  assert.deepEqual(run.of("repository_candidate_promoted"), [], "nothing is ever promoted, so there is nothing to roll back to");
  assert.match(run.patch, /\+value=BAD/);
});

// A shell command can change what a check sees without changing the patch (here, a file only the shell created), so the
// checks run again after one instead of keeping the verdict of the patch as it was.
test("checks run again after a shell command, even when the patch did not change", async () => {
  const flagCheck = { id: "flag", argv: [process.execPath, "-e", "process.exit(require('node:fs').existsSync('src/flag.txt') ? 0 : 1)"] };
  const run = await fixture.run("pi-single-budgeted", { settings: { repo: { allowedPaths: ["*"], checks: [flagCheck] } } },
    [write("value=GOOD\n"), say("Done"), tool("bash", { command: "touch src/flag.txt" }), say("Flag added")]);
  assert.equal(run.summary.verification, "pass", JSON.stringify(run.summary));
  assert.equal(run.summary.termination, "single_budgeted", JSON.stringify(run.summary));
});
