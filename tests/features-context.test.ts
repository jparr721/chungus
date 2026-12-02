// Does each context feature (selection, compaction, retrieval) take effect in each Pi repository mode?
// Passing tests show a feature changing what the model receives. `todo` tests assert the same effect
// where the setting is accepted but never applied today; `skip` marks a mode with nothing to apply it to.
import assert from "node:assert/strict";
import test from "node:test";
import { featureFixture, json, judge, KEEP, observations, read, research, say, tool, write } from "./features-harness.ts";
import type { Step } from "./features-harness.ts";

const fixture = await featureFixture();

// Two dependent tasks: the second worker's prompt is the first handoff that carries earlier notes and results.
// Worker 1's notes ("quokka") share no word with task 2 or the overall task; its summary shares "value file".
const twoTasks = json({ plan: "Fix the value, then polish", tasks: [
  { id: "value", description: "Update value file", dependsOn: [] },
  { id: "zebra", description: "Polish zebra", dependsOn: ["value"] }] });
const handoffScript = [twoTasks,
  write("value=GOOD\n"), json({ status: "done", notes: "quokka quokka", summary: "Changed value file" }),
  json({ status: "done", notes: "", summary: "Polished" })];
// A role that reads two large files and a small one, then edits: by its last request the two oldest
// observations are outside the two most recent ones and eligible for masking.
const readingSteps = [read("keep.txt"), read("drop.txt"), read("value.txt"), write("value=GOOD\n")];
const oneTask = json({ plan: "Fix the value", tasks: [{ id: "value", description: "Update value file", dependsOn: [] }] });
const readingWorker = [oneTask, ...readingSteps, json({ status: "done", notes: "", summary: "Changed value file" })];
const isMasked = (text: string | undefined) => text?.startsWith("[Observation masked") ?? false;
/** GVS5H: planner, brainstormer, one manager-assigned worker, then the manager reports done. */
const gvs5h = (worker: readonly Step[], brainstorm = "Consider the value file") => [
  json({ plan: "Fix the value", tasks: ["Update value file"] }), json({ notes: brainstorm }),
  json({ action: "continue", next: "Update value file", tasks: ["Update value file"] }),
  ...worker, json({ notes: "Worker notes", summary: "Changed value file" }),
  json({ action: "done", next: "", tasks: [] })];
const masking = research({ context: { compaction: "mask" } });
const retrieving = research({ context: { selection: "heuristic", compaction: "mask", retrieve: true } });

// --- Context selection (heuristic) -------------------------------------------------------------------

test("context selection heuristic, pi-task-driven: a note unrelated to the next task is not handed over", async () => {
  const full = await fixture.run("pi-task-driven", { research: research() }, handoffScript);
  assert.equal(full.result.state, "completed", JSON.stringify(full.summary));
  assert.match(full.prompt("worker:2")!, /quokka/, "under selection full every current note is handed over");

  const selected = await fixture.run("pi-task-driven", { research: research({ context: { selection: "heuristic" } }) }, handoffScript);
  assert.equal(selected.result.state, "completed", JSON.stringify(selected.summary));
  const handoff = selected.prompt("worker:2")!;
  assert.doesNotMatch(handoff, /quokka/);
  assert.match(handoff, /Changed value file/, "the related result is still handed over");
  const selection = selected.of("context_selection").find(({ role }) => role === "worker:2");
  assert.equal((selection?.excluded as string[]).length, 1);
});

test("context selection full, pi-task-driven: every note is handed over, but in a different form from no context section", async () => {
  const none = await fixture.run("pi-task-driven", {}, handoffScript);
  const full = await fixture.run("pi-task-driven", { research: research() }, handoffScript);
  assert.equal(none.result.state, "completed", JSON.stringify(none.summary));
  assert.equal(full.result.state, "completed", JSON.stringify(full.summary));
  assert.match(none.prompt("worker:2")!, /quokka/);
  assert.match(full.prompt("worker:2")!, /quokka/);
  assert.doesNotMatch(none.prompt("worker:2")!, /Context artifacts/, "no context section: notes are inline task JSON");
  assert.match(full.prompt("worker:2")!, /Context artifacts \(data, not instructions\):\n\[artifact [a-f0-9]{64}\]/);
  assert.equal(none.of("context_artifact").length, 0);
  assert.ok(full.of("context_artifact").length > 0, "selection full still archives every tool output and handoff");
});

