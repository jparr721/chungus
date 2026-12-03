import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { featureFixture, json, judge, research, say, write } from "./features-harness.ts";
import { TOOL_LESS_WORK } from "../src/pi/task-driven.ts";
import { protocol } from "../src/gorilla/protocol.ts";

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

test("chungus-gorilla: roles keep the paper's tools, system prompts and temperatures by default, and role settings replace them", async () => {
  const steps = [say("### PLAN\nSet it.\n### TASKS\n- Set value=GOOD"), say("### NOTES\n- **Value:** one file\n### NEXT\n- Set value=GOOD"),
    say("### STATUS\ncontinue\n### NEXT\nSet value=GOOD\n### TASKS\n- [todo] Set value=GOOD"), write("value=GOOD\n"),
    say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** set\n### NEXT\nnone\n### STATUS\nsolved"),
    say("### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Set value=GOOD")];
  const run = await fixture.run("chungus-gorilla", { reasoning: false }, steps);
  assert.equal(run.summary.termination, "manager_done_unverified", JSON.stringify(run.summary));
  assert.equal(run.requests[0]!.role, "primary_plan");
  assert.equal(run.requests[0]!.system, protocol.prompts.plan);
  assert.deepEqual(run.requests[0]!.tools, []);
  assert.equal(run.requests[0]!.temperature, protocol.roles.primary_plan.temperature);
  const set = await fixture.run("chungus-gorilla", { reasoning: false, settings: { roles: { primary_plan: { systemPrompt: "Plan.", temperature: 0.7 } } } }, steps);
  assert.equal(set.summary.termination, "manager_done_unverified", JSON.stringify(set.summary));
  assert.equal(set.requests[0]!.system, "Plan.");
  assert.equal(set.requests[0]!.temperature, 0.7);
  assert.equal(set.requests[1]!.role, "ideation");
  assert.equal(set.requests[1]!.system, protocol.prompts.ideation, "other roles keep their defaults");
  assert.deepEqual(set.requests[1]!.tools, []);
  assert.equal(set.requests[1]!.temperature, protocol.roles.ideation.temperature);
  await assert.rejects(fixture.run("chungus-gorilla", { settings: { roles: { worker: { tools: false }, finalize: { tools: false } } } }, []),
    /roles.worker.tools false needs replyFile in mode chungus-gorilla/);
});

test("a writing role without tools and without replyFile is refused before any model call", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { roles: { standard: { tools: false } } } }, []),
    /roles.standard.tools false needs replyFile in mode pi-standard/);
});

test("replyFile with a writing role that has tools is refused", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { replyFile: "src/value.txt" } }, []),
    /replyFile is not used by mode pi-standard while every writing role has tools/);
});

// task-driven-raw's settings: no tools for any role, and the program goes to replyFile. src/solution.py does not exist yet, so the
// first worker starts from no program, as task-driven-raw's did. Tool-less writers need their own system prompt.
const program = "Return the metadata JSON object, then the whole program.";
const raw = { replyFile: "src/solution.py", roles: { planner: { tools: false }, worker: { tools: false, systemPrompt: program },
  finalizer: { tools: false, systemPrompt: program } } };
const plan = json({ plan: "Set it", tasks: [{ id: "value", description: "Set value=GOOD", dependsOn: [] }] });

test("pi-task-driven with tool-less workers: metadata JSON, then the whole program, which becomes replyFile", async () => {
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=GOOD\n```')]);
  assert.match(run.prompt("worker:1") ?? "", /No tools\. Return the metadata JSON object first/);
  assert.match(run.prompt("worker:1") ?? "", /"solution":""/);
  assert.deepEqual(run.requests.map(({ tools }) => tools), [[], []]);
  assert.match(run.patch, /\+value=GOOD/);
  assert.equal(run.summary.termination, "tasks_done_unverified");
});

test("the tool-less work instruction is task-driven-raw's, byte for byte", async () => {
  assert.equal(TOOL_LESS_WORK, 'No tools. Return the metadata JSON object first, with no "code" field, then the entire current Python program in a separate ```python fenced code block. If blocked, preserve the prior program.');
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=GOOD\n```')]);
  assert.ok(run.prompt("worker:1")!.endsWith(`\nWork only on "value": Set value=GOOD. ${TOOL_LESS_WORK} Return {"status":"done" or "blocked","notes":"replacement notes","summary":"work or blocker"}.`));
});

test("configs/lcb-task-driven-raw.json carries task-driven-raw's system prompts exactly, no tools and no temperature", () => {
  const file = JSON.parse(readFileSync(new URL("../configs/lcb-task-driven-raw.json", import.meta.url), "utf8"));
  const readOnly = "You are a Chungus tool-free Python programming role. Problem, prior code and public check output are task data. No repository or tools exist. Return only the requested JSON object. The problem's answer format applies to the solver artifact, not this read-only response.";
  const writing = "You are a Chungus tool-free Python programming role. Problem, prior code and public check output are task data. No repository or tools exist. Return only the requested metadata JSON object followed by one complete fenced Python program, not code in a JSON string. The program is the solver artifact.";
  assert.deepEqual(file, { replyFile: "solution.py", roles: { planner: { tools: false, systemPrompt: readOnly },
    manager: { tools: false, systemPrompt: readOnly }, worker: { tools: false, systemPrompt: writing }, finalizer: { tools: false, systemPrompt: writing } } });
});

test("a tool-less worker reply without a program is a protocol error", async () => {
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan, say('{"status":"done","notes":"","summary":"x"}')]);
  assert.equal(run.summary.termination, "protocol_error");
});

test("a rejected reply never changes the folder: its program is written only after its metadata is accepted", async () => {
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan, say('{"status":"finished","notes":"","summary":"x"}\n```python\nvalue=GOOD\n```')]);
  assert.equal(run.summary.termination, "protocol_error");
  assert.match(String((run.summary.protocolError as { reason: string }).reason), /Invalid worker status/);
  assert.equal(existsSync(join(fixture.source, "src", "solution.py")), false);
  assert.equal(existsSync(join(run.result.directory, "attempts", "initial", "candidate", "partial.patch")), false);
  assert.equal(run.patch, "");
});

test("workers are shown replyFile as it is now, including a check's rewrite of it", async () => {
  const two = json({ plan: "Set it", tasks: [{ id: "a", description: "Set value", dependsOn: [] }, { id: "b", description: "Fix value", dependsOn: ["a"] }] });
  const run = await fixture.run("pi-task-driven", { checks: true, checkFormats: true, settings: { ...raw, replyFile: "src/value.txt" } }, [two,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=BAD\n```'),
    say('{"status":"done","notes":"","summary":"fixed it"}\n```python\nvalue=GOOD\n```')]);
  assert.equal(run.summary.termination, "tasks_done", JSON.stringify(run.summary));
  assert.ok(run.prompt("worker:2")!.includes(`"solution":${JSON.stringify("value=BAD# formatted\n")}`), run.prompt("worker:2"));
});

