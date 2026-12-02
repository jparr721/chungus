import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { runReference } from "../src/reference/index.ts";
import type { PublicSample, ReferenceCheckpoint, ReferenceReply, SampleResult } from "../src/reference/index.ts";
import { classify, readText, runGvs5h } from "../src/reference/loop.ts";
import type { Gvs5hReason } from "../src/reference/loop.ts";
import { crop, extractPython, extractSubmission, parseBullets, parseSections, sampleFeedback } from "../src/reference/parse.ts";
import { buildCodePrompt } from "../src/reference/prompts.ts";

/** The paper's in-memory solution file: a reply's CODE replaces it, and the candidate changed when the code differs. */
function memoryFile() {
  let file = "";
  return {
    get text(): string { return file; },
    async settle(_role: string, code: string): Promise<boolean> {
      const changed = Boolean(code) && code !== file;
      if (code) file = code;
      return changed;
    },
    async solution(): Promise<string> { return file; },
  };
}

// Fixture produced by reference/upstream-oracle.py from the upstream Python source
// pinned in reference/manifest.json, with scripted model replies. Never edit by hand.
interface OracleRequest { role: string; model: string; temperature: number; messages: { role: string; content: string }[] }
interface OracleVerification { candidate: string; cases: PublicSample[]; result: SampleResult; feedback: string }
interface OracleCase {
  id: string;
  mode: "single" | "gvs5h-v2";
  model: string;
  maxRounds: number;
  strictFormat: "auto" | "0" | "1";
  task: { questionContent: string; starterCode: string; publicSamples: PublicSample[] };
  replies: (ReferenceReply & { role: string })[];
  expected: {
    requests: OracleRequest[];
    ledger: Record<string, string>;
    raw: string;
    submission: string;
    finishReason: string | null;
    truncatedCalls: number;
    nCalls: number;
    benchmarkStatus: string;
    transitions: { symbol: string; after: Record<string, string> }[];
    verifications: OracleVerification[];
    logs: string[];
  };
}
interface Oracle {
  sourceCommit: string;
  sourceSha256: Record<string, string>;
  defaults: Record<string, unknown>;
  cases: OracleCase[];
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = readJson("../reference/manifest.json") as { gvs5h: { commit: string; sha256: Record<string, string> } };
const oracle = readJson("../reference/fixtures/upstream-oracle.json") as Oracle;

const transitionPhases = new Map([
  ["_primary_plan", "primary_plan"],
  ["_ideation_worker", "ideation"],
  ["_save_tasks", "primary_manage"],
  ["_worker", "worker"],
  ["_run_samples", "verify"],
  ["_summarize_cutoff", "cutoff_summary"],
]);

test("the oracle fixture was generated from the upstream commit pinned in the manifest", () => {
  assert.match(manifest.gvs5h.commit, /^[0-9a-f]{40}$/);
  assert.equal(oracle.sourceCommit, manifest.gvs5h.commit);
  assert.deepEqual(oracle.sourceSha256, manifest.gvs5h.sha256);
});

test("the protocol limits are data and equal the upstream defaults", () => {
  const protocol = readJson("../src/reference/gvs5h-v2.json") as Record<string, unknown>;
  assert.equal(protocol.maxRounds, oracle.defaults.MAX_ITERS);
  assert.equal(protocol.maxTasks, oracle.defaults.MAX_TASKS);
  assert.equal(protocol.maxPlanChars, oracle.defaults.MAX_PLAN_CHARS);
  assert.equal(protocol.maxNotesChars, 2 * Number(oracle.defaults.MAX_PLAN_CHARS));
  assert.deepEqual(protocol.strictFormat, { default: oracle.defaults.STRICT_FORMAT, modelSubstrings: ["muse", "glimmer"] });
});

test("an unset round budget runs the protocol's number of worker rounds", async () => {
  const protocol = readJson("../src/reference/gvs5h-v2.json") as { maxRounds: number };
  let assignment = 0;
  const memory = memoryFile();
  const roles: string[] = [];
  const result = await runGvs5h({ problem: "Print one.", hasChecks: false }, {
    async call(request) {
      roles.push(request.role);
      if (request.role !== "primary_manage") return { text: "### CODE\n```python\nprint(1)\n```", finishReason: "stop" };
      assignment += 1;
      return { text: "### STATUS\ncontinue\n### NEXT\nTask " + assignment, finishReason: "stop" };
    },
    settle: memory.settle,
    solution: memory.solution,
    async verify() {
      assert.fail("the run has no checks");
    },
  });
  assert.equal(result.rounds, protocol.maxRounds);
  assert.equal(result.reason, "round_limit");
  assert.equal(roles.filter((role) => role.startsWith("worker:")).length, protocol.maxRounds);
  assert.equal(roles.at(-1), "finalize");
});

for (const fixture of oracle.cases.filter(({ mode }) => mode === "gvs5h-v2")) {
  test("upstream GVS5H parity / " + fixture.id, async () => {
    const { expected, model, maxRounds, strictFormat, task } = fixture;
    const stdin = task.publicSamples.filter(({ testtype }) => testtype.toLowerCase().includes("stdin"));
    // A problem without stdin samples has no checks, so the paper's no-op verifier call ({ran: false}) never happens.
    const ran = expected.verifications.filter(({ result }) => result.ran);
    const verifications = ran.values();
    const replies = fixture.replies.values();
    const requests = expected.requests.values();
    const checkpoints: ReferenceCheckpoint[] = [];
    const memory = memoryFile();
    let made = 0;
    const failsAt = fixture.replies.findIndex(({ infraExhausted }) => infraExhausted);
    const run = runGvs5h({ problem: buildCodePrompt(task), model, maxRounds, strictFormat, hasChecks: stdin.length > 0 }, {
      async call(request) {
        const reply = replies.next().value;
        const expectedRequest = requests.next().value;
        assert.ok(reply, "unexpected generation");
        assert.ok(expectedRequest, "unexpected request");
        assert.deepEqual({ ...request, model }, expectedRequest);
        assert.equal(reply.role, request.role);
        made += 1;
        // Chungus ends the run on a provider failure (src/run-reference.ts throws); the paper continues with an empty reply.
        if (reply.infraExhausted) throw new Error("provider failed");
        return { text: reply.text, finishReason: reply.finishReason ?? null };
      },
      settle: memory.settle,
      solution: memory.solution,
      async verify() {
        const verification = verifications.next().value;
        assert.ok(verification, "unexpected verification");
        assert.equal(readText(memory.text), verification.candidate);
        const { result } = verification;
        assert.ok(result.ran);
        const samples = { ran: true as const, passed: result.passed, total: result.total, fail: result.fail };
        assert.equal(sampleFeedback(samples), verification.feedback);
        return samples;
      },
      checkpoint(checkpoint) {
        checkpoints.push(checkpoint);
      },
    });
    if (failsAt >= 0) {
      await assert.rejects(run, /provider failed/);
      assert.equal(made, failsAt + 1, "requests up to the failing call match upstream");
      return;
    }
    const result = await run;
    assert.equal(replies.next().done, true, "unused replies");
    assert.equal(requests.next().done, true, "missing requests");
    assert.equal(verifications.next().done, true, "missing verifications");
    const code = readText(memory.text);
    const raw = code ? "```python\n" + code + "\n```" : "";
    const submission = extractSubmission(raw);
    assert.equal(raw, expected.raw);
    assert.equal(submission, expected.submission);
    assert.deepEqual(result.ledger, expected.ledger);
    assert.equal(result.finishReason, expected.finishReason);
    assert.equal(result.truncatedCalls, expected.truncatedCalls);
    assert.equal(result.nCalls, expected.nCalls);
    assert.equal(classify(submission, result.truncatedCalls), expected.benchmarkStatus);
    assert.equal(result.rounds, expected.requests.filter(({ role }) => role.startsWith("worker:")).length);
    assert.deepEqual(result.verification?.result ?? null, ran.at(-1)?.result ?? null);
    if (fixture.id === "stale-failure") {
      assert.equal(result.verification?.candidateRevision, result.candidateRevision);
    }
    if (fixture.id === "cutoff-finalizer") {
      assert.ok(result.verification && result.verification.candidateRevision < result.candidateRevision);
    }

    const reason: Gvs5hReason =
      expected.requests.at(-1)?.role !== "finalize" ? "done" :
      expected.logs.some((line) => line.includes("reissued the same task")) ? "repeat" :
      result.rounds === maxRounds ? "round_limit" : "no_next_task";
    assert.equal(result.reason, reason);
    assert.equal(checkpoints[0]?.phase, "init");
    assert.equal(checkpoints.at(-1)?.phase, "complete");
    assert.deepEqual(checkpoints.at(-1)?.ledger, expected.ledger);
    // Upstream's _run_samples transitions pair in order with its verifications; one that did not run has no checkpoint here.
    const sampleRuns = expected.verifications.values();
    const expectedSnapshots = expected.transitions.flatMap(({ symbol, after }) => {
      const phase = transitionPhases.get(symbol);
      if (symbol === "_run_samples") {
        const verification = sampleRuns.next().value;
        assert.ok(verification, "a _run_samples transition without a verification");
        if (!verification.result.ran) return [];
      }
      return phase ? [{ phase, ledger: after }] : [];
    });
    assert.equal(sampleRuns.next().done, true, "a verification without a _run_samples transition");
    const snapshots = checkpoints.slice(1, -1).map(({ phase, ledger }) => ({
      phase: phase.startsWith("worker:") || phase === "finalize" ? "worker" : phase,
      ledger: Object.fromEntries(Object.entries(ledger).map(([name, bytes]) => [
        name, createHash("sha256").update(bytes).digest("hex"),
      ])),
    }));
    assert.deepEqual(snapshots, expectedSnapshots);
  });
}

// Task 10 deletes this test with the old gvs5h-v2 mode.
test("gvs5h-v2 calls the verifier with the candidate and every public sample, even with no stdin ones", async () => {
  const publicSamples = [{ testtype: "functional", input: "1", output: "1" }];
  const replies = ["### PLAN\nP\n### TASKS\n- Write it", "### NOTES\nN\n### NEXT\n- Write it",
    "### STATUS\ncontinue\n### NEXT\nWrite it", "### CODE\n```python\nprint(1)\n```", "### STATUS\ndone"].values();
  const verified: unknown[] = [];
  const phases: string[] = [];
  const result = await runReference({ mode: "gvs5h-v2", problem: "Print one.", publicSamples }, {
    async generate() { return { text: replies.next().value! }; },
    async verify(code, tests) { verified.push({ code, tests }); return { ran: false }; },
    checkpoint({ phase }) { phases.push(phase); },
  });
  assert.deepEqual(verified, [{ code: "print(1)", tests: publicSamples }]);
  assert.ok(phases.includes("verify"));
  assert.deepEqual(result.verification, { candidateRevision: 1, result: { ran: false } });
  assert.equal(result.reason, "done");
});

for (const fixture of oracle.cases.filter(({ mode }) => mode === "single")) {
  test("upstream GVS5H parity / " + fixture.id, async () => {
    const { expected, mode, model, maxRounds, strictFormat, task } = fixture;
    const checkpoints: ReferenceCheckpoint[] = [];
    const replies = fixture.replies.values();
    const requests = expected.requests.values();
    const result = await runReference({
      mode, model, maxRounds, strictFormat,
      questionContent: task.questionContent,
      starterCode: task.starterCode,
      publicSamples: task.publicSamples,
    }, {
      async generate(request) {
        const reply = replies.next().value;
        const expectedRequest = requests.next().value;
        assert.ok(reply, "unexpected generation");
        assert.ok(expectedRequest, "unexpected request");
        assert.deepEqual({ ...request, model }, expectedRequest);
        assert.equal(reply.role, request.role);
        return reply;
      },
      async verify() {
        assert.fail("the single baseline never verifies");
      },
      checkpoint(checkpoint) {
        checkpoints.push(checkpoint);
      },
    });
    assert.equal(replies.next().done, true, "unused replies");
    assert.equal(requests.next().done, true, "missing requests");
    assert.deepEqual(expected.verifications, []);
    assert.equal(result.raw, expected.raw);
    assert.equal(result.submission, expected.submission);
    assert.equal(result.candidate, expected.submission);
    assert.deepEqual(result.ledger, expected.ledger);
    assert.equal(result.finishReason, expected.finishReason);
    assert.equal(result.truncatedCalls, expected.truncatedCalls);
    assert.equal(result.nCalls, expected.nCalls);
    assert.equal(result.statusClass, expected.benchmarkStatus);
    assert.equal(result.rounds, 0);
    assert.equal(result.verification, null);
    assert.equal(result.reason, "single");
    assert.deepEqual(checkpoints.map(({ phase }) => phase), ["init", "single", "complete"]);
    assert.deepEqual(checkpoints.at(-1)?.ledger, expected.ledger);
  });
}

test("uses the upstream section, bullet, worker-code and grader extraction rules", () => {
  assert.deepEqual(
    [...parseSections("<think>discard\n### CODE\n</think>\n**Notes**:\u0085one\nNOTES:\n two ")],
    [["NOTES", "two"]],
  );
  assert.deepEqual(parseBullets("  - first \n². ignored\n２) accepted\n* last\u001c3. next"), [
    "first", "accepted", "last", "next",
  ]);
  const response = "<think>```\nignored\n```</think>\n```python\nfirst\n```\n```Python\n last \n```";
  assert.equal(extractPython(response), "first");
  assert.equal(extractSubmission(response), " last ");
});

test("crop slices by code point like a Python slice, and a slice at either end of a large text never walks all of it", () => {
  const python = (text: string, start: number, end?: number) => [...text].slice(start, end).join("");
  const texts = ["", "abc", "a\u{1F600}b\u{1F601}", "\ud800x\udc00\ud83d\ude00\ud83d", "\udc00\ud800\udc00\ud800"];
  const bounds = [-9, -4, -3, -2, -1, 0, 1, 2, 3, 4, 9];
  for (const text of texts) for (const start of bounds) {
    assert.equal(crop(text, start), python(text, start), JSON.stringify([text, start]));
    for (const end of bounds) assert.equal(crop(text, start, end), python(text, start, end), JSON.stringify([text, start, end]));
  }
  // A check's kept output can be 16 MiB; the paper's feedback takes 400 characters from its end.
  const large = "\u{1F600}" + "x".repeat(16 * 1024 * 1024) + "\u{1F601}".repeat(400);
  const started = performance.now();
  for (let round = 0; round < 20; round += 1) {
    assert.equal(crop(large, -400), "\u{1F601}".repeat(400));
    assert.equal(crop(large, 0, 3), "\u{1F600}xx");
  }
  assert.ok(performance.now() - started < 200, `20 crops of a large text took ${performance.now() - started} ms`);
});

test("cancellation raised during a role call prevents any later loop effects", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(runGvs5h({ problem: "test", hasChecks: true, signal: controller.signal }, {
    async call(request) {
      calls.push(request.role);
      controller.abort();
      return { text: "", finishReason: "stop" };
    },
    async settle() {
      assert.fail("settle ran after cancellation");
    },
    async solution() {
      return "";
    },
    async verify() {
      assert.fail("verify ran after cancellation");
    },
  }), { name: "AbortError" });
  assert.deepEqual(calls, ["primary_plan"]);
});
