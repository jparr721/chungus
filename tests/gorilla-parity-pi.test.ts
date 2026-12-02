// The paper's LiveCodeBench setups through Chungus's own modes, from the settings files a user runs: the single baseline
// through pi-standard, and the paper's loop through chungus-gorilla. What each request shows the model, and the file that is
// graded, must equal the upstream oracle's (reference/fixtures/upstream-oracle.json), in Chungus's wording (tests/paper-wording.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import type { RunOutcome } from "../src/run.ts";
import { classify } from "../src/gorilla/loop.ts";
import { protocol } from "../src/gorilla/protocol.ts";
import { requestView } from "./features-harness.ts";
import type { Request } from "./features-harness.ts";
import { buildCodePrompt, fauxPi, lcbFolder, oracle, toFaux } from "./lcb-folder.ts";
import { chungusWording } from "./paper-wording.ts";

const settings = (name: string) => JSON.parse(readFileSync(new URL(`../configs/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const { faux, pi } = await fauxPi(oracle.cases.map(({ model }) => model));
const output = await mkdtemp(join(tmpdir(), "chungus-paper-parity-"));
after(() => rm(output, { recursive: true, force: true }));

async function events(outcome: RunOutcome): Promise<(Record<string, unknown> & { type: string })[]> {
  return (await readFile(join(outcome.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

/** Replay a case's replies, recording each request as the model received it. */
function replay(replies: (typeof oracle.cases)[number]["replies"]): Omit<Request, "role">[] {
  const seen: Omit<Request, "role">[] = [];
  faux.setResponses(replies.map((reply): FauxResponseFactory => (context, options) => {
    seen.push(requestView(context, options));
    return toFaux(reply);
  }));
  return seen;
}

test("the single-arm settings carry Chungus Gorilla's solver prompt exactly and set no temperature", () => {
  const standard = (settings("lcb-single.json").roles as Record<string, Record<string, unknown>>).standard!;
  assert.equal(standard.systemPrompt, protocol.prompts.solver);
  assert.equal(Object.hasOwn(standard, "temperature"), false);
});

// The upstream oracle ran a model that does not reason, at the paper's 0.2. Parity adds that one setting, exactly as a user would.
// 0.2 is what upstream's single_solve sends (GVS5H 40ec3d29, codebase/v2-current/escalation/multiagent.py:491).
const withPaperTemperature = (file: Record<string, unknown>) => {
  const roles = file.roles as Record<string, Record<string, unknown>>;
  return { ...file, roles: { ...roles, standard: { ...roles.standard, temperature: 0.2 } } };
};

for (const fixture of oracle.cases.filter(({ mode }) => mode === "single")) {
  test("upstream single baseline through pi-standard / " + fixture.id, async (t) => {
    const problem = buildCodePrompt(fixture.task);
    const folder = await lcbFolder(t, problem);
    const seen = replay(fixture.replies);
    const handle = await startRepository("pi-standard", parseConfig({ ...withPaperTemperature(settings("lcb-single.json")), output }),
      { repo: folder, task: problem, pi: pi(fixture.model) });
    const outcome = await handle.result;
    // The paper's "infra" class is a run that ended on a provider failure.
    assert.equal(outcome.state, fixture.expected.benchmarkStatus === "infra" ? "infra_error" : "completed", JSON.stringify(outcome.summary));
    const [expected] = fixture.expected.requests;
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.messages.map(({ role }) => role), expected!.messages.map(({ role }) => role));
    assert.equal(seen[0]!.system, chungusWording(expected!.messages[0]!.content));
    assert.equal(seen[0]!.prompt, chungusWording(expected!.messages[1]!.content));
    assert.equal(seen[0]!.temperature, expected!.temperature);
    assert.deepEqual(seen[0]!.tools, []);
    assert.equal(faux.getPendingResponseCount(), 0, "unused replies");
    const submission = await readFile(join(folder, "solution.py"), "utf8");
    assert.equal(submission, fixture.expected.submission);
    const truncated = (await events(outcome)).filter(({ type, finishReason }) => type === "inference_end" && finishReason === "length").length;
    assert.equal(outcome.state === "infra_error" ? "infra" : classify(submission, truncated), fixture.expected.benchmarkStatus);
  });
}

// Three cases without public samples, so the run has no checks: a reissued task, a cut-off worker whose digest is empty, and
// the round cap. Each ends with a finalizer, so every writing role's path through chungus-gorilla is covered.
for (const id of ["repeated", "cutoff-empty-digest", "round-cap"]) {
  const fixture = oracle.cases.find((candidate) => candidate.id === id)!;
  test("upstream GVS5H through chungus-gorilla / " + id, async (t) => {
    assert.equal(fixture.strictFormat, "auto");
    assert.equal(fixture.maxRounds, protocol.maxRounds);
    const problem = buildCodePrompt(fixture.task);
    const folder = await lcbFolder(t, problem);
    const seen = replay(fixture.replies);
    const handle = await startRepository("chungus-gorilla", parseConfig({ ...settings("lcb-chungus-gorilla.json"), output }),
      { repo: folder, task: problem, pi: pi(fixture.model) });
    const outcome = await handle.result;
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.summary));
    const { requests } = fixture.expected;
    // In the paper's setup no role is offered tools.
    assert.deepEqual(seen.map(({ messages, system, prompt, temperature, tools }) =>
      ({ messages: messages.map(({ role }) => role), system, prompt, temperature, tools })),
    requests.map(({ messages, temperature }) =>
      ({ messages: messages.map(({ role }) => role), system: chungusWording(messages[0]!.content), prompt: chungusWording(messages[1]!.content),
        temperature, tools: [] })));
    const roles = (await events(outcome)).filter(({ type }) => type === "inference_start").map(({ role }) => role);
    assert.deepEqual(roles, requests.map(({ role }) => role));
    assert.equal(faux.getPendingResponseCount(), 0, "unused replies");
    assert.equal(await readFile(join(folder, "solution.py"), "utf8"), fixture.expected.ledger["solution.py"]);
    assert.equal((outcome.summary as { rounds: number }).rounds, requests.filter(({ role }) => role.startsWith("worker:")).length);
  });
}
