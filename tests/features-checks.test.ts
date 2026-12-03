// The checks act on Chungus's runs through their verdicts. These tests run one repository check, a script in the
// fixture folder (no Docker): it passes when src/value.txt says GOOD.
import assert from "node:assert/strict";
import test from "node:test";
import { featureFixture, read, say, tool, write } from "./features-harness.ts";

const fixture = await featureFixture();

// The paper's replies: plan, ideation, one manager-assigned worker, then a manager that continues past the round limit.
const manage = (status: "continue" | "done", next = "") => say(`### STATUS\n${status}\n### NEXT\n${next}\n### TASKS\n- [todo] Update value file`);
const paperWorker = say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** changed\n### NEXT\nnone\n### STATUS\nsolved");
const gorillaRoundLimit = [say("### PLAN\nFix the value.\n### TASKS\n- Update value file"),
  say("### NOTES\n- **Value:** consider the value file\n### NEXT\n- Update value file"),
  manage("continue", "Update value file"), write("value=GOOD\n"), paperWorker, manage("continue", "Polish"), paperWorker];

test("finalizer, chungus-gorilla: GVS5H's own finalizer runs when the manager loop ends without done, with or without checks", async () => {
  const run = await fixture.run("chungus-gorilla", { maxRounds: 1 }, gorillaRoundLimit);
  assert.equal(run.summary.termination, "round_limit", JSON.stringify(run.summary));
  assert.equal(run.roles.at(-1), "finalize");

  const checked = await fixture.run("chungus-gorilla", { checks: true, maxRounds: 1 }, gorillaRoundLimit);
  assert.equal(checked.summary.termination, "round_limit", JSON.stringify(checked.summary));
  assert.equal(checked.roles.at(-1), "finalize");

  const finished = await fixture.run("chungus-gorilla", {}, [...gorillaRoundLimit.slice(0, 5), manage("done")]);
  assert.equal(finished.summary.termination, "manager_done_unverified", JSON.stringify(finished.summary));
  assert.ok(!finished.roles.includes("finalize"), "a manager that reports done skips the finalizer");
});

// A verdict holds for the folder it was taken on. A shell command can change the folder without changing the patch, so a
// run a budget stops after one does not report the verdict from before it.
test("a run stopped after a shell command reports its last verdict as unverified", async () => {
  const run = await fixture.run("chungus-gorilla", { checks: true, settings: { repo: { allowedPaths: ["*"], maxToolCalls: 2 } } },
    [...gorillaRoundLimit.slice(0, 5), manage("continue", "Polish"), tool("bash", { command: "rm check.mjs" }), read("value.txt")]);
  assert.equal(run.result.state, "budget_exhausted", JSON.stringify(run.summary));
  assert.equal(run.summary.verification, "unverified", JSON.stringify(run.summary));
  assert.match(run.patch, /\+value=GOOD/);
  assert.equal(run.unused, 0);
});