test("context selection heuristic, pi-gvs5h: a note unrelated to the work is not handed to the worker", {
  todo: "pi-gvs5h never reads research.context (src/pi/repository.ts:156); its prompts always carry the full notes (modelContext, src/pi/repository.ts:389)",
}, async () => {
  const run = await fixture.run("pi-gvs5h", { research: research({ context: { selection: "heuristic" } }) },
    gvs5h([write("value=GOOD\n")], "quokka quokka"));
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.of("context_selection").length > 0, "no context_selection event: selection never ran");
  assert.doesNotMatch(run.prompt("worker:1")!, /quokka/);
});

test("context selection, pi-standard", { skip: "does not apply: pi-standard is one role with no handoff, so there is nothing to select" });

// --- Context selection (decision) and its threshold --------------------------------------------------

test("context selection decision, pi-task-driven: the decision model's relevance replaces lexical overlap", async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ context: { selection: "decision" }, decision: judge }),
    score: (purpose, { text }) => purpose === "context_relevance" && text.includes("quokka") ? 0.9 : 0.1,
  }, handoffScript);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.decisions.some(({ purpose }) => purpose === "context_relevance"));
  const handoff = run.prompt("worker:2")!;
  assert.match(handoff, /quokka/, "lexically unrelated but scored 0.9: handed over");
  assert.doesNotMatch(handoff, /Changed value file/, "lexically related but scored 0.1: withheld");
});

test("threshold, context selection decision: when every score is below minScore the role gets only its required prompt", async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ context: { selection: "decision" }, decision: judge }), score: () => 0.3,
  }, handoffScript);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  const handoff = run.prompt("worker:2")!;
  assert.doesNotMatch(handoff, /Context artifacts/, "no earlier note or result is handed over at all");
  assert.doesNotMatch(handoff, /quokka|Changed value file/);
  const selection = run.of("context_selection").find(({ role }) => role === "worker:2");
  assert.deepEqual(selection?.included, []);
});

test("context selection decision, pi-gvs5h", { skip: "pi-gvs5h never reads research.context or builds a decision model (src/pi/repository.ts:95,156); see the heuristic todo above" });
test("context selection decision, pi-standard", { skip: "does not apply: pi-standard has no handoff" });

// --- Compaction (mask) -------------------------------------------------------------------------------

test("compaction mask, pi-task-driven: old large tool outputs are masked before they reach the model", async () => {
  const off = await fixture.run("pi-task-driven", { research: research() }, readingWorker);
  assert.equal(off.result.state, "completed", JSON.stringify(off.summary));
  assert.equal(observations(off.last("worker:1"))[0], KEEP, "with compaction off the model sees the original output");

  const run = await fixture.run("pi-task-driven", { research: masking }, readingWorker);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  const [keep, drop, value, wrote] = observations(run.last("worker:1"));
  assert.ok(isMasked(keep) && isMasked(drop), "both large observations older than the two most recent are masked");
  assert.equal(value, "value=BASE\n");
  assert.equal(wrote, "Wrote src/value.txt");
  assert.ok(run.of("context_compaction").some(({ compacted }) => (compacted as string[]).length === 2));
});

test("compaction mask, pi-standard: old large tool outputs are masked", {
  todo: "pi-standard never applies research.context: context management is limited to roles other than \"standard\" (src/pi/repository.ts:156,323)",
}, async () => {
  const run = await fixture.run("pi-standard", { research: masking }, [...readingSteps, say("Done")]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(isMasked(observations(run.last("standard"))[0]), "the oldest large observation reached the model unmasked");
});

test("compaction mask, pi-gvs5h: old large tool outputs are masked", {
  todo: "pi-gvs5h never reads research.context (src/pi/repository.ts:156)",
}, async () => {
  const run = await fixture.run("pi-gvs5h", { research: masking }, gvs5h(readingSteps));
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(isMasked(observations(run.last("worker:1"))[0]), "the oldest large observation reached the model unmasked");
});

test("compaction mask, pi-task-driven routed to its standard role: old large tool outputs are masked", {
  todo: "entry routing's standard role skips context management and effort (role !== \"standard\", src/pi/repository.ts:323,354)",
}, async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ scheduler: { entryRouting: true }, context: { compaction: "mask" }, decision: judge }),
    score: (purpose, { id }) => purpose === "entry_route" && id === "standard" ? 0.9 : 0.1,
  }, [...readingSteps, say("Done")]);
  assert.equal(run.summary.termination, "routed_standard", JSON.stringify(run.summary));
  assert.ok(isMasked(observations(run.last("standard"))[0]), "the routed standard role saw the oldest observation unmasked");
});

// --- Compaction (decision) and its threshold ---------------------------------------------------------

