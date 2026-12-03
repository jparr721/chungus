import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classify, readText, runGorilla } from "../src/gorilla/loop.ts";
import type { GorillaReason } from "../src/gorilla/loop.ts";
import { crop, extractPython, extractSubmission, parseBullets, parseSections, sampleFeedback } from "../src/gorilla/parse.ts";
import type { ReferenceCheckpoint } from "../src/gorilla/types.ts";
import { buildCodePrompt, oracle } from "./lcb-folder.ts";
import { chungusWording, unusedSwaps, upstreamReading } from "./paper-wording.ts";

/** The paper's in-memory solution file: a reply's CODE replaces it, and the candidate changed when the code differs. */
function memoryFile() {
  let file = "";
  return {
    get text(): string { return file; },
    async settle(_role: string, code: string): Promise<{ changed: boolean; checked: boolean }> {
      const changed = Boolean(code) && code !== file;
      if (code) file = code;
      // The paper's verifier runs on the file only when it is called: nothing here runs the checks.
      return { changed, checked: false };
    },
    async solution(): Promise<string> { return file; },
  };
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = readJson("../reference/manifest.json") as { gvs5h: { commit: string; sha256: Record<string, string> } };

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
  const protocol = readJson("../src/gorilla/protocol.json") as Record<string, unknown>;
  assert.equal(protocol.maxRounds, oracle.defaults.MAX_ITERS);
  assert.equal(protocol.maxTasks, oracle.defaults.MAX_TASKS);
  assert.equal(protocol.maxPlanChars, oracle.defaults.MAX_PLAN_CHARS);
  assert.equal(protocol.maxNotesChars, 2 * Number(oracle.defaults.MAX_PLAN_CHARS));
  assert.deepEqual(protocol.strictFormat, { default: oracle.defaults.STRICT_FORMAT, modelSubstrings: ["muse", "glimmer"] });
});

test("an unset round budget runs the protocol's number of worker rounds", async () => {
  const protocol = readJson("../src/gorilla/protocol.json") as { maxRounds: number };
  let assignment = 0;
  const memory = memoryFile();
  const roles: string[] = [];
  const result = await runGorilla({ problem: "Print one.", hasChecks: false, writerTools: false }, {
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
    // Upstream's workers have no tools: their CODE section is the solution file.
    const run = runGorilla({ problem: buildCodePrompt(task), model, maxRounds, strictFormat, hasChecks: stdin.length > 0, writerTools: false }, {
      async call(request) {
        const reply = replies.next().value;
        const expectedRequest = requests.next().value;
        assert.ok(reply, "unexpected generation");
        assert.ok(expectedRequest, "unexpected request");
        // Upstream's request, in Chungus's wording (tests/paper-wording.ts).
        assert.deepEqual({ ...request, model }, { ...expectedRequest,
          messages: expectedRequest.messages.map((message) => ({ ...message, content: chungusWording(message.content) })) });
        assert.equal(reply.role, request.role);
        made += 1;
        // Chungus ends the run on a provider failure (the call port throws); the paper continues with an empty reply.
        if (reply.infraExhausted) throw new Error("provider failed");
        return { text: upstreamReading(reply.text), finishReason: reply.finishReason ?? null };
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
        assert.equal(sampleFeedback(samples), chungusWording(verification.feedback));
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

    const reason: GorillaReason =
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

test("every wording difference from the paper is one the replayed upstream runs needed", () => {
  assert.deepEqual(unusedSwaps(), []);
});

// The single baseline's cases run through pi-standard, from its settings file (tests/gorilla-parity-pi.test.ts).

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

// Chungus's prompt asks for one fenced block in the solution file's language, so the block's info string may be any.
test("a writer's code block may name any language, and a later block in the notes is never taken for it", () => {
  assert.equal(extractPython("### CODE\n```py\nprint(1)\n```\n### NOTES\n- **Fix:** use\n```\nx = 1\n```"), "print(1)");
  assert.equal(extractPython("```go\npackage main\n```"), "package main");
  assert.equal(extractPython("```\nbare\n```"), "bare");
  // Backticks inside a line are prose, as upstream reads them; a fence opens a line.
  assert.equal(extractPython("Wrap it in ``` fences.\n```py\nprint(2)\n```"), "print(2)");
  assert.equal(extractPython("  ```rust\nfn main() {}\n  ```"), "fn main() {}");
  // Whatever upstream takes, Chungus takes too.
  assert.equal(extractPython("Here: ```python\nprint(3)\n```"), "print(3)");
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
  await assert.rejects(runGorilla({ problem: "test", hasChecks: true, writerTools: false, signal: controller.signal }, {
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
