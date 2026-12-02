import assert from "node:assert/strict";
import test from "node:test";
import { featureFixture, say, write } from "./features-harness.ts";
import { protocol } from "../src/reference/protocol.ts";

const fixture = await featureFixture();
const toolless = { replyFile: "src/value.txt", roles: { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." } } };

test("pi-standard: a role without tools writes the last fenced block of its reply to replyFile", async () => {
  const run = await fixture.run("pi-standard", { settings: toolless }, [say("Here:\n```\nvalue=GOOD\n```")]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.requests[0]!.tools, []);
  assert.equal(run.requests[0]!.system, "Solve.");
  assert.equal(run.requests[0]!.temperature, 0.2);
  assert.match(run.patch, /\+value=GOOD/);
});

test("a tool-less reply without code leaves replyFile as it was", async () => {
  for (const reply of ["I cannot do that.", "```\n   \n  \n```"]) {
    const run = await fixture.run("pi-standard", { settings: toolless }, [say(reply)]);
    assert.equal(run.patch, "", JSON.stringify(reply));
    assert.equal(run.summary.status, "no_candidate");
  }
});

test("pi-single-budgeted: repair sessions inherit the role's settings, and an instance's own field overrides one", async () => {
  const settings = { ...toolless, roles: { ...toolless.roles, "standard:repair-2": { temperature: null } } };
  const run = await fixture.run("pi-single-budgeted", { checks: true, settings }, [say("```\nvalue=BAD\n```"), say("```\nvalue=GOOD\n```")]);
  assert.deepEqual(run.roles, ["standard", "standard:repair-2"]);
  assert.deepEqual(run.requests.map(({ tools, system, temperature }) => ({ tools, system, temperature })), [
    { tools: [], system: "Solve.", temperature: 0.2 },
    { tools: [], system: "Solve.", temperature: undefined },
  ]);
  assert.equal(run.summary.termination, "single_budgeted");
  assert.match(run.patch, /\+value=GOOD/);
});

test("replyFile writes are role edits: they make each candidate and its patch, and files a check writes do not", async () => {
  const run = await fixture.run("pi-single-budgeted", { checks: true, checkWrites: true, settings: toolless },
    [say("```\nvalue=BAD\n```"), say("```\nvalue=GOOD\n```")]);
  assert.deepEqual(run.roles, ["standard", "standard:repair-2"]);
  assert.equal(run.summary.termination, "single_budgeted", JSON.stringify(run.summary));
  assert.deepEqual(run.of("repository_candidate").map(({ changedFiles }) => changedFiles), [["src/value.txt"], ["src/value.txt"]]);
  assert.deepEqual(run.summary.changedFiles, ["src/value.txt"]);
  assert.match(run.patch, /^-value=BASE\n\+value=GOOD\n/m);
  assert.equal(run.unused, 0);
});

test("without role settings a role keeps its tools, its default system prompt and no temperature", async () => {
  const run = await fixture.run("pi-standard", {}, [write("value=GOOD\n"), say("Done.")]);
  assert.ok(run.requests[0]!.tools.includes("repo_write"));
  assert.match(run.requests[0]!.system, /^You are a repository coding assistant\./);
  assert.equal(run.requests[0]!.temperature, undefined);
});

test("pi-gvs5h: roles keep the paper's tools, system prompts and temperatures by default, and role settings replace them", async () => {
  const steps = [say("### PLAN\nSet it.\n### TASKS\n- Set value=GOOD"), say("### NOTES\n- **Value:** one file\n### NEXT\n- Set value=GOOD"),
    say("### STATUS\ncontinue\n### NEXT\nSet value=GOOD\n### TASKS\n- [todo] Set value=GOOD"), write("value=GOOD\n"),
    say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** set\n### NEXT\nnone\n### STATUS\nsolved"),
    say("### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Set value=GOOD")];
  const run = await fixture.run("pi-gvs5h", { reasoning: false }, steps);
  assert.equal(run.summary.termination, "manager_done_unverified", JSON.stringify(run.summary));
  assert.equal(run.requests[0]!.role, "primary_plan");
  assert.equal(run.requests[0]!.system, protocol.prompts.plan);
  assert.deepEqual(run.requests[0]!.tools, []);
  assert.equal(run.requests[0]!.temperature, protocol.roles.primary_plan.temperature);
  const set = await fixture.run("pi-gvs5h", { reasoning: false, settings: { roles: { primary_plan: { systemPrompt: "Plan.", temperature: 0.7 } } } }, steps);
  assert.equal(set.summary.termination, "manager_done_unverified", JSON.stringify(set.summary));
  assert.equal(set.requests[0]!.system, "Plan.");
  assert.equal(set.requests[0]!.temperature, 0.7);
  assert.equal(set.requests[1]!.role, "ideation");
  assert.equal(set.requests[1]!.system, protocol.prompts.ideation, "other roles keep their defaults");
  assert.deepEqual(set.requests[1]!.tools, []);
  assert.equal(set.requests[1]!.temperature, protocol.roles.ideation.temperature);
  await assert.rejects(fixture.run("pi-gvs5h", { settings: { roles: { worker: { tools: false }, finalize: { tools: false } } } }, []),
    /roles.worker.tools false needs replyFile in mode pi-gvs5h/);
});

test("a writing role without tools and without replyFile is refused before any model call", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { roles: { standard: { tools: false } } } }, []),
    /roles.standard.tools false needs replyFile in mode pi-standard/);
});