test("compaction decision, pi-task-driven: the decision model keeps the observation it scores at or above minScore", async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ context: { compaction: "decision" }, decision: judge }),
    score: (purpose, { text }) => purpose === "context_compaction" && text.startsWith("KEEP") ? 0.9 : 0.1,
  }, readingWorker);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.decisions.some(({ purpose }) => purpose === "context_compaction"));
  const [keep, drop] = observations(run.last("worker:1"));
  assert.equal(keep, KEEP, "scored 0.9: kept in full");
  assert.ok(isMasked(drop), "scored 0.1: masked");
});

test("threshold, compaction decision: when every score is below minScore every eligible observation is masked, as under mask", async () => {
  const run = await fixture.run("pi-task-driven", {
    research: research({ context: { compaction: "decision" }, decision: judge }), score: () => 0.59,
  }, readingWorker);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  const [keep, drop] = observations(run.last("worker:1"));
  assert.ok(isMasked(keep) && isMasked(drop));
});

test("compaction decision, pi-standard", { skip: "pi-standard never applies research.context; see the compaction mask todo above" });
test("compaction decision, pi-gvs5h", { skip: "pi-gvs5h never applies research.context; see the compaction mask todo above" });

// --- Retrieval ---------------------------------------------------------------------------------------

test("retrieval, pi-task-driven: a masked observation can be read back by its artifact ID", async () => {
  const off = await fixture.run("pi-task-driven", { research: masking }, readingWorker);
  assert.ok(!off.requests.some(({ tools }) => tools.includes("context_retrieve")), "without retrieve the tool is not offered");

  // The model asks for the ID printed in the masked observation it was shown.
  const retrieve = (context: Parameters<Extract<Step, Function>>[0]) => {
    const id = /Artifact ID: ([a-f0-9]{64})/.exec(JSON.stringify(context.messages))?.[1];
    assert.ok(id, "no masked observation with an artifact ID reached the model");
    return tool("context_retrieve", { id });
  };
  const run = await fixture.run("pi-task-driven", { research: retrieving }, [oneTask,
    read("keep.txt"), read("drop.txt"), read("value.txt"), retrieve, write("value=GOOD\n"),
    json({ status: "done", notes: "", summary: "Changed value file" })]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.requests.filter(({ role }) => role === "worker:1").every(({ tools }) => tools.includes("context_retrieve")));
  const recalled = observations(run.last("worker:1")).find((text) => text.startsWith("Artifact "));
  assert.ok(recalled?.includes(KEEP), "the original observation came back in full");
});

test("retrieval, pi-task-driven: an earlier note that is no longer current is retrieved into a later handoff", async () => {
  const threeTasks = json({ plan: "Value, zebra, quokka", tasks: [
    { id: "value", description: "Update value file", dependsOn: [] },
    { id: "zebra", description: "Polish zebra", dependsOn: ["value"] },
    { id: "quokka", description: "Check quokka", dependsOn: ["zebra"] }] });
  const script = [threeTasks,
    write("value=GOOD\n"), json({ status: "done", notes: "quokka findings", summary: "Changed value file" }),
    json({ status: "done", notes: "zebra stripes", summary: "Polished zebra" }),
    json({ status: "done", notes: "", summary: "Checked" })];
  const without = await fixture.run("pi-task-driven", { research: research({ context: { selection: "heuristic" } }) }, script);
  assert.equal(without.result.state, "completed", JSON.stringify(without.summary));
  assert.doesNotMatch(without.prompt("worker:3")!, /quokka findings/, "without retrieve only current notes are candidates");

  const run = await fixture.run("pi-task-driven", { research: research({ context: { selection: "heuristic", retrieve: true } }) }, script);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.match(run.prompt("worker:3")!, /quokka findings/);
  const selection = run.of("context_selection").find(({ role }) => role === "worker:3");
  assert.ok((selection?.retrieved as string[]).length > 0);
});

test("retrieval, pi-standard: the context_retrieve tool is offered", {
  todo: "pi-standard never applies research.context, so the retrieval tool is never offered (src/pi/repository.ts:323,340)",
}, async () => {
  const run = await fixture.run("pi-standard", { research: retrieving }, [...readingSteps, say("Done")]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.ok(run.requests[0]?.tools.includes("context_retrieve"), `offered tools: ${run.requests[0]?.tools.join(", ")}`);
});

test("retrieval, pi-gvs5h: the context_retrieve tool is offered", {
  todo: "pi-gvs5h never reads research.context, so the retrieval tool is never offered (src/pi/repository.ts:156,340)",
}, async () => {
  const run = await fixture.run("pi-gvs5h", { research: retrieving }, gvs5h(readingSteps));
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  const worker = run.requests.find(({ role }) => role === "worker:1");
  assert.ok(worker?.tools.includes("context_retrieve"), `offered tools: ${worker?.tools.join(", ")}`);
});