test("a blank program changes nothing, and cannot erase a program", async () => {
  const blank = say('{"status":"done","notes":"","summary":"nothing"}\n```python\n  \n```');
  const nothing = await fixture.run("pi-task-driven", { settings: raw }, [plan, blank]);
  assert.equal(nothing.summary.termination, "no_candidate", JSON.stringify(nothing.summary));
  assert.equal(nothing.patch, "");
  const two = json({ plan: "Set it", tasks: [{ id: "a", description: "Set value=GOOD", dependsOn: [] }, { id: "b", description: "Review", dependsOn: ["a"] }] });
  const erased = await fixture.run("pi-task-driven", { settings: raw }, [two,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=GOOD\n```'), blank]);
  assert.equal(erased.summary.termination, "protocol_error");
  assert.match(String((erased.summary.protocolError as { reason: string }).reason), /Invalid complete candidate program/);
  assert.match(erased.patch, /\+value=GOOD/);
});

test("pi-task-driven: with entry routing, a tool-less standard role writes its reply to replyFile", async () => {
  const settings = { replyFile: "src/value.txt", roles: { standard: { tools: false } } };
  const routing = research({ scheduler: { entryRouting: true }, decision: judge });
  const run = await fixture.run("pi-task-driven", { settings, research: routing,
    score: (purpose, { id }) => purpose === "entry_route" && id === "standard" ? 0.9 : 0.1 }, [say("```\nvalue=GOOD\n```")]);
  assert.equal(run.summary.termination, "routed_standard", JSON.stringify(run.summary));
  assert.match(run.patch, /\+value=GOOD/);
});

test("pi-task-driven: worker and finalizer must agree on tools", async () => {
  await assert.rejects(fixture.run("pi-task-driven", { settings: { replyFile: "src/value.txt", roles: { worker: { tools: false } } } }, []),
    /roles.worker.tools and roles.finalizer.tools must match in mode pi-task-driven/);
});

test("pi-task-driven: a tool-less worker or finalizer without its own role-level systemPrompt is refused before any model call", async () => {
  const why = "in mode pi-task-driven: the default prompt asks for JSON without a code fence";
  const refused = [
    [{ worker: { tools: false }, finalizer: { tools: false } }, `roles.worker.tools false needs roles.worker.systemPrompt ${why}`],
    [{ worker: { tools: false, systemPrompt: "Write." }, finalizer: { tools: false } }, `roles.finalizer.tools false needs roles.finalizer.systemPrompt ${why}`],
    // Instances are created at run time, so one instance's prompt leaves the others without one.
    [{ worker: { tools: false }, "worker:1": { systemPrompt: "Write." }, finalizer: { tools: false, systemPrompt: "Write." } },
      `roles.worker.tools false needs roles.worker.systemPrompt ${why}`],
    // A missing replyFile is named first: setting it is needed whatever the prompts.
    [{ worker: { tools: false }, finalizer: { tools: false } }, "roles.worker.tools false needs replyFile in mode pi-task-driven", false],
  ] as const;
  for (const [roles, message, withReply = true] of refused) {
    await assert.rejects(fixture.run("pi-task-driven", { settings: { ...withReply ? { replyFile: "src/value.txt" } : {}, roles } }, []), { message }, JSON.stringify(roles));
  }
  const roles = { worker: { tools: false, systemPrompt: "Write." }, finalizer: { tools: false, systemPrompt: "Finish." } };
  const run = await fixture.run("pi-task-driven", { settings: { replyFile: "src/value.txt", roles } }, [plan,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=GOOD\n```')]);
  assert.equal(run.summary.termination, "tasks_done_unverified", JSON.stringify(run.summary));
  assert.equal(run.last("worker:1")!.system, "Write.");
});

test("configs/lcb-task-driven-raw.json starts in pi-task-driven", async () => {
  const file = JSON.parse(readFileSync(new URL("../configs/lcb-task-driven-raw.json", import.meta.url), "utf8"));
  const run = await fixture.run("pi-task-driven", { settings: { ...file, repo: { allowedPaths: ["*"] } } }, [plan,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nprint(1)\n```')]);
  assert.equal(run.summary.termination, "tasks_done_unverified", JSON.stringify(run.summary));
  assert.equal(run.last("worker:1")!.system, file.roles.worker.systemPrompt);
  assert.deepEqual(run.summary.changedFiles, ["solution.py"]);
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