test("replyFile with a writing role that has tools is refused", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { replyFile: "src/value.txt" } }, []),
    /replyFile is not used by mode pi-standard while every writing role has tools/);
});

test("pi-task-driven does not yet run writing roles without tools", async () => {
  await assert.rejects(fixture.run("pi-task-driven", { settings: { replyFile: "src/value.txt", roles: { worker: { tools: false } } } }, []),
    /roles.worker.tools false is not yet supported in mode pi-task-driven/);
});

test("a replyFile the repository policy does not let Chungus write is refused before any model call", async () => {
  const roles = { standard: { tools: false } };
  await assert.rejects(fixture.run("pi-standard", { settings: { roles, replyFile: "README.md" } }, []),
    /replyFile README.md cannot be written in mode pi-standard: The repository path is outside the write policy/);
  await assert.rejects(fixture.run("pi-standard", { settings: { roles, replyFile: "src/value.txt", repo: { protectedPaths: ["src/VALUE.txt"] } } }, []),
  /replyFile src\/value.txt cannot be written in mode pi-standard: The repository path is protected/);
  await assert.rejects(fixture.run("pi-standard", { settings: { roles, replyFile: ".GIT/x" } }, []),
    /replyFile .GIT\/x cannot be written in mode pi-standard: Use a checkout-relative path without traversal or Git metadata/);
});

test("pi-single-budgeted: maxRounds counts every session of the single role, the first included", async () => {
  const bad = (n: number) => [write(`value=BAD${n}\n`), say(`Attempt ${n}`)];
  const run = await fixture.run("pi-single-budgeted", { checks: true, maxRounds: 3 }, [...bad(1), ...bad(2), ...bad(3)]);
  assert.deepEqual(run.roles, ["standard", "standard:repair-2", "standard:repair-3"]);
  assert.equal(run.summary.rounds, 3);
  assert.equal(run.summary.termination, "single_budgeted_incomplete");
  assert.equal(run.unused, 0);
});

test("pi-single-budgeted: without maxRounds the paper's round count applies", async () => {
  const steps = Array.from({ length: protocol.maxRounds }, (_, i) => [write(`value=BAD${i}\n`), say(`Attempt ${i}`)]).flat();
  const run = await fixture.run("pi-single-budgeted", { checks: true }, steps);
  assert.equal(run.summary.rounds, protocol.maxRounds);
  assert.equal(run.unused, 0);
});
